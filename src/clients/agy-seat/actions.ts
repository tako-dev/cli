import { formatSeatError } from "./cli-args";
import { sha256Hex } from "./fs-util";
import {
  buildDeviceFingerprint,
  releaseSeat,
  releaseSeatByReceipt,
  switchSeat,
  verifySwitchReceipt,
  type ReleaseSeatResponse,
  type ResolvedSeatCredentials,
  type SwitchSeatResponse,
} from "./gateway-client";
import {
  formatForeignSeatMessage,
  isSameSeatOwner,
  resolveSeatBackupStateDir,
} from "./ownership";
import { restorePersonalOrClearPlaceholder } from "./placeholder-manager";
import {
  acquireSeatLock,
  clearSeatReceipt,
  ForeignSeatOwnerError,
  PendingSeatReceiptError,
  readSeatReceipt,
  readSeatReceiptState,
  readSwitchProof,
  writeSeatReceipt,
} from "./session";
import { stopIdleSharedBridgeOrDescribeActive } from "./shared-bridge";
import { migrateLegacySeatState } from "./state-store";
import {
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  UntracedSeatPlaceholderError,
  type RestoreResult,
} from "./storage";

export interface SeatRestorePersonalOptions {
  claimUntraced?: boolean;
  forgetLease?: boolean;
  stopSharedBridgeFn?: typeof stopIdleSharedBridgeOrDescribeActive;
}

export interface SeatRestorePersonalOutcome {
  result: RestoreResult;
  forgotLease: boolean;
}

export async function executeSeatRestorePersonal(
  creds: ResolvedSeatCredentials,
  opts: SeatRestorePersonalOptions = {},
): Promise<SeatRestorePersonalOutcome> {
  const { homeDir, stateDir } = creds;
  migrateLegacySeatState(homeDir, stateDir);
  const claimUntraced = Boolean(opts.claimUntraced);
  const forgetLeaseFlag = Boolean(opts.forgetLease);
  const stopBridge = opts.stopSharedBridgeFn ?? stopIdleSharedBridgeOrDescribeActive;

  let lock: ReturnType<typeof acquireSeatLock> | null = null;
  try {
    const bridgeState = await stopBridge(stateDir, homeDir);
    if (bridgeState.activeSessions > 0) {
      throw new Error(
        `当前本机仍有 ${bridgeState.activeSessions} 个 Antigravity 云端坐席窗口正在运行，请先关闭全部窗口后再恢复个人登录态。`,
      );
    }
    lock = acquireSeatLock(homeDir);
    const receiptState = readSeatReceiptState(homeDir);
    const live = readLivePlaceholderTokens(homeDir);
    const gatewayHash = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
    const identityHash = creds.token ? sha256Hex(creds.token) : "";

    if (receiptState.status === "corrupt") {
      if (live.hashes.length > 0 && !claimUntraced && !isPlaceholderOwnedByStateDir(homeDir, stateDir)) {
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir,
            currentStateDir: stateDir,
            reason: "corrupt",
            needClaimUntraced: true,
          }),
        );
      }
      const result = restorePersonalOrClearPlaceholder(homeDir, stateDir, { claimUntraced });
      clearSeatReceipt(homeDir);
      return { result, forgotLease: true };
    }

    const receipt = receiptState.receipt;
    const sameOwner = receipt ? isSameSeatOwner(receipt.owner, stateDir, homeDir) : true;
    const sameAccountAndGateway = Boolean(
      receipt &&
        receipt.gateway === gatewayHash &&
        receipt.identity &&
        identityHash &&
        receipt.identity === identityHash,
    );
    const canManageReceipt = !receipt || sameOwner || sameAccountAndGateway;

    let effectiveStateDir = stateDir;
    let trustedTokenHash: string | undefined;
    let forgotLease = false;

    if (receipt && !canManageReceipt) {
      if (live.hashes.length === 0 && forgetLeaseFlag) {
        forgotLease = true;
      } else if (claimUntraced) {
        effectiveStateDir = resolveSeatBackupStateDir(homeDir, stateDir, receipt);
        forgotLease = forgetLeaseFlag;
      } else {
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir,
            currentStateDir: stateDir,
            receipt,
            reason: "foreign_owner",
            needClaimUntraced: live.hashes.length > 0,
          }),
        );
      }
    } else {
      if (receipt) {
        effectiveStateDir = resolveSeatBackupStateDir(homeDir, stateDir, receipt);
        if (sameAccountAndGateway) trustedTokenHash = receipt.token_hash;
      }
      forgotLease = forgetLeaseFlag;
    }

    const result = restorePersonalOrClearPlaceholder(homeDir, effectiveStateDir, {
      claimUntraced,
      trustedTokenHash,
    });
    if (forgotLease) {
      clearSeatReceipt(homeDir);
    }
    return { result, forgotLease };
  } finally {
    lock?.release();
  }
}

