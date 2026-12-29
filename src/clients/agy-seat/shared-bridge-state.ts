import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import { compareVersions } from "../../updater-verify";
import type { ResolvedSeatCredentials } from "./gateway-client";
import {
  describeReceiptSource,
  homeSharedBridgeRecordPath,
  isSameSeatOwner,
} from "./ownership";
import { isPidAlive, readSeatLockInfo, readSeatReceiptState } from "./session";
import { seatCoordLockPath, withSeatCoordLock } from "./shared-bridge-protocol";
import {
  atomicWriteFile,
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  safeUnlink,
  sha256Hex,
} from "./storage";

export { homeSharedBridgeRecordPath, seatCoordLockPath, withSeatCoordLock };

export interface SharedBridgeRecord {
  version: 1;
  cli_version?: string;
  instance_id: string;
  pid: number;
  owner: string;
  state_dir?: string;
  gateway: string;
  identity: string;
  device_fingerprint: string;
  proxy_url: string;
  control_port: number;
  bridge_secret: string;
  ca_cert_path: string;
  ca_bundle_path: string;
  lease_id: number;
  lease_token_hash: string;
  account_code: string;
  account_email: string;
  slot_no: number;
  max_seats?: number;
  auto_switch: boolean;
  remain_cny: number;
  personal_backed_up: boolean;
  desktop_prepared?: boolean;
  started_at: string;
}

export interface SharedBridgeHealth {
  ok: boolean;
  ready: boolean;
  cli_version?: string;
  shutting_down?: boolean;
  lease_valid?: boolean;
  lease_refreshing?: boolean;
  reauth_required?: boolean;
  reauth_reason?: string;
  reauth_at?: string;
  instance_id: string;
  pid: number;
  owner: string;
  state_dir?: string;
  gateway: string;
  identity: string;
  proxy_url: string;
  control_port: number;
  ca_cert_path: string;
  ca_bundle_path: string;
  lease_id: number;
  lease_token_hash: string;
  account_code: string;
  account_email: string;
  slot_no: number;
  max_seats?: number;
  auto_switch: boolean;
  remain_cny: number;
  personal_backed_up: boolean;
  desktop_prepared?: boolean;
  active_sessions: number;
}

export interface SharedBridgeAttachResponse {
  ok: boolean;
  session_id: string;
  active_window_count: number;
  bridge: SharedBridgeRecord;
}

export interface SharedBridgeDetachResponse {
  ok: boolean;
  remaining_sessions: number;
  shutting_down: boolean;
}

export interface SharedBridgeCandidate {
  record: SharedBridgeRecord;
  source: "home" | "local";
}

export type SharedBridgeInvalidationReason = "reauth_required" | "lease_invalid" | "shutting_down";

export interface SharedBridgeInspection {
  status: "none" | "stale" | "mismatch" | "invalidated" | "healthy";
  record?: SharedBridgeRecord;
  staleRecords?: SharedBridgeRecord[];
  health?: SharedBridgeHealth;
  mismatchReason?: "owner" | "gateway" | "identity" | "placeholder_mismatch";
  invalidationReason?: SharedBridgeInvalidationReason;
}

export function sharedBridgeRecordPath(stateDir: string): string {
  return join(stateDir, "shared-bridge.json");
}

function readSharedBridgeRecordAtPath(path: string): SharedBridgeRecord | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SharedBridgeRecord;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.instance_id === "string" &&
      parsed.instance_id.length > 0 &&
      typeof parsed.pid === "number" &&
      parsed.pid > 0 &&
      typeof parsed.control_port === "number" &&
      parsed.control_port > 0 &&
      typeof parsed.bridge_secret === "string" &&
      parsed.bridge_secret.length > 0 &&
      typeof parsed.proxy_url === "string" &&
      parsed.proxy_url.startsWith("http://127.0.0.1:")
    ) {
      return parsed;
    }
  } catch {
    // ignore corrupt record
  }
  return null;
}

export function readSharedBridgeRecord(stateDir: string): SharedBridgeRecord | null {
  return readSharedBridgeRecordAtPath(sharedBridgeRecordPath(stateDir));
}

