import { RESCUE_RESTORE_CMD, RESCUE_RESTORE_UNTRACED_CMD } from "./constants";
import { sha256Hex } from "./fs-util";
import { describeReceiptSource, isSameSeatOwner } from "./ownership";
import { readSeatLockInfo, readSeatReceiptState } from "./session";
import { findLiveSharedBridgeRecord } from "./shared-bridge-state";
import { isPlaceholderOwnedByStateDir, readLivePlaceholderTokens } from "./storage";

export type LocalSeatHealthStatus =
  | "ok"
  | "shared_reusable"
  | "stale_cleanable"
  | "corrupt_receipt"
  | "foreign_conflict"
  | "pending_other_account"
  | "gateway_mismatch";

export interface LocalSeatHealth {
  status: LocalSeatHealthStatus;
  hasLivePlaceholder: boolean;
  hasReceipt: boolean;
  activeLockPid?: number;
  receiptStateDir?: string;
  receiptOwnerPrefix?: string;
  message?: string;
  recoveryCommand?: string;
}

export function inspectLocalSeatHealth(opts: {
  homeDir: string;
  stateDir: string;
  gatewayUrl: string;
  takoToken: string;
}): LocalSeatHealth {
  try {
    const live = readLivePlaceholderTokens(opts.homeDir);
    const hasLivePlaceholder = live.hashes.length > 0;
    const lockInfo = readSeatLockInfo(opts.homeDir);
    const activeLockPid =
      lockInfo && lockInfo.alive && lockInfo.pid !== process.pid ? lockInfo.pid : undefined;
    const receiptState = readSeatReceiptState(opts.homeDir);

    if (receiptState.status === "corrupt") {
      if (!activeLockPid && !hasLivePlaceholder) {
        return { status: "stale_cleanable", hasLivePlaceholder: false, hasReceipt: true };
      }
      const cmd = hasLivePlaceholder ? RESCUE_RESTORE_UNTRACED_CMD : RESCUE_RESTORE_CMD;
      return {
        status: "corrupt_receipt",
        hasLivePlaceholder,
        hasReceipt: true,
        activeLockPid,
        message: `检测到损坏的本地坐席回执，可执行 \`${cmd}\` 修复。`,
        recoveryCommand: cmd,
      };
    }

    const receipt = receiptState.receipt;
    if (!receipt) {
      if (live.hasMismatch || (hasLivePlaceholder && !isPlaceholderOwnedByStateDir(opts.homeDir, opts.stateDir))) {
        const cmd = "tako agy seat restore-personal --claim-untraced";
        return {
          status: "foreign_conflict",
          hasLivePlaceholder: true,
          hasReceipt: false,
          activeLockPid,
          message: `检测到未归属的本地坐席占位凭证，可执行 \`${cmd}\` 清理。`,
          recoveryCommand: cmd,
        };
      }
      return { status: "ok", hasLivePlaceholder, hasReceipt: false, activeLockPid };
    }

    const gatewayHash = sha256Hex(opts.gatewayUrl.replace(/\/+$/, ""));
    const identityHash = opts.takoToken ? sha256Hex(opts.takoToken) : "";
    const sameOwner = isSameSeatOwner(receipt.owner, opts.stateDir, opts.homeDir);
    const sameGateway = receipt.gateway === gatewayHash;
    const sameIdentity = Boolean(receipt.identity && identityHash && receipt.identity === identityHash);
    const base = {
      hasLivePlaceholder,
      hasReceipt: true,
      activeLockPid,
      receiptStateDir: receipt.state_dir,
      receiptOwnerPrefix: receipt.owner.slice(0, 12),
    };

    if (sameIdentity && sameGateway) {
      const bridgeRec = findLiveSharedBridgeRecord(opts.homeDir, opts.stateDir);
      return { ...base, status: bridgeRec && activeLockPid ? "shared_reusable" : "ok" };
    }
    if (!sameOwner && !activeLockPid && !hasLivePlaceholder) {
      return { ...base, status: "stale_cleanable" };
    }
    if (sameOwner && !sameGateway) {
      return {
        ...base,
        status: "gateway_mismatch",
        message: `本地坐席回执与当前网关不一致，可执行 \`${RESCUE_RESTORE_CMD}\` 清理或切回原网关。`,
        recoveryCommand: RESCUE_RESTORE_CMD,
      };
    }
    if (sameOwner && receipt.identity && !sameIdentity) {
      return {
        ...base,
        status: "pending_other_account",
        message: `本地存在另一 Tako 账号的未归还坐席回执，可执行 \`${RESCUE_RESTORE_CMD}\` 清理恢复。`,
        recoveryCommand: RESCUE_RESTORE_CMD,
      };
    }

    const cmd = hasLivePlaceholder ? RESCUE_RESTORE_UNTRACED_CMD : RESCUE_RESTORE_CMD;
    return {
      ...base,
      status: "foreign_conflict",
      message: activeLockPid
        ? `另一坐席进程正在运行（PID ${activeLockPid}），关闭原窗口后即可继续。`
        : `本地存在另一坐席配置残留回执（${describeReceiptSource(receipt)}），可执行 \`${cmd}\` 自救。`,
      recoveryCommand: activeLockPid ? undefined : cmd,
    };
  } catch {
    return { status: "ok", hasLivePlaceholder: false, hasReceipt: false };
  }
}
