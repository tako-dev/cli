import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { SeatLocalCA } from "./ca";

export const INTERCEPTED_GOOGLE_HOSTS = new Set<string>([
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
  "agentaicode.googleapis.com",
  "businessaicode.googleapis.com",
  "www.googleapis.com",
  "oauth2.googleapis.com",
]);

export const STUB_EMPTY_HOSTS = new Set<string>([
  "lh3.googleusercontent.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
]);

export const SWALLOW_TELEMETRY_HOSTS = new Set<string>([
  "play.googleapis.com",
  "feedback-pa.googleapis.com",
  "safebrowsing.googleapis.com",
]);

export const BLOCKED_PRIVACY_HOSTS = new Set<string>([
  "drive.googleapis.com",
  "gmail.googleapis.com",
  "calendar.googleapis.com",
  "docs.googleapis.com",
  "people.googleapis.com",
  "agentregistry.googleapis.com",
]);

export function isBlockedAutoUpdateHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return (
    lower === "antigravity-hub-auto-updater-974169037036.us-central1.run.app" ||
    (lower.includes("auto-updater") && lower.endsWith(".run.app"))
  );
}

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
  "ALL_PROXY",
  "all_proxy",
] as const;

export interface BridgeStatusEvent {
  host: string;
  path: string;
  statusCode: number;
}

export interface SeatLocalBridge {
  readonly proxyUrl: string;
  readonly port: number;
  readonly caCertPath: string;
  close(): Promise<void>;
}

export function buildSeatChildEnv(
  baseEnv: Record<string, string | undefined>,
  proxyUrl: string,
  caCertPath: string,
  caBundlePath: string = caCertPath,
): { env: Record<string, string>; setEnv: Record<string, string>; unsetEnv: string[] } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v !== undefined) env[k] = v;
  }
  for (const k of SEAT_UNSET_ENV_KEYS) {
    delete env[k];
  }
  const setEnv: Record<string, string> = {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    HTTP_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
    NODE_EXTRA_CA_CERTS: caCertPath,
    SSL_CERT_FILE: caBundlePath,
    REQUESTS_CA_BUNDLE: caBundlePath,
    CURL_CA_BUNDLE: caBundlePath,
    TAKO_SEAT_ACTIVE: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  };
  Object.assign(env, setEnv);
  return { env, setEnv, unsetEnv: [...SEAT_UNSET_ENV_KEYS] };
}

function splitHostPort(authority: string): { host: string; port: number } {
  const trimmed = authority.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0 && !trimmed.endsWith("]")) {
    const port = Number(trimmed.slice(idx + 1));
    if (Number.isFinite(port) && port > 0) {
      return { host: trimmed.slice(0, idx).toLowerCase(), port };
    }
  }
  return { host: trimmed.toLowerCase(), port: 443 };
}

function copyFilteredHeaders(src: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(src)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host") continue;
    out[k] = v;
  }
  return out;
}

interface InternalTlsEndpoint {
  port: number;
  server: https.Server;
}

function rewriteAccessTokenQuery(pathAndQuery: string, leaseToken?: string): string {
  if (!leaseToken) return pathAndQuery;
  const qIdx = pathAndQuery.indexOf("?");
  if (qIdx === -1) return pathAndQuery;
  const pathPart = pathAndQuery.slice(0, qIdx);
  const queryPart = pathAndQuery.slice(qIdx + 1);
  let changed = false;
  const rewritten = queryPart
    .split("&")
    .map((part) => {
      const eq = part.indexOf("=");
      if (eq > 0 && part.slice(0, eq) === "access_token") {
        changed = true;
        return `access_token=${leaseToken}`;
      }
      return part;
    })
    .join("&");
  return changed ? `${pathPart}?${rewritten}` : pathAndQuery;
}

