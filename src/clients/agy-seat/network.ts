import http from "node:http";
import https from "node:https";
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalizeSeatPath, homeSharedBridgeRecordPath } from "./ownership";

export const DEFAULT_SEAT_GATEWAY_HOST = "seat.shiroha.tech";
export const DEFAULT_TAKO_CONTROL_HOST = "tako.shiroha.tech";
export const DEFAULT_NO_PROXY_ENTRIES = ["localhost", "127.0.0.1", "::1"] as const;

const PROXY_ENV_KEYS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;
const SEAT_ACTIVE_ENV_KEYS = ["TAKO_SEAT_ACTIVE", "TAKO_AGY_SEAT_ACTIVE"] as const;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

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
    const host = stripIpv6Brackets(parsed.hostname.trim().toLowerCase());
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
    const host = stripIpv6Brackets(parsed.hostname.trim().toLowerCase());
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
  const norm = stripIpv6Brackets(String(host ?? "").trim().toLowerCase());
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
    if (rawList) for (const part of rawList.split(",")) pushEntry(part);
  }
  for (const entry of DEFAULT_NO_PROXY_ENTRIES) pushEntry(entry);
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
  const host = stripIpv6Brackets(targetHost.trim().toLowerCase());
  if (!host) return false;
  const rawCombined = [env.NO_PROXY, env.no_proxy].filter(Boolean).join(",");
  if (!rawCombined.trim()) return false;

  for (const rawEntry of rawCombined.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    let withoutPort = entry;
    if (entry.startsWith("[")) {
      withoutPort = entry.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1");
    } else if (/^[^:]+:\d+$/.test(entry)) {
      withoutPort = entry.replace(/:\d+$/, "");
    }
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
        hostname: stripIpv6Brackets(parsed.hostname),
        port: parsed.port ? Number(parsed.port) : 80,
        method: "GET",
        path: "/__tako_seat_health",
        headers: { Connection: "close" },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("error", () => {
          req.destroy();
          resolveProbe(false);
        });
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
    raw.forEach((v, k) => { out[k] = v; });
  } else if (Array.isArray(raw)) {
    for (const [k, v] of raw) out[k] = v;
  } else {
    for (const [k, v] of Object.entries(raw)) if (v !== undefined) out[k] = String(v);
  }
  return out;
}

function decodeResponseBody(
  buf: Buffer,
  encodingHeader: string | string[] | undefined,
): { body: Buffer; decoded: boolean } {
  if (buf.length === 0 || !encodingHeader) return { body: buf, decoded: false };
  const raw = Array.isArray(encodingHeader) ? encodingHeader.join(",") : encodingHeader;
  const encodings = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== "identity");
  if (encodings.length === 0) return { body: buf, decoded: false };
  if (!encodings.every((e) => e === "gzip" || e === "x-gzip" || e === "deflate" || e === "br")) {
    return { body: buf, decoded: false };
  }
  let current = buf;
  for (const enc of encodings.reverse()) {
    if (enc === "gzip" || enc === "x-gzip") {
      current = gunzipSync(current);
    } else if (enc === "deflate") {
      try {
        current = inflateSync(current);
      } catch {
        current = inflateRawSync(current);
      }
    } else if (enc === "br") {
      current = brotliDecompressSync(current);
    }
  }
  return { body: current, decoded: true };
}

/**
 * Single-hop direct HTTP/HTTPS transport built on node:http/node:https so requests ignore
 * process-level HTTP_PROXY / HTTPS_PROXY env vars (preventing self-proxy loops through local
 * tako-cli seat bridges). Designed for single-hop control-plane calls: redirects are not followed
 * automatically (pass `redirect: "manual"` to inspect 3xx responses, or `redirect: "error"` to
 * reject 301/302/303/307/308 with a TypeError).
 */