export function readHomeSharedBridgeRecord(homeDir: string): SharedBridgeRecord | null {
  return readSharedBridgeRecordAtPath(homeSharedBridgeRecordPath(homeDir));
}

export function collectSharedBridgeCandidates(
  homeDir: string | undefined,
  stateDir: string,
): SharedBridgeCandidate[] {
  const out: SharedBridgeCandidate[] = [];
  const pushUnique = (record: SharedBridgeRecord | null, source: "home" | "local") => {
    if (!record) return;
    if (out.some((c) => c.record.instance_id === record.instance_id)) return;
    out.push({ record, source });
  };
  if (homeDir) pushUnique(readHomeSharedBridgeRecord(homeDir), "home");
  pushUnique(readSharedBridgeRecord(stateDir), "local");
  return out;
}

export function findLiveSharedBridgeRecord(homeDir: string, stateDir: string): SharedBridgeRecord | null {
  const candidates = collectSharedBridgeCandidates(homeDir, stateDir);
  return candidates.find((c) => isPidAlive(c.record.pid))?.record ?? candidates[0]?.record ?? null;
}

export function cleanupSharedBridgeCandidate(
  homeDir: string | undefined,
  stateDir: string,
  rec: SharedBridgeRecord,
): void {
  if (homeDir) {
    removeSharedBridgeRecord(homeDir, stateDir, rec.instance_id);
  } else {
    clearSharedBridgeRecord(stateDir, rec.instance_id);
  }
  if (rec.state_dir && rec.state_dir !== stateDir) {
    clearSharedBridgeRecord(rec.state_dir, rec.instance_id);
  }
}

export function writeSharedBridgeRecord(stateDir: string, rec: SharedBridgeRecord): void {
  atomicWriteFile(sharedBridgeRecordPath(stateDir), JSON.stringify(rec, null, 2) + "\n", 0o600);
}

export function persistSharedBridgeRecord(homeDir: string, stateDir: string, rec: SharedBridgeRecord): void {
  writeSharedBridgeRecord(stateDir, rec);
  atomicWriteFile(homeSharedBridgeRecordPath(homeDir), JSON.stringify(rec, null, 2) + "\n", 0o600);
}

function clearSharedBridgeRecordAtPath(path: string, expectedInstanceId?: string): void {
  if (expectedInstanceId) {
    const cur = readSharedBridgeRecordAtPath(path);
    if (cur && cur.instance_id !== expectedInstanceId) {
      return;
    }
  }
  try {
    safeUnlink(path);
  } catch {
    // ignore cleanup race
  }
}

export function clearSharedBridgeRecord(stateDir: string, expectedInstanceId?: string): void {
  clearSharedBridgeRecordAtPath(sharedBridgeRecordPath(stateDir), expectedInstanceId);
}

export function removeSharedBridgeRecord(homeDir: string, stateDir: string, expectedInstanceId?: string): void {
  clearSharedBridgeRecord(stateDir, expectedInstanceId);
  clearSharedBridgeRecordAtPath(homeSharedBridgeRecordPath(homeDir), expectedInstanceId);
}

export async function requestSharedBridgeControl<T = Record<string, unknown>>(opts: {
  port: number;
  secret: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; data: T | null; raw: string }> {
  const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), "utf8") : null;
  const headers: Record<string, string> = {
    "X-Tako-Bridge-Secret": opts.secret,
    Connection: "close",
  };
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(payload.length);
  }
  return await new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers,
        timeout: opts.timeoutMs ?? 4_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: T | null = null;
          try {
            parsed = raw ? (JSON.parse(raw) as T) : null;
          } catch {
            parsed = null;
          }
          resolveReq({ status: res.statusCode ?? 0, data: parsed, raw });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("shared bridge control request timeout"));
    });
    req.on("error", rejectReq);
    if (payload) req.write(payload);
    req.end();
  });
}

interface SharedBridgeProbeOutcome {
  state: "healthy" | "invalidated" | "unreachable";
  health?: SharedBridgeHealth;
  invalidationReason?: SharedBridgeInvalidationReason;
}

