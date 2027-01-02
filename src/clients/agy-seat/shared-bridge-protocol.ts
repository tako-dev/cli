import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname } from "node:path";
import type { SeatClientKind } from "./cli-args";
import {
  DAEMON_CONFIG_ENV,
  DAEMON_HANDSHAKE_TOKEN_ENV,
  DAEMON_HANDSHAKE_URL_ENV,
  DAEMON_REAP_INTERVAL_ENV,
  DAEMON_TOKEN_ENV,
} from "./constants";
import { SeatGatewayError } from "./gateway-client";
import { ForeignSeatOwnerError, isPidAlive, PendingSeatReceiptError } from "./session";
import type { SharedBridgeRecord } from "./shared-bridge-state";
import { migrateLegacyGeminiStateFiles, seatCoordLockPath } from "./state-store";
import {
  BRIDGE_CONTROL_REQUEST_TIMEOUT_MS,
  BRIDGE_DEFAULT_REAP_INTERVAL_MS,
  BRIDGE_HANDSHAKE_POST_TIMEOUT_MS,
  BRIDGE_MIN_REAP_INTERVAL_MS,
  COORD_LOCK_CORRUPT_STALE_MS,
  COORD_LOCK_LIVE_STALE_MS,
  COORD_LOCK_POLL_MS,
  COORD_LOCK_TIMEOUT_MS,
} from "./timeouts";
import { UntracedSeatPlaceholderError } from "./tokens";

export {
  DAEMON_CONFIG_ENV,
  DAEMON_HANDSHAKE_TOKEN_ENV,
  DAEMON_HANDSHAKE_URL_ENV,
  DAEMON_REAP_INTERVAL_ENV,
  DAEMON_TOKEN_ENV,
  seatCoordLockPath,
};

export interface DaemonInitConfig {
  homeDir: string;
  stateDir: string;
  gatewayUrl: string;
  clientKind: SeatClientKind;
  accountCode?: string;
  inviteCode?: string;
  noAutoSwitch: boolean;
  initialSessionId: string;
  initialPid: number;
  restoreOnExit: boolean;
  releaseOnExit: boolean;
}

export interface SerializedBridgeError {
  name: string;
  message: string;
  status?: number;
  code?: string;
}

export interface HandshakePayload {
  ok: boolean;
  bridge?: SharedBridgeRecord;
  active_window_count?: number;
  error?: SerializedBridgeError;
}

export interface AttachedSessionEntry {
  sessionId: string;
  pid: number;
  childPid?: number;
  /** Epoch ms deadline keeping the session alive while Windows outer-wrapper handoff launches the child host. */
  handoffUntil?: number;
  clientKind: SeatClientKind;
  restoreOnExit: boolean;
  releaseOnExit: boolean;
  attachedAt: number;
}

export function serializeBridgeError(err: unknown): SerializedBridgeError {
  if (err instanceof SeatGatewayError) {
    return { name: "SeatGatewayError", message: err.message, status: err.status, code: err.code };
  }
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { name: "Error", message: String(err) };
}

export function deserializeBridgeError(raw?: SerializedBridgeError): Error {
  if (!raw) return new Error("本机坐席共享桥启动失败。");
  if (raw.name === "SeatGatewayError" && typeof raw.status === "number") {
    return new SeatGatewayError(raw.status, raw.code ?? "GATEWAY_ERROR", raw.message);
  }
  if (raw.name === "ForeignSeatOwnerError") return new ForeignSeatOwnerError(raw.message);
  if (raw.name === "PendingSeatReceiptError") return new PendingSeatReceiptError(raw.message);
  if (raw.name === "UntracedSeatPlaceholderError") return new UntracedSeatPlaceholderError(raw.message);
  return new Error(raw.message);
}

export function bridgeSecretMatches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function readControlJsonBody<T = Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > 64 * 1024) throw new Error("control payload too large");
    chunks.push(b);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

export function sendControlJson(res: http.ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(raw)),
    Connection: "close",
  });
  res.end(raw);
}

export async function requestSharedBridgeControl<T = Record<string, unknown>>(opts: {
  port: number;
  secret: string;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<{ status: number; data: T | null; raw: string }> {
  const timeoutMs = opts.timeoutMs ?? BRIDGE_CONTROL_REQUEST_TIMEOUT_MS;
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
    let settled = false;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let req: http.ClientRequest | undefined;

    const cleanup = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectReq(err);
    };
    const succeed = (result: { status: number; data: T | null; raw: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveReq(result);
    };

    wallTimer = setTimeout(() => {
      const err = new Error("shared bridge control request timeout");
      try { req?.destroy(err); } catch { /* ignore */ }
      fail(err);
    }, timeoutMs);
    wallTimer.unref?.();

    req = http.request(
      {
        hostname: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer | string) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: T | null = null;
          try { parsed = raw ? (JSON.parse(raw) as T) : null; } catch { parsed = null; }
          succeed({ status: res.statusCode ?? 0, data: parsed, raw });
        });
      },
    );
    req.on("timeout", () => {
      const err = new Error("shared bridge control request timeout");
      req?.destroy(err);
      fail(err);
    });
    req.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    if (payload) req.write(payload);
    req.end();
  });
}

