import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { LiveSessionStatus, UnifiedSession } from "../sessions/types";
import { normalizeAgyModelId } from "../clients/agy-models";
import { getAgyConversationState, probeAgyConversationOnDaemon, resolveCandidateDaemons } from "./agy-rpc";
import { loadMeshConfig, resolveMeshDir } from "./config";
import { buildCleanCrossClientEnv } from "./launcher";
import {
  detectWorkBuddyAuthRequiredError,
  resolveManagedPtySocket,
  resolveWorkBuddyCliEntry,
  resolveWorkBuddyEffectiveModel,
  resolveWorkBuddyNodeBinary,
  type AgyLiveDaemon,
} from "./live-probe";
import { sanitizeCliResumeModel, stripInternalModelPrefixes, validateMeshModelId } from "./protocol";
import {
  encodeClaudeProjectDir,
  resolveEffectiveResumeCwd,
  syncClaudeResumeSessionFile,
} from "./resume-cwd";
import { isTraeCliSessionPath } from "./runtime-state";
import { spawnSafe } from "./spawn-safe";
export { encodeClaudeProjectDir, resolveEffectiveResumeCwd, syncClaudeResumeSessionFile };

export type WakeDriverUsed = "local_rpc" | "pty_socket" | "hook_mailbox" | "headless_resume";

export interface WakeDeliveryResult {
  ok: boolean;
  driver: WakeDriverUsed;
  replyText?: string;
  queued?: boolean;
  error?: string;
}

async function probeSingleDaemonForWake(
  daemon: AgyLiveDaemon,
  nativeId: string,
  fetchFn: typeof fetch,
): Promise<{ daemon: AgyLiveDaemon; priority: number } | null> {
  const officialState = await probeAgyConversationOnDaemon(daemon, nativeId, {
    fetchFn,
    timeoutMs: 1500,
  });
  if (officialState) {
    const priority =
      officialState.runState === "RUN_STATE_RUNNING"
        ? 3
        : officialState.runState === "RUN_STATE_CANCELLING"
          ? 2
          : 1;
    return { daemon, priority };
  }
  try {
    const legacyRes = await fetchFn(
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
    if (legacyRes.ok) {
      return { daemon, priority: 0 };
    }
  } catch {}
  return null;
}

/**
 * P1: In-place Local RPC Waker (Antigravity LanguageServer SendUserCascadeMessage).
 * Concurrently probes all candidate daemons (including ANTIGRAVITY_LS_ADDRESS) so a single hung daemon
 * cannot stall discovery of the daemon holding the target conversation.
 */
export async function tryWakeAgyViaLocalRpc(
  nativeId: string,
  message: string,
  opts?: { daemons?: AgyLiveDaemon[]; fetchFn?: typeof fetch },
): Promise<WakeDeliveryResult | null> {
  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) return null;
  const fetchFn = opts?.fetchFn ?? fetch;

  const probeResults = await Promise.allSettled(
    daemons.map((daemon) => probeSingleDaemonForWake(daemon, nativeId, fetchFn)),
  );
  const matches = probeResults
    .filter(
      (r): r is PromiseFulfilledResult<{ daemon: AgyLiveDaemon; priority: number }> =>
        r.status === "fulfilled" && r.value !== null,
    )
    .map((r) => r.value)
    .sort((a, b) => b.priority - a.priority);

  for (const { daemon } of matches) {
    try {
      const sendRes = await fetchFn(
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
 * Gracefully pauses/cancels an in-flight Antigravity conversation turn via local LanguageServer RPC
 * without destroying the conversation. Only targets daemons actively running/cancelling (or legacy matches)
 * and keeps per-request timeouts tight so multi-daemon probes never exceed Switch's 13s RPC budget.
 */
export async function tryPauseAgyViaLocalRpc(
  nativeId: string,
  opts?: { daemons?: AgyLiveDaemon[]; fetchFn?: typeof fetch },
): Promise<WakeDeliveryResult | null> {
  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) return null;
  const fetchFn = opts?.fetchFn ?? fetch;

  const probeResults = await Promise.allSettled(
    daemons.map((daemon) => probeSingleDaemonForWake(daemon, nativeId, fetchFn)),
  );
  const matches = probeResults
    .filter(
      (r): r is PromiseFulfilledResult<{ daemon: AgyLiveDaemon; priority: number }> =>
        r.status === "fulfilled" && r.value !== null,
    )
    .map((r) => r.value)
    // Skip daemons explicitly reporting RUN_STATE_IDLE (priority === 1) so we don't fire no-op cancels.
    .filter((m) => m.priority >= 2 || m.priority === 0)
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 2);

  for (const { daemon } of matches) {
    // 1. Official LanguageServer CancelCascadeInvocation
    try {
      const cancelRes = await fetchFn(
        `http://127.0.0.1:${daemon.httpPort}/exa.language_server_pb.LanguageServerService/CancelCascadeInvocation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-codeium-csrf-token": daemon.csrfToken,
          },
          body: JSON.stringify({
            cascadeId: nativeId,
            conversationId: nativeId,
          }),
          signal: AbortSignal.timeout(2500),
        },
      );
      if (cancelRes.ok) {
        return { ok: true, driver: "local_rpc" };
      }
    } catch {}

    // 2. Fallback Connect product.v1.ConversationService/CancelConversation (strict proto3 payload)
    try {
      const connectRes = await fetchFn(
        `http://127.0.0.1:${daemon.httpPort}/product.v1.ConversationService/CancelConversation`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": daemon.csrfToken,
          },
          body: JSON.stringify({
            conversationId: nativeId,
          }),
          signal: AbortSignal.timeout(2500),
        },
      );
      if (connectRes.ok) {
        return { ok: true, driver: "local_rpc" };
      }
    } catch {}
  }
  return null;
}