// Keep literal `process.env.VERSION` so Bun.build({ define }) statically inlines the release version in dist/.
const BUILT_CLI_VERSION = process.env.VERSION;

export function currentBridgeCliVersion(
  env?: Record<string, string | undefined>,
): string | undefined {
  const raw = env ? env.VERSION : (BUILT_CLI_VERSION ?? process.env.VERSION);
  const v = raw?.trim();
  if (!v || v === "dev" || !/^\d+\.\d+\.\d+/.test(v)) return undefined;
  return v;
}

/**
 * Returns true when an existing healthy bridge lacks `cli_version` or runs an
 * older semantic version than the current CLI binary.
 * Returns false when `currentVersion` is unset / "dev" so local dev/tests are unaffected.
 */
export function isSharedBridgeVersionOutdated(
  bridgeVersion: string | undefined,
  currentVersion: string | undefined,
): boolean {
  const cur = currentVersion?.trim();
  if (!cur || cur === "dev" || !/^\d+\.\d+\.\d+/.test(cur)) return false;
  const old = bridgeVersion?.trim();
  if (!old || old === "dev" || !/^\d+\.\d+\.\d+/.test(old)) return true;
  return compareVersions(old, cur) < 0;
}

export function classifySharedBridgeHealth(
  health: SharedBridgeHealth,
): { healthy: boolean; reason?: SharedBridgeInvalidationReason } {
  if (health.reauth_required === true) {
    return { healthy: false, reason: "reauth_required" };
  }
  if (health.lease_valid === false) {
    return { healthy: false, reason: "lease_invalid" };
  }
  if (health.shutting_down === true || health.ok !== true || health.ready !== true) {
    return { healthy: false, reason: "shutting_down" };
  }
  return { healthy: true };
}

export async function probeSharedBridgeHealthDetailed(
  rec: SharedBridgeRecord,
): Promise<SharedBridgeProbeOutcome> {
  if (!isPidAlive(rec.pid)) return { state: "unreachable" };
  try {
    const resp = await requestSharedBridgeControl<SharedBridgeHealth>({
      port: rec.control_port,
      secret: rec.bridge_secret,
      method: "GET",
      path: "/health",
      timeoutMs: 1_500,
    });
    if (resp.status === 200 && resp.data && resp.data.instance_id === rec.instance_id) {
      const check = classifySharedBridgeHealth(resp.data);
      if (check.healthy) {
        return { state: "healthy", health: resp.data };
      }
      return { state: "invalidated", health: resp.data, invalidationReason: check.reason ?? "shutting_down" };
    }
  } catch {
    // unreachable or unrelated process on reused PID/port
  }
  return { state: "unreachable" };
}

