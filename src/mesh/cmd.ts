import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { MeshBus } from "./bus";
import {
  parseMeshChatArgs,
  parseMeshInteractArgs,
  parseMeshLaunchArgs,
  parseMeshReadArgs,
  parseOptionalBool,
  parseOptionalInt,
  readStdinJsonPayload,
} from "./cmd-args";
import { loadMeshConfig, resolveMeshDir, saveMeshConfig } from "./config";
import { MeshHubConnector } from "./hub-connector";
import { waitForInteractionDecision } from "./interaction-bridge";
import { runManagedLaunchWorker } from "./managed-runs";
import { runTakoMeshMcpServer } from "./mcp-server";
import type { InteractionDecision } from "./protocol";

export {
  parseMeshChatArgs,
  parseMeshInteractArgs,
  parseMeshLaunchArgs,
  parseMeshReadArgs,
  readStdinJsonPayload,
};

export interface MeshHookRunResult {
  queuedMessages: Array<{ id: string; from?: string; message: string; ts: number }>;
  backgroundSyncScheduled: boolean;
  stdout?: string;
  interactionDecision?: InteractionDecision | null;
}

export function spawnDetachedHookHeartbeat(takoHome?: string): boolean {
  try {
    const entry = process.argv[1];
    const spawnArgs = entry
      ? [entry, "mesh", "hub-sync", "--heartbeat-only"]
      : ["mesh", "hub-sync", "--heartbeat-only"];
    const child = spawn(process.execPath, spawnArgs, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: takoHome ? { ...process.env, TAKO_HOME: takoHome } : process.env,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function readStdinBounded(timeoutMs = 500): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onEnd);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    };
    const onEnd = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.once("error", onEnd);
    process.stdin.resume();
  });
}

function buildClaudePermissionHookOutput(decision: InteractionDecision): string {
  const behavior = decision.action === "approve" ? "allow" : "deny";
  const decisionPayload: Record<string, unknown> = { behavior };
  if (behavior === "deny" && decision.message && decision.message.trim()) {
    decisionPayload.message = decision.message.trim();
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: decisionPayload,
    },
  });
}

/**
 * Lifecycle hook handler for SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PermissionRequest / Stop.
 * Records local live state, drains local mailbox messages, optionally waits for remote approval decisions
 * on PermissionRequest when --wait-decision or TAKO_MESH_HOOK_WAIT_MS > 0 is enabled, and schedules a detached
 * heartbeat-only background sync if a Hub is configured.
 */
export async function runMeshHook(opts: {
  bus: MeshBus;
  client: string;
  event: string;
  hookPayload?: Record<string, any>;
  pid?: number;
  takoHome?: string;
  waitDecision?: boolean;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  scheduleBackgroundHeartbeat?: (takoHome?: string) => boolean;
}): Promise<MeshHookRunResult> {
  const payload = opts.hookPayload ?? {};
  const sessionId =
    typeof payload.session_id === "string"
      ? payload.session_id
      : typeof payload.conversation_id === "string"
        ? payload.conversation_id
        : undefined;
  const cwd = typeof payload.cwd === "string" ? payload.cwd : process.cwd();

  const envWaitMs = parseOptionalInt(process.env.TAKO_MESH_HOOK_WAIT_MS) ?? 0;
  const effectiveWaitMs =
    opts.event === "PermissionRequest"
      ? opts.waitDecision
        ? opts.waitTimeoutMs ?? (envWaitMs > 0 ? envWaitMs : 120_000)
        : envWaitMs > 0
          ? envWaitMs
          : 0
      : 0;

  const { queuedMessages, sessionKey, pendingInteraction } = await opts.bus.recordHookEvent({
    client: opts.client,
    event: opts.event,
    sessionId,
    cwd,
    pid: opts.pid ?? process.ppid,
    payload,
    canRespondRemotely: effectiveWaitMs > 0,
    ...(effectiveWaitMs > 0 ? { waitTimeoutMs: effectiveWaitMs } : {}),
  });

  let backgroundSyncScheduled = false;
  const cfg = await loadMeshConfig(opts.takoHome);
  if (cfg.enabled && cfg.hub?.url) {
    const scheduler = opts.scheduleBackgroundHeartbeat ?? spawnDetachedHookHeartbeat;
    backgroundSyncScheduled = scheduler(opts.takoHome);
  }

  if (opts.event === "PermissionRequest" && effectiveWaitMs > 0 && sessionKey && pendingInteraction) {
    const decision = await waitForInteractionDecision(
      sessionKey,
      pendingInteraction.id,
      effectiveWaitMs,
      opts.takoHome,
      { pollIntervalMs: opts.pollIntervalMs },
    );
    if (decision) {
      return {
        queuedMessages,
        backgroundSyncScheduled,
        interactionDecision: decision,
        stdout: buildClaudePermissionHookOutput(decision),
      };
    }
    return {
      queuedMessages,
      backgroundSyncScheduled,
      interactionDecision: null,
    };
  }

  if (queuedMessages.length > 0) {
    const msgText = queuedMessages
      .map((m) => `[TakoMesh Message from ${m.from ?? "peer"}]: ${m.message}`)
      .join("\n\n");
    return {
      queuedMessages,
      backgroundSyncScheduled,
      stdout: JSON.stringify({ systemMessage: msgText }),
    };
  }

  if (opts.event === "PreInvocation" || opts.event === "UserPromptSubmit") {
    const snippetPath = join(resolveMeshDir(opts.takoHome), "hub-context.md");
    if (existsSync(snippetPath)) {
      const snippet = (await readFile(snippetPath, "utf8")).trim();
      if (snippet) {
        return { queuedMessages, backgroundSyncScheduled, stdout: snippet };
      }
    }
  }

  return { queuedMessages, backgroundSyncScheduled };
}