/**
 * Sends a soft Ctrl+C / interrupt frame over a managed PTY socket and requires an explicit JSON `{ ok: true }` ACK
 * from the peer before reporting success (prevents false-positive short-circuiting on sockets without interrupt support).
 */
export async function tryInterruptViaPtySocket(socketPath: string): Promise<WakeDeliveryResult | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: WakeDeliveryResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve(val);
    };
    const client = createConnection(socketPath);
    const timer = setTimeout(() => finish(null), 1000);
    let buf = "";

    client.on("connect", () => {
      const payload = JSON.stringify({ type: "interrupt" }) + "\n";
      client.write(payload);
    });
    client.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      const raw = (nl >= 0 ? buf.slice(0, nl) : buf).trim();
      if (!raw) return;
      try {
        const ack = JSON.parse(raw) as { ok?: boolean };
        if (ack && ack.ok === true) {
          finish({ ok: true, driver: "pty_socket" });
        } else if (nl >= 0) {
          finish(null);
        }
      } catch {
        if (nl >= 0) finish(null);
      }
    });
    client.on("end", () => finish(null));
    client.on("error", () => finish(null));
  });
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

export function normalizeClaudeResumeModel(
  rawModel?: string,
  preferredModel?: string,
): string | undefined {
  const cleanOne = (candidate?: string): string | undefined => {
    const stripped = stripInternalModelPrefixes(candidate);
    if (!stripped || stripped.toLowerCase() === "default") {
      return undefined;
    }
    // Strip any remaining upstream provider prefix (e.g. "provider/kimi-k3.2-flash" -> "kimi-k3.2-flash")
    // because gateways reject internal channel prefixes with HTTP 403 on token model-limit checks.
    const slashIdx = stripped.lastIndexOf("/");
    const normalized = slashIdx >= 0 ? stripped.slice(slashIdx + 1).trim() : stripped;
    if (
      !normalized ||
      normalized === "<synthetic>" ||
      normalized.toLowerCase() === "default" ||
      !/^[a-zA-Z0-9._:@][a-zA-Z0-9._:@-]{0,127}$/.test(normalized)
    ) {
      return undefined;
    }
    return normalized;
  };
  return cleanOne(preferredModel) ?? cleanOne(rawModel);
}

