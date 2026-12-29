import { unlinkSync } from "node:fs";
import {
  getMySeat,
  releaseSeat,
  SEAT_ACQUIRE_TIMEOUT_MS,
  SeatGatewayError,
  switchSeat,
  verifySwitchReceipt,
  type AcquireSeatResponse,
  type SeatLeaseSummary,
  type SeatStatusResponse,
} from "./gateway-client";
import { resolveSeatBackupStateDir } from "./ownership";
import {
  buildSeatReceipt,
  clearSeatReceipt,
  isPidAlive,
  readSeatLockInfo,
  readSeatReceipt,
  readSeatReceiptState,
  seatLockPath,
  writeSeatReceipt,
} from "./session";
import {
  cleanupSharedBridgeCandidate,
  probeSharedBridgeHealthDetailed,
  requestSharedBridgeControl,
  type SharedBridgeHealth,
  type SharedBridgeRecord,
} from "./shared-bridge-state";
import {
  applyCloudInstallationId,
  prepareDesktopAppStorage,
  restorePersonalOrClearPlaceholder,
  writePlaceholderTokens,
  type PlaceholderWriteResult,
} from "./tokens";

export const GATEWAY_LEASE_CHECK_TIMEOUT_MS = 4_000;
export const BRIDGE_REACQUIRE_WINDOW_MS = 60_000;
export const BRIDGE_REACQUIRE_MAX_ATTEMPTS = 3;
export const BRIDGE_LEASE_REFRESH_GRACE_MS = 12_000;
export const ON_DEMAND_LEASE_RECHECK_FALLBACK_MS = 30_000;
// How long the daemon's /attach handler waits for an in-flight lease refresh. It must cover the
// full acquireSeat budget (SEAT_ACQUIRE_TIMEOUT_MS) plus a short settle margin so a refresh that
// finishes in 9-11s can still answer the waiting window instead of being cut off mid-flight.
export const BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS = SEAT_ACQUIRE_TIMEOUT_MS + 1_000;
// Client-side /attach timeout must strictly outlast the daemon's wait so a slow-but-successful
// refresh is never mistaken for a hung bridge.
export const BRIDGE_ATTACH_CLIENT_TIMEOUT_MS = BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS + 2_000;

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

/**
 * Evaluates a `GET /api/v1/leases/me` payload against the lease_id held by an existing shared bridge.
 * Returns `"inactive"` whenever the gateway definitively indicates the bridge lease is no longer active.
 */
export function evaluateGatewayLeaseStatus(
  status: SeatStatusResponse | null | undefined,
  expectedLeaseId: number,
): GatewayLeaseCheckResult {
  if (!status || typeof status !== "object") {
    return { state: "unknown", reason: "empty_status" };
  }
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
    return {
      state: "inactive",
      reason: "lease_id_mismatch",
      activeLeaseId,
    };
  }

  return { state: "unknown", reason: "missing_lease_detail" };
}

/**
 * Checks whether the shared bridge's `lease_id` is still active on the seat gateway.
 * - Definitive revocation/expiry/mismatch or gateway 401 => `"inactive"` (must terminate & re-acquire).
 * - Endpoint unsupported (404/405/501) or transient network/5xx failure => `"unknown"` (do not false-kill healthy bridges).
 */
