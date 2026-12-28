import { unlinkSync } from "node:fs";
import {
  getMySeat,
  releaseSeat,
  SeatGatewayError,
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
  readSeatReceiptState,
  seatLockPath,
  writeSeatReceipt,
} from "./session";
import {
  cleanupSharedBridgeCandidate,
  requestSharedBridgeControl,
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

export interface GatewayLeaseCheckResult {
  state: "active" | "inactive" | "unknown";
  reason?: string;
  activeLeaseId?: number;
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
    return evaluateGatewayLeaseStatus(status, opts.leaseId);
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
 * Terminates a zombie/invalidated shared bridge (graceful control-plane force shutdown first,
 * then verified SIGTERM/SIGKILL fallback) and cleans up its state files, stale lock, and invalidated
 * placeholder/receipt so the caller can immediately launch a fresh bridge and acquire a new lease.
 */
export async function terminateInvalidatedSharedBridge(opts: {
  homeDir: string;
  stateDir: string;
  record: SharedBridgeRecord;
  reason?: string;
  verifiedLiveInstance?: boolean;
  gracefulTimeoutMs?: number;
  killTimeoutMs?: number;
}): Promise<void> {
  const rec = opts.record;
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 2_000;
  const killTimeoutMs = opts.killTimeoutMs ?? 1_500;
  const isSelfProcess = rec.pid === process.pid;

  let controlConfirmed = Boolean(opts.verifiedLiveInstance);
  if (isPidAlive(rec.pid)) {
    try {
      const resp = await requestSharedBridgeControl<{ ok?: boolean; shutting_down?: boolean }>({
        port: rec.control_port,
        secret: rec.bridge_secret,
        method: "POST",
        path: "/shutdown",
        body: {
          force: true,
          lease_invalidated: true,
          reason: opts.reason ?? "lease_invalidated",
        },
        timeoutMs: 2_000,
      });
      if (resp.status === 200) {
        controlConfirmed = true;
      }
    } catch {
      // Fall back to verified signal termination below if still alive
    }
    if (!isSelfProcess) {
      await waitForPidExit(rec.pid, gracefulTimeoutMs);
    }
  }

  if (!isSelfProcess && isPidAlive(rec.pid)) {
    const lockInfo = readSeatLockInfo(opts.homeDir);
    const lockMatches = Boolean(
      lockInfo &&
        lockInfo.pid === rec.pid &&
        lockInfo.mode === "shared-bridge" &&
        (!lockInfo.instance_id || lockInfo.instance_id === rec.instance_id),
    );
    if (controlConfirmed || lockMatches) {
      try {
        process.kill(rec.pid, "SIGTERM");
      } catch {
        // already exited
      }
      const exitedAfterTerm = await waitForPidExit(rec.pid, killTimeoutMs);
      if (!exitedAfterTerm && isPidAlive(rec.pid)) {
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
