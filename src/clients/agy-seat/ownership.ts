import { resolve } from "node:path";
import { RESCUE_RESTORE_CMD, RESCUE_RESTORE_UNTRACED_CMD } from "./constants";
import { canonicalizeSeatPath, sha256Hex } from "./fs-util";
import {
  homeSharedBridgeRecordPath,
  seatLockPath,
  seatReceiptPath,
} from "./state-store";
import {
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  readManifest,
} from "./storage";

export {
  canonicalizeSeatPath,
  homeSharedBridgeRecordPath,
  seatLockPath,
  seatReceiptPath,
};

export interface SeatReceiptIdentityInfo {
  owner: string;
  state_dir?: string;
}

export function computeSeatOwnerHash(stateDir: string, homeDir?: string): string {
  return sha256Hex(canonicalizeSeatPath(stateDir, homeDir));
}

export function isSameSeatOwner(
  ownerHash: string | undefined,
  stateDir: string,
  homeDir?: string,
): boolean {
  if (!ownerHash) return false;
  if (ownerHash === computeSeatOwnerHash(stateDir, homeDir)) return true;
  // Backward compatibility for receipts written before symlink/canonical path normalization.
  return ownerHash === sha256Hex(resolve(stateDir));
}

/**
 * Resolves the stateDir that owns personal backups for currently installed placeholder tokens.
 * When the same Tako account reuses or restores a seat started from another TAKO_HOME/client entry,
 * keeping backup/manifest operations anchored to `receipt.state_dir` preserves lossless personal restore.
 */
export function resolveSeatBackupStateDir(
  homeDir: string,
  preferredStateDir: string,
  receipt: SeatReceiptIdentityInfo | null,
): string {
  const live = readLivePlaceholderTokens(homeDir);
  if (live.hashes.length === 0) return preferredStateDir;
  if (isPlaceholderOwnedByStateDir(homeDir, preferredStateDir)) {
    return preferredStateDir;
  }
  if (receipt?.state_dir?.trim()) {
    const receiptDir = canonicalizeSeatPath(receipt.state_dir, homeDir);
    if (isPlaceholderOwnedByStateDir(homeDir, receiptDir) || readManifest(receiptDir) !== null) {
      return receiptDir;
    }
  }
  return preferredStateDir;
}

export function describeReceiptSource(receipt: SeatReceiptIdentityInfo | null | undefined): string {
  if (!receipt) return "未知配置";
  if (receipt.state_dir?.trim()) return receipt.state_dir.trim();
  return `owner=${receipt.owner.slice(0, 12)}`;
}

export function formatForeignSeatMessage(opts: {
  homeDir: string;
  currentStateDir: string;
  receipt?: SeatReceiptIdentityInfo | null;
  activePid?: number;
  reason?: "corrupt" | "foreign_owner" | "placeholder_mismatch";
  needClaimUntraced?: boolean;
}): string {
  const receiptFile = seatReceiptPath(opts.homeDir);
  const currentCanonical = canonicalizeSeatPath(opts.currentStateDir, opts.homeDir);
  const rescueCmd = opts.needClaimUntraced ? RESCUE_RESTORE_UNTRACED_CMD : RESCUE_RESTORE_CMD;

  if (opts.activePid) {
    const source = opts.receipt ? `（来源配置：${describeReceiptSource(opts.receipt)}）` : "";
    return `本机 Antigravity 坐席登录文件正被另一活跃坐席进程占用（PID ${opts.activePid}）${source}，当前配置：${currentCanonical}。请先关闭原坐席窗口后再试。`;
  }

  if (opts.reason === "corrupt") {
    return `本机坐席回执已损坏（回执文件：${receiptFile}，当前配置：${currentCanonical}）。确认本机无活跃坐席进程后，请执行 \`${rescueCmd}\` 清理恢复。`;
  }

  if (opts.reason === "placeholder_mismatch") {
    const source = opts.receipt ? `，回执归属：${describeReceiptSource(opts.receipt)}` : "";
    return `检测到本机坐席占位登录文件与回执不一致（当前配置：${currentCanonical}${source}，回执文件：${receiptFile}）。确认本机无活跃坐席进程后，请执行 \`${rescueCmd}\` 清理残留占位与回执。`;
  }

  const source = describeReceiptSource(opts.receipt);
  return `当前登录文件属于本机另一坐席配置（回执归属：${source}，当前配置：${currentCanonical}，回执文件：${receiptFile}）。确认本机无活跃坐席进程后，可在原配置操作，或执行 \`${rescueCmd}\` 清理恢复。`;
}
