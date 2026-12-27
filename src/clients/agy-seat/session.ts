import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  atomicWriteFile,
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  sha256Hex,
  UntracedSeatPlaceholderError,
} from "./storage";
import type { BridgeStatusEvent } from "./bridge";

export interface SeatSessionReceipt {
  owner: string;
  gateway: string;
  token_hash: string;
  identity: string;
  client_kind: string;
  device_fingerprint: string;
  lease_id?: number;
  account_code?: string;
}

export interface SeatProcessLock {
  readonly lockPath: string;
  release(): void;
}

export type UpstreamClassificationEvent =
  | ""
  | "reauth_required"
  | "access_denied"
  | "cloud_isolated"
  | "subscription_required"
  | "rate_limited"
  | "quota_exhausted";

export interface UpstreamClassification {
  event: UpstreamClassificationEvent;
  canSwitch: boolean;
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

export function seatReceiptPath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini-session.json");
}

export function seatLockPath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini.lock");
}

export interface SeatLockInfo {
  pid: number;
  alive: boolean;
  mode?: string;
  owner?: string;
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
      instance_id: typeof parsed.instance_id === "string" ? parsed.instance_id : undefined,
    };
  } catch {
    return null;
  }
}

export function acquireSeatLock(
  homeDir: string,
  meta?: { mode?: string; owner?: string; instance_id?: string },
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
          if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
            stale = true;
          }
        }
      } catch {
        stale = false;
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

export function readSeatReceipt(homeDir: string): SeatSessionReceipt | null {
  const path = seatReceiptPath(homeDir);
  if (!existsSync(path)) return null;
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
      return parsed;
    }
  } catch {
    // corrupted receipt handled below
  }
  throw new ForeignSeatOwnerError("本机坐席回执已损坏或不属于此配置。");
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
  gatewayUrl: string;
  leaseToken: string;
  takoToken: string;
  clientKind: string;
  deviceFingerprint: string;
  leaseId?: number;
  accountCode?: string;
}): SeatSessionReceipt {
  return {
    owner: sha256Hex(resolve(opts.stateDir)),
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
 * another config's active seat or silently overwriting an unresolved pending release receipt.
 * Returns any reusable active proof token / expected hash for gateway lease continuity.
 */
export function validateSessionContinuity(opts: {
  homeDir: string;
  stateDir: string;
  gatewayUrl: string;
  takoToken: string;
}): { receipt: SeatSessionReceipt | null; proofToken?: string; expectedTokenHash?: string } {
  const owner = sha256Hex(resolve(opts.stateDir));
  const gatewayHash = sha256Hex(opts.gatewayUrl.replace(/\/+$/, ""));
  const identityHash = opts.takoToken ? sha256Hex(opts.takoToken) : "";
  const live = readLivePlaceholderTokens(opts.homeDir);

  if (live.hasMismatch) {
    throw new ForeignSeatOwnerError();
  }

  let receipt = readSeatReceipt(opts.homeDir);
  if (receipt) {
    if (receipt.owner !== owner) {
      // Another config's receipt only blocks us if its placeholder is still live or we have no live override
      if (live.hashes.length === 0 || live.hashes[0] === receipt.token_hash) {
        throw new ForeignSeatOwnerError();
      }
      receipt = null;
    } else {
      if (receipt.gateway !== gatewayHash) {
        throw new Error("坐席网关与本终端未归还租约不匹配，请使用原网关地址或先归还坐席。");
      }
      if (receipt.identity && (!identityHash || receipt.identity !== identityHash)) {
        throw new PendingSeatReceiptError();
      }
      if (live.hashes.length > 0 && live.hashes[0] !== receipt.token_hash) {
        throw new ForeignSeatOwnerError();
      }
      return {
        receipt,
        proofToken: live.tokens[0],
        expectedTokenHash: receipt.token_hash,
      };
    }
  }

  if (live.hashes.length > 0 && !isPlaceholderOwnedByStateDir(opts.homeDir, opts.stateDir)) {
    throw new UntracedSeatPlaceholderError();
  }

  return {
    receipt: null,
    proofToken: live.tokens[0],
    expectedTokenHash: live.hashes[0],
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
  const owner = sha256Hex(resolve(opts.stateDir));
  if (receipt.owner !== owner) {
    throw new ForeignSeatOwnerError();
  }
  if (receipt.gateway !== sha256Hex(opts.gatewayUrl.replace(/\/+$/, ""))) {
    throw new Error("坐席网关不匹配，请使用领席时的网关地址。");
  }
  if (receipt.identity && (!opts.takoToken || receipt.identity !== sha256Hex(opts.takoToken))) {
    throw new PendingSeatReceiptError();
  }
  if (!receipt.client_kind?.trim()) {
    throw new Error("无法确认本终端的客户端类型，请先在本终端启动坐席后再换席。");
  }

  const live = readLivePlaceholderTokens(opts.homeDir);
  if (live.hasMismatch) {
    throw new ForeignSeatOwnerError();
  }
  if (live.tokens.length === 0 || live.hashes[0] !== receipt.token_hash) {
    throw new Error("本终端未检测到匹配的在线坐席占位凭证，请先启动坐席后再换席。");
  }

  return {
    leaseToken: live.tokens[0]!,
    clientKind: receipt.client_kind,
    deviceFingerprint: receipt.device_fingerprint,
    leaseId: receipt.lease_id,
    accountCode: receipt.account_code,
  };
}

const PROTECTIVE_RATE_LIMIT_MARKERS = [
  "TAKO_EMPLOYEE_LOOP_COOLDOWN",
  "TAKO_CARPOOL_FAIR_SHARE_CAP",
  "TAKO_ACCOUNT_RPM_PROTECTION",
  "TAKO_ACCOUNT_CONCURRENCY_BUSY",
  "TAKO_SEAT_SUBSCRIPTION_REQUIRED",
  "TAKO_QUOTA_EXHAUSTED",
  "SEAT_ACCESS_DENIED",
  "NO_SEAT_AVAILABLE",
] as const;

function isProtectiveRateLimitCode(upper: string): boolean {
  return PROTECTIVE_RATE_LIMIT_MARKERS.some((marker) => upper.includes(marker));
}

function classifyUnmarked429Body(body: string | undefined): UpstreamClassification {
  const trimmed = (body ?? "").trim();
  if (!trimmed.startsWith("{")) {
    return { event: "rate_limited", canSwitch: false };
  }
  let parsed: {
    error?: {
      code?: unknown;
      status?: string;
      message?: string;
      type?: string;
      details?: Array<{ reason?: string }>;
    };
    code?: string;
  };
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { event: "rate_limited", canSwitch: false };
  }
  if (!parsed?.error || typeof parsed.error !== "object") {
    return { event: "rate_limited", canSwitch: false };
  }

  const msgUpper = String(parsed.error.message ?? "").trim().toUpperCase();
  const statusUpper = String(parsed.error.status ?? "").trim().toUpperCase();
  const typeLower = String(parsed.error.type ?? "").trim().toLowerCase();
  const codeUpper = String(parsed.error.code ?? "").trim().toUpperCase();
  const topCodeUpper = String(parsed.code ?? "").trim().toUpperCase();

  if (
    typeLower === "tako_seat_error" ||
    msgUpper.includes("TAKO_") ||
    codeUpper.includes("TAKO_") ||
    isProtectiveRateLimitCode(msgUpper) ||
    isProtectiveRateLimitCode(codeUpper) ||
    isProtectiveRateLimitCode(topCodeUpper)
  ) {
    return { event: "rate_limited", canSwitch: false };
  }

  if (statusUpper === "RESOURCE_EXHAUSTED") {
    return { event: "quota_exhausted", canSwitch: true };
  }
  if (Array.isArray(parsed.error.details)) {
    for (const detail of parsed.error.details) {
      const reason = String(detail?.reason ?? "").trim().toUpperCase();
      if (
        reason === "QUOTA_EXCEEDED" ||
        reason === "RATE_LIMIT_EXCEEDED" ||
        reason === "MODEL_CAPACITY_EXHAUSTED" ||
        reason === "USER_RATE_LIMIT_EXCEEDED"
      ) {
        return { event: "quota_exhausted", canSwitch: true };
      }
    }
  }
  if (codeUpper === "RATE_LIMIT_EXCEEDED" || codeUpper === "INSUFFICIENT_QUOTA" || codeUpper === "USAGE_LIMIT_REACHED") {
    return { event: "quota_exhausted", canSwitch: true };
  }
  return { event: "rate_limited", canSwitch: false };
}

function isGatewayBilling403(errCode: string, bodyUpper: string): boolean {
  for (const marker of [
    "TAKO_SEAT_SUBSCRIPTION_REQUIRED",
    "SEAT_SUBSCRIPTION_REQUIRED",
    "TAKO_QUOTA_EXHAUSTED",
    "QUOTA_EXHAUSTED",
    "TAKO_DAILY_QUOTA_EXHAUSTED",
    "DAILY_QUOTA_EXHAUSTED",
    "TAKO_INSUFFICIENT_BALANCE",
    "INSUFFICIENT_BALANCE",
    "TAKO_USER_DISABLED",
    "TAKO_TOKEN_REVOKED",
    "TAKO_TOKEN_EXPIRED",
    "TAKO_TOKEN_INVALID",
    "TAKO_TOKEN_MISSING",
    "TAKO_USER_NOT_FOUND",
    "TAKO_MODEL_NOT_ALLOWED",
  ]) {
    if (errCode === marker || bodyUpper.includes(marker)) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies cloud-proxied error statuses, mirroring `agy-seat-gateway` (`cmd/tako-agy/session.go`).
 * Strictly separates switchable upstream Google quota exhaustion from auth failures (401),
 * permission/wallet blocks (403), gateway protective throttles (429 TAKO_*), and already-switched replies.
 */
export function classifyUpstreamStatus(ev: BridgeStatusEvent): UpstreamClassification {
  const headers = ev.headers ?? {};
  const errCode = (headers["x-tako-seat-error-code"] ?? "").trim().toUpperCase();
  const bodyUpper = (ev.body ?? "").toUpperCase();

  switch (ev.statusCode) {
    case 401:
      return { event: "reauth_required", canSwitch: false };
    case 403:
      if (errCode === "UPSTREAM_FORBIDDEN") {
        return { event: "", canSwitch: false };
      }
      if (errCode === "SEAT_ACCESS_DENIED" || bodyUpper.includes("SEAT_ACCESS_DENIED")) {
        return { event: "access_denied", canSwitch: false };
      }
      if (
        errCode === "TAKO_SEAT_CLOUD_ISOLATED" ||
        errCode === "TAKO_UPSTREAM_HOST_NOT_ALLOWED" ||
        errCode === "TAKO_WRONG_PROVIDER" ||
        bodyUpper.includes("TAKO_SEAT_CLOUD_ISOLATED") ||
        bodyUpper.includes("TAKO_UPSTREAM_HOST_NOT_ALLOWED")
      ) {
        return { event: "cloud_isolated", canSwitch: false };
      }
      if (isGatewayBilling403(errCode, bodyUpper)) {
        return { event: "subscription_required", canSwitch: false };
      }
      return { event: "", canSwitch: false };
    case 429: {
      if ((headers["x-tako-seat-switched"] ?? "").trim().toLowerCase() === "true") {
        return { event: "quota_exhausted", canSwitch: false };
      }
      const switchable = (headers["x-tako-seat-switchable"] ?? "").trim().toLowerCase();
      if (switchable !== "") {
        if (switchable === "true") {
          return { event: "quota_exhausted", canSwitch: true };
        }
        if (isProtectiveRateLimitCode(errCode) || isProtectiveRateLimitCode(bodyUpper)) {
          return { event: "rate_limited", canSwitch: false };
        }
        return { event: "quota_exhausted", canSwitch: false };
      }
      return classifyUnmarked429Body(ev.body);
    }
    default:
      return { event: "", canSwitch: false };
  }
}
