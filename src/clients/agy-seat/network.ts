import http from "node:http";
import https from "node:https";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalizeSeatPath, homeSharedBridgeRecordPath } from "./ownership";

export const DEFAULT_SEAT_GATEWAY_HOST = "seat.shiroha.tech";
export const DEFAULT_TAKO_CONTROL_HOST = "tako.shiroha.tech";
export const DEFAULT_NO_PROXY_ENTRIES = ["localhost", "127.0.0.1", "::1"] as const;

export interface LocalSeatBridgeProxyDetection {
  detected: boolean;
  proxyUrl?: string;
  isLoopbackProxy: boolean;
  reason?: "seat_active_env" | "shared_bridge_record" | "loopback_proxy";
}

export interface SeatControlFetchOptions {
  env?: Record<string, string | undefined>;
  knownBridgeProxyUrls?: string[];
  baseFetchFn?: typeof fetch;
  directFetchFn?: typeof fetch;
  probeBridgeFn?: (proxyUrl: string) => Promise<boolean>;
}

export function extractHostname(raw?: string | null): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(candidate);
    const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return host || null;
  } catch {
    return null;
  }
}

function normalizeProxyOrigin(raw?: string | null): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
      ? trimmed
      : `http://${trimmed}`;
    const parsed = new URL(candidate);
    const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return null;
    const defaultPort = parsed.protocol === "https:" ? "443" : "80";
    const port = parsed.port || defaultPort;
    const fmtHost = host.includes(":") ? `[${host}]` : host;
    return `${parsed.protocol}//${fmtHost}:${port}`;
  } catch {
    return null;
  }
}

export function isLoopbackHostname(host?: string | null): boolean {
  const norm = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}

export function isLoopbackProxyUrl(rawProxy?: string | null): boolean {
  const host = extractHostname(rawProxy);
  return isLoopbackHostname(host);
}

export function buildSeatNoProxyValue(
  baseEnv: Record<string, string | undefined>,
  gatewayUrl?: string,
  extraHosts: string[] = [],
): string {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushEntry = (raw?: string | null) => {
    const val = String(raw ?? "").trim();
    if (!val) return;
    const key = val.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(val);
  };

  for (const rawList of [baseEnv.NO_PROXY, baseEnv.no_proxy]) {
    if (!rawList) continue;
    for (const part of rawList.split(",")) {
      pushEntry(part);
    }
  }

  for (const entry of DEFAULT_NO_PROXY_ENTRIES) {
    pushEntry(entry);
  }

  pushEntry(extractHostname(gatewayUrl) ?? DEFAULT_SEAT_GATEWAY_HOST);
  pushEntry(DEFAULT_TAKO_CONTROL_HOST);

  for (const envUrl of [baseEnv.TAKO_SERVER, baseEnv.PROXY_BASE_URL]) {
    const host = extractHostname(envUrl);
    if (host) pushEntry(host);
  }

  for (const item of extraHosts) {
    const host = extractHostname(item) ?? item.trim().toLowerCase();
    if (host) pushEntry(host);
  }

  return out.join(",");
}

export function isHostBypassedByNoProxy(
  targetHost: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const host = targetHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  const rawCombined = [env.NO_PROXY, env.no_proxy].filter(Boolean).join(",");
  if (!rawCombined.trim()) return false;

  for (const rawEntry of rawCombined.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const withoutPort = entry.startsWith("[")
      ? entry.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
      : entry.replace(/:\d+$/, "");
    if (!withoutPort) continue;
    if (withoutPort.startsWith(".")) {
      const suffix = withoutPort.slice(1);
      if (host === suffix || host.endsWith(`.${suffix}`)) return true;
    } else if (host === withoutPort || host.endsWith(`.${withoutPort}`)) {
      return true;
    }
  }
  return false;
}

function readKnownSharedBridgeProxyUrls(
  env: Record<string, string | undefined>,
): string[] {
  const urls: string[] = [];
  try {
    const homeDir = canonicalizeSeatPath(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
    const takoDir = canonicalizeSeatPath(env.TAKO_HOME?.trim() || join(homeDir, ".tako"), homeDir);
    const stateDir = join(takoDir, "agy-seat");
    const paths = [homeSharedBridgeRecordPath(homeDir), join(stateDir, "shared-bridge.json")];
    for (const p of paths) {
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as { proxy_url?: unknown };
        if (typeof parsed?.proxy_url === "string" && parsed.proxy_url.trim()) {
          urls.push(parsed.proxy_url.trim());
        }
      } catch {
        // ignore corrupt shared-bridge record
      }
    }
  } catch {
    // ignore filesystem errors
  }
  return urls;
}