export interface SeatSwitchOptions {
  accountCode?: string;
  inviteCode?: string;
  autoSwitch?: boolean;
  requireActualSwitch?: boolean;
  fetchFn?: typeof fetch;
}

export interface SeatSwitchOutcome {
  response: SwitchSeatResponse;
  verified: { accountCode: string; switched: boolean; alreadySwitched: boolean };
}

export async function executeSeatSwitch(
  creds: ResolvedSeatCredentials,
  opts: SeatSwitchOptions = {},
): Promise<SeatSwitchOutcome> {
  migrateLegacySeatState(creds.homeDir, creds.stateDir);
  const proof = readSwitchProof({
    homeDir: creds.homeDir,
    stateDir: creds.stateDir,
    gatewayUrl: creds.gatewayUrl,
    takoToken: creds.token,
  });
  const targetCode = (opts.accountCode ?? "auto").trim() || "auto";
  const response = await switchSeat(
    creds.gatewayUrl,
    creds.token,
    {
      provider: "gemini",
      account_code: targetCode,
      client_kind: proof.clientKind,
      device_fingerprint: proof.deviceFingerprint || buildDeviceFingerprint(creds.homeDir),
      lease_token: proof.leaseToken,
      from_account_code: proof.accountCode,
      invite_code: opts.inviteCode?.trim() || undefined,
      ...(opts.autoSwitch !== undefined ? { auto_switch: opts.autoSwitch } : {}),
    },
    opts.fetchFn,
  );
  const verified = verifySwitchReceipt(response, {
    provider: "gemini",
    expectedLeaseId: proof.leaseId,
    fromAccountCode: proof.accountCode,
    requireActualSwitch: opts.requireActualSwitch ?? false,
  });
  const existingReceipt = readSeatReceipt(creds.homeDir);
  if (existingReceipt) {
    writeSeatReceipt(creds.homeDir, { ...existingReceipt, account_code: verified.accountCode });
  }
  return { response, verified };
}

export interface SeatReleaseOptions {
  fetchFn?: typeof fetch;
  stopSharedBridgeFn?: typeof stopIdleSharedBridgeOrDescribeActive;
}

