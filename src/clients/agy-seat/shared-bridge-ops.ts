import { unlinkSync } from "node:fs";
import {
  isPidAlive,
  readSeatLockInfo,
  seatLockPath,
  type SeatLockInfo,
} from "./session";
import { waitForPidExit } from "./shared-bridge-lease";
import {
  cleanupSharedBridgeCandidate,
  collectSharedBridgeCandidates,
  probeSharedBridgeHealthDetailed,
  readHomeSharedBridgeRecord,
  requestSharedBridgeControl,
  type SharedBridgeDetachResponse,
  type SharedBridgeRecord,
} from "./shared-bridge-state";
import {
  BRIDGE_DETACH_TIMEOUT_MS,
  BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS,
  BRIDGE_SHUTDOWN_TIMEOUT_MS,
  BRIDGE_UPDATE_CHILD_TIMEOUT_MS,
  BRIDGE_WINDOWS_HANDOFF_GRACE_MS,
  DAEMON_HANDSHAKE_TIMEOUT_MS,
} from "./timeouts";

export interface AttachedSharedBridgeHandle {
  sessionId: string;
  reusedSharedBridge: boolean;
  activeWindowCount: number;
  bridge: SharedBridgeRecord;
}

export function safeUnlinkStaleSeatLock(
  homeDir: string,
  expectedPid: number,
  expectedInstanceId?: string,
): void {
  try {
    const latest = readSeatLockInfo(homeDir);
    if (latest && latest.pid === expectedPid && (!expectedInstanceId || latest.instance_id === expectedInstanceId)) {
      unlinkSync(seatLockPath(homeDir));
    }
  } catch { /* ignore concurrent lock race */ }
}

/**
 * Deterministically verifies whether a live-PID `shared-bridge` session lock still belongs to
 * an actual running shared-bridge daemon using `instance_id` + control `/health` verification
 * (cross-platform, zero `ps` regex heuristics), with short retries to avoid false positives on
 * transient CPU/GC stalls.
 */
export async function isStaleUnverifiedSharedBridgeLock(
  homeDir: string,
  lockInfo: SeatLockInfo,
  opts?: {
    probeFn?: typeof probeSharedBridgeHealthDetailed;
    maxAttempts?: number;
    retryDelayMs?: number;
  },
): Promise<boolean> {
  if (!lockInfo.alive) return true;
  if (lockInfo.mode !== "shared-bridge" || lockInfo.pid === process.pid) return false;

  const rec = readHomeSharedBridgeRecord(homeDir);
  if (rec && rec.pid === lockInfo.pid && (!lockInfo.instance_id || rec.instance_id === lockInfo.instance_id)) {
    const probeFn = opts?.probeFn ?? probeSharedBridgeHealthDetailed;
    const maxAttempts = Math.max(1, opts?.maxAttempts ?? 3);
    const retryDelayMs = opts?.retryDelayMs ?? 250;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const probe = await probeFn(rec);
      if (probe.state !== "unreachable" && probe.health?.instance_id === rec.instance_id) {
        return false;
      }
      if (probe.state !== "unreachable") {
        return true;
      }
      if (attempt + 1 < maxAttempts) {
        await new Promise<void>((r) => setTimeout(r, retryDelayMs));
      }
    }
    return true;
  }

  const createdMs = lockInfo.created_at ? Date.parse(lockInfo.created_at) : NaN;
  return Number.isFinite(createdMs) && Date.now() - createdMs > DAEMON_HANDSHAKE_TIMEOUT_MS;
}

export async function updateSharedBridgeChildPid(
  handle: AttachedSharedBridgeHandle,
  childPid: number | undefined,
): Promise<void> {
  if (!childPid || childPid <= 0) return;
  try {
    await requestSharedBridgeControl({
      port: handle.bridge.control_port,
      secret: handle.bridge.bridge_secret,
      method: "POST",
      path: "/update-child",
      body: { session_id: handle.sessionId, child_pid: childPid },
      timeoutMs: BRIDGE_UPDATE_CHILD_TIMEOUT_MS,
    });
  } catch {
    // best-effort child pid hint
  }
}

export async function armSharedBridgeHandoff(
  handle: AttachedSharedBridgeHandle,
  graceMs: number = BRIDGE_WINDOWS_HANDOFF_GRACE_MS,
): Promise<boolean> {
  try {
    const resp = await requestSharedBridgeControl<{ ok?: boolean; handoff_armed?: boolean }>({
      port: handle.bridge.control_port,
      secret: handle.bridge.bridge_secret,
      method: "POST",
      path: "/update-child",
      body: { session_id: handle.sessionId, handoff_grace_ms: graceMs },
      timeoutMs: BRIDGE_UPDATE_CHILD_TIMEOUT_MS,
    });
    return resp.status === 200 && Boolean(resp.data?.handoff_armed);
  } catch {
    return false;
  }
}

export async function detachSharedBridgeSession(
  handle: AttachedSharedBridgeHandle,
  opts?: { forceRestore?: boolean; forceRelease?: boolean },
): Promise<SharedBridgeDetachResponse | null> {
  try {
    const resp = await requestSharedBridgeControl<SharedBridgeDetachResponse>({
      port: handle.bridge.control_port,
      secret: handle.bridge.bridge_secret,
      method: "POST",
      path: "/detach",
      body: {
        session_id: handle.sessionId,
        force_restore: Boolean(opts?.forceRestore),
        force_release: Boolean(opts?.forceRelease),
      },
      timeoutMs: BRIDGE_DETACH_TIMEOUT_MS,
    });
    return resp.status === 200 ? resp.data : null;
  } catch {
    return null;
  }
}

export async function stopIdleSharedBridgeOrDescribeActive(
  stateDir: string,
  homeDir?: string,
): Promise<{ activeSessions: number }> {
  const candidates = collectSharedBridgeCandidates(homeDir, stateDir);
  if (candidates.length === 0) return { activeSessions: 0 };

  for (const cand of candidates) {
    const rec = cand.record;
    if (!isPidAlive(rec.pid)) {
      cleanupSharedBridgeCandidate(homeDir, stateDir, rec);
      continue;
    }
    try {
      const resp = await requestSharedBridgeControl<{
        ok: boolean;
        active_sessions: number;
        shutting_down: boolean;
      }>({
        port: rec.control_port,
        secret: rec.bridge_secret,
        method: "POST",
        path: "/shutdown",
        timeoutMs: BRIDGE_SHUTDOWN_TIMEOUT_MS,
      });
      if (resp.status === 200 && resp.data) {
        if (resp.data.shutting_down) {
          await waitForPidExit(rec.pid, BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS, 40);
          for (const other of candidates) {
            if (other.record.instance_id !== rec.instance_id) {
              cleanupSharedBridgeCandidate(homeDir, stateDir, other.record);
            }
          }
          return { activeSessions: 0 };
        }
        for (const other of candidates) {
          if (other.record.instance_id !== rec.instance_id) {
            cleanupSharedBridgeCandidate(homeDir, stateDir, other.record);
          }
        }
        return { activeSessions: resp.data.active_sessions };
      }
    } catch {
      // Unreachable or non-bridge process on reused PID/port; probe remaining candidates
    }
  }
  return { activeSessions: 0 };
}