function getEffectiveProxyForUrl(
  targetUrl: string,
  env: Record<string, string | undefined>,
): string | undefined {
  let protocol = "https:";
  try {
    protocol = new URL(targetUrl).protocol;
  } catch {
    // default https
  }
  const keys =
    protocol === "http:"
      ? ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
      : ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
  for (const k of keys) {
    const val = env[k]?.trim();
    if (val) return val;
  }
  return undefined;
}

export function detectLocalSeatBridgeProxy(
  targetUrl: string,
  env: Record<string, string | undefined> = process.env,
  opts?: { knownBridgeProxyUrls?: string[] },
): LocalSeatBridgeProxyDetection {
  const targetHost = extractHostname(targetUrl);
  if (!targetHost || isLoopbackHostname(targetHost)) {
    return { detected: false, isLoopbackProxy: false };
  }
  if (isHostBypassedByNoProxy(targetHost, env)) {
    return { detected: false, isLoopbackProxy: false };
  }

  const proxyUrl = getEffectiveProxyForUrl(targetUrl, env);
  if (!proxyUrl) {
    return { detected: false, isLoopbackProxy: false };
  }
  if (!isLoopbackProxyUrl(proxyUrl)) {
    return { detected: false, proxyUrl, isLoopbackProxy: false };
  }

  if (env.TAKO_SEAT_ACTIVE === "1" || env.TAKO_AGY_SEAT_ACTIVE === "1") {
    return { detected: true, proxyUrl, isLoopbackProxy: true, reason: "seat_active_env" };
  }

  const normProxy = normalizeProxyOrigin(proxyUrl);
  const known = opts?.knownBridgeProxyUrls ?? readKnownSharedBridgeProxyUrls(env);
  if (normProxy && known.some((item) => normalizeProxyOrigin(item) === normProxy)) {
    return { detected: true, proxyUrl, isLoopbackProxy: true, reason: "shared_bridge_record" };
  }

  return { detected: false, proxyUrl, isLoopbackProxy: true, reason: "loopback_proxy" };
}

export async function probeIsLocalSeatBridge(
  proxyUrl: string,
  timeoutMs = 400,
): Promise<boolean> {
  if (!isLoopbackProxyUrl(proxyUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(proxyUrl) ? proxyUrl : `http://${proxyUrl}`);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;

  return await new Promise<boolean>((resolveProbe) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 80,
        method: "GET",
        path: "/__tako_seat_health",
        headers: { Connection: "close" },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          try {
            const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              ok?: boolean;
              service?: string;
            };
            resolveProbe(Boolean(parsedBody?.ok && parsedBody?.service === "tako-cli-seat-bridge"));
          } catch {
            resolveProbe(false);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolveProbe(false);
    });
    req.on("error", () => resolveProbe(false));
    req.end();
  });
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

function normalizeRequestHeaders(raw?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  if (raw instanceof Headers) {
    raw.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(raw)) {
    for (const [k, v] of raw) {
      out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = String(v);
  }
  return out;
}

/**
 * Direct HTTP/HTTPS transport built on node:http/node:https so requests completely ignore
 * process-level HTTP_PROXY / HTTPS_PROXY env vars (preventing self-proxy loops through local
 * tako-cli seat bridges).
 */
export async function directNodeFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === "https:";
  const reqFn = isHttps ? https.request : http.request;
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headers = normalizeRequestHeaders(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  let bodyBuf: Buffer | null = null;
  if (init?.body !== undefined && init?.body !== null) {
    if (typeof init.body === "string") {
      bodyBuf = Buffer.from(init.body, "utf8");
    } else if (Buffer.isBuffer(init.body)) {
      bodyBuf = init.body;
    } else if (init.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body);
    } else if (init.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(init.body);
    } else {
      bodyBuf = Buffer.from(String(init.body), "utf8");
    }
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["Content-Length"] = String(bodyBuf.length);
    }
  }

  return await new Promise<Response>((resolveResp, rejectResp) => {
    let settled = false;
    const finishResolve = (resp: Response) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolveResp(resp);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      rejectResp(err);
    };

    const req = reqFn(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("error", finishReject);
        res.on("end", () => {
          const status = res.statusCode ?? 502;
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue;
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else {
              respHeaders.set(k, v);
            }
          }
          const nullBodyStatus = status === 204 || status === 205 || status === 304;
          const payload = nullBodyStatus ? null : Buffer.concat(chunks);
          finishResolve(
            new Response(payload, {
              status,
              statusText: res.statusMessage || "",
              headers: respHeaders,
            }),
          );
        });
      },
    );

    const onAbort = () => {
      const err = createAbortError(signal?.reason);
      req.destroy(err);
      finishReject(err);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", (err) => {
      if (signal?.aborted) {
        finishReject(createAbortError(signal.reason));
      } else {
        finishReject(err);
      }
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function wrapDirectSeatBypassError(err: unknown, proxyUrl?: string): Error {
  if (err instanceof Error && err.name === "AbortError") return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `检测到当前终端的代理环境变量（${proxyUrl ?? "127.0.0.1"}）指向本机云端坐席桥接，已自动绕过桥接直连网关但仍连接失败（${detail}）。如需通过外部代理访问，请退出当前坐席终端或将网关域名加入 NO_PROXY 后重试。`,
  );
}

