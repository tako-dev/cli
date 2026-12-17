import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { UnifiedSession } from "../sessions/types";
import { loadMeshConfig, resolveMeshDir } from "./config";
import { buildCleanCrossClientEnv } from "./launcher";
import {
  discoverAgyLiveDaemons,
  resolveManagedPtySocket,
  resolveWorkBuddyCliEntry,
  resolveWorkBuddyEffectiveModel,
  resolveWorkBuddyNodeBinary,
} from "./live-probe";

export type WakeDriverUsed = "local_rpc" | "pty_socket" | "hook_mailbox" | "headless_resume";

export interface WakeDeliveryResult {
  ok: boolean;
  driver: WakeDriverUsed;
  replyText?: string;
  queued?: boolean;
  error?: string;
}

/**
 * P1: In-place Local RPC Waker (Antigravity LanguageServer SendUserCascadeMessage).
 */
async function tryWakeAgyViaLocalRpc(
  nativeId: string,
  message: string,
): Promise<WakeDeliveryResult | null> {
  const daemons = discoverAgyLiveDaemons();
  for (const daemon of daemons) {
    try {
      // Probe whether this daemon owns or knows the target conversation
      const getRes = await fetch(
        `http://127.0.0.1:${daemon.httpPort}/exa.language_server_pb.LanguageServerService/GetConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-codeium-csrf-token": daemon.csrfToken,
          },
          body: JSON.stringify({ conversationId: nativeId }),
          signal: AbortSignal.timeout(1500),
        },
      );
      if (!getRes.ok) continue;

      const sendRes = await fetch(
        `http://127.0.0.1:${daemon.httpPort}/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-codeium-csrf-token": daemon.csrfToken,
          },
          body: JSON.stringify({
            cascadeId: nativeId,
            conversationId: nativeId,
            items: [{ text: message }],
          }),
          signal: AbortSignal.timeout(5000),
        },
      );
      if (sendRes.ok) {
        return { ok: true, driver: "local_rpc" };
      }
    } catch {}
  }
  return null;
}

/**
 * P2: Managed Transparent PTY Socket Waker (injects directly into an idle managed CLI terminal).
 */
async function tryWakeViaPtySocket(
  socketPath: string,
  message: string,
): Promise<WakeDeliveryResult | null> {
  return new Promise((resolve) => {
    const client = createConnection(socketPath);
    const timer = setTimeout(() => {
      client.destroy();
      resolve(null);
    }, 2000);
    client.on("connect", () => {
      const payload = JSON.stringify({ type: "inject_prompt", text: message }) + "\n";
      client.write(payload, () => {
        clearTimeout(timer);
        client.end();
        resolve({ ok: true, driver: "pty_socket" });
      });
    });
    client.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/**
 * P3: Hook Mailbox Waker (queues message for a currently busy session to pick up on Stop/TurnEnd).
 */
export async function enqueueHookMailboxMessage(
  sessionKey: string,
  message: string,
  fromSession?: string,
  takoHome?: string,
): Promise<WakeDeliveryResult> {
  const safe = sessionKey.replace(/[^A-Za-z0-9._-]/g, "_");
  const boxPath = join(resolveMeshDir(takoHome), "mailbox", `${safe}.json`);
  let items: Array<{ id: string; from?: string; message: string; ts: number }> = [];
  try {
    items = JSON.parse(await readFile(boxPath, "utf8"));
    if (!Array.isArray(items)) items = [];
  } catch {}
  items.push({ id: crypto.randomUUID(), from: fromSession, message, ts: Date.now() });
  await mkdir(dirname(boxPath), { recursive: true, mode: 0o700 });
  await writeFile(boxPath, JSON.stringify(items, null, 2), { encoding: "utf8", mode: 0o600 });
  return { ok: true, driver: "hook_mailbox", queued: true };
}

export async function drainHookMailboxMessages(
  sessionKey: string,
  takoHome?: string,
): Promise<Array<{ id: string; from?: string; message: string; ts: number }>> {
  const safe = sessionKey.replace(/[^A-Za-z0-9._-]/g, "_");
  const boxPath = join(resolveMeshDir(takoHome), "mailbox", `${safe}.json`);
  try {
    const items = JSON.parse(await readFile(boxPath, "utf8"));
    if (!Array.isArray(items) || items.length === 0) return [];
    await writeFile(boxPath, "[]", { encoding: "utf8", mode: 0o600 });
    return items;
  } catch {
    return [];
  }
}

export function buildHeadlessResumeCommand(
  session: UnifiedSession,
  message: string,
  opts?: { allowSkipPermissions?: boolean },
): { cmd: string; args: string[]; cwd?: string } | null {
  const cwd = session.cwd;
  const skipPerms = opts?.allowSkipPermissions === true;
  switch (session.source) {
    case "claude":
      return {
        cmd: "claude",
        args: ["--resume", session.nativeId, ...(skipPerms ? ["--dangerously-skip-permissions"] : []), "-p", message],
        cwd,
      };
    case "workbuddy": {
      const wbEntry = resolveWorkBuddyCliEntry();
      if (!wbEntry) return null;
      const wbModel = resolveWorkBuddyEffectiveModel(session.model);
      const wbModelArgs = wbModel ? ["--model", wbModel] : [];
      const wbMcpPath = join(homedir(), ".workbuddy", "mcp.json");
      const wbMcpArgs = existsSync(wbMcpPath) ? ["--mcp-config", wbMcpPath] : [];
      return {
        cmd: resolveWorkBuddyNodeBinary(),
        args: [wbEntry, "-r", session.nativeId, ...(skipPerms ? ["-y"] : []), ...wbModelArgs, ...wbMcpArgs, "-p", message],
        cwd,
      };
    }
    case "codex":
      return {
        cmd: "codex",
        args: ["exec", "resume", session.nativeId, message],
        cwd,
      };
    case "agy":
      return { cmd: "agy", args: ["--conversation", session.nativeId, "-p", message], cwd };
    case "grok":
      return { cmd: "grok", args: ["--resume", session.nativeId, "-p", message], cwd };
    case "pi":
      return { cmd: "pi", args: ["--session", session.nativeId, "-p", message], cwd };
    case "traex":
      return { cmd: "traex", args: ["exec", "resume", session.nativeId, message], cwd };
    default:
      return null;
  }
}

function runSubprocessCapture(
  cmd: string,
  args: string[],
  cwd?: string,
  timeoutMs = 120_000,
  targetClient = "unknown",
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: cwd || process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCleanCrossClientEnv(targetClient),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, stdout: "", stderr: err.message, code: -1 });
    });
  });
}

