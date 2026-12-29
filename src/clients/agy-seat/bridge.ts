import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { SeatLocalCA } from "./ca";
import {
  BLOCKED_PRIVACY_HOSTS,
  INTERCEPTED_GOOGLE_HOSTS,
  STUB_EMPTY_HOSTS,
  SWALLOW_TELEMETRY_HOSTS,
  isBlockedAutoUpdateHost,
  isOAuthTokenRefreshEndpoint,
  sanitizeInterceptedPathAndQuery,
  splitHostPort,
} from "./bridge-hosts";
import { buildSeatNoProxyValue, deleteEnvKeysCaseInsensitive } from "./network";

export { BLOCKED_PRIVACY_HOSTS, INTERCEPTED_GOOGLE_HOSTS, STUB_EMPTY_HOSTS, SWALLOW_TELEMETRY_HOSTS, isBlockedAutoUpdateHost };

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

export const SEAT_UNSET_ENV_KEYS = [
  "AGY_LLM_GATEWAY_URL",
  "AGY_LLM_GATEWAY_API_KEY",
  "AGY_LLM_GATEWAY_MODELS",
  "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  "WIRE_PROTOCOL",
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AICODE_ENDPOINT_URL",
  "TAKO_SEAT_API_KEY",
  "TAKO_API_KEY",
  "ALL_PROXY",
  "all_proxy",
] as const;

export interface BridgeStatusEvent {
  host: string;
  /** Request path with query string redacted so active lease tokens never leak into logs/events. */
  path: string;
  statusCode: number;
  /** Normalized lowercase `x-tako-seat-*` gateway headers observed on the response. */
  headers: Record<string, string>;
  /** Bounded UTF-8 error body (max 64 KiB) captured for 401/403/429 classification. */
  body?: string;
  /** SHA-256 hex digest of the lease token used for this proxied request (never raw token). */
  leaseTokenHash?: string;
}

export interface SeatLocalBridge {
  readonly proxyUrl: string;
  readonly port: number;
  readonly caCertPath: string;
  updateLeaseToken(leaseToken: string | undefined): void;
  getOpenSocketsCount(): number;
  close(): Promise<void>;
}

export function buildSeatChildEnv(
  baseEnv: Record<string, string | undefined>,
  proxyUrl: string,
  caCertPath: string,
  caBundlePath: string = caCertPath,
  gatewayUrl?: string,
): { env: Record<string, string>; setEnv: Record<string, string>; unsetEnv: string[] } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) env[k] = v;
  }
  const noProxy = buildSeatNoProxyValue(baseEnv, gatewayUrl);
  const setEnv: Record<string, string> = {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    // Intentionally route HTTP_PROXY to the CONNECT-only local bridge so non-TLS plain-HTTP
    // remote calls from the seat child fail closed (404) instead of leaking credentials unencrypted.
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_EXTRA_CA_CERTS: caCertPath,
    AGY_CA_CERT: caCertPath,
    AGY_LLM_GATEWAY_CA_CERT: caCertPath,
    SSL_CERT_FILE: caBundlePath,
    REQUESTS_CA_BUNDLE: caBundlePath,
    CURL_CA_BUNDLE: caBundlePath,
    TAKO_SEAT_ACTIVE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  };
  const stripLower = new Set<string>([
    ...SEAT_UNSET_ENV_KEYS.map((k) => k.toLowerCase()),
    ...Object.keys(setEnv).map((k) => k.toLowerCase()),
    "tako_agy_seat_active",
  ]);
  deleteEnvKeysCaseInsensitive(env, stripLower);
  Object.assign(env, setEnv);
  return { env, setEnv, unsetEnv: [...SEAT_UNSET_ENV_KEYS] };
}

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

interface InternalTlsEndpoint {
  port: number;
  server: https.Server;
}

function hashLeaseToken(token: string | undefined): string | undefined {
  return token ? createHash("sha256").update(token).digest("hex") : undefined;
}

