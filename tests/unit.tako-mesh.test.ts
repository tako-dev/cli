import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sweepStaleQuotaTempFiles } from "../src/quota";
import { parseDshTakoSessionText } from "../src/sessions/adapters/dsh-tako";
import { parseWorkBuddySessionText } from "../src/sessions/adapters/workbuddy";
import { SessionDatabase } from "../src/sessions/database";
import { indexSessionCandidates } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";
import { syncTakoPlugins } from "../src/plugins/sync";
import { MeshBus, formatMeshEnvelope } from "../src/mesh/bus";
import { isSessionAllowedForUplink, redactSecretsForUplink, saveMeshConfig } from "../src/mesh/config";
import { MeshHubConnector } from "../src/mesh/hub-connector";
import { registerWorkBuddyDesktopSession } from "../src/mesh/launcher";
import { dispatchTakoMeshToolCall } from "../src/mesh/mcp-server";

const tempDirs: string[] = [];
function makeTmpDir(prefix = "tako-mesh-test-"): string {
  const dir = join(tmpdir(), `${prefix}${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Tako CLI v0.4 - Quota cache orphan cleanup & desktop session adapters", () => {
  it("sweeps stale quota-cache.json.tmp.<dead_pid> orphan files", () => {
    const dir = makeTmpDir("quota-sweep-");
    const target = join(dir, "quota-cache.json");
    writeFileSync(target, "{}");
    const deadTmp = `${target}.tmp.999999991`;
    const activeTmp = `${target}.tmp.${process.pid}.keep`;
    writeFileSync(deadTmp, "");
    writeFileSync(activeTmp, "{}");

    const removed = sweepStaleQuotaTempFiles(target);
    expect(removed).toBe(1);
    expect(existsSync(deadTmp)).toBe(false);
    expect(existsSync(activeTmp)).toBe(true);
  });

  it("parses WorkBuddy type=message JSONL with providerData.model and session title", () => {
    const lines = [
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: "c4a27d3b-9942-4fb3-ab93-612e4bb13c9a",
        cwd: "/Users/dev/project-alpha",
        timestamp: "2026-12-17T08:00:00Z",
        content: "Inspect the authentication middleware",
        providerData: { model: "kiro/claude-opus-5.5" },
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        sessionId: "c4a27d3b-9942-4fb3-ab93-612e4bb13c9a",
        timestamp: "2026-12-17T08:00:05Z",
        content: [{ type: "text", text: "Found token verification in auth.ts." }],
      }),
    ].join("\n");

    const parsed = parseWorkBuddySessionText(
      lines,
      "/Users/dev/.workbuddy/projects/alpha/c4a27d3b-9942-4fb3-ab93-612e4bb13c9a.jsonl",
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.session.key).toBe("workbuddy:c4a27d3b-9942-4fb3-ab93-612e4bb13c9a");
    expect(parsed!.session.model).toBe("kiro/claude-opus-5.5");
    expect(parsed!.session.cwd).toBe("/Users/dev/project-alpha");
    expect(parsed!.session.userMessageCount).toBe(1);
    expect(parsed!.session.assistantMessageCount).toBe(1);
    expect(parsed!.session.preview).toBe("Found token verification in auth.ts.");
  });

  it("adapts dynamically when WorkBuddy desktop SQLite sessions table adds or drops columns", () => {
    const fakeHome = makeTmpDir("wb-schema-drift-");
    const wbDir = join(fakeHome, ".workbuddy");
    const projDir = join(wbDir, "projects", "Users-dev-demo");
    mkdirSync(projDir, { recursive: true });
    const sid = "11111111-2222-4333-8444-555555555555";
    writeFileSync(join(projDir, `${sid}.jsonl`), "{}\n");

    const dbPath = join(wbDir, "workbuddy.db");
    const db = new Database(dbPath);
    // Simulate a future WorkBuddy schema that dropped `addon_selection` / `thought_level`
    // and added two brand-new NOT NULL columns without DEFAULT values.
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        v6_tenant_scope TEXT NOT NULL,
        v6_schema_epoch INTEGER NOT NULL
      );
      INSERT INTO sessions (id, cwd, user_id, title, status, updated_at, v6_tenant_scope, v6_schema_epoch)
      VALUES ('existing-001', '/Users/dev/old', 'uid-real-123', 'Old Chat', 'active', 1700000000000, 'personal-space', 6);
    `);
    db.close();

    const ok = registerWorkBuddyDesktopSession({
      sessionId: sid,
      cwd: "/Users/dev/demo",
      prompt: "Check today news",
      home: fakeHome,
    });
    expect(ok).toBe(true);
    expect(existsSync(join(projDir, `${sid}.acp-session.json`))).toBe(true);

    const verifyDb = new Database(dbPath, { readonly: true });
    const row = verifyDb.query("SELECT * FROM sessions WHERE id = ?").get(sid) as Record<string, any>;
    verifyDb.close();
    expect(row.user_id).toBe("uid-real-123");
    expect(row.v6_tenant_scope).toBe("personal-space");
    expect(row.v6_schema_epoch).toBe(6);
    expect(row.title).toBe("Check today news");
  });

  it("decompresses and indexes DSH Tako .jsonl.zstd sessions natively", async () => {
    const dir = makeTmpDir("dsh-zstd-");
    const sessionDir = join(dir, "session-93d48ec5-57c5-4f2c-bdc3-db34aba01c3f");
    mkdirSync(sessionDir, { recursive: true });
    const zstdPath = join(sessionDir, "session.v4.jsonl.zstd");
    const jsonl = [
      JSON.stringify({
        type: "session",
        id: "93d48ec5-57c5-4f2c-bdc3-db34aba01c3f",
        cwd: "/Users/dev/dsh-app",
        createdAt: "2026-12-17T09:00:00Z",
      }),
      JSON.stringify({
        type: "model/selection",
        time: "2026-12-17T09:00:01Z",
        data: { provider: "tako", model: "claude-sonnet-4-6" },
      }),
      JSON.stringify({
        type: "session/title",
        time: "2026-12-17T09:00:02Z",
        data: { title: "Refactor DSH pipeline" },
      }),
      JSON.stringify({
        type: "user/message",
        time: "2026-12-17T09:00:03Z",
        data: { content: "Please refactor the worker pool" },
      }),
      JSON.stringify({
        type: "assistant/message",
        time: "2026-12-17T09:00:08Z",
        data: { message: { content: "Worker pool refactored cleanly." } },
      }),
    ].join("\n");

    const compressed = Bun.zstdCompressSync(Buffer.from(jsonl, "utf8"));
    writeFileSync(zstdPath, compressed);

    const direct = parseDshTakoSessionText(jsonl, zstdPath);
    expect(direct?.session.title).toBe("Refactor DSH pipeline");

    const db = new SessionDatabase(join(dir, "sessions.db"));
    const changed = await indexSessionCandidates(
      db,
      [{ source: "dsh-tako", path: zstdPath, size: compressed.byteLength, mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    expect(changed).toBe(1);
    const stored = db.getSession("dsh-tako:93d48ec5-57c5-4f2c-bdc3-db34aba01c3f");
    expect(stored?.model).toBe("claude-sonnet-4-6");
    expect(stored?.preview).toBe("Worker pool refactored cleanly.");
    db.close();
  });
});

describe("Tako Plugin Sync Engine (idempotent multi-client mount & clean unsync)", () => {
  it("mounts and cleanly unmounts plugins across agy, claude-code, workbuddy, and codex without touching user entries", async () => {
    const home = makeTmpDir("plugin-home-");
    const takoHome = join(home, ".tako");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".workbuddy"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });

    // Pre-populate user custom MCP & hooks + Codex comments
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { custom_user_mcp: { command: "python3", args: ["bridge.py"] } } }, null, 2),
    );
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "custom_hook.py" }] }] } }, null, 2),
    );
    writeFileSync(
      join(home, ".codex", "config.toml"),
      `# User top comment\nmodel = "gpt-5.4"\n\n[mcp_servers.custom]\ncommand = "node"\n`,
    );

    const syncReports = await syncTakoPlugins({
      home,
      takoHome,
      platform: "darwin",
      clients: ["agy", "claude-code", "workbuddy", "codex"],
    });
    expect(syncReports.every((r) => r.detected && r.changed)).toBe(true);

    // Verify Antigravity native plugin bundle
    expect(existsSync(join(home, ".gemini", "config", "plugins", "tako-mesh", "plugin.json"))).toBe(true);
    expect(existsSync(join(home, ".gemini", "config", "plugins", "tako-mesh", "skills", "tako-mesh", "SKILL.md"))).toBe(true);

    // Verify Claude preserved custom_user_mcp and custom_hook.py
    const claudeCfg = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claudeCfg.mcpServers.custom_user_mcp).toBeDefined();
    expect(claudeCfg.mcpServers.tako_mesh.__managed_by).toBe("tako");

    // Verify WorkBuddy MCP + skill
    const wbCfg = JSON.parse(readFileSync(join(home, ".workbuddy", "mcp.json"), "utf8"));
    expect(wbCfg.mcpServers.tako_mesh).toBeDefined();
    expect(existsSync(join(home, ".workbuddy", "skills", "tako-mesh", "SKILL.md"))).toBe(true);

    // Verify Codex preserved comments & custom server
    const codexToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexToml).toContain("# User top comment");
    expect(codexToml).toContain("[mcp_servers.custom]");
    expect(codexToml).toContain("[mcp_servers.tako_mesh]");

    // Idempotency check: second sync reports changed=false for all clients including agy
    const secondSync = await syncTakoPlugins({
      home,
      takoHome,
      platform: "darwin",
      clients: ["agy", "claude-code", "workbuddy", "codex"],
    });
    expect(secondSync.every((r) => r.changed === false)).toBe(true);

    // Clean unsync removes only managed entries
    await syncTakoPlugins({
      home,
      takoHome,
      platform: "darwin",
      clients: ["agy", "claude-code", "workbuddy", "codex"],
      remove: true,
    });
    expect(existsSync(join(home, ".gemini", "config", "plugins", "tako-mesh"))).toBe(false);
    const claudeAfter = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claudeAfter.mcpServers.custom_user_mcp).toBeDefined();
    expect(claudeAfter.mcpServers.tako_mesh).toBeUndefined();
    const codexAfter = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexAfter).toContain("# User top comment");
    expect(codexAfter).toContain("[mcp_servers.custom]");
    expect(codexAfter).not.toContain("[mcp_servers.tako_mesh]");
  });
});

