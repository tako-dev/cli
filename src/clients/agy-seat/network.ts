import {
  BRIDGE_HEALTH_PATH,
  BRIDGE_SERVICE_ID,
  DEFAULT_NO_PROXY_ENTRIES,
  DEFAULT_SEAT_GATEWAY_HOST,
  DEFAULT_TAKO_CONTROL_HOST,
} from "./constants";
import { directNodeFetch } from "./direct-http";
import {
  buildSeatDaemonSpawnEnv,
  buildSeatNoProxyValue,
  deleteEnvKeysCaseInsensitive,
  extractHostname,
  getEffectiveProxyForUrl,
  hasInheritedSeatBridgeEnv,
  isHostBypassedByNoProxy,
  isLoopbackHostname,
  isLoopbackProxyUrl,
  isSeatActiveEnv,
  normalizeProxyOrigin,
  readKnownSharedBridgeProxyUrls,
  stripIpv6Brackets,
} from "./network-env";
import {
  BRIDGE_LOOPBACK_PROBE_TIMEOUT_MS,
  formatTimeoutDuration,
  SEAT_ACQUIRE_TIMEOUT_MS,
  SEAT_HALL_TIMEOUT_MS,
  SEAT_RELEASE_TIMEOUT_MS,
  SEAT_STATUS_TIMEOUT_MS,
  SEAT_SWITCH_TIMEOUT_MS,
} from "./timeouts";

export {
  DEFAULT_NO_PROXY_ENTRIES,
  DEFAULT_SEAT_GATEWAY_HOST,
  DEFAULT_TAKO_CONTROL_HOST,
  SEAT_ACQUIRE_TIMEOUT_MS,
  SEAT_HALL_TIMEOUT_MS,
  SEAT_RELEASE_TIMEOUT_MS,
  SEAT_STATUS_TIMEOUT_MS,
  SEAT_SWITCH_TIMEOUT_MS,
  buildSeatDaemonSpawnEnv,
  buildSeatNoProxyValue,
  deleteEnvKeysCaseInsensitive,
  directNodeFetch,
  extractHostname,
  formatTimeoutDuration,
  hasInheritedSeatBridgeEnv,
  isHostBypassedByNoProxy,
  isLoopbackHostname,
  isLoopbackProxyUrl,
};

export interface SeatRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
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
      return opts.consume ? await opts.consume(resp) : (resp as unknown as T);
    });
    workPromise.then(resolveRace, rejectRace);
  });

  try {
    return await racePromise;
  } catch (err) {
    if (timedOut) throw opts.createTimeoutError(timeoutMs);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (extSignal && onExternalAbort) extSignal.removeEventListener("abort", onExternalAbort);
  }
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

export function detectLocalSeatBridgeProxy(
  targetUrl: string,
  env: Record<string, string | undefined> = process.env,
  opts?: { knownBridgeProxyUrls?: string[] },
): LocalSeatBridgeProxyDetection {
  const targetHost = extractHostname(targetUrl);
  if (!targetHost || isLoopbackHostname(targetHost) || isHostBypassedByNoProxy(targetHost, env)) {
    return { detected: false, isLoopbackProxy: false };
  }

  const proxyUrl = getEffectiveProxyForUrl(targetUrl, env);
  if (!proxyUrl) return { detected: false, isLoopbackProxy: false };
  if (!isLoopbackProxyUrl(proxyUrl)) return { detected: false, proxyUrl, isLoopbackProxy: false };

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
  timeoutMs = BRIDGE_LOOPBACK_PROBE_TIMEOUT_MS,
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
  const healthUrl = `http://${fmtHost}:${port}${BRIDGE_HEALTH_PATH}`;

  const effectiveFetch: typeof fetch =
    fetchFn ?? (((input, init) => directNodeFetch(input, { ...init, idleTimeoutMs: timeoutMs })) as typeof fetch);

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
          return Boolean(parsedBody?.ok && parsedBody?.service === BRIDGE_SERVICE_ID);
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

export function resolveSeatControlFetch(
  gatewayUrl: string,
  fetchFn?: typeof fetch,
  opts?: SeatControlFetchOptions,
): typeof fetch {
  if (fetchFn && fetchFn !== fetch) return fetchFn;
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

  if (detection.detected) return callDirect as typeof fetch;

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
        if (clonedText.includes("tako-cli seat bridge") && (await probeFn(detection.proxyUrl!).catch(() => false))) {
          return await callDirect(input, init);
        }
      }
      return resp;
    }) as typeof fetch;
  }

  return fetchFn ?? fetch;
}