/**
 * Resolves a fetch function for Tako seat control-plane requests (`/api/v1/carpool/*`, `/api/v1/leases/*`).
 * - Respects explicit custom fetch functions (e.g. unit-test mocks).
 * - Automatically bypasses local 127.0.0.1 tako-cli seat bridge proxies to eliminate self-proxy loops.
 * - Preserves normal non-bridge local proxies (e.g. Clash/Mihomo on 127.0.0.1:7890).
 */
export function resolveSeatControlFetch(
  gatewayUrl: string,
  fetchFn?: typeof fetch,
  opts?: SeatControlFetchOptions,
): typeof fetch {
  if (fetchFn && fetchFn !== fetch) {
    return fetchFn;
  }
  const env = opts?.env ?? process.env;
  const detection = detectLocalSeatBridgeProxy(gatewayUrl, env, {
    knownBridgeProxyUrls: opts?.knownBridgeProxyUrls,
  });
  const directFn = opts?.directFetchFn ?? (directNodeFetch as unknown as typeof fetch);

  if (detection.detected) {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      try {
        return await directFn(input, init);
      } catch (err) {
        throw wrapDirectSeatBypassError(err, detection.proxyUrl);
      }
    }) as typeof fetch;
  }

  if (detection.isLoopbackProxy && detection.proxyUrl) {
    const probeFn = opts?.probeBridgeFn ?? probeIsLocalSeatBridge;
    const baseFetch = opts?.baseFetchFn ?? fetchFn ?? fetch;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      try {
        const resp = await baseFetch(input, init);
        if (resp.status === 404) {
          const clonedText = await resp.clone().text().catch(() => "");
          if (clonedText.includes("tako-cli seat bridge")) {
            return await directFn(input, init);
          }
        }
        return resp;
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") throw err;
        const isBridge = await probeFn(detection.proxyUrl!).catch(() => false);
        if (isBridge) {
          try {
            return await directFn(input, init);
          } catch (directErr) {
            throw wrapDirectSeatBypassError(directErr, detection.proxyUrl);
          }
        }
        throw err;
      }
    }) as typeof fetch;
  }

  return fetchFn ?? fetch;
}

/**
 * Cleans inherited local seat-bridge proxy variables when spawning a fresh seat daemon
 * from inside an active cloud-seat terminal, and ensures NO_PROXY covers gateway/tako hosts.
 */
export function buildSeatDaemonSpawnEnv(
  baseEnv: Record<string, string | undefined>,
  gatewayUrl: string,
): Record<string, string | undefined> {
  const nextEnv: Record<string, string | undefined> = { ...baseEnv };
  const detection = detectLocalSeatBridgeProxy(gatewayUrl, baseEnv);
  if (detection.detected) {
    for (const k of [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "ALL_PROXY",
      "all_proxy",
      "TAKO_SEAT_ACTIVE",
      "TAKO_AGY_SEAT_ACTIVE",
    ]) {
      delete nextEnv[k];
    }
  }
  const noProxy = buildSeatNoProxyValue(nextEnv, gatewayUrl);
  nextEnv.NO_PROXY = noProxy;
  nextEnv.no_proxy = noProxy;
  return nextEnv;
}
