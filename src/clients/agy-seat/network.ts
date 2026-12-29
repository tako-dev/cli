import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isBlockedSeatNoProxyEntry } from "./bridge-hosts";
import { directNodeFetch } from "./direct-http";
import { canonicalizeSeatPath, homeSharedBridgeRecordPath } from "./ownership";

export { directNodeFetch };

export const DEFAULT_SEAT_GATEWAY_HOST = "seat.shiroha.tech";
export const DEFAULT_TAKO_CONTROL_HOST = "tako.shiroha.tech";
export const DEFAULT_NO_PROXY_ENTRIES = ["localhost", "127.0.0.1", "::1"] as const;

export const SEAT_ACQUIRE_TIMEOUT_MS = 12_000;
export const SEAT_SWITCH_TIMEOUT_MS = 12_000;
export const SEAT_RELEASE_TIMEOUT_MS = 6_000;
export const SEAT_HALL_TIMEOUT_MS = 8_000;
export const SEAT_STATUS_TIMEOUT_MS = 8_000;

export interface SeatRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function formatTimeoutDuration(timeoutMs: number): string {
  if (timeoutMs >= 1_000 && timeoutMs % 1_000 === 0) return `${timeoutMs / 1_000}s`;
  return `${timeoutMs}ms`;
}

/**
 * Executes a control-plane fetch (and optional response body consumption) bounded by both
 * AbortSignal and a single explicit wall-clock timer so hung sockets, non-abort-aware
 * transports/mocks, or slow-drip response bodies cannot stall callers indefinitely.
 */
