import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { dirname, join, resolve } from "node:path";
import type { ResolvedSeatCredentials } from "./gateway-client";
import {
  describeReceiptSource,
  homeSharedBridgeRecordPath,
  isSameSeatOwner,
} from "./ownership";
import { isPidAlive, readSeatLockInfo, readSeatReceiptState } from "./session";
import {
  atomicWriteFile,
  isPlaceholderOwnedByStateDir,
  readLivePlaceholderTokens,
  safeUnlink,
  sha256Hex,
} from "./storage";

export { homeSharedBridgeRecordPath };

export interface SharedBridgeRecord {
  version: 1;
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
  shutting_down?: boolean;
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

export interface SharedBridgeInspection {
  status: "none" | "stale" | "mismatch" | "healthy";
  record?: SharedBridgeRecord;
  staleRecords?: SharedBridgeRecord[];
  health?: SharedBridgeHealth;
  mismatchReason?: "owner" | "gateway" | "identity" | "placeholder_mismatch";
}

export function sharedBridgeRecordPath(stateDir: string): string {
  return join(stateDir, "shared-bridge.json");
}

export function seatCoordLockPath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini-coord.lock");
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

export async function withSeatCoordLock<T>(
  homeDir: string,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number; pollMs?: number },
): Promise<T> {
  const lockPath = seatCoordLockPath(homeDir);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const timeoutMs = opts?.timeoutMs ?? 30_000;
  const pollMs = opts?.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;

  let acquired = false;
  while (Date.now() <= deadline) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token: lockToken, created_at: new Date().toISOString() }) + "\n",
          { encoding: "utf8" },
        );
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      let stale = false;
      try {
        const raw = readFileSync(lockPath, "utf8");
        if (!raw.trim()) {
          const st = statSync(lockPath);
          if (Date.now() - st.mtimeMs > 5_000) stale = true;
        } else {
          let parsed: { pid?: number; created_at?: string } | null = null;
          try {
            parsed = JSON.parse(raw) as { pid?: number; created_at?: string };
          } catch {
            // Corrupt/truncated lock JSON: reclaim after short grace window
            const st = statSync(lockPath);
            if (Date.now() - st.mtimeMs > 5_000) stale = true;
          }
          if (parsed) {
            if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
              stale = true;
            } else {
              const st = statSync(lockPath);
              if (Date.now() - st.mtimeMs > 60_000) stale = true;
            }
          }
        }
      } catch {
        // file may have been removed concurrently
      }
      if (stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore race
        }
        continue;
      }
      await new Promise<void>((r) => setTimeout(r, pollMs));
    }
  }

  if (!acquired) {
    throw new Error("等待本机 Antigravity 坐席共享桥协调锁超时，请稍后重试。");
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(raw) as { pid?: number; token?: string };
      if (parsed.pid === process.pid && parsed.token === lockToken) {
        unlinkSync(lockPath);
      }
    } catch {
      // ignore
    }
  }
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

async function probeSharedBridgeHealth(rec: SharedBridgeRecord): Promise<SharedBridgeHealth | null> {
  if (!isPidAlive(rec.pid)) return null;
  try {
    const resp = await requestSharedBridgeControl<SharedBridgeHealth>({
      port: rec.control_port,
      secret: rec.bridge_secret,
      method: "GET",
      path: "/health",
      timeoutMs: 1_500,
    });
    if (
      resp.status === 200 &&
      resp.data &&
      resp.data.ok === true &&
      resp.data.ready === true &&
      !resp.data.shutting_down &&
      resp.data.instance_id === rec.instance_id
    ) {
      return resp.data;
    }
  } catch {
    // unreachable or unrelated process on reused PID/port
  }
  return null;
}

export async function inspectSharedBridge(
  homeDir: string,
  creds: Pick<ResolvedSeatCredentials, "stateDir" | "gatewayUrl" | "token">,
): Promise<SharedBridgeInspection> {
  const candidates = collectSharedBridgeCandidates(homeDir, creds.stateDir);
  if (candidates.length === 0) return { status: "none" };

  let matchedRec: SharedBridgeRecord | null = null;
  let health: SharedBridgeHealth | null = null;
  const staleRecords: SharedBridgeRecord[] = [];
  for (const cand of candidates) {
    const h = await probeSharedBridgeHealth(cand.record);
    if (h) {
      matchedRec = cand.record;
      health = h;
      break;
    }
    staleRecords.push(cand.record);
  }

  if (!matchedRec || !health) {
    return { status: "stale", record: staleRecords[0], staleRecords };
  }

  for (const other of candidates) {
    if (other.record.instance_id !== matchedRec.instance_id) {
      cleanupSharedBridgeCandidate(homeDir, creds.stateDir, other.record);
    }
  }

  const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
  const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";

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