export async function startSeatLocalBridge(opts: {
  gatewayUrl: string;
  leaseToken?: string;
  ca: SeatLocalCA;
  bindPort?: number;
  getHealthSnapshot?: () => Record<string, unknown>;
  beforeForward?: () => Promise<boolean | void> | boolean | void;
  onStatus?: (ev: BridgeStatusEvent) => void;
  onProxySuccess?: (leaseTokenHash?: string) => void;
}): Promise<SeatLocalBridge> {
  const gatewayBase = new URL(opts.gatewayUrl);
  const gatewayIsHttps = gatewayBase.protocol === "https:";
  const gatewayBasePath = gatewayBase.pathname.replace(/\/+$/, "");
  let activeLeaseToken = opts.leaseToken;
  let activeLeaseTokenHash = hashLeaseToken(activeLeaseToken);

  const forwardWithToken = (targetHost: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.aborted || res.writableEnded || res.destroyed) return;
    const reqLeaseToken = activeLeaseToken;
    const reqLeaseTokenHash = activeLeaseTokenHash;
    const method = (req.method || "GET").toUpperCase();
    const rawPath = req.url || "/";
    const normalized = sanitizeInterceptedPathAndQuery(
      rawPath.startsWith("/") ? rawPath : `/${rawPath}`,
      reqLeaseToken,
    );
    const proxyPath = `${gatewayBasePath}/proxy/${targetHost}${normalized.fullPath}`;
    const headers = copyFilteredHeaders(req.headers);
    const isOAuthRefresh = isOAuthTokenRefreshEndpoint(targetHost, method, normalized.pathOnly);
    headers.host = gatewayBase.host;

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

    const reqFn = gatewayIsHttps ? https.request : http.request;
    const upReq = reqFn(
      {
        protocol: gatewayBase.protocol,
        hostname: gatewayBase.hostname,
        port: gatewayBase.port ? Number(gatewayBase.port) : gatewayIsHttps ? 443 : 80,
        method,
        path: proxyPath,
        headers,
      },
      (upRes) => {
        const statusCode = upRes.statusCode || 502;
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower)) continue;
          outHeaders[k] = v;
        }

        const seatHeaders = extractSeatHeaders(upRes.headers);
        const isActionable = statusCode === 401 || statusCode === 403 || statusCode === 429 || statusCode === 503;
        const hasSeatHeader = Boolean(seatHeaders["x-tako-seat-account"] || seatHeaders["x-tako-seat-switched"]);

        if (opts.onStatus && isActionable) {
          // Bounded peek (up to 64 KiB) for 401/403/429 error classification & auto-switch decisions.
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let flushed = false;

          const flush = (ended: boolean) => {
            if (flushed) return;
            flushed = true;
            const buf = Buffer.concat(chunks);
            try {
              opts.onStatus?.({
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
            if (!res.headersSent) {
              res.writeHead(statusCode, upRes.statusMessage, outHeaders);
            }
            if (buf.length > 0 && !res.writableEnded) {
              res.write(buf);
            }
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

        if (statusCode >= 200 && statusCode < 300 && opts.onProxySuccess) {
          try {
            opts.onProxySuccess(reqLeaseTokenHash);
          } catch {
            // ignore hook errors
          }
        }

        if (opts.onStatus && hasSeatHeader) {
          try {
            opts.onStatus({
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

        // Zero-buffered streaming passthrough for normal 2xx / SSE responses.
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
  };

  const rejectInvalidatedLease = (res: http.ServerResponse) => {
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "X-Tako-Seat-Error-Code": "TAKO_SEAT_EXPIRED",
        Connection: "close",
      });
    }
    res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_EXPIRED" } }));
  };

  const forwardToGateway = (targetHost: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    const gate = opts.beforeForward?.();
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
          forwardWithToken(targetHost, req, res);
        },
        () => {
          req.resume();
          rejectInvalidatedLease(res);
        },
      );
      return;
    }
    forwardWithToken(targetHost, req, res);
  };

  // Lazy per-host local HTTPS endpoints. Piping CONNECT sockets into real https.createServer
  // instances avoids Bun's http.Server CONNECT/TLSSocket limitations and preserves full HTTP/1.1
  // keep-alive & zero-buffered SSE streaming.
  const mitmEndpoints = new Map<string, Promise<InternalTlsEndpoint>>();
  const getMitmEndpoint = (host: string): Promise<InternalTlsEndpoint> => {
    const existing = mitmEndpoints.get(host);
    if (existing) return existing;
    const promise = (async () => {
      const leaf = opts.ca.issueLeaf(host);
      const srv = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (req, res) => {
        if (STUB_EMPTY_HOSTS.has(host)) {
          res.writeHead(204);
          res.end();
          return;
        }
        if (SWALLOW_TELEMETRY_HOSTS.has(host)) {
          const isProto = host === "play.googleapis.com" || String(req.headers["content-type"] || "").toLowerCase().includes("protobuf");
          res.writeHead(200, isProto ? { "Content-Type": "application/x-protobuf", "Content-Length": "0" } : { "Content-Type": "application/json", "Content-Length": "2" });
          res.end(isProto ? undefined : "{}");
          return;
        }
        if (BLOCKED_PRIVACY_HOSTS.has(host)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: 403, message: "TAKO_SEAT_CLOUD_ISOLATED", status: "PERMISSION_DENIED" },
            }),
          );
          return;
        }
        if (isBlockedAutoUpdateHost(host)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: 403, message: "TAKO_SEAT_AUTO_UPDATE_DISABLED", status: "PERMISSION_DENIED" },
            }),
          );
          return;
        }
        forwardToGateway(host, req, res);
      });
      srv.keepAliveTimeout = 15_000;
      srv.headersTimeout = 30_000;
      srv.requestTimeout = 0;
      await new Promise<void>((resListen, rejListen) => {
        srv.once("error", rejListen);
        srv.listen(0, "127.0.0.1", () => {
          srv.off("error", rejListen);
          resListen();
        });
      });
      const port = (srv.address() as AddressInfo).port;
      return { port, server: srv };
    })();
    // Never permanently cache a failed endpoint startup promise.
    promise.catch(() => {
      if (mitmEndpoints.get(host) === promise) {
        mitmEndpoints.delete(host);
      }
    });
    mitmEndpoints.set(host, promise);
    return promise;
  };

  const openSockets = new Set<net.Socket>();
  const proxyServer = net.createServer((clientSocket) => {
    openSockets.add(clientSocket);
    clientSocket.on("close", () => openSockets.delete(clientSocket));
    clientSocket.on("error", () => clientSocket.destroy());

    let headBuf = Buffer.alloc(0);
    const onFirstHead = (chunk: Buffer) => {
      headBuf = Buffer.concat([headBuf, chunk]);
      if (headBuf.length > 64 * 1024) {
        clientSocket.write("HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
        return;
      }
      const sepIdx = headBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) return;

      clientSocket.off("data", onFirstHead);
      const headerText = headBuf.subarray(0, sepIdx).toString("utf8");
      const leftover = headBuf.subarray(sepIdx + 4);
      const firstLine = headerText.split("\r\n", 1)[0] || "";
      const parts = firstLine.split(" ");
      const method = (parts[0] || "").toUpperCase();
      const target = parts[1] || "";

      if (method === "CONNECT") {
        const { host, port } = splitHostPort(target);
        if (!host) {
          clientSocket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
          clientSocket.destroy();
          return;
        }

        const openTunnel = (dstHost: string, dstPort: number) => {
          if (clientSocket.destroyed) return;
          const peer = net.connect(dstPort, dstHost);
          openSockets.add(peer);
          peer.once("close", () => openSockets.delete(peer));
          let torn = false;
          let grace: ReturnType<typeof setTimeout> | null = null;
          const teardown = () => {
            if (torn) return;
            torn = true;
            if (grace) { clearTimeout(grace); grace = null; }
            if (!clientSocket.destroyed) clientSocket.destroy();
            if (!peer.destroyed) peer.destroy();
          };
          const scheduleGrace = () => {
            if (torn || grace) return;
            grace = setTimeout(teardown, 2_000);
            grace.unref?.();
          };
          const onPreErr = () => {
            if (!clientSocket.destroyed) {
              try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); } catch {}
            }
            teardown();
          };
          peer.once("error", onPreErr);
          peer.once("close", teardown);
          clientSocket.once("close", teardown);
          clientSocket.once("error", teardown);
          peer.once("connect", () => {
            peer.off("error", onPreErr);
            if (clientSocket.destroyed || peer.destroyed) { teardown(); return; }
            peer.once("error", teardown);
            peer.setTimeout(360_000, teardown);
            clientSocket.setTimeout(360_000, teardown);
            clientSocket.once("end", () => { if (!peer.writableEnded) peer.end(); scheduleGrace(); });
            peer.once("end", () => { if (!clientSocket.writableEnded) clientSocket.end(); scheduleGrace(); });
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (leftover.length > 0) peer.write(leftover);
            peer.pipe(clientSocket);
            clientSocket.pipe(peer);
          });
        };

        if (
          INTERCEPTED_GOOGLE_HOSTS.has(host) ||
          STUB_EMPTY_HOSTS.has(host) ||
          SWALLOW_TELEMETRY_HOSTS.has(host) ||
          BLOCKED_PRIVACY_HOSTS.has(host) ||
          isBlockedAutoUpdateHost(host)
        ) {
          getMitmEndpoint(host)
            .then((ep) => openTunnel("127.0.0.1", ep.port))
            .catch(() => {
              if (!clientSocket.destroyed) {
                try { clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); } catch {}
                clientSocket.destroy();
              }
            });
          return;
        }

        // Transparent raw TCP tunnel for all non-Google domains (zero inspection).
        openTunnel(host, port);
        return;
      }

      const targetPath = target.split("?", 1)[0] || target;
      if (method === "GET" && (targetPath === "/__tako_seat_health" || targetPath === "/__seat_bridge_health")) {
        const body = JSON.stringify(opts.getHealthSnapshot?.() ?? { ok: true, service: "tako-cli-seat-bridge" });
        clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        return;
      }

      clientSocket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\ntako-cli seat bridge");
    };

    clientSocket.on("data", onFirstHead);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    proxyServer.once("error", rejectListen);
    proxyServer.listen(opts.bindPort ?? 0, "127.0.0.1", () => {
      proxyServer.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = proxyServer.address() as AddressInfo;
  const proxyUrl = `http://127.0.0.1:${addr.port}`;

  return {
    proxyUrl,
    port: addr.port,
    caCertPath: opts.ca.certPath,
    updateLeaseToken(nextToken: string | undefined) {
      activeLeaseToken = nextToken;
      activeLeaseTokenHash = hashLeaseToken(nextToken);
    },
    getOpenSocketsCount: () => openSockets.size,
    async close() {
      for (const s of openSockets) { try { s.destroy(); } catch {} }
      const endpoints = await Promise.all([...mitmEndpoints.values()].map((p) => p.catch(() => null)));
      const closeServer = (srv: { close(cb: () => void): unknown; closeAllConnections?: () => void }) =>
        new Promise<void>((done) => {
          try { srv.closeAllConnections?.(); } catch {}
          try { srv.close(() => done()); } catch { done(); }
        });
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([
          closeServer(proxyServer),
          ...endpoints.filter((ep): ep is InternalTlsEndpoint => ep !== null).map((ep) => closeServer(ep.server)),
        ]),
        new Promise<void>((done) => { timer = setTimeout(done, 2_000); timer.unref?.(); }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
    },
  };
}
