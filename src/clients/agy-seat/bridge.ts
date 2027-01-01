import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { forwardInterceptedRequest } from "./bridge-forward";
import {
  BLOCKED_PRIVACY_HOSTS,
  INTERCEPTED_GOOGLE_HOSTS,
  STUB_EMPTY_HOSTS,
  SWALLOW_TELEMETRY_HOSTS,
  isBlockedAutoUpdateHost,
  splitHostPort,
} from "./bridge-hosts";
import { SeatLocalCA } from "./ca";
import {
  BRIDGE_HEALTH_COMPAT_PATH,
  BRIDGE_HEALTH_PATH,
  BRIDGE_SERVICE_ID,
  SEAT_ACTIVE_ENV_NAMES_LOWER,
  SEAT_ACTIVE_ENV_VAR,
} from "./constants";
import { sha256Hex } from "./fs-util";
import { buildSeatNoProxyValue, deleteEnvKeysCaseInsensitive } from "./network";
import {
  BRIDGE_CLOSE_TIMEOUT_MS,
  BRIDGE_MITM_HEADERS_TIMEOUT_MS,
  BRIDGE_MITM_KEEP_ALIVE_TIMEOUT_MS,
  BRIDGE_TUNNEL_HALF_CLOSE_GRACE_MS,
  BRIDGE_TUNNEL_IDLE_TIMEOUT_MS,
} from "./timeouts";

export {
  BLOCKED_PRIVACY_HOSTS,
  INTERCEPTED_GOOGLE_HOSTS,
  STUB_EMPTY_HOSTS,
  SWALLOW_TELEMETRY_HOSTS,
  isBlockedAutoUpdateHost,
};

export const SEAT_UNSET_ENV_KEYS = [
  "AGY_LLM_GATEWAY_URL",
  "AGY_LLM_GATEWAY_API_KEY",
  "AGY_LLM_GATEWAY_MODELS",
  "AGY_LLM_GATEWAY_EXTRA_MODELS",
  "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  "AGY_LLM_GATEWAY_PROXY_URL",
  "WIRE_PROTOCOL",
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AICODE_ENDPOINT_URL",
  "AGY_ADC_AUTH",
  "ANTIGRAVITY_SERVER_URL",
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
    [SEAT_ACTIVE_ENV_VAR]: "1",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
  };
  const stripLower = new Set<string>([
    ...SEAT_UNSET_ENV_KEYS.map((k) => k.toLowerCase()),
    ...Object.keys(setEnv).map((k) => k.toLowerCase()),
    ...SEAT_ACTIVE_ENV_NAMES_LOWER,
  ]);
  deleteEnvKeysCaseInsensitive(env, stripLower);
  Object.assign(env, setEnv);
  return { env, setEnv, unsetEnv: [...SEAT_UNSET_ENV_KEYS] };
}

interface InternalTlsEndpoint {
  port: number;
  server: https.Server;
}

function hashLeaseToken(token: string | undefined): string | undefined {
  return token ? sha256Hex(token) : undefined;
}

