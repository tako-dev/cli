import { unlinkSync } from "node:fs";
import { desktopSeatHook, type DesktopSeatHook } from "./desktop";
import {
  releaseSeat,
  switchSeat,
  verifySwitchReceipt,
  type AcquireSeatResponse,
} from "./gateway-client";
import { resolveSeatBackupStateDir } from "./ownership";
import { PlaceholderManager } from "./placeholder-manager";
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
  canAttemptBridgeReacquire,
  createOnDemandLeaseGuard,
  evaluateGatewayLeaseStatus,
  isFreshLeaseRefresh,
  isLeaseInvalidationGatewayError,
  shouldKeepBridgeAfterInactiveGatewayCheck,
  shouldReacquireOnDemandLeaseStatus,
  verifyBridgeLeaseWithGateway,
  type GatewayLeaseCheckResult,
  type OnDemandLeaseGuard,
} from "./shared-bridge-guard";
import {
  cleanupSharedBridgeCandidate,
  probeSharedBridgeHealthDetailed,
  requestSharedBridgeControl,
  type SharedBridgeRecord,
} from "./shared-bridge-state";
import type { PlaceholderWriteResult } from "./storage";
import {
  BRIDGE_ATTACH_CLIENT_TIMEOUT_MS,
  BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS,
  BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS,
  BRIDGE_KILL_TERMINATE_TIMEOUT_MS,
  BRIDGE_LEASE_REFRESH_GRACE_MS,
  BRIDGE_REACQUIRE_MAX_ATTEMPTS,
  BRIDGE_REACQUIRE_WINDOW_MS,
  BRIDGE_SIGKILL_WAIT_TIMEOUT_MS,
  GATEWAY_LEASE_CHECK_TIMEOUT_MS,
  ON_DEMAND_LEASE_RECHECK_FALLBACK_MS,
} from "./timeouts";

export {
  BRIDGE_ATTACH_CLIENT_TIMEOUT_MS,
  BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS,
  BRIDGE_LEASE_REFRESH_GRACE_MS,
  BRIDGE_REACQUIRE_MAX_ATTEMPTS,
  BRIDGE_REACQUIRE_WINDOW_MS,
  GATEWAY_LEASE_CHECK_TIMEOUT_MS,
  ON_DEMAND_LEASE_RECHECK_FALLBACK_MS,
  canAttemptBridgeReacquire,
  createOnDemandLeaseGuard,
  evaluateGatewayLeaseStatus,
  isFreshLeaseRefresh,
  isLeaseInvalidationGatewayError,
  shouldKeepBridgeAfterInactiveGatewayCheck,
  shouldReacquireOnDemandLeaseStatus,
  verifyBridgeLeaseWithGateway,
  type GatewayLeaseCheckResult,
  type OnDemandLeaseGuard,
};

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
  fetchFn?: typeof fetch;
}): Promise<{ accountCode: string; slotNo?: number; switched: boolean; alreadySwitched: boolean }> {
  const resp = await switchSeat(
    opts.gatewayUrl,
    opts.takoToken,
    {
      provider: "gemini",
      account_code: opts.targetAccount,
      client_kind: opts.clientKind,
      device_fingerprint: opts.deviceFingerprint,
      lease_token: opts.leaseToken,
      from_account_code: opts.fromAccountCode,
      invite_code: opts.inviteCode,
    },
    opts.fetchFn,
  );
  const verified = verifySwitchReceipt(resp, {
    provider: "gemini",
    expectedLeaseId: opts.leaseId,
    fromAccountCode: opts.fromAccountCode,
    requireActualSwitch: opts.requireActualSwitch,
  });
  syncSeatReceiptAccount(opts.homeDir, verified.accountCode);
  return {
    accountCode: verified.accountCode,
    slotNo: resp.lease?.slot_no,
    switched: verified.switched,
    alreadySwitched: verified.alreadySwitched,
  };
}