export async function postHandshake(
  urlStr: string,
  token: string,
  payload: HandshakePayload,
  timeoutMs = BRIDGE_HANDSHAKE_POST_TIMEOUT_MS,
): Promise<boolean> {
  const url = new URL(urlStr);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return await new Promise<boolean>((resolvePost) => {
    let settled = false;
    let wallTimer: ReturnType<typeof setTimeout> | undefined;
    let req: http.ClientRequest | undefined;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
      resolvePost(ok);
    };
    wallTimer = setTimeout(() => {
      try { req?.destroy(); } catch { /* ignore */ }
      done(false);
    }, timeoutMs);
    wallTimer.unref?.();

    req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        method: "POST",
        path: url.pathname,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(body.length),
          "X-Tako-Handshake-Token": token,
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const ok = typeof res.statusCode === "number" && res.statusCode >= 200 && res.statusCode < 300;
        res.on("error", () => done(false));
        res.resume();
        res.once("end", () => done(ok));
      },
    );
    req.on("error", () => done(false));
    req.on("timeout", () => { req?.destroy(); done(false); });
    req.write(body);
    req.end();
  });
}

export function isSessionAlive(entry: AttachedSessionEntry, now = Date.now()): boolean {
  if (entry.childPid && isPidAlive(entry.childPid)) return true;
  if (typeof entry.handoffUntil === "number" && now < entry.handoffUntil) return true;
  if (isPidAlive(entry.pid)) return true;
  return false;
}

export function consumeDaemonBootstrapEnv(): {
  rawConfig: string;
  takoToken: string;
  handshakeUrl: string;
  handshakeToken: string;
} {
  const out = {
    rawConfig: process.env[DAEMON_CONFIG_ENV] ?? "",
    takoToken: process.env[DAEMON_TOKEN_ENV] ?? "",
    handshakeUrl: process.env[DAEMON_HANDSHAKE_URL_ENV] ?? "",
    handshakeToken: process.env[DAEMON_HANDSHAKE_TOKEN_ENV] ?? "",
  };
  delete process.env[DAEMON_CONFIG_ENV];
  delete process.env[DAEMON_TOKEN_ENV];
  delete process.env[DAEMON_HANDSHAKE_URL_ENV];
  delete process.env[DAEMON_HANDSHAKE_TOKEN_ENV];
  return out;
}

export function startDaemonSessionReaper(opts: {
  sessions: Map<string, AttachedSessionEntry>;
  isShuttingDown: () => boolean;
  maybeShutdownIfIdle: () => Promise<boolean>;
  scheduleExit: () => void;
}): ReturnType<typeof setInterval> {
  const reapMsRaw = Number(process.env[DAEMON_REAP_INTERVAL_ENV] ?? "");
  const reapIntervalMs =
    Number.isFinite(reapMsRaw) && reapMsRaw >= BRIDGE_MIN_REAP_INTERVAL_MS
      ? reapMsRaw
      : BRIDGE_DEFAULT_REAP_INTERVAL_MS;
  let reaping = false;
  const timer = setInterval(() => {
    if (reaping || opts.isShuttingDown()) return;
    let anyDead = false;
    for (const entry of opts.sessions.values()) {
      if (!isSessionAlive(entry)) {
        anyDead = true;
        break;
      }
    }
    if (!anyDead && opts.sessions.size > 0) return;
    reaping = true;
    void opts
      .maybeShutdownIfIdle()
      .then((closedNow) => { if (closedNow) opts.scheduleExit(); })
      .catch(() => {})
      .finally(() => { reaping = false; });
  }, reapIntervalMs);
  timer.unref?.();
  return timer;
}

export async function withSeatCoordLock<T>(
  homeDir: string,
  fn: () => Promise<T>,
  opts?: { timeoutMs?: number; pollMs?: number },
): Promise<T> {
  migrateLegacyGeminiStateFiles(homeDir);
  const lockPath = seatCoordLockPath(homeDir);
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const timeoutMs = opts?.timeoutMs ?? COORD_LOCK_TIMEOUT_MS;
  const pollMs = opts?.pollMs ?? COORD_LOCK_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  const lockToken = `${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;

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
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      let stale = false;
      try {
        const raw = readFileSync(lockPath, "utf8");
        if (!raw.trim()) {
          if (Date.now() - statSync(lockPath).mtimeMs > COORD_LOCK_CORRUPT_STALE_MS) stale = true;
        } else {
          let parsed: { pid?: number; created_at?: string } | null = null;
          try {
            parsed = JSON.parse(raw) as { pid?: number; created_at?: string };
          } catch {
            if (Date.now() - statSync(lockPath).mtimeMs > COORD_LOCK_CORRUPT_STALE_MS) stale = true;
          }
          if (parsed) {
            if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) {
              stale = true;
            } else if (Date.now() - statSync(lockPath).mtimeMs > COORD_LOCK_LIVE_STALE_MS) {
              stale = true;
            }
          }
        }
      } catch {
        // file may have been removed concurrently
      }
      if (stale) {
        try { unlinkSync(lockPath); } catch { /* ignore race */ }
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
