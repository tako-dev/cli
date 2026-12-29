import http from "node:http";
import https from "node:https";
import {
  isOAuthTokenRefreshEndpoint,
  sanitizeInterceptedPathAndQuery,
} from "./bridge-hosts";
import type { BridgeStatusEvent } from "./bridge";

const HOP_BY_HOP_HEADERS = new Set<string>([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const MAX_STATUS_INSPECT_BYTES = 64 * 1024;

function copyFilteredHeaders(src: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host" || lower === "x-goog-api-key") continue;
    out[k] = v;
  }
  return out;
}

function extractSeatHeaders(src: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower.startsWith("x-tako-seat-")) {
      out[lower] = Array.isArray(v) ? v.join(",") : String(v);
    }
  }
  return out;
}

export interface GatewayForwarderContext {
  gatewayBase: URL;
  gatewayIsHttps: boolean;
  gatewayBasePath: string;
  getLeaseState(): { leaseToken?: string; leaseTokenHash?: string };
  beforeForward?: () => Promise<boolean | void> | boolean | void;
  onStatus?: (ev: BridgeStatusEvent) => void;
  onProxySuccess?: (leaseTokenHash?: string) => void;
}

function rejectInvalidatedLease(res: http.ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "X-Tako-Seat-Error-Code": "TAKO_SEAT_EXPIRED",
      Connection: "close",
    });
  }
  res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_EXPIRED" } }));
}

function forwardWithToken(
  ctx: GatewayForwarderContext,
  targetHost: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  if (req.aborted || res.writableEnded || res.destroyed) return;
  const { leaseToken: reqLeaseToken, leaseTokenHash: reqLeaseTokenHash } = ctx.getLeaseState();
  const method = (req.method || "GET").toUpperCase();
  const rawPath = req.url || "/";
  const normalized = sanitizeInterceptedPathAndQuery(
    rawPath.startsWith("/") ? rawPath : `/${rawPath}`,
    reqLeaseToken,
  );
  const proxyPath = `${ctx.gatewayBasePath}/proxy/${targetHost}${normalized.fullPath}`;
  const headers = copyFilteredHeaders(req.headers);
  const isOAuthRefresh = isOAuthTokenRefreshEndpoint(targetHost, method, normalized.pathOnly);
  headers.host = ctx.gatewayBase.host;

  if (reqLeaseToken) {
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === "authorization") {
        delete headers[key];
      } else if (isOAuthRefresh && (lower === "content-length" || lower === "content-type")) {
        delete headers[key];
      }
    }
    headers.authorization = `Bearer ${reqLeaseToken}`;
  }

  const oauthBody =
    isOAuthRefresh && reqLeaseToken
      ? Buffer.from(`grant_type=refresh_token&refresh_token=${encodeURIComponent(reqLeaseToken)}`, "utf8")
      : null;
  if (oauthBody) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = String(oauthBody.length);
  }

  const reqFn = ctx.gatewayIsHttps ? https.request : http.request;
  const upReq = reqFn(
    {
      protocol: ctx.gatewayBase.protocol,
      hostname: ctx.gatewayBase.hostname,
      port: ctx.gatewayBase.port ? Number(ctx.gatewayBase.port) : ctx.gatewayIsHttps ? 443 : 80,
      method,
      path: proxyPath,
      headers,
    },
    (upRes) => {
      const statusCode = upRes.statusCode || 502;
      const outHeaders: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) {
        if (v === undefined) continue;
        if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
        outHeaders[k] = v;
      }

      const seatHeaders = extractSeatHeaders(upRes.headers);
      const isActionable = statusCode === 401 || statusCode === 403 || statusCode === 429 || statusCode === 503;
      const hasSeatHeader = Boolean(seatHeaders["x-tako-seat-account"] || seatHeaders["x-tako-seat-switched"]);

      if (ctx.onStatus && isActionable) {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let flushed = false;

        const flush = (ended: boolean) => {
          if (flushed) return;
          flushed = true;
          const buf = Buffer.concat(chunks);
          try {
            ctx.onStatus?.({
              host: targetHost,
              path: normalized.pathOnly,
              statusCode,
              headers: seatHeaders,
              body: buf.toString("utf8"),
              leaseTokenHash: reqLeaseTokenHash,
            });
          } catch {
            // Hook errors must never break proxy response forwarding
          }
          if (!res.headersSent) res.writeHead(statusCode, upRes.statusMessage, outHeaders);
          if (buf.length > 0 && !res.writableEnded) res.write(buf);
          if (ended) {
            if (!res.writableEnded) res.end();
          } else {
            upRes.pipe(res);
          }
        };

        upRes.on("data", (chunk: Buffer | string) => {
          if (flushed) return;
          const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(b);
          totalBytes += b.length;
          if (totalBytes >= MAX_STATUS_INSPECT_BYTES) {
            upRes.pause();
            flush(false);
            upRes.resume();
          }
        });
        upRes.once("end", () => flush(true));
        upRes.once("error", () => {
          if (!flushed) flush(true);
          else res.destroy();
        });
        return;
      }

      if (statusCode >= 200 && statusCode < 300 && ctx.onProxySuccess) {
        try {
          ctx.onProxySuccess(reqLeaseTokenHash);
        } catch {
          // ignore hook errors
        }
      }

      if (ctx.onStatus && hasSeatHeader) {
        try {
          ctx.onStatus({
            host: targetHost,
            path: normalized.pathOnly,
            statusCode,
            headers: seatHeaders,
            leaseTokenHash: reqLeaseTokenHash,
          });
        } catch {
          // ignore hook errors
        }
      }

      res.writeHead(statusCode, upRes.statusMessage, outHeaders);
      upRes.pipe(res);
    },
  );

  upReq.on("error", (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `seat gateway unreachable: ${err.message}` }));
    } else {
      res.destroy(err);
    }
  });

  let activeUpRes: http.IncomingMessage | null = null;
  upReq.once("response", (r) => {
    activeUpRes = r;
  });
  const abortUpstream = () => {
    upReq.destroy();
    if (activeUpRes && !activeUpRes.destroyed) activeUpRes.destroy();
  };
  req.once("aborted", abortUpstream);
  res.once("close", () => {
    if (!res.writableEnded) abortUpstream();
  });

  if (oauthBody) {
    req.resume();
    upReq.end(oauthBody);
  } else {
    req.pipe(upReq);
  }
}

export function forwardInterceptedRequest(
  ctx: GatewayForwarderContext,
  targetHost: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const gate = ctx.beforeForward?.();
  if (gate === false) {
    req.resume();
    rejectInvalidatedLease(res);
    return;
  }
  if (gate && typeof gate === "object" && typeof gate.then === "function") {
    req.pause();
    void gate.then(
      (allow) => {
        if (allow === false) {
          req.resume();
          rejectInvalidatedLease(res);
          return;
        }
        forwardWithToken(ctx, targetHost, req, res);
      },
      () => {
        req.resume();
        rejectInvalidatedLease(res);
      },
    );
    return;
  }
  forwardWithToken(ctx, targetHost, req, res);
}