export async function verifyBridgeLeaseWithGateway(opts: {
  gatewayUrl: string;
  token: string;
  leaseId: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<GatewayLeaseCheckResult> {
  if (!opts.token?.trim()) {
    return { state: "unknown", reason: "missing_token" };
  }
  const timeoutMs = opts.timeoutMs ?? GATEWAY_LEASE_CHECK_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("gateway lease verification timeout")), timeoutMs);
  timer.unref?.();
  try {
    const status = await getMySeat(opts.gatewayUrl, opts.token, "gemini", opts.fetchFn, ac.signal);
    const result = evaluateGatewayLeaseStatus(status, opts.leaseId);
    if (result.state === "active") {
      const match = status.active_leases?.find((item) => isActiveGeminiLeaseSummary(item) && item.id === opts.leaseId)
        ?? status.lease;
      if (match?.expires_at) result.expiresAt = match.expires_at;
    }
    return result;
  } catch (err) {
    if (err instanceof SeatGatewayError) {
      if (err.status === 401) {
        return { state: "inactive", reason: err.code || "HTTP_401" };
      }
      if (err.status === 404 || err.status === 405 || err.status === 501) {
        return { state: "unknown", reason: `unsupported_${err.status}` };
      }
      return { state: "unknown", reason: err.code || `HTTP_${err.status}` };
    }
    const detail = err instanceof Error ? err.message : String(err);
    return { state: "unknown", reason: detail };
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

/**
 * On-demand pre-forward lease verification after the last advertised idle deadline.
 * The gateway extends idle expiry on activity; this guard sends zero keepalives while idle
 * and verifies (or reacquires in place) before forwarding any request body once past deadline.
 */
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
          if (reacquireReason) {
            return awaitPendingReacquire(opts.triggerReacquire(reacquireReason));
          }
          // A transient outage or an older gateway without expiry data must not cause a
          // per-request status loop. The existing 401 handler remains the fallback.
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

export function syncSeatReceiptAccount(homeDir: string, accountCode: string): void {
  try {
    const cur = readSeatReceipt(homeDir);
    if (cur) writeSeatReceipt(homeDir, { ...cur, account_code: accountCode });
  } catch {
    // best-effort receipt sync
  }
}

export async function switchBridgeSeatLease(opts: {
  homeDir: string;
  gatewayUrl: string;
  takoToken: string;
  leaseId: number;
  leaseToken: string;
  deviceFingerprint: string;
  fromAccountCode: string;
  targetAccount: string;
  clientKind: string;
  inviteCode?: string;
  requireActualSwitch: boolean;
}): Promise<{ accountCode: string; slotNo?: number }> {
  const resp = await switchSeat(opts.gatewayUrl, opts.takoToken, {
    provider: "gemini",
    account_code: opts.targetAccount,
    client_kind: opts.clientKind,
    device_fingerprint: opts.deviceFingerprint,
    lease_token: opts.leaseToken,
    from_account_code: opts.fromAccountCode,
    invite_code: opts.inviteCode,
  });
  const verified = verifySwitchReceipt(resp, {
    provider: "gemini",
    expectedLeaseId: opts.leaseId,
    fromAccountCode: opts.fromAccountCode,
    requireActualSwitch: opts.requireActualSwitch,
  });
  syncSeatReceiptAccount(opts.homeDir, verified.accountCode);
  return { accountCode: verified.accountCode, slotNo: resp.lease?.slot_no };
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

export async function waitForPidExit(pid: number, timeoutMs: number, pollMs = 35): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise<void>((r) => setTimeout(r, pollMs));
  }
  return !isPidAlive(pid);
}

export function cleanupInvalidatedLeaseFiles(opts: {
  homeDir: string;
  stateDir: string;
  expectedTokenHash: string;
  preferredBackupStateDir?: string;
}): boolean {
  const receiptState = readSeatReceiptState(opts.homeDir);
  const receipt = receiptState.status === "valid" ? receiptState.receipt : null;
  if (!receipt || receipt.token_hash !== opts.expectedTokenHash) {
    return false;
  }
  const backupStateDir =
    opts.preferredBackupStateDir ?? resolveSeatBackupStateDir(opts.homeDir, opts.stateDir, receipt);
  try {
    restorePersonalOrClearPlaceholder(opts.homeDir, backupStateDir, {
      trustedTokenHash: opts.expectedTokenHash,
    });
  } catch {
    return false;
  }
  try {
    const latest = readSeatReceiptState(opts.homeDir);
    if (latest.status === "valid" && latest.receipt?.token_hash === opts.expectedTokenHash) {
      clearSeatReceipt(opts.homeDir);
    }
  } catch {
    // best-effort receipt clear
  }
  return true;
}

export async function finalizeBridgeLocalResources(opts: {
  homeDir: string;
  backupStateDir: string;
  gatewayUrl: string;
  takoToken: string;
  leaseToken: string;
  leaseTokenHash: string;
  shouldRelease: boolean;
  shouldRestore: boolean;
  clearInvalidReceipt: boolean;
}): Promise<void> {
  let releaseSucceeded = false;
  if (opts.shouldRelease) {
    try {
      const rel = await releaseSeat(opts.gatewayUrl, opts.takoToken, {
        leaseToken: opts.leaseToken,
        provider: "gemini",
      });
      releaseSucceeded = Boolean(rel.ok && rel.released);
    } catch {
      releaseSucceeded = false;
    }
  }
  let restoreSucceeded = false;
  if (opts.shouldRestore || opts.clearInvalidReceipt) {
    try {
      restorePersonalOrClearPlaceholder(opts.homeDir, opts.backupStateDir, {
        trustedTokenHash: opts.leaseTokenHash,
      });
      restoreSucceeded = true;
    } catch {
      // best-effort restore
    }
  }
  if (releaseSucceeded || (opts.clearInvalidReceipt && restoreSucceeded)) {
    try {
      const cur = readSeatReceiptState(opts.homeDir);
      if (cur.status === "valid" && cur.receipt?.token_hash === opts.leaseTokenHash) {
        clearSeatReceipt(opts.homeDir);
      }
    } catch {
      // ignore
    }
  }
}

export function applyLeaseToLocalState(opts: {
  homeDir: string;
  backupStateDir: string;
  gatewayUrl: string;
  takoToken: string;
  clientKind: string;
  deviceFingerprint: string;
  lease: AcquireSeatResponse;
  prepareDesktop: boolean;
}): PlaceholderWriteResult {
  writeSeatReceipt(
    opts.homeDir,
    buildSeatReceipt({
      stateDir: opts.backupStateDir,
      homeDir: opts.homeDir,
      gatewayUrl: opts.gatewayUrl,
      leaseToken: opts.lease.lease_token,
      takoToken: opts.takoToken,
      clientKind: opts.clientKind,
      deviceFingerprint: opts.deviceFingerprint,
      leaseId: opts.lease.lease_id,
      accountCode: opts.lease.account_code,
    }),
  );
  const tokResult = writePlaceholderTokens(
    opts.homeDir,
    opts.backupStateDir,
    opts.lease.lease_token,
    opts.lease.account_email,
  );
  applyCloudInstallationId(opts.homeDir, opts.backupStateDir, opts.lease.installation_id);
  if (opts.prepareDesktop) {
    prepareDesktopAppStorage(opts.homeDir, opts.backupStateDir, opts.lease.account_email, true);
  }
  return tokResult;
}

/**
 * Confirms that `rec.pid` still belongs to this exact shared-bridge instance right before a
 * signal is sent, instead of trusting a liveness snapshot taken before a long timeout.
 */
async function isSameBridgeInstanceLive(homeDir: string, rec: SharedBridgeRecord): Promise<boolean> {
  if (!isPidAlive(rec.pid)) return false;
  const lockInfo = readSeatLockInfo(homeDir);
  if (lockInfo?.alive) {
    if (lockInfo.pid !== rec.pid) return false;
    if (lockInfo.mode !== "shared-bridge") return false;
    if (lockInfo.instance_id && lockInfo.instance_id !== rec.instance_id) return false;
    return true;
  }
  const probe = await probeSharedBridgeHealthDetailed(rec);
  return probe.state !== "unreachable" && probe.health?.instance_id === rec.instance_id;
}

/**
 * Terminates a zombie/invalidated shared bridge (graceful control-plane force shutdown first,
 * then verified SIGTERM/SIGKILL fallback) and cleans up its state files, stale lock, and invalidated
 * placeholder/receipt so the caller can immediately launch a fresh bridge and acquire a new lease.
 *
 * `leaseInvalidated` must only be true when the gateway (or the daemon itself) confirmed the lease
 * is invalid. Connection timeouts and network failures are NOT lease invalidation: closing a hung
 * bridge to recover must still take the daemon's normal exit path so `release_on_exit` releases
 * the seat.
 */
export async function terminateInvalidatedSharedBridge(opts: {
  homeDir: string;
  stateDir: string;
  record: SharedBridgeRecord;
  reason?: string;
  leaseInvalidated?: boolean;
  gracefulTimeoutMs?: number;
  killTimeoutMs?: number;
}): Promise<void> {
  const rec = opts.record;
  const leaseInvalidated = Boolean(opts.leaseInvalidated);
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 2_000;
  const killTimeoutMs = opts.killTimeoutMs ?? 1_500;
  const isSelfProcess = rec.pid === process.pid;

  if (isPidAlive(rec.pid)) {
    try {
      await requestSharedBridgeControl<{ ok?: boolean; shutting_down?: boolean }>({
        port: rec.control_port,
        secret: rec.bridge_secret,
        method: "POST",
        path: "/shutdown",
        body: {
          force: true,
          lease_invalidated: leaseInvalidated,
          reason: opts.reason ?? (leaseInvalidated ? "lease_invalidated" : "bridge_restart"),
        },
        timeoutMs: 2_000,
      });
    } catch {
      // Fall back to verified signal termination below if still alive
    }
    if (!isSelfProcess) {
      await waitForPidExit(rec.pid, gracefulTimeoutMs);
    }
  }

  if (!isSelfProcess && isPidAlive(rec.pid)) {
    if (await isSameBridgeInstanceLive(opts.homeDir, rec)) {
      try {
        process.kill(rec.pid, "SIGTERM");
      } catch {
        // already exited
      }
      const exitedAfterTerm = await waitForPidExit(rec.pid, killTimeoutMs);
      if (!exitedAfterTerm && isPidAlive(rec.pid) && (await isSameBridgeInstanceLive(opts.homeDir, rec))) {
        try {
          process.kill(rec.pid, "SIGKILL");
        } catch {
          // ignore
        }
        await waitForPidExit(rec.pid, 1_000);
      }
    }
  }

  cleanupSharedBridgeCandidate(opts.homeDir, opts.stateDir, rec);

  if (!isPidAlive(rec.pid) || isSelfProcess) {
    try {
      const lockInfo = readSeatLockInfo(opts.homeDir);
      if (lockInfo && lockInfo.pid === rec.pid && !lockInfo.alive) {
        unlinkSync(seatLockPath(opts.homeDir));
      }
    } catch {
      // ignore lock cleanup race
    }
    cleanupInvalidatedLeaseFiles({
      homeDir: opts.homeDir,
      stateDir: opts.stateDir,
      expectedTokenHash: rec.lease_token_hash,
    });
  }
}
