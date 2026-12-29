import {
  getMySeat,
  SeatGatewayError,
  type SeatLeaseSummary,
  type SeatStatusResponse,
} from "./gateway-client";
import type { SharedBridgeHealth } from "./shared-bridge-state";
import {
  BRIDGE_LEASE_REFRESH_GRACE_MS,
  BRIDGE_REACQUIRE_MAX_ATTEMPTS,
  BRIDGE_REACQUIRE_WINDOW_MS,
  GATEWAY_LEASE_CHECK_TIMEOUT_MS,
  ON_DEMAND_LEASE_RECHECK_FALLBACK_MS,
} from "./timeouts";

export interface GatewayLeaseCheckResult {
  state: "active" | "inactive" | "unknown";
  reason?: string;
  activeLeaseId?: number;
  expiresAt?: string;
}

function isActiveGeminiLeaseSummary(lease: SeatLeaseSummary | undefined | null): lease is SeatLeaseSummary {
  if (!lease || typeof lease.id !== "number" || lease.id <= 0) return false;
  if (lease.provider && lease.provider.trim().toLowerCase() !== "gemini") return false;
  if (lease.status && lease.status.trim().toLowerCase() !== "active") return false;
  return true;
}

export function evaluateGatewayLeaseStatus(
  status: SeatStatusResponse | null | undefined,
  expectedLeaseId: number,
): GatewayLeaseCheckResult {
  if (!status || typeof status !== "object") return { state: "unknown", reason: "empty_status" };
  if (!Number.isInteger(expectedLeaseId) || expectedLeaseId <= 0) {
    return { state: "inactive", reason: "invalid_local_lease_id" };
  }

  const hasActiveFlag = typeof status.active === "boolean";
  const hasLeaseObj = Boolean(status.lease && typeof status.lease === "object");
  const hasActiveList = Array.isArray(status.active_leases);
  if (!hasActiveFlag && !hasLeaseObj && !hasActiveList) {
    return { state: "unknown", reason: "unrecognized_payload" };
  }

  const activeList = hasActiveList
    ? status.active_leases!.filter((item) => isActiveGeminiLeaseSummary(item))
    : [];

  if (activeList.some((item) => item.id === expectedLeaseId)) {
    return { state: "active", activeLeaseId: expectedLeaseId };
  }
  if (status.active === true && isActiveGeminiLeaseSummary(status.lease) && status.lease.id === expectedLeaseId) {
    return { state: "active", activeLeaseId: expectedLeaseId };
  }
  if (status.active === false) {
    return { state: "inactive", reason: "no_active_lease" };
  }

  if (hasLeaseObj || hasActiveList) {
    const activeLeaseId = activeList[0]?.id ?? (isActiveGeminiLeaseSummary(status.lease) ? status.lease.id : undefined);
    if (status.lease && status.lease.id === expectedLeaseId && status.lease.status) {
      return {
        state: "inactive",
        reason: `lease_status_${status.lease.status.trim().toLowerCase()}`,
        activeLeaseId,
      };
    }
    return { state: "inactive", reason: "lease_id_mismatch", activeLeaseId };
  }

  return { state: "unknown", reason: "missing_lease_detail" };
}