/**
 * Unified 4-tier wake dispatcher: P1 LocalRPC -> P2 PtySocket -> P3 HookMailbox (if running) -> P4 HeadlessResume.
 */
export async function deliverMessageToSession(opts: {
  session: UnifiedSession;
  liveStatus?: "running" | "idle_online" | "offline_resumable";
  message: string;
  fromSession?: string;
  wait?: boolean;
  timeoutMs?: number;
  takoHome?: string;
}): Promise<WakeDeliveryResult> {
  const { session, message, fromSession, wait = true, timeoutMs = 120_000, takoHome } = opts;

  // P1: Local RPC wake for online Antigravity CLI / Desktop sessions
  if (session.source === "agy") {
    const rpcResult = await tryWakeAgyViaLocalRpc(session.nativeId, message);
    if (rpcResult) return rpcResult;
  }

  // P2: Managed PTY socket wake for idle terminal CLI sessions
  const ptySock = resolveManagedPtySocket(session.key, takoHome);
  if (ptySock && opts.liveStatus !== "running") {
    const ptyResult = await tryWakeViaPtySocket(ptySock, message);
    if (ptyResult) return ptyResult;
  }

  // P3: If session is currently busy running an online turn, drop into HookMailbox for Stop-hook pickup
  if (opts.liveStatus === "running") {
    return enqueueHookMailboxMessage(session.key, message, fromSession, takoHome);
  }

  // P4: Headless --resume / -r execution
  const meshCfg = await loadMeshConfig(takoHome);
  const spec = buildHeadlessResumeCommand(session, message, {
    allowSkipPermissions: meshCfg.allowSkipPermissions === true,
  });
  if (!spec) {
    return {
      ok: false,
      driver: "headless_resume",
      error: `Client source '${session.source}' does not support headless resume and has no online RPC/PTY endpoint.`,
    };
  }

  if (!wait) {
    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd || process.cwd(),
      detached: true,
      stdio: "ignore",
      env: buildCleanCrossClientEnv(session.source),
    });
    child.unref();
    return { ok: true, driver: "headless_resume", queued: true };
  }

  const res = await runSubprocessCapture(spec.cmd, spec.args, spec.cwd, timeoutMs, session.source);
  if (!res.ok) {
    return {
      ok: false,
      driver: "headless_resume",
      error: res.stderr || `Headless resume exited with code ${res.code}`,
    };
  }
  return {
    ok: true,
    driver: "headless_resume",
    replyText: res.stdout,
  };
}
