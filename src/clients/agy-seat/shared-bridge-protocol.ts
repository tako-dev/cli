import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import { SeatGatewayError } from "./gateway-client";
import { ForeignSeatOwnerError, isPidAlive, PendingSeatReceiptError } from "./session";
import { UntracedSeatPlaceholderError } from "./tokens";
import type { SeatClientKind } from "./cli-args";
import type { SharedBridgeRecord } from "./shared-bridge-state";

export const DAEMON_CONFIG_ENV = "TAKO_SEAT_DAEMON_CONFIG";
export const DAEMON_TOKEN_ENV = "TAKO_SEAT_DAEMON_TOKEN";
export const DAEMON_HANDSHAKE_URL_ENV = "TAKO_SEAT_HANDSHAKE_URL";
export const DAEMON_HANDSHAKE_TOKEN_ENV = "TAKO_SEAT_HANDSHAKE_TOKEN";
export const DAEMON_REAP_INTERVAL_ENV = "TAKO_SEAT_REAP_INTERVAL_MS";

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

export async function postHandshake(urlStr: string, token: string, payload: HandshakePayload): Promise<boolean> {
  const url = new URL(urlStr);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return await new Promise<boolean>((resolvePost) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolvePost(ok);
    };
    const req = http.request(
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
        timeout: 5_000,
      },
      (res) => {
        const ok = typeof res.statusCode === "number" && res.statusCode >= 200 && res.statusCode < 300;
        res.resume();
        res.once("end", () => done(ok));
      },
    );
    req.on("error", () => done(false));
    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.write(body);
    req.end();
  });
}

export function isSessionAlive(entry: AttachedSessionEntry): boolean {
  if (isPidAlive(entry.pid)) return true;
  if (entry.childPid && isPidAlive(entry.childPid)) return true;
  return false;
}
