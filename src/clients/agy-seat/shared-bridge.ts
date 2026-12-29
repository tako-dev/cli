import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import type { ResolvedSeatCredentials } from "./gateway-client";
import { formatForeignSeatMessage, isSameSeatOwner } from "./ownership";
import {
  ForeignSeatOwnerError,
  isPidAlive,
  PendingSeatReceiptError,
  readSeatLockInfo,
  seatLockPath,
} from "./session";
import { sha256Hex } from "./tokens";
import type { ParsedFlags, SeatClientKind } from "./cli-args";
import {
  cleanupSharedBridgeCandidate,
  collectSharedBridgeCandidates,
  currentBridgeCliVersion,
  inspectSharedBridge,
  isSharedBridgeVersionOutdated,
  probeSharedBridgeHealthDetailed,
  requestSharedBridgeControl,
  withSeatCoordLock,
  type SharedBridgeAttachResponse,
  type SharedBridgeDetachResponse,
  type SharedBridgeRecord,
} from "./shared-bridge-state";
import {
  BRIDGE_ATTACH_CLIENT_TIMEOUT_MS,
  isFreshLeaseRefresh,
  shouldKeepBridgeAfterInactiveGatewayCheck,
  terminateInvalidatedSharedBridge,
  verifyBridgeLeaseWithGateway,
  waitForPidExit,
} from "./shared-bridge-lease";
import {
  deserializeBridgeError,
  type SerializedBridgeError,
} from "./shared-bridge-protocol";
import { spawnSharedBridgeDaemon } from "./shared-bridge-spawn";

export { runSharedBridgeDaemon } from "./shared-bridge-daemon";
export { DAEMON_HANDSHAKE_TIMEOUT_MS, sanitizeDaemonStderr } from "./shared-bridge-spawn";

export interface AttachedSharedBridgeHandle {
  sessionId: string;
  reusedSharedBridge: boolean;
  activeWindowCount: number;
  bridge: SharedBridgeRecord;
}

const SEAT_PROCESS_CMD_RE = /\b(?:tako|bun|node|deno|agy|antigravity|seat)\b/i;

function isLikelyStaleRecycledSeatLockPid(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || process.platform === "win32") return false;
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 1_000 });
    const cmdLine = res.status === 0 ? (res.stdout || "").trim() : "";
    return Boolean(cmdLine && !SEAT_PROCESS_CMD_RE.test(cmdLine));
  } catch {
    return false;
  }
}

function safeUnlinkStaleSeatLock(homeDir: string, expectedPid: number, expectedInstanceId?: string): void {
  try {
    const latest = readSeatLockInfo(homeDir);
    if (latest && latest.pid === expectedPid && (!expectedInstanceId || latest.instance_id === expectedInstanceId)) {
      unlinkSync(seatLockPath(homeDir));
    }
  } catch { /* ignore concurrent lock race */ }
}

