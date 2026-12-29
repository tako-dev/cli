import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SEAT_ACCOUNT_DISPLAY } from "./constants";
import { atomicWriteFile, sha256Hex } from "./fs-util";
import { resolveSeatControlFetch } from "./network";
import { SEAT_ACCESS_RETRY_DELAY_MS, SEAT_ACCESS_TIMEOUT_MS } from "./timeouts";

export { DEFAULT_SEAT_ACCOUNT_DISPLAY, SEAT_ACCESS_RETRY_DELAY_MS, SEAT_ACCESS_TIMEOUT_MS };

export type SeatAccessStatus = "allowed" | "denied" | "network_error";

export interface SeatAccessResponse {
  allowed: boolean;
  status: SeatAccessStatus;
  userId?: number;
  error?: string;
}

export interface CheckSeatAccessOptions {
  timeoutMs?: number;
  retryDelayMs?: number;
  maxRetries?: number;
  cacheStateDir?: string;
  env?: Record<string, string | undefined>;
}

export interface CachedSeatAccessRecord {
  version: 1;
  gateway: string;
  identity: string;
  allowed: boolean;
  userId?: number;
  updatedAt: string;
}

export interface SeatWhitelistState {
  allowed: boolean;
  status: "loading" | SeatAccessStatus;
  preservedFromCacheOrConfig: boolean;
  cachedDenied?: boolean;
  notice: string | null;
}

const MASKED_ACCOUNT_CODE_RE = /^[A-Z][A-Z0-9]{0,5}-(?:••|\*\*)[A-Za-z0-9]{2,8}$/;

export function isMaskedSeatAccountCode(accountCode?: string | null): boolean {
  const trimmed = String(accountCode ?? "").trim();
  if (!trimmed) return false;
  return MASKED_ACCOUNT_CODE_RE.test(trimmed);
}

/**
 * Formats an account_code for user-facing banners and TUI labels.
 * Preserves already-masked public codes (e.g. `U20-••A1B2`, `P1-••9F3E`) while hiding
 * raw internal pool identifiers (e.g. `ultra-own-s1`) behind a neutral label.
 */
export function formatSeatAccountDisplay(
  accountCode?: string | null,
  fallback: string = DEFAULT_SEAT_ACCOUNT_DISPLAY,
): string {
  const trimmed = String(accountCode ?? "").trim();
  if (!trimmed) return fallback;
  return isMaskedSeatAccountCode(trimmed) ? trimmed : fallback;
}

export function seatAccessCachePath(stateDir: string): string {
  return join(stateDir, "seat-access-cache.json");
}

export function readCachedSeatAccess(
  stateDir: string,
  gatewayUrl: string,
  takoToken: string,
): CachedSeatAccessRecord | null {
  const token = takoToken.trim();
  if (!stateDir || !token) return null;
  const cachePath = seatAccessCachePath(stateDir);
  if (!existsSync(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CachedSeatAccessRecord>;
    const expectedGateway = sha256Hex(gatewayUrl.replace(/\/+$/, ""));
    const expectedIdentity = sha256Hex(token);
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.gateway === expectedGateway &&
      parsed.identity === expectedIdentity &&
      typeof parsed.allowed === "boolean"
    ) {
      return {
        version: 1,
        gateway: parsed.gateway,
        identity: parsed.identity,
        allowed: parsed.allowed,
        userId: typeof parsed.userId === "number" ? parsed.userId : undefined,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      };
    }
  } catch {
    // ignore corrupt cache file
  }
  return null;
}

export function writeCachedSeatAccess(
  stateDir: string,
  gatewayUrl: string,
  takoToken: string,
  res: Pick<SeatAccessResponse, "allowed" | "status" | "userId">,
): void {
  const token = takoToken.trim();
  if (!stateDir || !token) return;
  if (res.status !== "allowed" && res.status !== "denied") return;
  try {
    const record: CachedSeatAccessRecord = {
      version: 1,
      gateway: sha256Hex(gatewayUrl.replace(/\/+$/, "")),
      identity: sha256Hex(token),
      allowed: res.status === "allowed" && Boolean(res.allowed),
      ...(typeof res.userId === "number" ? { userId: res.userId } : {}),
      updatedAt: new Date().toISOString(),
    };
    atomicWriteFile(seatAccessCachePath(stateDir), JSON.stringify(record, null, 2) + "\n", 0o600);
  } catch {
    // ignore read-only state dirs in sandboxed environments
  }
}

