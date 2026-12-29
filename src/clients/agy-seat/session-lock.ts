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
import { dirname } from "node:path";
import { seatLockPath } from "./ownership";
import {
  legacyGeminiLockPath,
  migrateLegacyGeminiStateFiles,
} from "./state-store";
import { SEAT_LOCK_CORRUPT_STALE_MS, SEAT_LOCK_EMPTY_STALE_MS } from "./timeouts";

export interface SeatProcessLock {
  readonly lockPath: string;
  release(): void;
}

export interface SeatLockInfo {
  pid: number;
  alive: boolean;
  created_at?: string;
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
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function parseSeatLockFile(lockPath: string): SeatLockInfo | null {
  if (!existsSync(lockPath)) return null;
  try {
    const raw = readFileSync(lockPath, "utf8");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as Partial<SeatLockInfo>;
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    return {
      pid: parsed.pid,
      alive: isPidAlive(parsed.pid),
      created_at: typeof parsed.created_at === "string" ? parsed.created_at : undefined,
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

export function readSeatLockInfo(homeDir: string): SeatLockInfo | null {
  migrateLegacyGeminiStateFiles(homeDir);
  const current = parseSeatLockFile(seatLockPath(homeDir));
  if (current) return current;
  // Read-only fallback: detect any live pre-Wave-2 process still holding ~/.gemini/.tako-seat-gemini.lock
  const legacy = parseSeatLockFile(legacyGeminiLockPath(homeDir));
  if (legacy?.alive) return legacy;
  return null;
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
  migrateLegacyGeminiStateFiles(homeDir);
  const legacyLive = parseSeatLockFile(legacyGeminiLockPath(homeDir));
  if (legacyLive?.alive) {
    if (legacyLive.mode === "shared-bridge") {
      throw new Error(
        "本机仍有 Antigravity 云端坐席窗口正在运行，请先关闭全部坐席窗口后再归还或恢复个人登录态。",
      );
    }
    throw new Error("本机 Antigravity 坐席登录文件正被另一坐席进程占用，请等待退出或先归还。");
  }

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
          { encoding: "utf8" },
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
            if (parsed.pid === process.pid) unlinkSync(lockPath);
          } catch {
            // ignore
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      let stale = false;
      let existingMode = "";
      try {
        const raw = readFileSync(lockPath, "utf8");
        if (!raw.trim()) {
          if (Date.now() - statSync(lockPath).mtimeMs > SEAT_LOCK_EMPTY_STALE_MS) stale = true;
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
          if (Date.now() - statSync(lockPath).mtimeMs > SEAT_LOCK_CORRUPT_STALE_MS) stale = true;
        } catch {
          stale = false;
        }
      }
      if (stale && attempt === 0) {
        try { unlinkSync(lockPath); } catch { /* ignore race */ }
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