export async function attachOrStartSharedBridge(
  creds: ResolvedSeatCredentials,
  flags: ParsedFlags,
  clientKind: SeatClientKind,
  opts?: { currentCliVersion?: string; onProgress?: (stage: string) => void },
): Promise<AttachedSharedBridgeHandle> {
  const sessionId = randomUUID();
  const currentVersion = opts?.currentCliVersion ?? currentBridgeCliVersion();
  const emitProgress = (stage: string) => {
    try {
      opts?.onProgress?.(stage);
    } catch {
      // progress callbacks must never break bridge startup
    }
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await withSeatCoordLock(creds.homeDir, async () => {
      const inspected = await inspectSharedBridge(creds.homeDir, creds);
      if (inspected.status === "healthy" && inspected.record && inspected.health) {
        let shouldTerminateAndReacquire = false;
        let terminationReason: string | undefined;
        let terminationLeaseInvalidated = false;

        emitProgress("verifying_existing");
        const gwCheck = await verifyBridgeLeaseWithGateway({
          gatewayUrl: creds.gatewayUrl,
          token: creds.token,
          leaseId: inspected.health.lease_id,
        });
        if (gwCheck.state === "inactive") {
          let keepBridge = false;
          if (gwCheck.reason === "no_active_lease" || gwCheck.reason === "lease_id_mismatch") {
            // /leases/me may observe the gap between expiry and a concurrent 401/on-demand recovery.
            // /attach already waits for the daemon's pending acquire and rejects failed recovery.
            const recheck = await probeSharedBridgeHealthDetailed(inspected.record);
            if (recheck.state === "healthy" && recheck.health) {
              keepBridge = shouldKeepBridgeAfterInactiveGatewayCheck({
                gwCheck,
                previousLeaseId: inspected.health.lease_id,
                currentHealth: recheck.health,
              });
            }
          }
          if (!keepBridge) {
            shouldTerminateAndReacquire = true;
            terminationReason = gwCheck.reason ?? "gateway_lease_inactive";
            // The gateway definitively reported no active lease for this bridge.
            terminationLeaseInvalidated = true;
          }
        } else if (
          inspected.health.active_sessions === 0 &&
          isSharedBridgeVersionOutdated(
            inspected.health.cli_version ?? inspected.record.cli_version,
            currentVersion,
          )
        ) {
          // Upgrade idle legacy/older-version shared bridges automatically after CLI updates.
          // Active bridges with a valid lease keep serving existing windows without disruption.
          shouldTerminateAndReacquire = true;
          terminationReason = "cli_version_upgrade";
          // Lease is still valid; exit through the normal path so release_on_exit is honored.
          terminationLeaseInvalidated = false;
        }

        if (shouldTerminateAndReacquire) {
          emitProgress("restarting_bridge");
          await terminateInvalidatedSharedBridge({
            homeDir: creds.homeDir,
            stateDir: creds.stateDir,
            record: inspected.record,
            reason: terminationReason,
            leaseInvalidated: terminationLeaseInvalidated,
          });
        } else {
          let resp: {
            status: number;
            data: (SharedBridgeAttachResponse & { code?: string; error?: SerializedBridgeError | string }) | null;
          };
          try {
            resp = await requestSharedBridgeControl<
              SharedBridgeAttachResponse & { code?: string; error?: SerializedBridgeError | string }
            >({
              port: inspected.record.control_port,
              secret: inspected.record.bridge_secret,
              method: "POST",
              path: "/attach",
              body: {
                session_id: sessionId,
                pid: process.pid,
                client_kind: clientKind,
                account_code: flags.account?.trim() || undefined,
                invite_code: flags.invite?.trim() || undefined,
                restore_on_exit: flags.restoreOnExit,
                release_on_exit: flags.releaseOnExit,
              },
              timeoutMs: BRIDGE_ATTACH_CLIENT_TIMEOUT_MS,
            });
          } catch (attachErr) {
            // A timeout or network failure on /attach does NOT prove the lease is invalid.
            // Re-probe the bridge before deciding: a bridge that is alive and actively refreshing
            // its lease within the grace window must never be torn down by a late window.
            const recheck = await probeSharedBridgeHealthDetailed(inspected.record);
            if (recheck.state === "healthy" && recheck.health) {
              if (isFreshLeaseRefresh(recheck.health, Date.now())) {
                throw new Error("本机坐席共享桥正在刷新坐席租约，请稍后重试。");
              }
              // Health answers but /attach stayed hung: break the hang through the normal exit
              // path (lease not invalidated) so release_on_exit still releases the seat.
              emitProgress("restarting_bridge");
              await terminateInvalidatedSharedBridge({
                homeDir: creds.homeDir,
                stateDir: creds.stateDir,
                record: inspected.record,
                reason: "attach_hung_control_plane",
                leaseInvalidated: false,
              });
              return { retry: true as const, dyingPid: inspected.record.pid };
            }
            if (recheck.state === "invalidated" && recheck.health) {
              const invalidationReason = recheck.invalidationReason;
              emitProgress("restarting_bridge");
              await terminateInvalidatedSharedBridge({
                homeDir: creds.homeDir,
                stateDir: creds.stateDir,
                record: inspected.record,
                reason: "attach_failed_invalidated",
                leaseInvalidated: invalidationReason === "reauth_required" || invalidationReason === "lease_invalid",
              });
              return { retry: true as const, dyingPid: inspected.record.pid };
            }
            // Unreachable (fully hung/zombie process): kill to break the hang, but never mark the
            // lease invalid; the daemon's normal exit path still performs any requested release.
            emitProgress("restarting_bridge");
            await terminateInvalidatedSharedBridge({
              homeDir: creds.homeDir,
              stateDir: creds.stateDir,
              record: inspected.record,
              reason: "attach_unreachable_hang",
              leaseInvalidated: false,
            });
            return { retry: true as const, dyingPid: inspected.record.pid };
          }
          if (resp.status === 410) {
            if (resp.data?.code === "LEASE_INVALIDATED") {
              emitProgress("restarting_bridge");
              await terminateInvalidatedSharedBridge({
                homeDir: creds.homeDir,
                stateDir: creds.stateDir,
                record: inspected.record,
                reason: "attach_lease_invalidated",
                leaseInvalidated: true,
              });
            }
            return { retry: true as const, dyingPid: inspected.record.pid };
          }
          if (resp.status === 200 && resp.data?.ok && resp.data.bridge) {
            return {
              retry: false as const,
              handle: {
                sessionId,
                reusedSharedBridge: true,
                activeWindowCount: resp.data.active_window_count,
                bridge: resp.data.bridge,
              },
            };
          }
          if (resp.data?.error && typeof resp.data.error === "object") {
            throw deserializeBridgeError(resp.data.error);
          }
          throw new Error(
            typeof resp.data?.error === "string"
              ? resp.data.error
              : `复用本机坐席共享桥失败 (HTTP ${resp.status})。`,
          );
        }
      }

      if (inspected.status === "invalidated" && inspected.record) {
        emitProgress("restarting_bridge");
        for (const staleRec of inspected.staleRecords ?? []) {
          cleanupSharedBridgeCandidate(creds.homeDir, creds.stateDir, staleRec);
        }
        const invalidationReason = inspected.invalidationReason ?? "shutting_down";
        await terminateInvalidatedSharedBridge({
          homeDir: creds.homeDir,
          stateDir: creds.stateDir,
          record: inspected.record,
          reason: invalidationReason,
          leaseInvalidated: invalidationReason === "reauth_required" || invalidationReason === "lease_invalid",
        });
      }

      if (inspected.status === "mismatch") {
        if (inspected.mismatchReason === "identity") {
          throw new PendingSeatReceiptError(
            "本机已有另一 Tako 账号的 Antigravity 云端坐席窗口正在运行，请先关闭原窗口并归还坐席后再切换账号。",
          );
        }
        if (inspected.mismatchReason === "gateway") {
          throw new Error("本机已有另一坐席网关地址的 Antigravity 窗口正在运行，请先关闭原窗口后再切换网关。");
        }
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir: creds.homeDir,
            currentStateDir: creds.stateDir,
            receipt: inspected.record
              ? { owner: inspected.record.owner, state_dir: inspected.record.state_dir }
              : undefined,
            activePid: inspected.record?.pid,
            reason: inspected.mismatchReason === "placeholder_mismatch" ? "placeholder_mismatch" : "foreign_owner",
            needClaimUntraced: true,
          }),
        );
      }

      if (inspected.status === "stale") {
        const staleList = inspected.staleRecords?.length
          ? inspected.staleRecords
          : inspected.record
            ? [inspected.record]
            : [];
        for (const staleRec of staleList) {
          cleanupSharedBridgeCandidate(creds.homeDir, creds.stateDir, staleRec);
        }
      }

      // Check whether another TAKO_HOME or foreground `tako agy seat bridge` holds the live seat lock
      let lockInfo = readSeatLockInfo(creds.homeDir);
      if (lockInfo && (!lockInfo.alive || isLikelyStaleRecycledSeatLockPid(lockInfo.pid))) {
        safeUnlinkStaleSeatLock(creds.homeDir, lockInfo.pid, lockInfo.instance_id);
        lockInfo = readSeatLockInfo(creds.homeDir);
      }
      if (lockInfo && lockInfo.alive) {
        const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
        const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";
        const sameGateway = Boolean(lockInfo.gateway && lockInfo.gateway === expectedGateway);
        const sameIdentity = Boolean(
          lockInfo.identity && expectedIdentity && lockInfo.identity === expectedIdentity,
        );
        if (lockInfo.mode === "shared-bridge" && sameGateway && sameIdentity && lockInfo.pid !== process.pid) {
          // A dying/orphaned same-account shared-bridge daemon whose record was already cleared:
          // wait briefly for clean exit, then terminate it so a fresh bridge can acquire a new lease.
          const exited = await waitForPidExit(lockInfo.pid, 2_000, 40);
          const curLock = readSeatLockInfo(creds.homeDir);
          const stillSameLock = Boolean(
            curLock &&
              curLock.pid === lockInfo.pid &&
              curLock.mode === "shared-bridge" &&
              (!lockInfo.instance_id || curLock.instance_id === lockInfo.instance_id),
          );
          if (!exited && stillSameLock && isPidAlive(lockInfo.pid)) {
            try {
              process.kill(lockInfo.pid, "SIGTERM");
            } catch {
              // ignore
            }
            const termExited = await waitForPidExit(lockInfo.pid, 1_500, 40);
            if (!termExited && isPidAlive(lockInfo.pid)) {
              try {
                process.kill(lockInfo.pid, "SIGKILL");
              } catch {
                // ignore
              }
              await waitForPidExit(lockInfo.pid, 1_000, 40);
            }
          }
          if (!isPidAlive(lockInfo.pid)) {
            try {
              const latestLock = readSeatLockInfo(creds.homeDir);
              if (latestLock && latestLock.pid === lockInfo.pid && !latestLock.alive) {
                unlinkSync(seatLockPath(creds.homeDir));
              }
            } catch {
              // ignore race
            }
          }
          lockInfo = readSeatLockInfo(creds.homeDir);
        }
      }
      if (lockInfo && lockInfo.alive) {
        const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
        const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";
        const sameGateway = Boolean(lockInfo.gateway && lockInfo.gateway === expectedGateway);
        const sameIdentity = Boolean(
          lockInfo.identity && expectedIdentity && lockInfo.identity === expectedIdentity,
        );
        if (lockInfo.gateway && !sameGateway) {
          throw new Error(
            `本机已有另一坐席网关地址的活跃坐席进程正在运行（PID ${lockInfo.pid}），请先关闭原窗口后再切换网关。`,
          );
        }
        if (lockInfo.identity && expectedIdentity && !sameIdentity) {
          throw new PendingSeatReceiptError(
            `本机已有另一 Tako 账号的活跃坐席进程正在运行（PID ${lockInfo.pid}），请先关闭原窗口并归还坐席后再切换账号。`,
          );
        }
        const sameOwner = isSameSeatOwner(lockInfo.owner, creds.stateDir, creds.homeDir);
        if ((sameIdentity && sameGateway) || sameOwner || !lockInfo.owner) {
          throw new Error(
            `本机 Antigravity 坐席登录文件正被另一前台坐席进程占用（PID ${lockInfo.pid}），请等待退出或先归还。`,
          );
        }
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir: creds.homeDir,
            currentStateDir: creds.stateDir,
            receipt: { owner: lockInfo.owner, state_dir: lockInfo.state_dir },
            activePid: lockInfo.pid,
            reason: "foreign_owner",
            needClaimUntraced: true,
          }),
        );
      }

      emitProgress("acquiring_lease");
      const started = await spawnSharedBridgeDaemon(creds, flags, clientKind, sessionId);
      return {
        retry: false as const,
        handle: {
          sessionId,
          reusedSharedBridge: false,
          activeWindowCount: started.activeWindowCount,
          bridge: started.bridge,
        },
      };
    });

    if (!outcome.retry) {
      return outcome.handle;
    }
    const waitDeadline = Date.now() + 2_000;
    while (Date.now() < waitDeadline && isPidAlive(outcome.dyingPid)) {
      await new Promise<void>((r) => setTimeout(r, 50));
    }
  }

  throw new Error("本机坐席共享桥正在关闭，请重新尝试启动窗口。");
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
      timeoutMs: 1_500,
    });
  } catch {
    // best-effort child pid hint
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
      timeoutMs: 10_000,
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
        timeoutMs: 3_000,
      });
      if (resp.status === 200 && resp.data) {
        if (resp.data.shutting_down) {
          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline && isPidAlive(rec.pid)) {
            await new Promise<void>((r) => setTimeout(r, 40));
          }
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