export function resolveInitialSeatWhitelistState(opts: {
  savedMode: "proxy" | "cloud" | "local";
  cached: CachedSeatAccessRecord | null;
  hasToken: boolean;
}): SeatWhitelistState {
  if (!opts.hasToken) {
    return { allowed: false, status: "denied", preservedFromCacheOrConfig: false, notice: null };
  }
  if (opts.cached?.allowed === true || (opts.cached === null && opts.savedMode === "cloud")) {
    return { allowed: true, status: "loading", preservedFromCacheOrConfig: true, notice: null };
  }
  return {
    allowed: false,
    status: "loading",
    preservedFromCacheOrConfig: false,
    ...(opts.cached?.allowed === false ? { cachedDenied: true } : {}),
    notice: null,
  };
}

export function resolveProbedSeatWhitelistState(opts: {
  probe: SeatAccessResponse;
  savedMode: "proxy" | "cloud" | "local";
  cached: CachedSeatAccessRecord | null;
  zh?: boolean;
}): SeatWhitelistState {
  if (opts.probe.status === "allowed") {
    return { allowed: true, status: "allowed", preservedFromCacheOrConfig: false, notice: null };
  }
  if (opts.probe.status === "denied") {
    return { allowed: false, status: "denied", preservedFromCacheOrConfig: false, notice: null };
  }
  if (opts.cached?.allowed === true || (opts.cached === null && opts.savedMode === "cloud")) {
    return {
      allowed: true,
      status: "network_error",
      preservedFromCacheOrConfig: true,
      notice:
        opts.zh === false
          ? "Cloud seat probe timed out; keeping current seat mode"
          : "云端坐席网络较慢，暂保留上次坐席状态",
    };
  }
  return {
    allowed: false,
    status: "network_error",
    preservedFromCacheOrConfig: false,
    ...(opts.cached?.allowed === false ? { cachedDenied: true } : {}),
    notice: null,
  };
}

export function shouldPreserveCloudMode(
  savedMode: "proxy" | "cloud" | "local",
  accessStatus: "loading" | SeatAccessStatus = "allowed",
  cachedAllowed = false,
  cachedDenied = false,
): boolean {
  if (cachedDenied) return false;
  return (accessStatus === "loading" || accessStatus === "network_error") && (savedMode === "cloud" || cachedAllowed);
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function checkSeatAccess(
  gatewayUrl: string,
  takoToken: string,
  fetchFn?: typeof fetch,
  opts?: CheckSeatAccessOptions,
): Promise<SeatAccessResponse> {
  const token = takoToken.trim();
  if (!token) return { allowed: false, status: "denied" };

  const timeoutMs = opts?.timeoutMs ?? SEAT_ACCESS_TIMEOUT_MS;
  const retryDelayMs = opts?.retryDelayMs ?? SEAT_ACCESS_RETRY_DELAY_MS;
  const maxRetries = opts?.maxRetries ?? 1;
  const normalizedGateway = gatewayUrl.replace(/\/+$/, "");
  const effectiveFetch = resolveSeatControlFetch(normalizedGateway, fetchFn, { env: opts?.env });

  const attemptOnce = async (): Promise<SeatAccessResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const resp = await effectiveFetch(`${normalizedGateway}/api/v1/carpool/access`, {
        method: "GET",
        redirect: "manual",
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });

      if (resp.status === 401 || resp.status === 403) {
        return { allowed: false, status: "denied" };
      }
      if (!resp.ok) {
        return { allowed: false, status: "network_error", error: `HTTP ${resp.status}` };
      }

      let body: { ok?: boolean; allowed?: boolean; user_id?: number };
      try {
        body = (await resp.json()) as { ok?: boolean; allowed?: boolean; user_id?: number };
      } catch (parseErr) {
        return {
          allowed: false,
          status: "network_error",
          error: parseErr instanceof Error ? parseErr.message : "invalid JSON response",
        };
      }

      const userId = typeof body?.user_id === "number" ? body.user_id : undefined;
      if (body?.ok && body?.allowed) {
        return { allowed: true, status: "allowed", ...(userId !== undefined ? { userId } : {}) };
      }
      if (body?.allowed === false || body?.ok === false) {
        return { allowed: false, status: "denied", ...(userId !== undefined ? { userId } : {}) };
      }
      return { allowed: false, status: "network_error", error: "unexpected access payload" };
    } catch (err) {
      return {
        allowed: false,
        status: "network_error",
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  let lastResult: SeatAccessResponse = { allowed: false, status: "network_error" };
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    lastResult = await attemptOnce();
    if (lastResult.status === "allowed" || lastResult.status === "denied") {
      if (opts?.cacheStateDir) {
        writeCachedSeatAccess(opts.cacheStateDir, normalizedGateway, token, lastResult);
      }
      return lastResult;
    }
    if (attempt < maxRetries) {
      await sleep(retryDelayMs);
    }
  }
  return lastResult;
}
