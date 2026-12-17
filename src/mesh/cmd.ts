import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { MeshBus } from "./bus";
import { loadMeshConfig, resolveMeshDir, saveMeshConfig } from "./config";
import { MeshHubConnector } from "./hub-connector";
import { runTakoMeshMcpServer } from "./mcp-server";

export interface MeshHookRunResult {
  queuedMessages: Array<{ id: string; from?: string; message: string; ts: number }>;
  backgroundSyncScheduled: boolean;
  stdout?: string;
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

/**
 * Non-blocking lifecycle hook handler for SessionStart/Stop/PreInvocation events.
 * Records local live state, drains local mailbox messages, and schedules a detached
 * heartbeat-only background sync if a Hub is configured (never synchronously awaits
 * network I/O or executes remote chat commands inside client hooks).
 */
export async function runMeshHook(opts: {
  bus: MeshBus;
  client: string;
  event: string;
  hookPayload?: Record<string, any>;
  pid?: number;
  takoHome?: string;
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
  const { queuedMessages } = await opts.bus.recordHookEvent({
    client: opts.client,
    event: opts.event,
    sessionId,
    cwd,
    pid: opts.pid ?? process.ppid,
  });

  let backgroundSyncScheduled = false;
  const cfg = await loadMeshConfig(opts.takoHome);
  if (cfg.enabled && cfg.hub?.url) {
    const scheduler = opts.scheduleBackgroundHeartbeat ?? spawnDetachedHookHeartbeat;
    backgroundSyncScheduled = scheduler(opts.takoHome);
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

  const bus = new MeshBus();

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
      const badge = s.status === "running" ? "●" : s.status === "idle_online" ? "◉" : "○";
      const selfTag = s.isSelf ? " [SELF]" : "";
      console.log(`  ${badge} ${s.sessionId.padEnd(44)} ${s.status.padEnd(18)} ${s.title ?? s.preview.slice(0, 50)}${selfTag}`);
    }
    console.log("");
    return 0;
  }

  if (sub === "hook") {
    let client = "unknown";
    let event = "SessionStart";
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--client" && args[i + 1]) client = args[++i];
      else if (args[i] === "--event" && args[i + 1]) event = args[++i];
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
    });
    if (res.stdout) {
      console.log(res.stdout);
    }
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
      if (!heartbeatOnly) {
        console.log(JSON.stringify(res));
      }
      return res.ok ? 0 : 1;
    }
    // Continuous lightweight daemon loop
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
          recentSessions: sessions.length,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.error(`Unknown mesh subcommand: ${sub}. Usage: tako mesh <status|list|whois|mcp|hook|hub-sync|daemon>`);
  return 1;
}