export async function startSeatLocalBridge(opts: {
  gatewayUrl: string;
  leaseToken?: string;
  ca: SeatLocalCA;
  onStatus?: (ev: BridgeStatusEvent) => void;
}): Promise<SeatLocalBridge> {
  const gatewayBase = new URL(opts.gatewayUrl);
  const gatewayIsHttps = gatewayBase.protocol === "https:";
  const gatewayBasePath = gatewayBase.pathname.replace(/\/+$/, "");

  const forwardToGateway = (targetHost: string, req: http.IncomingMessage, res: http.ServerResponse) => {
    const rawPath = req.url || "/";
    const normalizedPath = rewriteAccessTokenQuery(rawPath.startsWith("/") ? rawPath : `/${rawPath}`, opts.leaseToken);
    const proxyPath = `${gatewayBasePath}/proxy/${targetHost}${normalizedPath}`;
    const headers = copyFilteredHeaders(req.headers);
    const isOAuthRefresh = targetHost === "oauth2.googleapis.com";
    headers.host = gatewayBase.host;
    if (opts.leaseToken) {
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === "authorization") {
          delete headers[key];
        } else if (isOAuthRefresh && (lower === "content-length" || lower === "content-type")) {
          delete headers[key];
        }
      }
      headers.authorization = `Bearer ${opts.leaseToken}`;
    }

    const oauthBody =
      isOAuthRefresh && opts.leaseToken
        ? Buffer.from(`grant_type=refresh_token&refresh_token=${opts.leaseToken}`, "utf8")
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
        method: req.method || "GET",
        path: proxyPath,
        headers,
      },
      (upRes) => {
        const statusCode = upRes.statusCode || 502;
        if (opts.onStatus && (statusCode === 401 || statusCode === 403)) {
          opts.onStatus({ host: targetHost, path: normalizedPath, statusCode });
        }
        const outHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower)) continue;
          outHeaders[k] = v;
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

    req.on("aborted", () => upReq.destroy());
    res.on("close", () => {
      if (!res.writableEnded) upReq.destroy();
    });

    if (oauthBody) {
      req.resume();
      upReq.end(oauthBody);
    } else {
      req.pipe(upReq);
    }
  };

  // Lazy per-host local HTTPS endpoints (max 6 hosts). Piping CONNECT sockets into real
  // https.createServer instances avoids Bun's http.Server CONNECT/TLSSocket limitations and
  // preserves full HTTP/1.1 keep-alive & zero-buffered SSE streaming.
  const mitmEndpoints = new Map<string, Promise<InternalTlsEndpoint>>();
  const getMitmEndpoint = (host: string): Promise<InternalTlsEndpoint> => {
    const existing = mitmEndpoints.get(host);
    if (existing) return existing;
    const promise = (async () => {
      const leaf = opts.ca.issueLeaf(host);
      const srv = https.createServer(
        { cert: leaf.certPem, key: leaf.keyPem },
        (req, res) => {
          if (STUB_EMPTY_HOSTS.has(host)) {
            res.writeHead(204);
            res.end();
            return;
          }
          if (SWALLOW_TELEMETRY_HOSTS.has(host)) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end("{}");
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
        },
      );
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

        if (
          INTERCEPTED_GOOGLE_HOSTS.has(host) ||
          STUB_EMPTY_HOSTS.has(host) ||
          SWALLOW_TELEMETRY_HOSTS.has(host) ||
          BLOCKED_PRIVACY_HOSTS.has(host) ||
          isBlockedAutoUpdateHost(host)
        ) {
          getMitmEndpoint(host)
            .then((ep) => {
              const inner = net.connect(ep.port, "127.0.0.1", () => {
                clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
                if (leftover.length > 0) inner.write(leftover);
                inner.pipe(clientSocket);
                clientSocket.pipe(inner);
              });
              openSockets.add(inner);
              inner.on("close", () => openSockets.delete(inner));
              inner.on("error", () => clientSocket.destroy());
              clientSocket.on("close", () => inner.destroy());
            })
            .catch(() => {
              try {
                clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
              } catch {
                // ignore
              }
              clientSocket.destroy();
            });
          return;
        }

        // Transparent raw TCP tunnel for all non-Google domains (zero inspection).
        const upstream = net.connect(port, host, () => {
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (leftover.length > 0) upstream.write(leftover);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        openSockets.add(upstream);
        upstream.on("close", () => openSockets.delete(upstream));
        upstream.on("error", () => {
          try {
            clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          } catch {
            // ignore
          }
          clientSocket.destroy();
        });
        clientSocket.on("close", () => upstream.destroy());
        return;
      }

      if (method === "GET" && target === "/__tako_seat_health") {
        const body = JSON.stringify({ ok: true, service: "tako-cli-seat-bridge" });
        clientSocket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        return;
      }

      clientSocket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\ntako-cli seat bridge");
    };

    clientSocket.on("data", onFirstHead);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    proxyServer.once("error", rejectListen);
    proxyServer.listen(0, "127.0.0.1", () => {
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
    async close() {
      for (const s of openSockets) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
      const endpoints = await Promise.all(
        [...mitmEndpoints.values()].map((p) => p.catch(() => null)),
      );
      await Promise.all([
        new Promise<void>((done) => proxyServer.close(() => done())),
        ...endpoints
          .filter((ep): ep is InternalTlsEndpoint => ep !== null)
          .map((ep) => new Promise<void>((done) => ep.server.close(() => done()))),
      ]);
    },
  };
}
