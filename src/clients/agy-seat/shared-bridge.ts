import { randomUUID } from "node:crypto";
import type { ParsedFlags, SeatClientKind } from "./cli-args";
import { sha256Hex } from "./fs-util";
import type { ResolvedSeatCredentials } from "./gateway-client";
import { formatForeignSeatMessage, isSameSeatOwner } from "./ownership";
import {
  ForeignSeatOwnerError,
  isPidAlive,
  PendingSeatReceiptError,
  readSeatLockInfo,
} from "./session";
import {
  BRIDGE_ATTACH_CLIENT_TIMEOUT_MS,
  isFreshLeaseRefresh,
  shouldKeepBridgeAfterInactiveGatewayCheck,
  terminateInvalidatedSharedBridge,
  verifyBridgeLeaseWithGateway,
  waitForPidExit,
} from "./shared-bridge-lease";
import {
  detachSharedBridgeSession,
  isStaleUnverifiedSharedBridgeLock,
  safeUnlinkStaleSeatLock,
  stopIdleSharedBridgeOrDescribeActive,
  updateSharedBridgeChildPid,
  type AttachedSharedBridgeHandle,
} from "./shared-bridge-ops";
import {
  deserializeBridgeError,
  type SerializedBridgeError,
} from "./shared-bridge-protocol";
import { spawnSharedBridgeDaemon } from "./shared-bridge-spawn";
import {
  cleanupSharedBridgeCandidate,
  currentBridgeCliVersion,
  inspectSharedBridge,
  isSharedBridgeVersionOutdated,
  probeSharedBridgeHealthDetailed,
  requestSharedBridgeControl,
  withSeatCoordLock,
  type SharedBridgeAttachResponse,
} from "./shared-bridge-state";
import { migrateLegacySeatState } from "./state-store";
import {
  BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS,
  BRIDGE_KILL_TERMINATE_TIMEOUT_MS,
  BRIDGE_SIGKILL_WAIT_TIMEOUT_MS,
} from "./timeouts";

export { runSharedBridgeDaemon } from "./shared-bridge-daemon";
export {
  detachSharedBridgeSession,
  stopIdleSharedBridgeOrDescribeActive,
  updateSharedBridgeChildPid,
  type AttachedSharedBridgeHandle,
};
export { DAEMON_HANDSHAKE_TIMEOUT_MS, sanitizeDaemonStderr } from "./shared-bridge-spawn";

