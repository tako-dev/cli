import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  atomicWriteFile,
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  sha256Hex,
  UntracedSeatPlaceholderError,
} from "./storage";
import {
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  formatForeignSeatMessage,
  isSameSeatOwner,
  resolveSeatBackupStateDir,
  seatLockPath,
  seatReceiptPath,
} from "./ownership";
import {
  classifyUpstreamStatus,
  type UpstreamClassification,
  type UpstreamClassificationEvent,
} from "./status-classifier";

export {
  classifyUpstreamStatus,
  seatLockPath,
  seatReceiptPath,
  type UpstreamClassification,
  type UpstreamClassificationEvent,
};

export interface SeatSessionReceipt {
  owner: string;
  state_dir?: string;
  gateway: string;
  token_hash: string;
  identity: string;
  client_kind: string;
  device_fingerprint: string;
  lease_id?: number;
  account_code?: string;
}

export interface SeatReceiptReadState {
  status: "missing" | "valid" | "corrupt";
  receipt: SeatSessionReceipt | null;
  path: string;
}

export interface SeatProcessLock {
  readonly lockPath: string;
  release(): void;
}

export class ForeignSeatOwnerError extends Error {
  constructor(message = "当前登录文件属于本机另一坐席配置，请在原持席终端操作。") {
    super(message);
    this.name = "ForeignSeatOwnerError";
  }
}

export class PendingSeatReceiptError extends Error {
  constructor(
    message = "本终端仍有未确认归还的坐席回执，请先使用原 Tako 登录执行 `tako agy seat release`；若远端租约已失效，可先用 `tako agy seat status` 核对后执行 `tako agy seat restore-personal --forget-lease`。",
  ) {
    super(message);
    this.name = "PendingSeatReceiptError";
  }
}

export interface SeatLockInfo {
  pid: number;
  alive: boolean;
  mode?: string;
  owner?: string;
  state_dir?: string;
  gateway?: string;
  identity?: string;
  instance_id?: string;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists under another user/sandbox
    return code === "EPERM";
  }
}

export function readSeatLockInfo(homeDir: string): SeatLockInfo | null {
  const lockPath = seatLockPath(homeDir);
  if (!existsSync(lockPath)) return null;
  try {
    const raw = readFileSync(lockPath, "utf8");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as {
      pid?: number;
      mode?: string;
      owner?: string;
      state_dir?: string;
      gateway?: string;
      identity?: string;
      instance_id?: string;
    };
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      alive: isPidAlive(parsed.pid),
      mode: typeof parsed.mode === "string" ? parsed.mode : undefined,
      owner: typeof parsed.owner === "string" ? parsed.owner : undefined,
      state_dir: typeof parsed.state_dir === "string" ? parsed.state_dir : undefined,
      gateway: typeof parsed.gateway === "string" ? parsed.gateway : undefined,
      identity: typeof parsed.identity === "string" ? parsed.identity : undefined,
      instance_id: typeof parsed.instance_id === "string" ? parsed.instance_id : undefined,
    };
  } catch {
    return null;
  }
}

