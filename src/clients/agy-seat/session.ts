import { RESCUE_RESTORE_CMD, RESCUE_RESTORE_UNTRACED_CMD } from "./constants";
import { canonicalizeSeatPath, sha256Hex } from "./fs-util";
import {
  computeSeatOwnerHash,
  formatForeignSeatMessage,
  isSameSeatOwner,
  resolveSeatBackupStateDir,
  seatLockPath,
  seatReceiptPath,
} from "./ownership";
import {
  acquireSeatLock,
  isPidAlive,
  readSeatLockInfo,
  type SeatLockInfo,
  type SeatProcessLock,
} from "./session-lock";
import { mutateSeatStateFile, readSeatStateFile } from "./state-store";
import {
  classifyUpstreamStatus,
  type UpstreamClassification,
  type UpstreamClassificationEvent,
} from "./status-classifier";
import {
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  UntracedSeatPlaceholderError,
} from "./storage";

export {
  acquireSeatLock,
  classifyUpstreamStatus,
  isPidAlive,
  readSeatLockInfo,
  seatLockPath,
  seatReceiptPath,
  type SeatLockInfo,
  type SeatProcessLock,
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

export class ForeignSeatOwnerError extends Error {
  constructor(message = "当前登录文件属于本机另一坐席配置，请在原持席终端操作。") {
    super(message);
    this.name = "ForeignSeatOwnerError";
  }
}

export class PendingSeatReceiptError extends Error {
  constructor(
    message = `本终端仍有未确认归还的坐席回执，请先使用原 Tako 登录执行 \`tako agy seat release\`；若远端租约已失效，可先用 \`tako agy seat status\` 核对后执行 \`${RESCUE_RESTORE_CMD}\`。`,
  ) {
    super(message);
    this.name = "PendingSeatReceiptError";
  }
}

export function readSeatReceiptState(homeDir: string): SeatReceiptReadState {
  const st = readSeatStateFile(homeDir);
  if (st.status === "corrupt") return { status: "corrupt", receipt: null, path: st.path };
  if (st.status === "missing" || !st.doc?.receipt) {
    return { status: "missing", receipt: null, path: st.path };
  }
  return { status: "valid", receipt: st.doc.receipt, path: st.path };
}

export function readSeatReceipt(homeDir: string): SeatSessionReceipt | null {
  const state = readSeatReceiptState(homeDir);
  if (state.status === "missing") return null;
  if (state.status === "valid") return state.receipt;
  throw new ForeignSeatOwnerError(
    `本机坐席回执已损坏或不属于此配置（${state.path}）。确认无活跃坐席进程后，可执行 \`${RESCUE_RESTORE_UNTRACED_CMD}\` 清理恢复。`,
  );
}

export function writeSeatReceipt(homeDir: string, receipt: SeatSessionReceipt): void {
  mutateSeatStateFile(homeDir, (doc) => ({ ...doc, receipt }));
}

export function clearSeatReceipt(homeDir: string): void {
  mutateSeatStateFile(homeDir, (doc) => {
    const next = { ...doc };
    delete next.receipt;
    return next;
  });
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
          `坐席网关与本终端未归还租约不匹配，请使用原网关地址或先归还坐席；若确认原租约已失效，可执行 \`${RESCUE_RESTORE_CMD}\`。`,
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

  if (!sameGateway) throw new Error("坐席网关不匹配，请使用领席时的网关地址。");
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
