import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ParsedFlags, SeatClientKind } from "./cli-args";
import type { ResolvedSeatCredentials } from "./gateway-client";
import { buildSeatDaemonSpawnEnv } from "./network";
import {
  bridgeSecretMatches,
  DAEMON_CONFIG_ENV,
  DAEMON_HANDSHAKE_TOKEN_ENV,
  DAEMON_HANDSHAKE_URL_ENV,
  DAEMON_TOKEN_ENV,
  deserializeBridgeError,
  readControlJsonBody,
  type DaemonInitConfig,
  type HandshakePayload,
} from "./shared-bridge-protocol";
import { resolveSeatDaemonCommand, type SharedBridgeRecord } from "./shared-bridge-state";

export const DAEMON_HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_STDERR_BYTES = 2 * 1024;
const MAX_STDERR_DISPLAY_CHARS = 400;

export function installDaemonPipeErrorGuards(): void {
  process.stderr?.on("error", () => {});
  process.stdout?.on("error", () => {});
  if (process.platform !== "win32") {
    process.on("SIGPIPE", () => {});
  }
}

export function sanitizeDaemonStderr(raw: string): string {
  const cleaned = raw
    // URL embedded credentials: scheme://user:pass@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+):([^/\s@?#]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    // Auth & seat control headers (colon form, preserving trailing fields)
    .replace(
      /((?:x-tako-bridge-secret|x-tako-handshake-token|x-api-key)\s*:\s*)[^\s,;"]+/gi,
      "$1[REDACTED]",
    )
    .replace(/Authorization\s*:\s*(?:Bearer|Basic)\s+[^\s,;"]+/gi, "Authorization: [REDACTED]")
    .replace(/(Bearer|Basic)\s+[^\s,;"]+/gi, "$1 [REDACTED]")
    .replace(/ya29\.tako-seat\.[A-Za-z0-9._-]+/gi, "ya29.tako-seat.[REDACTED]")
    .replace(/ya29\.[A-Za-z0-9._-]+/gi, "ya29.[REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]{6,}/gi, "sk-[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[JWT_REDACTED]")
    .replace(
      /("(?:token|lease_token|bridge_token|access_token|refresh_token|api_?key|key|secret|bridge_secret|client_secret|password|pass|authorization)"\s*:\s*")[^"]*"/gi,
      '$1[REDACTED]"',
    )
    .replace(
      /((?:[?&]|\b)(?:token|lease_token|bridge_token|access_token|refresh_token|api_?key|key|secret|bridge_secret|client_secret|password|pass|authorization)\s*=\s*)[^\s&,"']+/gi,
      "$1[REDACTED]",
    )
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= MAX_STDERR_DISPLAY_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_STDERR_DISPLAY_CHARS)}...`;
}

export async function spawnSharedBridgeDaemon(
  creds: ResolvedSeatCredentials,
  flags: ParsedFlags,
  clientKind: SeatClientKind,
  initialSessionId: string,
  opts?: { handshakeTimeoutMs?: number },
): Promise<{ bridge: SharedBridgeRecord; activeWindowCount: number }> {
  const handshakeTimeoutMs = opts?.handshakeTimeoutMs ?? DAEMON_HANDSHAKE_TIMEOUT_MS;
  const handshakeToken = randomBytes(24).toString("hex");
  let settleHandshake!: (payload: HandshakePayload) => void;
  let rejectHandshake!: (err: Error) => void;
  let settled = false;

  const handshakePromise = new Promise<HandshakePayload>((res, rej) => {
    settleHandshake = (p) => {
      if (settled) return;
      settled = true;
      res(p);
    };
    rejectHandshake = (e) => {
      if (settled) return;
      settled = true;
      rej(e);
    };
  });

  const server = http.createServer((req, res) => {
    void (async () => {
      const hdr = Array.isArray(req.headers["x-tako-handshake-token"])
        ? req.headers["x-tako-handshake-token"][0]
        : req.headers["x-tako-handshake-token"];
      if (!bridgeSecretMatches(hdr, handshakeToken)) {
        res.writeHead(401);
        res.end();
        return;
      }
      const payload = await readControlJsonBody<HandshakePayload>(req);
      res.writeHead(200);
      res.end("ok");
      settleHandshake(payload);
    })().catch(() => {
      res.writeHead(400);
      res.end();
    });
  });

  await new Promise<void>((resListen, rejListen) => {
    server.once("error", rejListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejListen);
      resListen();
    });
  });

  const handshakePort = (server.address() as AddressInfo).port;
  const cmd = resolveSeatDaemonCommand();
  const initConfig: DaemonInitConfig = {
    homeDir: creds.homeDir,
    stateDir: creds.stateDir,
    gatewayUrl: creds.gatewayUrl,
    clientKind,
    accountCode: flags.account?.trim() || undefined,
    inviteCode: flags.invite?.trim() || undefined,
    noAutoSwitch: flags.noAutoSwitch,
    initialSessionId,
    initialPid: process.pid,
    restoreOnExit: flags.restoreOnExit,
    releaseOnExit: flags.releaseOnExit,
  };

  const child = spawn(cmd[0]!, cmd.slice(1), {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
    env: {
      ...buildSeatDaemonSpawnEnv(process.env, creds.gatewayUrl),
      [DAEMON_CONFIG_ENV]: JSON.stringify(initConfig),
      [DAEMON_TOKEN_ENV]: creds.token,
      [DAEMON_HANDSHAKE_URL_ENV]: `http://127.0.0.1:${handshakePort}/ready`,
      [DAEMON_HANDSHAKE_TOKEN_ENV]: handshakeToken,
    },
  });

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  const onStderrData = (chunk: Buffer | string) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
    stderrChunks.push(slice);
    stderrBytes += slice.length;
  };
  child.stderr?.on("data", onStderrData);
  child.stderr?.on("error", () => {});

  const formatStderrSuffix = (): string => {
    if (stderrChunks.length === 0) return "";
    const detail = sanitizeDaemonStderr(Buffer.concat(stderrChunks).toString("utf8"));
    return detail ? `（${detail}）` : "";
  };

  const appendStderrToError = (err: Error): Error => {
    const suffix = formatStderrSuffix();
    if (!suffix || err.message.includes(suffix)) return err;
    err.message = `${err.message}${suffix}`;
    return err;
  };

  let exitFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const onChildError = (err: Error) => {
    rejectHandshake(new Error(`启动本机坐席共享桥失败: ${err.message}${formatStderrSuffix()}`));
  };
  const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
    // Allow an in-flight loopback error handshake to arrive first so exact gateway error codes are preserved.
    exitFallbackTimer = setTimeout(() => {
      rejectHandshake(
        new Error(
          `本机坐席共享桥未能完成初始化即退出（code=${code ?? "null"}, signal=${signal ?? "null"}）${formatStderrSuffix()}。`,
        ),
      );
    }, 80);
    exitFallbackTimer.unref?.();
  };
  child.once("error", onChildError);
  child.once("exit", onChildExit);

  const killStalledDaemon = () => {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore if already exited
    }
  };
  const timeoutSec = Math.max(1, Math.round(handshakeTimeoutMs / 1000));
  const timer = setTimeout(() => {
    killStalledDaemon();
    rejectHandshake(
      new Error(`等待本机坐席共享桥初始化超时（${timeoutSec}s），请检查网络连接后重试${formatStderrSuffix()}。`),
    );
  }, handshakeTimeoutMs);
  timer.unref?.();

  try {
    const payload = await handshakePromise;
    if (!payload.ok || !payload.bridge) {
      killStalledDaemon();
      throw appendStderrToError(deserializeBridgeError(payload.error));
    }
    child.stderr?.off("data", onStderrData);
    child.stderr?.destroy();
    child.unref();
    return {
      bridge: payload.bridge,
      activeWindowCount: payload.active_window_count ?? 1,
    };
  } catch (err) {
    killStalledDaemon();
    throw err;
  } finally {
    clearTimeout(timer);
    if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
    child.off("error", onChildError);
    child.off("exit", onChildExit);
    child.stderr?.off("data", onStderrData);
    child.stderr?.destroy();
    server.close();
  }
}