export function acquireSeatLock(
  homeDir: string,
  meta?: {
    mode?: string;
    owner?: string;
    state_dir?: string;
    gateway?: string;
    identity?: string;
    instance_id?: string;
  },
): SeatProcessLock {
  const lockPath = seatLockPath(homeDir);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({
            pid: process.pid,
            created_at: new Date().toISOString(),
            ...(meta?.mode ? { mode: meta.mode } : {}),
            ...(meta?.owner ? { owner: meta.owner } : {}),
            ...(meta?.state_dir ? { state_dir: meta.state_dir } : {}),
            ...(meta?.gateway ? { gateway: meta.gateway } : {}),
            ...(meta?.identity ? { identity: meta.identity } : {}),
            ...(meta?.instance_id ? { instance_id: meta.instance_id } : {}),
          }) + "\n",
          {
            encoding: "utf8",
          },
        );
      } finally {
        closeSync(fd);
      }
      let released = false;
      return {
        lockPath,
        release() {
          if (released) return;
          released = true;
          try {
            const raw = readFileSync(lockPath, "utf8");
            const parsed = JSON.parse(raw) as { pid?: number };
            if (parsed.pid === process.pid) {
              unlinkSync(lockPath);
            }
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      // Check for stale lock from a dead process (or an abandoned 0-byte crash lock >30s old)
      let stale = false;
      let existingMode = "";
      try {
        const raw = readFileSync(lockPath, "utf8");
        if (!raw.trim()) {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 30_000) {
            stale = true;
          }
        } else {
          const parsed = JSON.parse(raw) as { pid?: number; mode?: string };
          if (typeof parsed.mode === "string") existingMode = parsed.mode;
          if (
            typeof parsed.pid !== "number" ||
            !Number.isInteger(parsed.pid) ||
            parsed.pid <= 0 ||
            !isPidAlive(parsed.pid)
          ) {
            stale = true;
          }
        }
      } catch {
        try {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 5_000) stale = true;
        } catch {
          stale = false;
        }
      }
      if (stale && attempt === 0) {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore race
        }
        continue;
      }
      if (existingMode === "shared-bridge") {
        throw new Error(
          "本机仍有 Antigravity 云端坐席窗口正在运行，请先关闭全部坐席窗口后再归还或恢复个人登录态。",
        );
      }
      throw new Error("本机 Antigravity 坐席登录文件正被另一坐席进程占用，请等待退出或先归还。");
    }
  }
  throw new Error("无法获取本机 Antigravity 坐席进程锁。");
}

export function readSeatReceiptState(homeDir: string): SeatReceiptReadState {
  const path = seatReceiptPath(homeDir);
  if (!existsSync(path)) return { status: "missing", receipt: null, path };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SeatSessionReceipt;
    if (
      parsed &&
      typeof parsed.owner === "string" &&
      parsed.owner.length === 64 &&
      typeof parsed.gateway === "string" &&
      parsed.gateway.length === 64 &&
      typeof parsed.token_hash === "string" &&
      parsed.token_hash.length === 64
    ) {
      return { status: "valid", receipt: parsed, path };
    }
  } catch {
    // corrupted receipt handled below
  }
  return { status: "corrupt", receipt: null, path };
}

export function readSeatReceipt(homeDir: string): SeatSessionReceipt | null {
  const state = readSeatReceiptState(homeDir);
  if (state.status === "missing") return null;
  if (state.status === "valid") return state.receipt;
  throw new ForeignSeatOwnerError(
    `本机坐席回执已损坏或不属于此配置（${state.path}）。确认无活跃坐席进程后，可执行 \`tako agy seat restore-personal --forget-lease --claim-untraced\` 清理恢复。`,
  );
}

export function writeSeatReceipt(homeDir: string, receipt: SeatSessionReceipt): void {
  atomicWriteFile(seatReceiptPath(homeDir), JSON.stringify(receipt, null, 2) + "\n", 0o600);
}