export async function verifyBridgeLeaseWithGateway(opts: {
  gatewayUrl: string;
  token: string;
  leaseId: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<GatewayLeaseCheckResult> {
  if (!opts.token?.trim()) return { state: "unknown", reason: "missing_token" };
  const timeoutMs = opts.timeoutMs ?? GATEWAY_LEASE_CHECK_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("gateway lease verification timeout")), timeoutMs);
  timer.unref?.();
  try {
    const status = await getMySeat(opts.gatewayUrl, opts.token, "gemini", opts.fetchFn, ac.signal);
    const result = evaluateGatewayLeaseStatus(status, opts.leaseId);
    if (result.state === "active") {
      const match =
        status.active_leases?.find((item) => isActiveGeminiLeaseSummary(item) && item.id === opts.leaseId) ??
        status.lease;
      if (match?.expires_at) result.expiresAt = match.expires_at;
    }
    return result;
  } catch (err) {
    if (err instanceof SeatGatewayError) {
      if (err.status === 401) return { state: "inactive", reason: err.code || "HTTP_401" };
      if (err.status === 404 || err.status === 405 || err.status === 501) {
        return { state: "unknown", reason: `unsupported_${err.status}` };
      }
      return { state: "unknown", reason: err.code || `HTTP_${err.status}` };
    }
    return { state: "unknown", reason: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function isLeaseInvalidationGatewayError(err: unknown): boolean {
  return err instanceof SeatGatewayError && err.status === 401;
}

export function shouldReacquireOnDemandLeaseStatus(status: GatewayLeaseCheckResult): string | null {
  if (status.state !== "inactive") return null;
  if (status.reason === "no_active_lease") return "idle_expiry";
  if (status.reason === "lease_id_mismatch") return "lease_id_mismatch";
  return null;
}

export function isFreshLeaseRefresh(
  health: Pick<SharedBridgeHealth, "lease_refreshing" | "lease_refresh_started_at">,
  nowMs: number,
): boolean {
  if (health.lease_refreshing !== true) return false;
  const startedAt = health.lease_refresh_started_at?.trim();
  if (!startedAt) return false;
  const parsed = Date.parse(startedAt);
  if (!Number.isFinite(parsed)) return false;
  const ageMs = nowMs - parsed;
  return ageMs >= -5_000 && ageMs < BRIDGE_LEASE_REFRESH_GRACE_MS;
}

export function shouldKeepBridgeAfterInactiveGatewayCheck(opts: {
  gwCheck: GatewayLeaseCheckResult;
  previousLeaseId: number;
  currentHealth: Pick<SharedBridgeHealth, "lease_id" | "lease_refreshing" | "lease_refresh_started_at">;
  nowMs?: number;
}): boolean {
  const { gwCheck, previousLeaseId, currentHealth } = opts;
  const nowMs = opts.nowMs ?? Date.now();
  if (gwCheck.state !== "inactive") return true;
  if (gwCheck.reason === "no_active_lease") {
    return isFreshLeaseRefresh(currentHealth, nowMs) || currentHealth.lease_id !== previousLeaseId;
  }
  if (gwCheck.reason === "lease_id_mismatch") {
    return (
      isFreshLeaseRefresh(currentHealth, nowMs) ||
      Boolean(gwCheck.activeLeaseId && currentHealth.lease_id === gwCheck.activeLeaseId)
    );
  }
  return false;
}

export interface OnDemandLeaseGuard {
  beforeForward(): Promise<boolean> | boolean;
  resetExpiry(expiresAt: string | undefined): void;
}

export function createOnDemandLeaseGuard(opts: {
  gatewayUrl: string;
  token: string;
  initialExpiresAt?: string;
  getCurrentLeaseId(): number;
  isUnavailable(): boolean;
  getReacquireInFlight(): Promise<boolean> | null;
  triggerReacquire(reason: string): Promise<boolean>;
  verifyLease?: typeof verifyBridgeLeaseWithGateway;
  now?: () => number;
  fallbackRecheckMs?: number;
}): OnDemandLeaseGuard {
  const verifyLease = opts.verifyLease ?? verifyBridgeLeaseWithGateway;
  const now = opts.now ?? Date.now;
  const fallbackRecheckMs = opts.fallbackRecheckMs ?? ON_DEMAND_LEASE_RECHECK_FALLBACK_MS;
  let nextLeaseCheck = Date.parse(opts.initialExpiresAt ?? "");
  let leaseCheckInFlight: Promise<boolean> | null = null;

  const awaitPendingReacquire = (pending: Promise<boolean>): Promise<boolean> =>
    pending.then((ok) => ok && !opts.isUnavailable());

  return {
    resetExpiry(expiresAt: string | undefined) {
      nextLeaseCheck = Date.parse(expiresAt ?? "");
    },
    beforeForward(): Promise<boolean> | boolean {
      if (opts.isUnavailable()) return false;
      const pending = opts.getReacquireInFlight();
      if (pending) return awaitPendingReacquire(pending);
      if (leaseCheckInFlight) return leaseCheckInFlight;
      if (!Number.isFinite(nextLeaseCheck) || now() < nextLeaseCheck) return true;

      const checkedId = opts.getCurrentLeaseId();
      leaseCheckInFlight = verifyLease({
        gatewayUrl: opts.gatewayUrl,
        token: opts.token,
        leaseId: checkedId,
      })
        .then((status): Promise<boolean> | boolean => {
          if (opts.isUnavailable()) return false;
          const inFlight = opts.getReacquireInFlight();
          if (inFlight) return awaitPendingReacquire(inFlight);
          if (opts.getCurrentLeaseId() !== checkedId) return true;

          const reacquireReason = shouldReacquireOnDemandLeaseStatus(status);
          if (reacquireReason) return awaitPendingReacquire(opts.triggerReacquire(reacquireReason));
          const deadline = Date.parse(status.expiresAt ?? "");
          const currentNow = now();
          nextLeaseCheck =
            Number.isFinite(deadline) && deadline > currentNow ? deadline : currentNow + fallbackRecheckMs;
          return true;
        })
        .finally(() => {
          leaseCheckInFlight = null;
        });
      return leaseCheckInFlight;
    },
  };
}

export function canAttemptBridgeReacquire(opts: {
  timestamps: number[];
  now: number;
  leaseSawSuccess: boolean;
  windowMs?: number;
  maxAttempts?: number;
}): { allowed: boolean; nextTimestamps: number[]; reason?: string } {
  const windowMs = opts.windowMs ?? BRIDGE_REACQUIRE_WINDOW_MS;
  const maxAttempts = opts.maxAttempts ?? BRIDGE_REACQUIRE_MAX_ATTEMPTS;
  const recent = opts.timestamps.filter((ts) => opts.now - ts < windowMs);
  if (recent.length > 0 && !opts.leaseSawSuccess) {
    return { allowed: false, nextTimestamps: recent, reason: "reacquire_no_progress" };
  }
  if (recent.length >= maxAttempts) {
    return { allowed: false, nextTimestamps: recent, reason: "reacquire_rate_limited" };
  }
  return { allowed: true, nextTimestamps: [...recent, opts.now] };
}