export async function runMeshCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? "status";

  if (sub === "mcp") {
    await runTakoMeshMcpServer();
    return 0;
  }

  if (sub === "_run-worker") {
    let runFile = "";
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === "--run-file" && args[i + 1]) {
        runFile = args[++i];
      } else if (a.startsWith("--run-file=")) {
        runFile = a.slice("--run-file=".length);
      }
    }
    if (!runFile) {
      console.error("Missing required --run-file <path>");
      return 1;
    }
    await runManagedLaunchWorker(runFile);
    return 0;
  }

  const bus = new MeshBus();

  if (sub === "launch") {
    try {
      const subArgs = args.slice(1);
      const stdinObj = subArgs.includes("--stdin-json") ? await readStdinJsonPayload() : {};
      const req = parseMeshLaunchArgs(subArgs, stdinObj);
      if (!req.client) {
        console.log(JSON.stringify({ ok: false, error: "缺少必填参数 client" }));
        return 1;
      }
      const res = await bus.launchSession(req);
      console.log(JSON.stringify(res));
      return res.ok ? 0 : 1;
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: (err as Error)?.message || String(err) }));
      return 1;
    }
  }

  if (sub === "chat") {
    try {
      const subArgs = args.slice(1);
      const stdinObj = subArgs.includes("--stdin-json") ? await readStdinJsonPayload() : {};
      const parsed = parseMeshChatArgs(subArgs, stdinObj);
      if (!parsed.sessionId || !parsed.message) {
        console.log(JSON.stringify({ ok: false, error: "缺少必填参数 session 或 message" }));
        return 1;
      }
      const res = await bus.chatSession({
        sessionId: parsed.sessionId,
        message: parsed.message,
        wait: parsed.wait,
        timeoutMs: parsed.timeoutMs,
        noEnvelope: parsed.noEnvelope,
        model: parsed.model,
        callerPid: process.ppid,
      });
      console.log(JSON.stringify(res));
      return res.ok ? 0 : 1;
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: (err as Error)?.message || String(err) }));
      return 1;
    }
  }

  if (sub === "read") {
    try {
      const subArgs = args.slice(1);
      const stdinObj = subArgs.includes("--stdin-json") ? await readStdinJsonPayload() : {};
      const parsed = parseMeshReadArgs(subArgs, stdinObj);
      if (!parsed.sessionId) {
        console.log(JSON.stringify({ ok: false, error: "缺少必填参数 session" }));
        return 1;
      }
      const res = await bus.readSession({
        sessionId: parsed.sessionId,
        sinceTurn: parsed.sinceTurn,
        limit: parsed.limit,
        fromStart: parsed.fromStart,
      });
      console.log(JSON.stringify(res));
      return res.ok ? 0 : 1;
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: (err as Error)?.message || String(err) }));
      return 1;
    }
  }

  if (sub === "interact") {
    try {
      const subArgs = args.slice(1);
      const stdinObj = subArgs.includes("--stdin-json") ? await readStdinJsonPayload() : {};
      const parsed = parseMeshInteractArgs(subArgs, stdinObj);
      if (!parsed.sessionId || !parsed.action) {
        console.log(JSON.stringify({ ok: false, error: "缺少必填参数 session 或 action" }));
        return 1;
      }
      const res = await bus.interactSession({
        sessionId: parsed.sessionId,
        action: parsed.action,
        interactionId: parsed.interactionId,
        message: parsed.message,
        answers: parsed.answers,
        wait: parsed.wait,
        callerPid: process.ppid,
      });
      console.log(JSON.stringify(res));
      return res.ok ? 0 : 1;
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: (err as Error)?.message || String(err) }));
      return 1;
    }
  }

  if (sub === "whois") {
    let pid = process.ppid;
    const pidIdx = args.indexOf("--pid");
    if (pidIdx !== -1 && args[pidIdx + 1]) {
      pid = Number.parseInt(args[pidIdx + 1], 10) || pid;
    }
    const connector = new MeshHubConnector(bus);
    const identity = await bus.whois(pid);
    const headers = await connector.buildRemoteMcpIdentityHeaders(pid);
    console.log(JSON.stringify({ ok: true, ...identity, headers }));
    return 0;
  }

  if (sub === "list") {
    const wantJson = args.includes("--json");
    const sessions = await bus.listSessions({ limit: 30, callerPid: process.ppid });
    if (wantJson) {
      console.log(JSON.stringify({ ok: true, count: sessions.length, sessions }));
      return 0;
    }
    console.log(`\nTako Mesh Sessions (${sessions.length}):\n`);
    for (const s of sessions) {
      const badge =
        s.status === "waiting_approval"
          ? "▲"
          : s.status === "running"
            ? "●"
            : s.status === "idle_online"
              ? "◉"
              : "○";
      const selfTag = s.isSelf ? " [SELF]" : "";
      const activitySuffix = s.currentActivity ? ` — ${s.currentActivity}` : "";
      console.log(
        `  ${badge} ${s.sessionId.padEnd(44)} ${s.status.padEnd(18)} ${s.title ?? s.preview.slice(0, 50)}${selfTag}${activitySuffix}`,
      );
    }
    console.log("");
    return 0;
  }

  if (sub === "hook") {
    let client = "unknown";
    let event = "SessionStart";
    let waitDecision = false;
    let waitTimeoutMs: number | undefined;
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === "--client" && args[i + 1]) client = args[++i];
      else if (a.startsWith("--client=")) client = a.slice("--client=".length);
      else if (a === "--event" && args[i + 1]) event = args[++i];
      else if (a.startsWith("--event=")) event = a.slice("--event=".length);
      else if (a === "--wait-decision") waitDecision = true;
      else if (a.startsWith("--wait-decision=")) {
        waitDecision = parseOptionalBool(a.slice("--wait-decision=".length)) ?? true;
      } else if (a === "--wait-timeout-ms" && args[i + 1]) {
        waitTimeoutMs = parseOptionalInt(args[++i]);
      } else if (a.startsWith("--wait-timeout-ms=")) {
        waitTimeoutMs = parseOptionalInt(a.slice("--wait-timeout-ms=".length));
      }
    }
    let hookPayload: Record<string, any> = {};
    try {
      const raw = await readStdinBounded(500);
      if (raw) hookPayload = JSON.parse(raw);
    } catch {}
    const res = await runMeshHook({
      bus,
      client,
      event,
      hookPayload,
      pid: process.ppid,
      waitDecision,
      waitTimeoutMs,
    });
    if (res.stdout) console.log(res.stdout);
    return 0;
  }

  if (sub === "hub-sync" || sub === "daemon") {
    const connector = new MeshHubConnector(bus);
    if (sub === "hub-sync") {
      const heartbeatOnly = args.includes("--heartbeat-only") || args.includes("--no-exec");
      const res = await connector.syncOnce({
        executeCommands: !heartbeatOnly,
        timeoutMs: heartbeatOnly ? 3_000 : 10_000,
      });
      if (!heartbeatOnly) console.log(JSON.stringify(res));
      return res.ok ? 0 : 1;
    }
    const cfg = await loadMeshConfig();
    const interval = Math.max(2_000, cfg.hub?.pollIntervalMs ?? 5_000);
    const pidFile = join(resolveMeshDir(), "meshd.pid");
    await saveMeshConfig(cfg);
    await Bun.write(pidFile, String(process.pid));
    const cleanup = async () => {
      await rm(pidFile, { force: true }).catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
    while (true) {
      await connector.syncOnce().catch(() => {});
      await Bun.sleep(interval);
    }
  }

  if (sub === "status") {
    const cfg = await loadMeshConfig();
    const sessions = await bus.listSessions({ limit: 20, callerPid: process.ppid });
    const onlineCount = sessions.filter((s) => s.status !== "offline_resumable").length;
    const waitingCount = sessions.filter((s) => s.status === "waiting_approval").length;
    console.log(
      JSON.stringify(
        {
          ok: true,
          enabled: cfg.enabled,
          deviceId: cfg.deviceId,
          hubConfigured: Boolean(cfg.hub?.url),
          hubUrl: cfg.hub?.url,
          allowedGitOrgs: cfg.privacy?.allowedGitOrgs ?? [],
          onlineSessions: onlineCount,
          waitingApprovalSessions: waitingCount,
          recentSessions: sessions.length,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.error(
    `Unknown mesh subcommand: ${sub}. Usage: tako mesh <status|list|launch|chat|read|interact|whois|mcp|hook|hub-sync|daemon>`,
  );
  return 1;
}