export function clearSeatReceipt(homeDir: string): void {
  const path = seatReceiptPath(homeDir);
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

export function buildSeatReceipt(opts: {
  stateDir: string;
  homeDir?: string;
  gatewayUrl: string;
  leaseToken: string;
  takoToken: string;
  clientKind: string;
  deviceFingerprint: string;
  leaseId?: number;
  accountCode?: string;
}): SeatSessionReceipt {
  const canonicalStateDir = canonicalizeSeatPath(opts.stateDir, opts.homeDir);
  return {
    owner: computeSeatOwnerHash(canonicalStateDir, opts.homeDir),
    state_dir: canonicalStateDir,
    gateway: sha256Hex(opts.gatewayUrl.replace(/\/+$/, "")),
    token_hash: sha256Hex(opts.leaseToken),
    identity: opts.takoToken ? sha256Hex(opts.takoToken) : "",
    client_kind: opts.clientKind,
    device_fingerprint: opts.deviceFingerprint,
    lease_id: opts.leaseId,
    account_code: opts.accountCode,
  };
}

/**
 * Validates that this terminal/config may start or continue a seat session without clobbering
 * another account's active seat or silently overwriting an unresolved pending release receipt.
 * Same-machine + same-Tako-account + same-gateway launches across different entries/stateDirs
 * share continuity seamlessly; dead stale foreign/corrupt receipts with zero live placeholders
 * self-heal automatically.
 */
export function validateSessionContinuity(opts: {
  homeDir: string;
  stateDir: string;
  gatewayUrl: string;
  takoToken: string;
}): {
  receipt: SeatSessionReceipt | null;
  proofToken?: string;
  expectedTokenHash?: string;
  backupStateDir?: string;
} {
  const gatewayHash = sha256Hex(opts.gatewayUrl.replace(/\/+$/, ""));
  const identityHash = opts.takoToken ? sha256Hex(opts.takoToken) : "";
  const live = readLivePlaceholderTokens(opts.homeDir);
  const lockInfo = readSeatLockInfo(opts.homeDir);
  const hasOtherLiveProcess = Boolean(lockInfo && lockInfo.alive && lockInfo.pid !== process.pid);
  const activePid = hasOtherLiveProcess ? lockInfo?.pid : undefined;
  const receiptState = readSeatReceiptState(opts.homeDir);

  if (receiptState.status === "corrupt") {
    if (!hasOtherLiveProcess && live.hashes.length === 0) {
      clearSeatReceipt(opts.homeDir);
    } else {
      throw new ForeignSeatOwnerError(
        formatForeignSeatMessage({
          homeDir: opts.homeDir,
          currentStateDir: opts.stateDir,
          activePid,
          reason: "corrupt",
          needClaimUntraced: live.hashes.length > 0,
        }),
      );
    }
  }

  let receipt = receiptState.receipt;
  if (receipt) {
    const sameOwner = isSameSeatOwner(receipt.owner, opts.stateDir, opts.homeDir);
    const sameGateway = receipt.gateway === gatewayHash;
    const sameIdentity = Boolean(receipt.identity && identityHash && receipt.identity === identityHash);

    if (sameIdentity && sameGateway) {
      const backupStateDir = resolveSeatBackupStateDir(opts.homeDir, opts.stateDir, receipt);
      if (live.hashes.length === 0) {
        return { receipt, proofToken: undefined, expectedTokenHash: receipt.token_hash, backupStateDir: opts.stateDir };
      }
      if (!live.hasMismatch && live.hashes[0] === receipt.token_hash) {
        return { receipt, proofToken: live.tokens[0], expectedTokenHash: receipt.token_hash, backupStateDir };
      }
      if (!hasOtherLiveProcess) {
        const matchingToken = live.tokens.find((tok) => sha256Hex(tok) === receipt!.token_hash);
        if (matchingToken) {
          return { receipt, proofToken: matchingToken, expectedTokenHash: receipt.token_hash, backupStateDir };
        }
        if (
          !live.hasMismatch &&
          (isPlaceholderOwnedByStateDir(opts.homeDir, opts.stateDir) ||
            (receipt.state_dir && isPlaceholderOwnedByStateDir(opts.homeDir, receipt.state_dir)))
        ) {
          return { receipt, proofToken: undefined, expectedTokenHash: receipt.token_hash, backupStateDir };
        }
      }
      throw new ForeignSeatOwnerError(
        formatForeignSeatMessage({
          homeDir: opts.homeDir,
          currentStateDir: opts.stateDir,
          receipt,
          activePid,
          reason: "placeholder_mismatch",
          needClaimUntraced: true,
        }),
      );
    }

    if (sameOwner) {
      if (!sameGateway) {
        throw new Error(
          "坐席网关与本终端未归还租约不匹配，请使用原网关地址或先归还坐席；若确认原租约已失效，可执行 `tako agy seat restore-personal --forget-lease`。",
        );
      }
      if (receipt.identity && (!identityHash || receipt.identity !== identityHash)) {
        throw new PendingSeatReceiptError();
      }
      if (live.hasMismatch || (live.hashes.length > 0 && live.hashes[0] !== receipt.token_hash)) {
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir: opts.homeDir,
            currentStateDir: opts.stateDir,
            receipt,
            activePid,
            reason: "placeholder_mismatch",
            needClaimUntraced: true,
          }),
        );
      }
      return {
        receipt,
        proofToken: live.tokens[0],
        expectedTokenHash: receipt.token_hash,
        backupStateDir: opts.stateDir,
      };
    }

    // Foreign stateDir and different account/gateway: stale dead receipt with zero placeholders self-heals.
    if (!hasOtherLiveProcess && live.hashes.length === 0) {
      clearSeatReceipt(opts.homeDir);
      receipt = null;
    } else if (!hasOtherLiveProcess && !live.hasMismatch && live.hashes[0] !== receipt.token_hash) {
      receipt = null;
    } else {
      throw new ForeignSeatOwnerError(
        formatForeignSeatMessage({
          homeDir: opts.homeDir,
          currentStateDir: opts.stateDir,
          receipt,
          activePid,
          reason: live.hasMismatch ? "placeholder_mismatch" : "foreign_owner",
          needClaimUntraced: live.hashes.length > 0,
        }),
      );
    }
  }

  if (live.hasMismatch) {
    throw new ForeignSeatOwnerError(
      formatForeignSeatMessage({
        homeDir: opts.homeDir,
        currentStateDir: opts.stateDir,
        activePid,
        reason: "placeholder_mismatch",
        needClaimUntraced: true,
      }),
    );
  }

  if (live.hashes.length > 0 && !isPlaceholderOwnedByStateDir(opts.homeDir, opts.stateDir)) {
    throw new UntracedSeatPlaceholderError();
  }

  return {
    receipt: null,
    proofToken: live.tokens[0],
    expectedTokenHash: live.hashes[0],
    backupStateDir: opts.stateDir,
  };
}