export async function attachOrStartSharedBridge(
  creds: ResolvedSeatCredentials,
  flags: ParsedFlags,
  clientKind: SeatClientKind,
  opts?: { currentCliVersion?: string; onProgress?: (stage: string) => void },
): Promise<AttachedSharedBridgeHandle> {
  migrateLegacySeatState(creds.homeDir, creds.stateDir);
  const sessionId = randomUUID();
  const currentVersion = opts?.currentCliVersion ?? currentBridgeCliVersion();
  const emitProgress = (stage: string) => {
    try { opts?.onProgress?.(stage); } catch { /* ignore */ }
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await withSeatCoordLock(creds.homeDir, async () => {
      const inspected = await inspectSharedBridge(creds.homeDir, creds);
      if (inspected.status === "healthy" && inspected.record && inspected.health) {
        let shouldTerminateAndReacquire = false;
        let terminationReason: string | undefined;
        let terminationLeaseInvalidated = false;
        let needAttachLeaseRefresh = false;

        emitProgress("verifying_existing");
        const gwCheck = await verifyBridgeLeaseWithGateway({
          gatewayUrl: creds.gatewayUrl,
          token: creds.token,
          leaseId: inspected.health.lease_id,
        });
        if (gwCheck.state === "inactive") {
          const recheck = await probeSharedBridgeHealthDetailed(inspected.record);
          if (recheck.state !== "healthy" || !recheck.health) {
            shouldTerminateAndReacquire = true;
            terminationReason = `gateway_lease_${gwCheck.reason}`;
            terminationLeaseInvalidated = true;
          } else {
            const alreadyRefreshed =
              (gwCheck.reason === "no_active_lease" || gwCheck.reason === "lease_id_mismatch") &&
              shouldKeepBridgeAfterInactiveGatewayCheck({
                gwCheck,
                previousLeaseId: inspected.health.lease_id,
                currentHealth: recheck.health,
              });
            if (!alreadyRefreshed && recheck.health.lease_refreshing) {
              shouldTerminateAndReacquire = true;
              terminationReason = "gateway_lease_stale_refresh";
              terminationLeaseInvalidated = true;
            } else if (!alreadyRefreshed) {
              // Refresh the lease IN-PLACE during /attach so existing open `agy` windows keep their proxy port.
              needAttachLeaseRefresh = true;
            }
          }
        } else if (
          inspected.health.active_sessions === 0 &&
          isSharedBridgeVersionOutdated(
            inspected.health.cli_version ?? inspected.record.cli_version,
            currentVersion,
          )
        ) {
          shouldTerminateAndReacquire = true;
          terminationReason = "cli_version_upgrade";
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
                refresh_lease: needAttachLeaseRefresh || undefined,
              },
              timeoutMs: BRIDGE_ATTACH_CLIENT_TIMEOUT_MS,
            });
          } catch {
            const recheck = await probeSharedBridgeHealthDetailed(inspected.record);
            if (recheck.state === "healthy" && recheck.health) {
              if (isFreshLeaseRefresh(recheck.health, Date.now())) {
                throw new Error("本机坐席共享桥正在刷新坐席租约，请稍后重试。");
              }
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
            if (
              needAttachLeaseRefresh &&
              resp.data.bridge.lease_id === inspected.health.lease_id &&
              gwCheck.state === "inactive" &&
              gwCheck.activeLeaseId !== resp.data.bridge.lease_id
            ) {
              // Legacy pre-0.3.105 daemon ignored `refresh_lease: true` and returned its stale inactive lease.
              emitProgress("restarting_bridge");
              await terminateInvalidatedSharedBridge({
                homeDir: creds.homeDir,
                stateDir: creds.stateDir,
                record: inspected.record,
                reason: "legacy_daemon_stale_lease",
                leaseInvalidated: true,
              });
              return { retry: true as const, dyingPid: inspected.record.pid };
            }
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
          if (needAttachLeaseRefresh && (resp.status === 404 || resp.status >= 500)) {
            emitProgress("restarting_bridge");
            await terminateInvalidatedSharedBridge({
              homeDir: creds.homeDir,
              stateDir: creds.stateDir,
              record: inspected.record,
              reason: `attach_refresh_http_${resp.status}`,
              leaseInvalidated: true,
            });
            return { retry: true as const, dyingPid: inspected.record.pid };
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

      const staleList =
        inspected.status === "stale"
          ? inspected.staleRecords?.length
            ? inspected.staleRecords
            : inspected.record
              ? [inspected.record]
              : []
          : [];

      let lockInfo = readSeatLockInfo(creds.homeDir);
      if (
        lockInfo &&
        (await isStaleUnverifiedSharedBridgeLock(creds.homeDir, lockInfo, { candidateRecords: staleList }))
      ) {
        safeUnlinkStaleSeatLock(creds.homeDir, lockInfo.pid, lockInfo.instance_id);
        lockInfo = readSeatLockInfo(creds.homeDir);
      }
      if (lockInfo && lockInfo.alive) {
        const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
        const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";
        const sameGateway = Boolean(lockInfo.gateway && lockInfo.gateway === expectedGateway);
        const sameIdentity = Boolean(lockInfo.identity && expectedIdentity && lockInfo.identity === expectedIdentity);
        if (lockInfo.mode === "shared-bridge" && sameGateway && sameIdentity && lockInfo.pid !== process.pid) {
          const exited = await waitForPidExit(lockInfo.pid, BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS, 40);
          const curLock = readSeatLockInfo(creds.homeDir);
          const stillSameLock = Boolean(
            curLock &&
              curLock.pid === lockInfo.pid &&
              curLock.mode === "shared-bridge" &&
              (!lockInfo.instance_id || curLock.instance_id === lockInfo.instance_id),
          );
          if (!exited && stillSameLock && isPidAlive(lockInfo.pid)) {
            try { process.kill(lockInfo.pid, "SIGTERM"); } catch { /* ignore */ }
            const termExited = await waitForPidExit(lockInfo.pid, BRIDGE_KILL_TERMINATE_TIMEOUT_MS, 40);
            if (!termExited && isPidAlive(lockInfo.pid)) {
              try { process.kill(lockInfo.pid, "SIGKILL"); } catch { /* ignore */ }
              await waitForPidExit(lockInfo.pid, BRIDGE_SIGKILL_WAIT_TIMEOUT_MS, 40);
            }
          }
          if (!isPidAlive(lockInfo.pid)) {
            safeUnlinkStaleSeatLock(creds.homeDir, lockInfo.pid, lockInfo.instance_id);
          }
          lockInfo = readSeatLockInfo(creds.homeDir);
        }
      }
      if (lockInfo && lockInfo.alive) {
        const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
        const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";
        const sameGateway = Boolean(lockInfo.gateway && lockInfo.gateway === expectedGateway);
        const sameIdentity = Boolean(lockInfo.identity && expectedIdentity && lockInfo.identity === expectedIdentity);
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

      if (inspected.status === "stale") {
        // Clean stale bridge records only AFTER lock verification/termination above: the
        // `isStaleUnverifiedSharedBridgeLock` retry loop needs the record to probe `/health`
        // multiple times, and live/exiting daemons must keep their record until they drain.
        for (const staleRec of staleList) {
          cleanupSharedBridgeCandidate(creds.homeDir, creds.stateDir, staleRec);
        }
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

    if (!outcome.retry) return outcome.handle;
    await waitForPidExit(outcome.dyingPid, BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS, 50);
  }

  throw new Error("本机坐席共享桥正在关闭，请重新尝试启动窗口。");
}