export async function inspectSharedBridge(
  homeDir: string,
  creds: Pick<ResolvedSeatCredentials, "stateDir" | "gatewayUrl" | "token">,
): Promise<SharedBridgeInspection> {
  const candidates = collectSharedBridgeCandidates(homeDir, creds.stateDir);
  if (candidates.length === 0) return { status: "none" };

  let matchedRec: SharedBridgeRecord | null = null;
  let health: SharedBridgeHealth | null = null;
  let invalidatedCand: {
    record: SharedBridgeRecord;
    health: SharedBridgeHealth;
    reason: SharedBridgeInvalidationReason;
  } | null = null;
  const staleRecords: SharedBridgeRecord[] = [];
  for (const cand of candidates) {
    const probe = await probeSharedBridgeHealthDetailed(cand.record);
    if (probe.state === "healthy" && probe.health) {
      matchedRec = cand.record;
      health = probe.health;
      break;
    }
    if (probe.state === "invalidated" && probe.health && probe.invalidationReason) {
      if (!invalidatedCand) {
        invalidatedCand = { record: cand.record, health: probe.health, reason: probe.invalidationReason };
      } else {
        staleRecords.push(cand.record);
      }
      continue;
    }
    staleRecords.push(cand.record);
  }

  const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
  const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";

  if (!matchedRec || !health) {
    if (invalidatedCand) {
      for (const other of candidates) {
        if (other.record.instance_id !== invalidatedCand.record.instance_id) {
          cleanupSharedBridgeCandidate(homeDir, creds.stateDir, other.record);
        }
      }
      if (invalidatedCand.health.gateway !== expectedGateway) {
        return {
          status: "mismatch",
          record: invalidatedCand.record,
          health: invalidatedCand.health,
          mismatchReason: "gateway",
        };
      }
      if (!expectedIdentity || invalidatedCand.health.identity !== expectedIdentity) {
        return {
          status: "mismatch",
          record: invalidatedCand.record,
          health: invalidatedCand.health,
          mismatchReason: "identity",
        };
      }
      return {
        status: "invalidated",
        record: invalidatedCand.record,
        health: invalidatedCand.health,
        staleRecords: staleRecords.length > 0 ? staleRecords : undefined,
        invalidationReason: invalidatedCand.reason,
      };
    }
    return { status: "stale", record: staleRecords[0], staleRecords };
  }

  for (const other of candidates) {
    if (other.record.instance_id !== matchedRec.instance_id) {
      cleanupSharedBridgeCandidate(homeDir, creds.stateDir, other.record);
    }
  }

  if (health.gateway !== expectedGateway) {
    return { status: "mismatch", record: matchedRec, health, mismatchReason: "gateway" };
  }
  if (!expectedIdentity || health.identity !== expectedIdentity) {
    return { status: "mismatch", record: matchedRec, health, mismatchReason: "identity" };
  }

  const live = readLivePlaceholderTokens(homeDir);
  if (live.hasMismatch || live.hashes.length === 0 || live.hashes[0] !== health.lease_token_hash) {
    return { status: "mismatch", record: matchedRec, health, mismatchReason: "placeholder_mismatch" };
  }

  return { status: "healthy", record: matchedRec, health };
}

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

/**
 * Non-throwing local seat health diagnostic used by bare `tako` launcher and `SeatMenuView`
 * so corrupted/foreign receipts never crash the interactive menu.
 */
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
      const cmd = hasLivePlaceholder
        ? "tako agy seat restore-personal --forget-lease --claim-untraced"
        : "tako agy seat restore-personal --forget-lease";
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
      const cmd = "tako agy seat restore-personal --forget-lease";
      return {
        ...base,
        status: "gateway_mismatch",
        message: `本地坐席回执与当前网关不一致，可执行 \`${cmd}\` 清理或切回原网关。`,
        recoveryCommand: cmd,
      };
    }
    if (sameOwner && receipt.identity && !sameIdentity) {
      const cmd = "tako agy seat restore-personal --forget-lease";
      return {
        ...base,
        status: "pending_other_account",
        message: `本地存在另一 Tako 账号的未归还坐席回执，可执行 \`${cmd}\` 清理恢复。`,
        recoveryCommand: cmd,
      };
    }

    const cmd = hasLivePlaceholder
      ? "tako agy seat restore-personal --forget-lease --claim-untraced"
      : "tako agy seat restore-personal --forget-lease";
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

export function resolveSeatDaemonCommand(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
  execPath: string = process.execPath,
): string[] {
  const explicitEntry = env.TAKO_SEAT_DAEMON_ENTRY?.trim();
  if (explicitEntry) {
    return [execPath, explicitEntry, "agy", "seat", "_bridge-daemon"];
  }

  const argv1 = argv[1]?.trim();
  if (argv1 && existsSync(argv1) && !/\.test\.[cm]?[jt]sx?$/i.test(argv1)) {
    return [execPath, argv1, "agy", "seat", "_bridge-daemon"];
  }

  // Fallback for direct module imports (e.g. unit tests) or bundled dist chunks.
  const dir = import.meta.dir;
  const candidates = [
    resolve(dir, "../../index.ts"),
    resolve(dir, "../index.js"),
    resolve(dir, "index.js"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return [execPath, cand, "agy", "seat", "_bridge-daemon"];
    }
  }

  return [execPath, "agy", "seat", "_bridge-daemon"];
}
