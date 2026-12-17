import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { MeshBus } from "./bus";
import { loadMeshConfig, resolveMeshDir, saveMeshConfig } from "./config";
import { MeshHubConnector } from "./hub-connector";
import { runTakoMeshMcpServer } from "./mcp-server";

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
    if (!process.stdin.isTTY) {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw) hookPayload = JSON.parse(raw);
      } catch {}
    }
    const sessionId =
      typeof hookPayload.session_id === "string"
        ? hookPayload.session_id
        : typeof hookPayload.conversation_id === "string"
          ? hookPayload.conversation_id
          : undefined;
    const cwd = typeof hookPayload.cwd === "string" ? hookPayload.cwd : process.cwd();
    const { queuedMessages } = await bus.recordHookEvent({ client, event, sessionId, cwd, pid: process.ppid });

    // Best-effort background Hub sync if configured
    const cfg = await loadMeshConfig();
    if (cfg.enabled && cfg.hub?.url) {
      const connector = new MeshHubConnector(bus);
      await connector.syncOnce().catch(() => {});
    }

    // Output cached Hub context snippet on PreInvocation / SessionStart if present, or queued mailbox messages on Stop
    if (queuedMessages.length > 0) {
      const msgText = queuedMessages.map((m) => `[TakoMesh Message from ${m.from ?? "peer"}]: ${m.message}`).join("\n\n");
      console.log(JSON.stringify({ systemMessage: msgText }));
      return 0;
    }

    if (event === "PreInvocation" || event === "UserPromptSubmit") {
      const snippetPath = join(resolveMeshDir(), "hub-context.md");
      if (existsSync(snippetPath)) {
        const snippet = (await readFile(snippetPath, "utf8")).trim();
        if (snippet) console.log(snippet);
      }
    }
    return 0;
  }

  if (sub === "hub-sync" || sub === "daemon") {
    const connector = new MeshHubConnector(bus);
    if (sub === "hub-sync") {
      const res = await connector.syncOnce();
      console.log(JSON.stringify(res));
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