export async function releaseBestEffort(opts: {
  gatewayUrl: string;
  takoToken: string;
  leaseToken: string;
  fetchFn?: typeof fetch;
  timeoutMs: number;
}): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  timer.unref?.();
  try {
    const rel = await Promise.race([
      releaseSeat(opts.gatewayUrl, opts.takoToken, { leaseToken: opts.leaseToken, provider: "gemini" }, opts.fetchFn, {
        timeoutMs: opts.timeoutMs,
        signal: controller.signal,
      }),
      new Promise<null>((res) => { const t = setTimeout(() => res(null), opts.timeoutMs); t.unref?.(); }),
    ]);
    return Boolean(rel && rel.ok && rel.released);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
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
  if (!receipt || receipt.token_hash !== opts.expectedTokenHash) return false;
  const backupStateDir =
    opts.preferredBackupStateDir ?? resolveSeatBackupStateDir(opts.homeDir, opts.stateDir, receipt);
  try {
    new PlaceholderManager({ homeDir: opts.homeDir, stateDir: backupStateDir }).restoreOrClear({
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
  desktopHook?: DesktopSeatHook | null;
}): Promise<{ releaseSucceeded: boolean; restoreSucceeded: boolean; releaseError?: unknown; restoreError?: unknown }> {
  let releaseSucceeded = false;
  let releaseError: unknown;
  if (opts.shouldRelease) {
    try {
      const rel = await releaseSeat(opts.gatewayUrl, opts.takoToken, {
        leaseToken: opts.leaseToken,
        provider: "gemini",
      });
      releaseSucceeded = Boolean(rel.ok && rel.released);
    } catch (err) {
      releaseError = err;
    }
  }
  let restoreSucceeded = false;
  let restoreError: unknown;
  if (opts.shouldRestore || opts.clearInvalidReceipt) {
    try {
      new PlaceholderManager({
        homeDir: opts.homeDir,
        stateDir: opts.backupStateDir,
        desktopHook: opts.desktopHook,
      }).restoreOrClear({ trustedTokenHash: opts.leaseTokenHash });
      restoreSucceeded = true;
    } catch (err) {
      restoreError = err;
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
  return { releaseSucceeded, restoreSucceeded, releaseError, restoreError };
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
  desktopHook?: DesktopSeatHook | null;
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
  const pm = new PlaceholderManager({
    homeDir: opts.homeDir,
    stateDir: opts.backupStateDir,
    desktopHook: opts.desktopHook,
  });
  const tokResult = pm.writeManagedPlaceholders(opts.lease.lease_token, opts.lease.account_email);
  pm.applyCloudInstallationId(opts.lease.installation_id);
  const hook = opts.desktopHook === undefined ? desktopSeatHook : opts.desktopHook;
  if (opts.prepareDesktop && hook) {
    hook.prepareAppStorage(opts.homeDir, opts.backupStateDir, opts.lease.account_email, true);
  }
  return tokResult;
}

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
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS;
  const killTimeoutMs = opts.killTimeoutMs ?? BRIDGE_KILL_TERMINATE_TIMEOUT_MS;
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
        timeoutMs: gracefulTimeoutMs,
      });
    } catch {
      // Fall back to verified signal termination below if still alive
    }
    if (!isSelfProcess) await waitForPidExit(rec.pid, gracefulTimeoutMs);
  }

  if (!isSelfProcess && isPidAlive(rec.pid)) {
    if (await isSameBridgeInstanceLive(opts.homeDir, rec)) {
      try { process.kill(rec.pid, "SIGTERM"); } catch { /* already exited */ }
      const exitedAfterTerm = await waitForPidExit(rec.pid, killTimeoutMs);
      if (!exitedAfterTerm && isPidAlive(rec.pid) && (await isSameBridgeInstanceLive(opts.homeDir, rec))) {
        try { process.kill(rec.pid, "SIGKILL"); } catch { /* ignore */ }
        await waitForPidExit(rec.pid, BRIDGE_SIGKILL_WAIT_TIMEOUT_MS);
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