export async function directNodeFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(urlStr);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`directNodeFetch only supports http/https URLs, got: ${parsed.protocol}`);
  }
  const isHttps = parsed.protocol === "https:";
  const reqFn = isHttps ? https.request : http.request;
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
  const headers = normalizeRequestHeaders(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

  if (signal?.aborted) {
    throw createAbortError(signal.reason);
  }

  let bodyBuf: Buffer | null = null;
  if (init?.body !== undefined && init?.body !== null) {
    bodyBuf =
      typeof init.body === "string"
        ? Buffer.from(init.body, "utf8")
        : Buffer.isBuffer(init.body)
          ? init.body
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : init.body instanceof ArrayBuffer
              ? Buffer.from(init.body)
              : Buffer.from(String(init.body), "utf8");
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
        hostname: stripIpv6Brackets(parsed.hostname),
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (redirectMode === "error" && REDIRECT_STATUS_CODES.has(status)) {
          res.resume();
          req.destroy();
          finishReject(new TypeError(`Unexpected redirect response (HTTP ${status}) when redirect="error"`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("error", (err) => {
          req.destroy();
          finishReject(err);
        });
        res.on("end", () => {
          try {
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
            let payload: Buffer | null = null;
            if (!nullBodyStatus) {
              const rawBody = Buffer.concat(chunks);
              const { body, decoded } = decodeResponseBody(rawBody, res.headers["content-encoding"]);
              payload = body;
              if (decoded) {
                respHeaders.delete("content-encoding");
                respHeaders.delete("content-length");
              }
            }
            finishResolve(
              new Response(payload ? new Uint8Array(payload) : null, {
                status,
                statusText: res.statusMessage || "",
                headers: respHeaders,
              }),
            );
          } catch (err) {
            finishReject(err);
          }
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
  const callDirect = async (input: string | URL | Request, init?: RequestInit) => {
    try {
      return await directFn(input, init);
    } catch (directErr) {
      throw wrapDirectSeatBypassError(directErr, detection.proxyUrl);
    }
  };

  if (detection.detected) {
    return callDirect as typeof fetch;
  }

  if (detection.isLoopbackProxy && detection.proxyUrl) {
    const probeFn = opts?.probeBridgeFn ?? probeIsLocalSeatBridge;
    const baseFetch = opts?.baseFetchFn ?? fetchFn ?? fetch;
    return (async (input: string | URL | Request, init?: RequestInit) => {
      let resp: Response;
      try {
        resp = await baseFetch(input, init);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") throw err;
        if (await probeFn(detection.proxyUrl!).catch(() => false)) {
          return await callDirect(input, init);
        }
        throw err;
      }
      if (resp.status === 404) {
        const clonedText = await resp.clone().text().catch(() => "");
        if (clonedText.includes("tako-cli seat bridge")) {
          return await callDirect(input, init);
        }
      }
      return resp;
    }) as typeof fetch;
  }

  return fetchFn ?? fetch;
}

/**
 * Checks whether `baseEnv` was inherited from an active cloud-seat bridge environment,
 * without short-circuiting on NO_PROXY.
 */
export function hasInheritedSeatBridgeEnv(
  baseEnv: Record<string, string | undefined>,
  opts?: { knownBridgeProxyUrls?: string[] },
): boolean {
  if (baseEnv.TAKO_SEAT_ACTIVE === "1" || baseEnv.TAKO_AGY_SEAT_ACTIVE === "1") return true;
  const loopbackProxies = PROXY_ENV_KEYS.map((k) => baseEnv[k]?.trim()).filter(
    (v): v is string => Boolean(v && isLoopbackProxyUrl(v)),
  );
  if (loopbackProxies.length === 0) return false;
  const known = opts?.knownBridgeProxyUrls ?? readKnownSharedBridgeProxyUrls(baseEnv);
  if (known.length === 0) return false;
  const knownOrigins = new Set(known.map((item) => normalizeProxyOrigin(item)).filter(Boolean));
  return loopbackProxies.some((val) => {
    const norm = normalizeProxyOrigin(val);
    return Boolean(norm && knownOrigins.has(norm));
  });
}

/**
 * Cleans inherited local seat-bridge proxy variables when spawning a fresh seat daemon
 * from inside an active cloud-seat terminal, while preserving external user proxies
 * (e.g. Clash or corporate proxies) without forcing gateway hosts into NO_PROXY.
 */
export function buildSeatDaemonSpawnEnv(
  baseEnv: Record<string, string | undefined>,
  gatewayUrl: string,
  opts?: { knownBridgeProxyUrls?: string[] },
): Record<string, string | undefined> {
  const nextEnv: Record<string, string | undefined> = { ...baseEnv };
  const inheritedBridge = hasInheritedSeatBridgeEnv(baseEnv, opts);
  if (inheritedBridge) {
    for (const k of [...PROXY_ENV_KEYS, ...SEAT_ACTIVE_ENV_KEYS]) delete nextEnv[k];
  }
  const hasExternalProxy = !inheritedBridge && PROXY_ENV_KEYS.some((k) => Boolean(baseEnv[k]?.trim()));
  if (!hasExternalProxy) {
    const noProxy = buildSeatNoProxyValue(nextEnv, gatewayUrl);
    nextEnv.NO_PROXY = noProxy;
    nextEnv.no_proxy = noProxy;
  }
  return nextEnv;
}