/**
 * Reads active live placeholder proof for `tako agy seat switch` without taking the exclusive
 * session lock (allowing manual zero-restart switching while `start` or `bridge` is running).
 */
export function readSwitchProof(opts: {
  homeDir: string;
  stateDir: string;
  gatewayUrl: string;
  takoToken: string;
}): {
  leaseToken: string;
  clientKind: string;
  deviceFingerprint: string;
  leaseId?: number;
  accountCode?: string;
} {
  const receipt = readSeatReceipt(opts.homeDir);
  if (!receipt) {
    throw new Error("本终端未找到有效坐席回执，请先在本终端启动 `tako agy seat` 后再换席。");
  }
  const sameOwner = isSameSeatOwner(receipt.owner, opts.stateDir, opts.homeDir);
  const sameGateway = receipt.gateway === sha256Hex(opts.gatewayUrl.replace(/\/+$/, ""));
  const identityHash = opts.takoToken ? sha256Hex(opts.takoToken) : "";
  const sameIdentity = Boolean(receipt.identity && identityHash && receipt.identity === identityHash);

  if (!sameGateway) {
    throw new Error("坐席网关不匹配，请使用领席时的网关地址。");
  }
  if (receipt.identity && !sameIdentity) {
    if (sameOwner) throw new PendingSeatReceiptError();
    throw new ForeignSeatOwnerError(
      formatForeignSeatMessage({
        homeDir: opts.homeDir,
        currentStateDir: opts.stateDir,
        receipt,
        reason: "foreign_owner",
        needClaimUntraced: true,
      }),
    );
  }
  if (!sameOwner && !sameIdentity) {
    throw new ForeignSeatOwnerError(
      formatForeignSeatMessage({
        homeDir: opts.homeDir,
        currentStateDir: opts.stateDir,
        receipt,
        reason: "foreign_owner",
        needClaimUntraced: true,
      }),
    );
  }
  if (!receipt.client_kind?.trim()) {
    throw new Error("无法确认本终端的客户端类型，请先在本终端启动坐席后再换席。");
  }

  const live = readLivePlaceholderTokens(opts.homeDir);
  const matchingToken = live.tokens.find((tok) => sha256Hex(tok) === receipt.token_hash);
  if (live.hasMismatch && !(sameIdentity && matchingToken)) {
    throw new ForeignSeatOwnerError(
      formatForeignSeatMessage({
        homeDir: opts.homeDir,
        currentStateDir: opts.stateDir,
        receipt,
        reason: "placeholder_mismatch",
        needClaimUntraced: true,
      }),
    );
  }
  if (!matchingToken) {
    throw new Error("本终端未检测到匹配的在线坐席占位凭证，请先启动坐席后再换席。");
  }

  return {
    leaseToken: matchingToken,
    clientKind: receipt.client_kind,
    deviceFingerprint: receipt.device_fingerprint,
    leaseId: receipt.lease_id,
    accountCode: receipt.account_code,
  };
}