describe("MeshBus guardrails & Generic MeshHubConnector privacy/protocol", () => {
  it("enforces maxHops ping-pong limit, detects circular synchronous wait, and reads turns via MCP tools", async () => {
    const dir = makeTmpDir("mesh-bus-");
    const dbFile = join(dir, "session-index", "sessions.db");
    const sessionFile = join(dir, "wb.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "message",
          role: "user",
          sessionId: "11111111-2222-3333-4444-555555555555",
          cwd: "/tmp/proj",
          timestamp: "2026-12-17T10:00:00Z",
          content: "Hello WorkBuddy",
        }),
        JSON.stringify({
          type: "message",
          role: "assistant",
          sessionId: "11111111-2222-3333-4444-555555555555",
          timestamp: "2026-12-17T10:00:02Z",
          content: "Hi from WorkBuddy!",
        }),
      ].join("\n"),
    );

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [{ source: "workbuddy", path: sessionFile, size: 300, mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    const bus = new MeshBus({ dbPath: dbFile, takoHome: dir });
    // Prevent full homedir scan during isolated unit test
    (bus as any).lastRefreshAt = Date.now();

    const listTool = await dispatchTakoMeshToolCall(bus, "tako_session_list", { client: "workbuddy" });
    const listJson = JSON.parse(listTool.content[0].text);
    expect(listJson.ok).toBe(true);
    expect(listJson.count).toBe(1);
    expect(listJson.sessions[0].sessionId).toBe("workbuddy:11111111-2222-3333-4444-555555555555");

    const readTool = await dispatchTakoMeshToolCall(bus, "tako_session_read", {
      session_id: "workbuddy:11111111-2222-3333-4444-555555555555",
      since_turn: 1,
    });
    const readJson = JSON.parse(readTool.content[0].text);
    expect(readJson.ok).toBe(true);
    expect(readJson.turns).toHaveLength(1);
    expect(readJson.turns[0].text).toBe("Hi from WorkBuddy!");

    // Hop limit cutoff
    const hopExceeded = await bus.chatSession({
      sessionId: "workbuddy:11111111-2222-3333-4444-555555555555",
      message: formatMeshEnvelope("ping again", { fromSession: "claude:abc", hopCount: 3, callChain: ["claude:abc"] }),
    });
    expect(hopExceeded.ok).toBe(false);
    expect(hopExceeded.error).toContain("max hop limit");

    // Self / circular wait detection
    (bus as any).activeSyncWaits.set("agy:root", "claude:worker");
    const cycleErr = bus.checkSyncWaitCycle("claude:worker", "agy:root");
    expect(cycleErr).toContain("Circular synchronous chat detected");
  });

  it("physically filters disallowed repos before Hub uplink, redacts secrets, and executes remote mailbox read", async () => {
    const dir = makeTmpDir("mesh-hub-");
    const dbFile = join(dir, "session-index", "sessions.db");
    const tokenPath = join(dir, "hub.token");
    writeFileSync(tokenPath, "tok_test_secret_value\n", { mode: 0o600 });

    await saveMeshConfig(
      {
        enabled: true,
        deviceId: "dev-mac-01",
        privacy: {
          allowedGitOrgs: ["tako-dev", "barrierml"],
          excludePathPatterns: ["**/corp-internal/**"],
        },
        hub: {
          url: "https://hub.example.test/api/mesh",
          tokenFile: tokenPath,
        },
      },
      dir,
    );

    expect(
      isSessionAllowedForUplink(
        { cwd: "/Users/dev/corp-internal/app", gitOrg: "tako-dev" },
        { allowedGitOrgs: ["tako-dev"], excludePathPatterns: ["**/corp-internal/**"] },
      ),
    ).toBe(false);
    expect(
      isSessionAllowedForUplink(
        { cwd: "/Users/dev/other/app", gitOrg: "other-org" },
        { allowedGitOrgs: ["tako-dev"] },
      ),
    ).toBe(false);
    expect(
      isSessionAllowedForUplink(
        { cwd: "/Users/dev/tako/cli", gitOrg: "tako-dev" },
        { allowedGitOrgs: ["tako-dev"] },
      ),
    ).toBe(true);
    expect(redactSecretsForUplink("Key is sk-1234567890abcdefghij and gho_1234567890abcdefghijklmno")).toBe(
      "Key is [REDACTED] and [REDACTED]",
    );

    // Create 1 allowed git repo session and 1 disallowed session
    const allowedRepo = join(dir, "allowed-repo");
    mkdirSync(join(allowedRepo, ".git"), { recursive: true });
    writeFileSync(join(allowedRepo, ".git", "config"), `[remote "origin"]\n\turl = https://github.com/tako-dev/cli.git\n`);

    const blockedRepo = join(dir, "corp-internal", "secret-repo");
    mkdirSync(join(blockedRepo, ".git"), { recursive: true });
    writeFileSync(join(blockedRepo, ".git", "config"), `[remote "origin"]\n\turl = https://git.corp.internal/team/app.git\n`);

    const fAllowed = join(dir, "s1.jsonl");
    const fBlocked = join(dir, "s2.jsonl");
    writeFileSync(
      fAllowed,
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        cwd: allowedRepo,
        timestamp: "2026-12-17T10:00:00Z",
        content: "Public org work with sk-1234567890abcdefghij",
      }),
    );
    writeFileSync(
      fBlocked,
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
        cwd: blockedRepo,
        timestamp: "2026-12-17T10:00:00Z",
        content: "CONFIDENTIAL_CORP_PAYLOAD",
      }),
    );

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [
        { source: "workbuddy", path: fAllowed, size: 200, mtimeMs: Date.now() },
        { source: "workbuddy", path: fBlocked, size: 200, mtimeMs: Date.now() },
      ],
      SESSION_PARSERS,
    );
    db.close();

    const bus = new MeshBus({ dbPath: dbFile, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    const requests: Array<{ url: string; body: any }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ url, body });
      if (url.endsWith("/heartbeat")) {
        return new Response(
          JSON.stringify({
            context_snippet: "# Dynamic Hub Context",
            commands: [
              {
                command_id: "cmd_1",
                action: "read",
                session_id: "workbuddy:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
              },
              {
                command_id: "cmd_2_blocked",
                action: "read",
                session_id: "workbuddy:bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const connector = new MeshHubConnector(bus, { takoHome: dir, fetchFn: mockFetch });
    const syncRes = await connector.syncOnce();
    expect(syncRes.ok).toBe(true);
    expect(syncRes.uploadedSessions).toBe(1);
    expect(syncRes.executedCommands).toBe(2);

    // Verify blocked session NEVER appeared in heartbeat payload & sk-* secret was redacted
    const hbPayload = JSON.stringify(requests[0].body);
    expect(hbPayload).not.toContain("CONFIDENTIAL_CORP_PAYLOAD");
    expect(hbPayload).not.toContain("bbbbbbbb-bbbb");
    expect(hbPayload).not.toContain("sk-1234567890abcdefghij");
    expect(hbPayload).toContain("[REDACTED]");

    // Verify cmd_1 succeeded and cmd_2_blocked was rejected by local privacy gate
    const ack1 = requests.find((r) => r.url.endsWith("/mailbox/ack") && r.body.command_id === "cmd_1");
    const ack2 = requests.find((r) => r.url.endsWith("/mailbox/ack") && r.body.command_id === "cmd_2_blocked");
    expect(ack1?.body.result.ok).toBe(true);
    expect(ack2?.body.result.ok).toBe(false);
    expect(ack2?.body.result.error).toContain("restricted by local privacy policy");
  });
});