export async function startSeatLocalBridge(opts: {
  gatewayUrl: string;
  leaseToken?: string;
  ca: SeatLocalCA;
  bindHost?: string;
  bindPort?: number;
  getHealthSnapshot?: () => Record<string, unknown>;
  beforeForward?: () => Promise<boolean | void> | boolean | void;
  onLeaseInvalidRetry?: (failedTokenHash?: string) => Promise<boolean>;
  onStatus?: (ev: BridgeStatusEvent) => void;
  onProxySuccess?: (leaseTokenHash?: string) => void;
}): Promise<SeatLocalBridge> {
  const bindHost = opts.bindHost?.trim() || "127.0.0.1";
  const gatewayBase = new URL(opts.gatewayUrl);
  let activeLeaseToken = opts.leaseToken;
  let activeLeaseTokenHash = hashLeaseToken(activeLeaseToken);

  const forwardCtx = {
    gatewayBase,
    gatewayIsHttps: gatewayBase.protocol === "https:",
    gatewayBasePath: gatewayBase.pathname.replace(/\/+$/, ""),
    getLeaseState: () => ({ leaseToken: activeLeaseToken, leaseTokenHash: activeLeaseTokenHash }),
    beforeForward: opts.beforeForward,
    onLeaseInvalidRetry: opts.onLeaseInvalidRetry,
    onStatus: opts.onStatus,
    onProxySuccess: opts.onProxySuccess,
  };

  // Lazy per-host local HTTPS endpoints preserve full HTTP/1.1 keep-alive & zero-buffered SSE streaming.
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
          const isProto =
            host === "play.googleapis.com" ||
            String(req.headers["content-type"] || "").toLowerCase().includes("protobuf");
          res.writeHead(
            200,
            isProto
              ? { "Content-Type": "application/x-protobuf", "Content-Length": "0" }
              : { "Content-Type": "application/json", "Content-Length": "2" },
          );
          res.end(isProto ? undefined : "{}");
          return;
        }
        if (BLOCKED_PRIVACY_HOSTS.has(host)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 403, message: "TAKO_SEAT_CLOUD_ISOLATED", status: "PERMISSION_DENIED" } }));
          return;
        }
        if (isBlockedAutoUpdateHost(host)) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 403, message: "TAKO_SEAT_AUTO_UPDATE_DISABLED", status: "PERMISSION_DENIED" } }));
          return;
        }
        forwardInterceptedRequest(forwardCtx, host, req, res);
      });
      srv.keepAliveTimeout = BRIDGE_MITM_KEEP_ALIVE_TIMEOUT_MS;
      srv.headersTimeout = BRIDGE_MITM_HEADERS_TIMEOUT_MS;
      srv.requestTimeout = 0;
      await new Promise<void>((resListen, rejListen) => {
        srv.once("error", rejListen);
        srv.listen(0, "127.0.0.1", () => {
          srv.off("error", rejListen);
          resListen();
        });
      });
      return { port: (srv.address() as AddressInfo).port, server: srv };
    })();
    promise.catch(() => {
      if (mitmEndpoints.get(host) === promise) mitmEndpoints.delete(host);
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
            grace = setTimeout(teardown, BRIDGE_TUNNEL_HALF_CLOSE_GRACE_MS);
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
            peer.setTimeout(BRIDGE_TUNNEL_IDLE_TIMEOUT_MS, teardown);
            clientSocket.setTimeout(BRIDGE_TUNNEL_IDLE_TIMEOUT_MS, teardown);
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

        openTunnel(host, port);
        return;
      }

      const targetPath = target.split("?", 1)[0] || target;
      if (method === "GET" && (targetPath === BRIDGE_HEALTH_PATH || targetPath === BRIDGE_HEALTH_COMPAT_PATH)) {
        const body = JSON.stringify(opts.getHealthSnapshot?.() ?? { ok: true, service: BRIDGE_SERVICE_ID });
        clientSocket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        return;
      }

      clientSocket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\ntako-cli seat bridge");
    };

    clientSocket.on("data", onFirstHead);
  });

  const listenOnPort = (port: number) =>
    new Promise<void>((resolveListen, rejectListen) => {
      const onErr = (err: NodeJS.ErrnoException) => {
        proxyServer.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        proxyServer.off("error", onErr);
        resolveListen();
      };
      proxyServer.once("error", onErr);
      proxyServer.once("listening", onListening);
      proxyServer.listen(port, bindHost);
    });

  const preferredPort = opts.bindPort && opts.bindPort > 0 ? opts.bindPort : 0;
  try {
    await listenOnPort(preferredPort);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (preferredPort > 0 && (code === "EADDRINUSE" || code === "EACCES")) {
      await listenOnPort(0);
    } else {
      throw err;
    }
  }

  const addr = proxyServer.address() as AddressInfo;
  const proxyUrl = `http://${bindHost}:${addr.port}`;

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
        new Promise<void>((done) => { timer = setTimeout(done, BRIDGE_CLOSE_TIMEOUT_MS); timer.unref?.(); }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
    },
  };
}