export async function executeSeatRelease(
  creds: ResolvedSeatCredentials,
  opts: SeatReleaseOptions = {},
): Promise<ReleaseSeatResponse> {
  migrateLegacySeatState(creds.homeDir, creds.stateDir);
  const stopBridge = opts.stopSharedBridgeFn ?? stopIdleSharedBridgeOrDescribeActive;
  let lock: ReturnType<typeof acquireSeatLock> | null = null;
  try {
    const bridgeState = await stopBridge(creds.stateDir, creds.homeDir);
    if (bridgeState.activeSessions > 0) {
      throw new Error(
        `当前本机仍有 ${bridgeState.activeSessions} 个 Antigravity 云端坐席窗口正在运行，请先关闭全部窗口后再归还坐席。`,
      );
    }
    lock = acquireSeatLock(creds.homeDir);
    const gatewayHash = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
    const identityHash = creds.token ? sha256Hex(creds.token) : "";
    const receiptState = readSeatReceiptState(creds.homeDir);
    const live = readLivePlaceholderTokens(creds.homeDir);

    if (receiptState.status === "corrupt") {
      throw new ForeignSeatOwnerError(
        formatForeignSeatMessage({
          homeDir: creds.homeDir,
          currentStateDir: creds.stateDir,
          reason: "corrupt",
          needClaimUntraced: live.hashes.length > 0,
        }),
      );
    }

    const receipt = receiptState.receipt;
    let res: ReleaseSeatResponse;
    if (receipt) {
      const sameOwner = isSameSeatOwner(receipt.owner, creds.stateDir, creds.homeDir);
      const sameGateway = receipt.gateway === gatewayHash;
      const sameIdentity = Boolean(receipt.identity && identityHash && receipt.identity === identityHash);
      if (!sameGateway) {
        throw new Error("坐席网关不匹配，请使用领席时的网关地址执行归还。");
      }
      if (receipt.identity && !sameIdentity) {
        if (sameOwner) throw new PendingSeatReceiptError();
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir: creds.homeDir,
            currentStateDir: creds.stateDir,
            receipt,
            reason: "foreign_owner",
            needClaimUntraced: live.hashes.length > 0,
          }),
        );
      }
      if (!sameOwner && !sameIdentity) {
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir: creds.homeDir,
            currentStateDir: creds.stateDir,
            receipt,
            reason: "foreign_owner",
            needClaimUntraced: live.hashes.length > 0,
          }),
        );
      }

      const matchingToken = live.tokens.find((tok) => sha256Hex(tok) === receipt.token_hash);
      if (live.tokens.length > 0 && !matchingToken) {
        throw new ForeignSeatOwnerError(
          formatForeignSeatMessage({
            homeDir: creds.homeDir,
            currentStateDir: creds.stateDir,
            receipt,
            reason: "placeholder_mismatch",
            needClaimUntraced: true,
          }),
        );
      }
      if (matchingToken) {
        res = await releaseSeat(
          creds.gatewayUrl,
          creds.token,
          { leaseToken: matchingToken, provider: "gemini" },
          opts.fetchFn,
        );
      } else {
        res = await releaseSeatByReceipt(
          creds.gatewayUrl,
          creds.token,
          {
            provider: "gemini",
            device_fingerprint: receipt.device_fingerprint || buildDeviceFingerprint(creds.homeDir),
            expected_token_hash: receipt.token_hash,
          },
          opts.fetchFn,
        );
      }
      if (!res.ok || !res.released) {
        throw new Error(
          "网关未确认归还原租约（可能已过期或由其他终端持有），请先运行 `tako agy seat status` 核对；若确认已无活跃席位，可执行 `tako agy seat restore-personal --forget-lease` 还原本地登录态。",
        );
      }
      const backupStateDir = resolveSeatBackupStateDir(creds.homeDir, creds.stateDir, receipt);
      let restoreErr: unknown = null;
      try {
        restorePersonalOrClearPlaceholder(creds.homeDir, backupStateDir, {
          claimUntraced: live.hasMismatch,
          trustedTokenHash: sameIdentity ? receipt.token_hash : undefined,
        });
      } catch (err) {
        restoreErr = err;
      }
      clearSeatReceipt(creds.homeDir);
      if (restoreErr) {
        throw new Error(`云端坐席已归还，但本地个人登录恢复失败，请执行 restore-personal: ${formatSeatError(restoreErr)}`);
      }
      return res;
    }

    if (live.hasMismatch) {
      throw new ForeignSeatOwnerError(
        formatForeignSeatMessage({
          homeDir: creds.homeDir,
          currentStateDir: creds.stateDir,
          reason: "placeholder_mismatch",
          needClaimUntraced: true,
        }),
      );
    }

    if (live.tokens.length > 0) {
      if (!isPlaceholderOwnedByStateDir(creds.homeDir, creds.stateDir)) {
        throw new UntracedSeatPlaceholderError();
      }
      res = await releaseSeat(
        creds.gatewayUrl,
        creds.token,
        { leaseToken: live.tokens[0]!, provider: "gemini" },
        opts.fetchFn,
      );
      if (!res.ok || !res.released) {
        throw new Error(
          "网关未确认归还当前占位租约（可能已过期），请先运行 `tako agy seat status` 核对；若确认已无活跃席位，可执行 `tako agy seat restore-personal` 清理本地占位。",
        );
      }
      restorePersonalOrClearPlaceholder(creds.homeDir, creds.stateDir);
      return res;
    }

    throw new Error(
      "此终端没有可核验的本地坐席回执或占位凭证，未归还坐席；请在原持席终端执行归还，或通过 `--lease-token` 显式指定。",
    );
  } finally {
    lock?.release();
  }
}