export function buildHeadlessResumeCommand(
  session: UnifiedSession,
  message: string,
  opts?: {
    allowSkipPermissions?: boolean;
    effectiveCwd?: string;
    preferredModel?: string;
    home?: string;
    workbuddyCliEntry?: string;
  },
): { cmd: string; args: string[]; cwd?: string } | null {
  const cwd = opts?.effectiveCwd ?? session.cwd;
  const skipPerms = opts?.allowSkipPermissions === true;
  switch (session.source) {
    case "claude": {
      const safeModel = normalizeClaudeResumeModel(session.model, opts?.preferredModel);
      return {
        cmd: "claude",
        args: [
          "--resume",
          session.nativeId,
          ...(safeModel ? ["--model", safeModel] : []),
          ...(skipPerms ? ["--dangerously-skip-permissions"] : []),
          "-p",
          message,
        ],
        cwd,
      };
    }
    case "workbuddy": {
      const wbHome = opts?.home ?? homedir();
      const wbEntry = opts?.workbuddyCliEntry ?? resolveWorkBuddyCliEntry();
      if (!wbEntry) return null;
      const safePreferredWb =
        opts?.preferredModel &&
        validateMeshModelId(opts.preferredModel).ok &&
        stripInternalModelPrefixes(opts.preferredModel)
          ? opts.preferredModel.trim()
          : undefined;
      const requestedWbModel = safePreferredWb ?? session.model;
      const wbModel = resolveWorkBuddyEffectiveModel(requestedWbModel, wbHome);
      const wbModelArgs = wbModel ? ["--model", wbModel] : [];
      const wbMcpPath = join(wbHome, ".workbuddy", "mcp.json");
      const wbMcpArgs = existsSync(wbMcpPath) ? ["--mcp-config", wbMcpPath] : [];
      return {
        cmd: resolveWorkBuddyNodeBinary(wbHome),
        args: [wbEntry, "-r", session.nativeId, ...(skipPerms ? ["-y"] : []), ...wbModelArgs, ...wbMcpArgs, "-p", message],
        cwd,
      };
    }
    case "codex": {
      const codexModel = sanitizeCliResumeModel(opts?.preferredModel);
      return {
        cmd: "codex",
        args: [
          "exec", "resume", "--skip-git-repo-check",
          ...(skipPerms ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
          ...(codexModel ? ["-m", codexModel] : []),
          "--", session.nativeId, message,
        ],
        cwd,
      };
    }
    case "agy": {
      const rawAgy = sanitizeCliResumeModel(opts?.preferredModel);
      const agyModel = rawAgy ? sanitizeCliResumeModel(normalizeAgyModelId(rawAgy)) : undefined;
      return { cmd: "agy", args: ["--conversation", session.nativeId, ...(agyModel ? ["--model", agyModel] : []), "-p", message], cwd };
    }
    case "grok": {
      const grokModel = sanitizeCliResumeModel(opts?.preferredModel);
      return { cmd: "grok", args: ["--resume", session.nativeId, ...(grokModel ? ["-m", grokModel] : []), "-p", message], cwd };
    }
    case "pi": {
      const piTarget = session.sourcePath && existsSync(session.sourcePath) ? session.sourcePath : session.nativeId;
      const piModel = sanitizeCliResumeModel(opts?.preferredModel);
      return { cmd: "pi", args: ["--session", piTarget, ...(piModel ? ["--model", piModel] : []), "-p", message], cwd };
    }
    case "traex":
      return isTraeCliSessionPath(session.sourcePath)
        ? { cmd: "traex", args: ["exec", "resume", session.nativeId, message], cwd }
        : null;
    default:
      return null;
  }
}

export function runSubprocessCapture(
  cmd: string,
  args: string[],
  cwd?: string,
  timeoutMs = 120_000,
  targetClient = "unknown",
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  const safeCwd = resolveEffectiveResumeCwd(cwd);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnSafe(cmd, args, {
        cwd: safeCwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildCleanCrossClientEnv(targetClient),
      });
    } catch (err) {
      resolve({ ok: false, stdout: "", stderr: (err as Error).message, code: -1 });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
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
  liveStatus?: LiveSessionStatus;
  message: string;
  fromSession?: string;
  wait?: boolean;
  timeoutMs?: number;
  takoHome?: string;
  preferredModel?: string;
  explicitModel?: boolean;
  tryWakeAgyFn?: typeof tryWakeAgyViaLocalRpc;
  getAgyStateFn?: typeof getAgyConversationState;
}): Promise<WakeDeliveryResult> {
  const { session, message, fromSession, wait = true, timeoutMs = 120_000, takoHome, preferredModel } = opts;
  let isBusy = opts.liveStatus === "running" || opts.liveStatus === "waiting_approval";

  // P1: Local RPC wake for online Antigravity CLI / Desktop sessions.
  // Skip SendUserCascadeMessage (cannot dynamically switch models) when caller explicitly requests
  // a different model on an idle session, so P4 headless resume applies `--model`.
  if (session.source === "agy") {
    const rawPref = preferredModel ? sanitizeCliResumeModel(preferredModel) : undefined;
    const normPref = rawPref ? normalizeAgyModelId(rawPref).toLowerCase() : undefined;
    const rawSess = session.model ? stripInternalModelPrefixes(session.model) ?? session.model : undefined;
    const normSess = rawSess ? normalizeAgyModelId(rawSess).toLowerCase() : undefined;
    const wantsModelSwitch = Boolean(opts.explicitModel && normPref && normPref !== normSess);
    if (wantsModelSwitch && !isBusy) {
      const liveAgy = await (opts.getAgyStateFn ?? getAgyConversationState)(session.nativeId, { timeoutMs: 1200 }).catch(() => null);
      if (liveAgy?.runState === "RUN_STATE_RUNNING" || liveAgy?.runState === "RUN_STATE_CANCELLING") {
        isBusy = true;
      }
    }
    if (!wantsModelSwitch || isBusy) {
      const rpcResult = await (opts.tryWakeAgyFn ?? tryWakeAgyViaLocalRpc)(session.nativeId, message);
      if (rpcResult) return rpcResult;
    }
  }

  // P2: Managed PTY socket wake for idle terminal CLI sessions
  const ptySock = resolveManagedPtySocket(session.key, takoHome);
  if (ptySock && !isBusy) {
    const ptyResult = await tryWakeViaPtySocket(ptySock, message);
    if (ptyResult) return ptyResult;
  }

  // P3: If session is currently busy running/waiting on an online turn, drop into HookMailbox for Stop-hook pickup
  if (isBusy) {
    return enqueueHookMailboxMessage(session.key, message, fromSession, takoHome);
  }

  // P4: Headless --resume / -r execution
  const effectiveCwd = resolveEffectiveResumeCwd(session.cwd);
  if (session.source === "claude") {
    syncClaudeResumeSessionFile({ session, effectiveCwd });
  }
  const meshCfg = await loadMeshConfig(takoHome);
  const spec = buildHeadlessResumeCommand(session, message, {
    allowSkipPermissions: meshCfg.allowSkipPermissions === true,
    effectiveCwd,
    preferredModel,
  });
  if (!spec) {
    return {
      ok: false,
      driver: "headless_resume",
      error: `Client source '${session.source}' does not support headless resume and has no online RPC/PTY endpoint.`,
    };
  }

  if (!wait) {
    try {
      const child = spawnSafe(spec.cmd, spec.args, {
        cwd: resolveEffectiveResumeCwd(spec.cwd),
        detached: true,
        stdio: "ignore",
        env: buildCleanCrossClientEnv(session.source),
      });
      child.on("error", () => {});
      child.unref();
      return { ok: true, driver: "headless_resume", queued: true };
    } catch (err) {
      return {
        ok: false,
        driver: "headless_resume",
        error: (err as Error).message,
      };
    }
  }

  const res = await runSubprocessCapture(spec.cmd, spec.args, spec.cwd, timeoutMs, session.source);
  if (!res.ok) {
    return {
      ok: false,
      driver: "headless_resume",
      error: res.stderr || `Headless resume exited with code ${res.code}`,
    };
  }
  if (session.source === "workbuddy") {
    const authErr = detectWorkBuddyAuthRequiredError(res.stdout, res.stderr);
    if (authErr) {
      return {
        ok: false,
        driver: "headless_resume",
        error: authErr,
      };
    }
  }
  return {
    ok: true,
    driver: "headless_resume",
    replyText: res.stdout,
  };
}