export async function seatFetchWithTimeout<T = Response>(
  url: string,
  init: RequestInit,
  opts: {
    timeoutMs: number;
    fetchFn: typeof fetch;
    signal?: AbortSignal;
    createTimeoutError: (timeoutMs: number) => Error;
    consume?: (resp: Response) => Promise<T>;
  },
): Promise<T> {
  const timeoutMs = opts.timeoutMs;
  const ac = new AbortController();
  const extSignal = opts.signal;
  if (extSignal?.aborted) {
    throw extSignal.reason instanceof Error ? extSignal.reason : new Error("请求已取消");
  }
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const racePromise = new Promise<T>((resolveRace, rejectRace) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = opts.createTimeoutError(timeoutMs);
      ac.abort(err);
      rejectRace(err);
    }, timeoutMs);
    timer.unref?.();

    if (extSignal) {
      onExternalAbort = () => {
        const reason = extSignal.reason instanceof Error ? extSignal.reason : new Error("请求已取消");
        ac.abort(reason);
        rejectRace(reason);
      };
      extSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const workPromise = Promise.resolve().then(async () => {
      const resp = await opts.fetchFn(url, { ...init, signal: ac.signal });
      if (opts.consume) {
        return await opts.consume(resp);
      }
      return resp as unknown as T;
    });
    workPromise.then(resolveRace, rejectRace);
  });

  try {
    return await racePromise;
  } catch (err) {
    if (timedOut) {
      throw opts.createTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (extSignal && onExternalAbort) {
      extSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

const PROXY_ENV_NAMES_LOWER = new Set<string>(["https_proxy", "http_proxy", "all_proxy"]);
const SEAT_ACTIVE_ENV_NAMES_LOWER = new Set<string>(["tako_seat_active", "tako_agy_seat_active"]);
const NO_PROXY_ENV_NAMES_LOWER = new Set<string>(["no_proxy"]);

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

export function deleteEnvKeysCaseInsensitive(
  env: Record<string, string | undefined>,
  targetNamesLower: ReadonlySet<string>,
): void {
  for (const key of Object.keys(env)) {
    if (targetNamesLower.has(key.toLowerCase())) {
      delete env[key];
    }
  }
}

function collectEnvValuesCaseInsensitive(
  env: Record<string, string | undefined>,
  targetNamesLower: readonly string[],
): string[] {
  const out: string[] = [];
  for (const target of targetNamesLower) {
    const upper = target.toUpperCase();
    const seenKeys = new Set<string>();
    for (const exactKey of [upper, target]) {
      const val = env[exactKey]?.trim();
      if (val) {
        out.push(val);
        seenKeys.add(exactKey);
      }
    }
    for (const [k, v] of Object.entries(env)) {
      if (seenKeys.has(k)) continue;
      if (k.toLowerCase() === target && typeof v === "string" && v.trim()) {
        out.push(v.trim());
      }
    }
  }
  return out;
}

function getFirstEnvValueCaseInsensitive(
  env: Record<string, string | undefined>,
  preferredOrderLower: readonly string[],
): string | undefined {
  for (const target of preferredOrderLower) {
    const upper = target.toUpperCase();
    const exactUpper = env[upper]?.trim();
    if (exactUpper) return exactUpper;
    const exactLower = env[target]?.trim();
    if (exactLower) return exactLower;
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
  }
  return undefined;
}

function isSeatActiveEnv(env: Record<string, string | undefined>): boolean {
  for (const [k, v] of Object.entries(env)) {
    if (SEAT_ACTIVE_ENV_NAMES_LOWER.has(k.toLowerCase()) && v?.trim() === "1") {
      return true;
    }
  }
  return false;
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

  const pushEntry = (raw?: string | null, filterBridgeHosts = false) => {
    const val = String(raw ?? "").trim();
    if (!val) return;
    if (filterBridgeHosts && isBlockedSeatNoProxyEntry(val)) return;
    const key = val.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(val);
  };

  for (const rawList of collectEnvValuesCaseInsensitive(baseEnv, ["no_proxy"])) {
    for (const part of rawList.split(",")) pushEntry(part, true);
  }
  for (const entry of DEFAULT_NO_PROXY_ENTRIES) pushEntry(entry);
  pushEntry(extractHostname(gatewayUrl) ?? DEFAULT_SEAT_GATEWAY_HOST);
  pushEntry(DEFAULT_TAKO_CONTROL_HOST);
  for (const envUrl of [
    getFirstEnvValueCaseInsensitive(baseEnv, ["tako_server"]),
    getFirstEnvValueCaseInsensitive(baseEnv, ["proxy_base_url"]),
  ]) {
    const host = extractHostname(envUrl);
    if (host) pushEntry(host, true);
  }
  for (const item of extraHosts) {
    const host = extractHostname(item) ?? item.trim().toLowerCase();
    if (host) pushEntry(host, true);
  }
  return out.join(",");
}

export function isHostBypassedByNoProxy(
  targetHost: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const host = stripIpv6Brackets(targetHost.trim().toLowerCase());
  if (!host) return false;
  const rawCombined = collectEnvValuesCaseInsensitive(env, ["no_proxy"]).join(",");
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
    const rawHome = getFirstEnvValueCaseInsensitive(env, ["home", "userprofile"]) || homedir();
    const homeDir = canonicalizeSeatPath(rawHome);
    const rawTakoHome = getFirstEnvValueCaseInsensitive(env, ["tako_home"]) || join(homeDir, ".tako");
    const takoDir = canonicalizeSeatPath(rawTakoHome, homeDir);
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
  const preferred = protocol === "http:" ? ["http_proxy", "all_proxy"] : ["https_proxy", "all_proxy"];
  return getFirstEnvValueCaseInsensitive(env, preferred);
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

  if (isSeatActiveEnv(env)) {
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
  fetchFn?: typeof fetch,
): Promise<boolean> {
  if (!isLoopbackProxyUrl(proxyUrl)) return false;
  let parsed: URL;
  try {
    parsed = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(proxyUrl) ? proxyUrl : `http://${proxyUrl}`);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;

  const host = stripIpv6Brackets(parsed.hostname);
  const fmtHost = host.includes(":") ? `[${host}]` : host;
  const port = parsed.port ? Number(parsed.port) : 80;
  const healthUrl = `http://${fmtHost}:${port}/__tako_seat_health`;

  const effectiveFetch: typeof fetch =
    fetchFn ??
    (((input, init) =>
      directNodeFetch(input, { ...init, idleTimeoutMs: timeoutMs })) as typeof fetch);

  try {
    return await seatFetchWithTimeout<boolean>(
      healthUrl,
      { method: "GET", redirect: "manual" },
      {
        timeoutMs,
        fetchFn: effectiveFetch,
        createTimeoutError: () => new Error("seat bridge probe timeout"),
        consume: async (resp) => {
          if (resp.status !== 200) return false;
          const parsedBody = (await resp.json()) as { ok?: boolean; service?: string };
          return Boolean(parsedBody?.ok && parsedBody?.service === "tako-cli-seat-bridge");
        },
      },
    );
  } catch {
    return false;
  }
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
          if (await probeFn(detection.proxyUrl!).catch(() => false)) {
            return await callDirect(input, init);
          }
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
  if (isSeatActiveEnv(baseEnv)) return true;
  const loopbackProxies = collectEnvValuesCaseInsensitive(baseEnv, [
    "https_proxy",
    "http_proxy",
    "all_proxy",
  ]).filter((v) => isLoopbackProxyUrl(v));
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
    deleteEnvKeysCaseInsensitive(
      nextEnv,
      new Set<string>([...PROXY_ENV_NAMES_LOWER, ...SEAT_ACTIVE_ENV_NAMES_LOWER]),
    );
  }
  const hasExternalProxy =
    !inheritedBridge &&
    collectEnvValuesCaseInsensitive(baseEnv, ["https_proxy", "http_proxy", "all_proxy"]).length > 0;
  if (!hasExternalProxy) {
    const noProxy = buildSeatNoProxyValue(nextEnv, gatewayUrl);
    deleteEnvKeysCaseInsensitive(nextEnv, NO_PROXY_ENV_NAMES_LOWER);
    nextEnv.NO_PROXY = noProxy;
    nextEnv.no_proxy = noProxy;
  }
  return nextEnv;
}
