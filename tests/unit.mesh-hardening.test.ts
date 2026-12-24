import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { parse as parseToml } from "smol-toml";
import { MeshBus, formatMeshEnvelope } from "../src/mesh/bus";
import { runMeshHook } from "../src/mesh/cmd";
import { isSessionAllowedForUplink, matchesExcludePattern, saveMeshConfig } from "../src/mesh/config";
import { MeshHubConnector } from "../src/mesh/hub-connector";
import {
  MAC_TERMINAL_OSASCRIPT,
  buildCleanCrossClientEnv,
  buildHeadlessLaunchCommand,
  buildMacTerminalCommand,
  launchMeshSession,
  quotePosixShellArg,
  registerWorkBuddyDesktopSession,
} from "../src/mesh/launcher";
import { resolveWorkBuddyEffectiveModel } from "../src/mesh/live-probe";
import { dispatchTakoMeshToolCall, runTakoMeshMcpServer } from "../src/mesh/mcp-server";
import { buildHeadlessResumeCommand } from "../src/mesh/wakers";
import { TAKO_MESH_SKILL_MARKDOWN } from "../src/plugins/bundled-mesh-skill";
import { syncTakoPlugins } from "../src/plugins/sync";
import { parseDshTakoSessionText } from "../src/sessions/adapters/dsh-tako";
import { parseTraexSessionText } from "../src/sessions/adapters/traex";
import { parseWorkBuddySessionText } from "../src/sessions/adapters/workbuddy";
import { SessionDatabase } from "../src/sessions/database";
import { indexSessionCandidates, peekZstdFrameContentSize, readBoundedSessionText } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";
import { prepareResume, resumeArgs } from "../src/sessions/resume";
import type { UnifiedSession } from "../src/sessions/types";

const tempDirs: string[] = [];
function makeTmpDir(prefix = "tako-hardening-"): string {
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

describe("1. macOS terminal launch safety & command-injection hardening", () => {
  it("quotes POSIX paths safely and strictly whitelists terminal clients", () => {
    expect(quotePosixShellArg("/tmp/simple")).toBe("'/tmp/simple'");
    expect(quotePosixShellArg(`/tmp/a'b "c" $(id) \`whoami\`; rm -rf /`)).toBe(
      `'/tmp/a'\\''b "c" $(id) \`whoami\`; rm -rf /'`,
    );

    const safeCmd = buildMacTerminalCommand(`/tmp/my "repo" $(touch /tmp/pwn)`, "claude-code");
    expect(safeCmd).toBe(`cd '/tmp/my "repo" $(touch /tmp/pwn)' && tako claude`);

    // Disallowed / injected client names and control characters in cwd are rejected
    expect(buildMacTerminalCommand("/tmp/ok", "claude; echo pwned")).toBeNull();
    expect(buildMacTerminalCommand("/tmp/ok", "workbuddy")).toBeNull();
    expect(buildMacTerminalCommand("/tmp/ok", "")).toBeNull();
    expect(buildMacTerminalCommand("/tmp/bad\nline", "claude")).toBeNull();
    expect(buildMacTerminalCommand("/tmp/bad\rline", "codex")).toBeNull();
    expect(buildMacTerminalCommand("/tmp/bad\0null", "agy")).toBeNull();
  });

  it("rejects non-whitelisted clients and invalid modes in launchMeshSession and MCP dispatch", async () => {
    const dir = makeTmpDir("launch-reject-");
    const directRes = await launchMeshSession({
      client: "claude; touch /tmp/injected",
      cwd: dir,
      mode: "terminal",
    });
    expect(directRes.ok).toBe(false);
    expect(directRes.error).toContain("Unsupported or disallowed client");

    const termUnsupported = await launchMeshSession({
      client: "workbuddy",
      cwd: dir,
      mode: "terminal",
    });
    expect(termUnsupported.ok).toBe(false);
    expect(termUnsupported.error).toContain("Unsupported terminal client");

    const bus = new MeshBus({ dbPath: join(dir, "sessions.db"), takoHome: dir });
    const mcpBadClient = await dispatchTakoMeshToolCall(bus, "tako_session_launch", {
      client: "claude && whoami",
      cwd: dir,
      mode: "terminal",
    });
    expect(mcpBadClient.isError).toBe(true);
    expect(JSON.parse(mcpBadClient.content[0].text).ok).toBe(false);

    const mcpBadMode = await dispatchTakoMeshToolCall(bus, "tako_session_launch", {
      client: "claude",
      cwd: dir,
      mode: "shell",
    });
    expect(mcpBadMode.isError).toBe(true);
    expect(JSON.parse(mcpBadMode.content[0].text).error).toContain("Invalid launch mode");
  });

  it("compiles MAC_TERMINAL_OSASCRIPT cleanly with osacompile on macOS", () => {
    if (process.platform !== "darwin") return;
    const outDir = makeTmpDir("osacompile-");
    const outPath = join(outDir, "terminal.scpt");
    const res = spawnSync("osacompile", ["-o", outPath, "-e", MAC_TERMINAL_OSASCRIPT], {
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(existsSync(outPath)).toBe(true);
  });
});

describe("2. Plugin sync fail-closed JSON/TOML, agy contract, shared unsync & SKILL.md frontmatter", () => {
  it("fails closed on JSONC / malformed JSON files instead of wiping user configuration", async () => {
    const home = makeTmpDir("plugin-fail-closed-");
    const takoHome = join(home, ".tako");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".workbuddy"), { recursive: true });

    const claudeJsonc = `// User OAuth & custom config\n{\n  "oauthAccount": "keep-me",\n  "mcpServers": { "custom": { "command": "node" }, },\n}\n`;
    const brokenSettings = `{ "permissions": { "allow": ["Bash"] }, /* comment */ }`;
    const arrayMcp = `["not-an-object"]`;

    writeFileSync(join(home, ".claude.json"), claudeJsonc, "utf8");
    writeFileSync(join(home, ".claude", "settings.json"), brokenSettings, "utf8");
    writeFileSync(join(home, ".workbuddy", "mcp.json"), arrayMcp, "utf8");

    const reports = await syncTakoPlugins({
      home,
      takoHome,
      platform: "darwin",
      clients: ["claude-code", "workbuddy"],
    });

    const claudeReport = reports.find((r) => r.client === "claude-code")!;
    const wbReport = reports.find((r) => r.client === "workbuddy")!;
    expect((claudeReport.errors?.length ?? 0)).toBeGreaterThanOrEqual(2);
    expect((wbReport.errors?.length ?? 0)).toBeGreaterThanOrEqual(1);

    // Original files must remain byte-for-byte untouched
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(claudeJsonc);
    expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toBe(brokenSettings);
    expect(readFileSync(join(home, ".workbuddy", "mcp.json"), "utf8")).toBe(arrayMcp);
  });

  it("detects existing unmanaged TOML [mcp_servers.tako] without creating duplicate tables", async () => {
    const home = makeTmpDir("plugin-toml-dup-");
    const takoHome = join(home, ".tako");
    mkdirSync(join(home, ".codex"), { recursive: true });

    const originalToml = [
      `model = "gpt-5.4"`,
      ``,
      `[mcp_servers.tako]`,
      `command = "/custom/tako"`,
      `args = ["mcp-server"]`,
      ``,
    ].join("\n");
    writeFileSync(join(home, ".codex", "config.toml"), originalToml, "utf8");

    const reports = await syncTakoPlugins({
      home,
      takoHome,
      platform: "darwin",
      clients: ["codex"],
    });

    const codexReport = reports[0];
    expect(codexReport.errors?.some((e) => e.includes("Unmanaged [mcp_servers.tako]"))).toBe(true);

    const updatedToml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    // Must still parse as valid TOML (no duplicate table error)
    const parsed = parseToml(updatedToml) as Record<string, any>;
    expect(parsed.mcp_servers.tako.command).toBe("/custom/tako");
    expect(parsed.mcp_servers.tako_mesh).toBeDefined();
  });

  it("aligns agy with ~/.gemini/config/mcp_config.json, respects disabled:true, is idempotent, and preserves shared plugin dir on partial unsync", async () => {
    const home = makeTmpDir("plugin-agy-contract-");
    const takoHome = join(home, ".tako");
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });

    const agyMcpPath = join(home, ".gemini", "config", "mcp_config.json");
    writeFileSync(
      agyMcpPath,
      JSON.stringify(
        {
          mcpServers: {
            tako: { command: "tako", args: ["mcp-server"], disabled: true },
            other: { command: "other-mcp", args: [] },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const first = await syncTakoPlugins({ home, takoHome, clients: ["agy"] });
    expect(first[0].changed).toBe(true);
    // Must NOT write to ~/.gemini/antigravity-cli/mcp_config.json
    expect(existsSync(join(home, ".gemini", "antigravity-cli", "mcp_config.json"))).toBe(false);
    // Must preserve user's disabled: true on mcpServers.tako
    const afterFirst = JSON.parse(readFileSync(agyMcpPath, "utf8"));
    expect(afterFirst.mcpServers.tako.disabled).toBe(true);
    expect(afterFirst.mcpServers.other.command).toBe("other-mcp");

    // Second sync must be strictly idempotent (changed=false)
    const second = await syncTakoPlugins({ home, takoHome, clients: ["agy"] });
    expect(second[0].changed).toBe(false);

    // Unsyncing ONLY agy while antigravity is installed must keep shared ~/.gemini/config/plugins/tako-mesh
    const sharedDir = join(home, ".gemini", "config", "plugins", "tako-mesh");
    expect(existsSync(sharedDir)).toBe(true);
    const partialUnsync = await syncTakoPlugins({ home, takoHome, clients: ["agy"], remove: true });
    expect(partialUnsync[0].actions.some((a) => a.includes("kept shared"))).toBe(true);
    expect(existsSync(sharedDir)).toBe(true);

    // Unsyncing both agy and antigravity removes the shared plugin directory
    await syncTakoPlugins({ home, takoHome, clients: ["agy", "antigravity"], remove: true });
    expect(existsSync(sharedDir)).toBe(false);
  });

  it("places SKILL.md YAML frontmatter at line 1 before the managed-by HTML comment", () => {
    expect(TAKO_MESH_SKILL_MARKDOWN.startsWith("---\n")).toBe(true);
    const closingIdx = TAKO_MESH_SKILL_MARKDOWN.indexOf("\n---\n", 4);
    expect(closingIdx).toBeGreaterThan(4);
    const frontmatter = TAKO_MESH_SKILL_MARKDOWN.slice(4, closingIdx);
    expect(frontmatter).toContain("name: tako-mesh");
    expect(frontmatter).toContain("description:");
    const markerIdx = TAKO_MESH_SKILL_MARKDOWN.indexOf("<!-- managed-by: tako-cli -->");
    expect(markerIdx).toBeGreaterThan(closingIdx);
  });
});

describe("3. WorkBuddy external SQLite DB safety against UNIQUE constraint row deletion", () => {
  it("never deletes existing sessions when sessions table has extra UNIQUE columns", () => {
    const fakeHome = makeTmpDir("wb-unique-safe-");
    const wbDir = join(fakeHome, ".workbuddy");
    mkdirSync(wbDir, { recursive: true });
    const dbPath = join(wbDir, "workbuddy.db");

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        external_key TEXT UNIQUE,
        slug TEXT NOT NULL UNIQUE
      );
      INSERT INTO sessions (id, cwd, user_id, title, status, updated_at, external_key, slug)
      VALUES ('orig-1', '/Users/alice/work', 'uid-1', 'Important Session', 'active', 1700000000000, 'ext-unique-1', 'slug-unique-1');
    `);
    db.close();

    const ok = registerWorkBuddyDesktopSession({
      sessionId: "new-2",
      cwd: "/Users/alice/mesh",
      prompt: "New mesh task",
      home: fakeHome,
    });
    expect(ok).toBe(true);

    const verify = new Database(dbPath, { readonly: true });
    const rows = verify.query("SELECT id, title, external_key, slug FROM sessions ORDER BY id").all() as Array<
      Record<string, any>
    >;
    verify.close();

    expect(rows).toHaveLength(2);
    const orig = rows.find((r) => r.id === "orig-1")!;
    const created = rows.find((r) => r.id === "new-2")!;
    expect(orig.title).toBe("Important Session");
    expect(orig.external_key).toBe("ext-unique-1");
    expect(created.external_key).toBeNull();
    expect(created.slug).not.toBe("slug-unique-1");
  });

  it("degrades safely via INSERT OR IGNORE when a UNIQUE default column conflicts", () => {
    const fakeHome = makeTmpDir("wb-unique-default-");
    const wbDir = join(fakeHome, ".workbuddy");
    mkdirSync(wbDir, { recursive: true });
    const dbPath = join(wbDir, "workbuddy.db");

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        user_id TEXT NOT NULL,
        title TEXT,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        singleton_token TEXT UNIQUE DEFAULT 'fixed-token'
      );
      INSERT INTO sessions (id, cwd, user_id, title, status, updated_at)
      VALUES ('orig-1', '/Users/alice/work', 'uid-1', 'Must Survive', 'active', 1700000000000);
    `);
    db.close();

    const ok = registerWorkBuddyDesktopSession({
      sessionId: "new-2",
      cwd: "/Users/alice/mesh",
      prompt: "Conflict test",
      home: fakeHome,
    });
    expect(ok).toBe(false);

    const verify = new Database(dbPath, { readonly: true });
    const orig = verify.query("SELECT id, title FROM sessions WHERE id = 'orig-1'").get() as Record<string, any>;
    verify.close();
    expect(orig?.title).toBe("Must Survive");
  });
});

describe("4. Privacy glob/tilde fail-closed gate, non-blocking hook & opt-in skip-permissions", () => {
  it("expands ~, matches real globs across POSIX & Windows paths, and fails closed by default", () => {
    const posixHome = "/Users/alice";
    const winHome = "C:\\Users\\alice";

    expect(matchesExcludePattern("/Users/alice/secret/repo", "~/secret/*", posixHome)).toBe(true);
    expect(matchesExcludePattern("/Users/alice/secret/repo/sub", "~/secret/*", posixHome)).toBe(true);
    expect(matchesExcludePattern("/Users/alice/public/repo", "~/secret/*", posixHome)).toBe(false);
    expect(matchesExcludePattern("C:\\Users\\alice\\secret\\repo", "~/secret/*", winHome)).toBe(true);

    expect(matchesExcludePattern("/Users/dev/work/app-private", "/Users/dev/work/*-private", posixHome)).toBe(true);
    expect(matchesExcludePattern("/Users/dev/work/app-public", "/Users/dev/work/*-private", posixHome)).toBe(false);
    expect(matchesExcludePattern("/Users/dev/corp/acme/secret", "**/corp/*/secret", posixHome)).toBe(true);
    expect(matchesExcludePattern("/Users/alice/corp-abc-priv", "corp-*-priv", posixHome)).toBe(true);
    expect(matchesExcludePattern("/Users/alice/foo.private", "*.private", posixHome)).toBe(true);

    // Fail-closed defaults: undefined privacy, empty privacy, or missing cwd must return false
    expect(isSessionAllowedForUplink({ cwd: "/Users/alice/oss" }, undefined, { home: posixHome })).toBe(false);
    expect(isSessionAllowedForUplink({ cwd: "/Users/alice/oss" }, {}, { home: posixHome })).toBe(false);
    expect(
      isSessionAllowedForUplink(
        { cwd: "/Users/alice/oss" },
        { excludePathPatterns: ["~/secret/*"] },
        { home: posixHome },
      ),
    ).toBe(false);
    expect(isSessionAllowedForUplink({ cwd: undefined, gitOrg: "tako-dev" }, { allowAll: true })).toBe(false);
    expect(isSessionAllowedForUplink({ cwd: "", gitOrg: "tako-dev" }, { allowedGitOrgs: ["tako-dev"] })).toBe(false);

    // Explicit allowAll or allowedPathPatterns still honors excludePathPatterns
    expect(
      isSessionAllowedForUplink(
        { cwd: "/Users/alice/secret/repo" },
        { allowAll: true, excludePathPatterns: ["~/secret/*"] },
        { home: posixHome },
      ),
    ).toBe(false);
    expect(
      isSessionAllowedForUplink(
        { cwd: "/Users/alice/oss/cli" },
        { allowedPathPatterns: ["~/oss/*"], excludePathPatterns: ["~/oss/private-*"] },
        { home: posixHome },
      ),
    ).toBe(true);
  });

  it("keeps runMeshHook non-blocking and never executes remote commands during heartbeat-only sync", async () => {
    const dir = makeTmpDir("mesh-hook-");
    await saveMeshConfig(
      {
        enabled: true,
        deviceId: "dev-hook-test",
        privacy: { allowAll: true },
        hub: { url: "https://hub.example.test/api/mesh" },
      },
      dir,
    );

    const bus = new MeshBus({ dbPath: join(dir, "sessions.db"), takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    let scheduledCount = 0;
    const start = Date.now();
    const res = await runMeshHook({
      bus,
      client: "claude-code",
      event: "Stop",
      hookPayload: { session_id: "abc-123", cwd: dir },
      takoHome: dir,
      scheduleBackgroundHeartbeat: () => {
        scheduledCount++;
        return true;
      },
    });
    expect(Date.now() - start).toBeLessThan(2000);
    expect(scheduledCount).toBe(1);
    expect(res.backgroundSyncScheduled).toBe(true);

    // Verify heartbeat-only mode never polls or executes remote commands
    const urls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          commands: [{ command_id: "remote-1", action: "chat", session_id: "claude:abc", message: "run something" }],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const connector = new MeshHubConnector(bus, { takoHome: dir, fetchFn: mockFetch });
    const syncRes = await connector.syncOnce({ executeCommands: false, timeoutMs: 3000 });
    expect(syncRes.ok).toBe(true);
    expect(syncRes.executedCommands).toBe(0);
    expect(urls.some((u) => u.endsWith("/mailbox/poll"))).toBe(false);
    expect(urls.some((u) => u.endsWith("/mailbox/ack"))).toBe(false);
  });

  it("omits --dangerously-skip-permissions and -y unless explicitly enabled in config", () => {
    const claudeDefault = buildHeadlessLaunchCommand("claude", "hello");
    expect(claudeDefault?.args).not.toContain("--dangerously-skip-permissions");

    const claudeOptIn = buildHeadlessLaunchCommand("claude", "hello", undefined, { allowSkipPermissions: true });
    expect(claudeOptIn?.args).toContain("--dangerously-skip-permissions");

    const dummyClaude: UnifiedSession = {
      key: "claude:11111111-2222-3333-4444-555555555555",
      nativeId: "11111111-2222-3333-4444-555555555555",
      source: "claude",
      cwd: "/tmp",
      updatedAt: 1,
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "",
      sourcePath: "/tmp/s.jsonl",
      resumeCapability: "direct",
    };
    const resumeDefault = buildHeadlessResumeCommand(dummyClaude, "ping");
    expect(resumeDefault?.args).not.toContain("--dangerously-skip-permissions");

    const resumeOptIn = buildHeadlessResumeCommand(dummyClaude, "ping", { allowSkipPermissions: true });
    expect(resumeOptIn?.args).toContain("--dangerously-skip-permissions");
  });
});

describe("5. WorkBuddy / Trae / DSH Tako unsupported resume capability & clear guidance", () => {
  it("marks workbuddy, traex, and dsh-tako sessions as unsupported with actionable resumeHint", () => {
    const wb = parseWorkBuddySessionText(
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: "11111111-2222-4333-8444-555555555555",
        cwd: "/tmp/app",
        timestamp: "2026-12-17T08:00:00Z",
        content: "hello",
      }),
      "/tmp/11111111-2222-4333-8444-555555555555.jsonl",
    );
    expect(wb?.session.resumeCapability).toBe("unsupported");
    expect(wb?.session.resumeHint).toContain("WorkBuddy");
    expect(() => resumeArgs(wb!.session)).toThrow(/WorkBuddy/i);

    const traex = parseTraexSessionText(
      JSON.stringify({
        type: "user",
        sessionId: "22222222-2222-4333-8444-555555555555",
        cwd: "/tmp/app",
        timestamp: "2026-12-17T08:00:00Z",
        message: { role: "user", content: "hello trae" },
      }),
      "/tmp/trae.jsonl",
    );
    expect(traex?.session.resumeCapability).toBe("unsupported");
    expect(traex?.session.resumeHint).toContain("Trae");
    expect(() => resumeArgs(traex!.session)).toThrow(/Trae/i);

    const dsh = parseDshTakoSessionText(
      [
        JSON.stringify({
          type: "session",
          id: "33333333-2222-4333-8444-555555555555",
          cwd: "/tmp/app",
          createdAt: "2026-12-17T08:00:00Z",
        }),
        JSON.stringify({
          type: "user/message",
          time: "2026-12-17T08:00:01Z",
          data: { content: "hello dsh" },
        }),
      ].join("\n"),
      "/tmp/session-33333333-2222-4333-8444-555555555555/session.v4.jsonl.zstd",
    );
    expect(dsh?.session.resumeCapability).toBe("unsupported");
    expect(dsh?.session.resumeHint).toContain("DSH Tako");
    expect(() => resumeArgs(dsh!.session)).toThrow(/DSH Tako/i);

    // prepareResume must also surface the clear hint rather than "Client ... is not registered"
    const dir = makeTmpDir("resume-hint-");
    const file = join(dir, "s.jsonl");
    writeFileSync(file, "{}");
    const wbWithFile: UnifiedSession = { ...wb!.session, sourcePath: file, cwd: dir };
    expect(() => prepareResume(wbWithFile, dir)).toThrow(/WorkBuddy/i);
    expect(() => prepareResume(wbWithFile, dir)).not.toThrow(/is not registered/i);
  });
});

describe("6. OPSEC hygiene, MCP JSON-RPC error handling, MeshBus cycles/pagination & indexer fault tolerance", () => {
  it("strips proxies via generic env config and selects generic WorkBuddy models without internal codenames", () => {
    const prevProxy = process.env.HTTPS_PROXY;
    const prevPatterns = process.env.TAKO_MESH_STRIP_PROXY_PATTERNS;
    const prevDefaultModel = process.env.TAKO_WORKBUDDY_DEFAULT_MODEL;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:9999/custom-proxy";
      process.env.TAKO_MESH_STRIP_PROXY_PATTERNS = "custom-proxy";
      const cleanEnv = buildCleanCrossClientEnv("claude");
      expect(cleanEnv.HTTPS_PROXY).toBeUndefined();

      const fakeHome = makeTmpDir("wb-model-");
      mkdirSync(join(fakeHome, ".workbuddy"), { recursive: true });
      writeFileSync(
        join(fakeHome, ".workbuddy", "models.json"),
        JSON.stringify({ models: [{ id: "gemini-pro-latest" }, { id: "gpt-5" }] }),
      );
      delete process.env.TAKO_WORKBUDDY_DEFAULT_MODEL;
      expect(resolveWorkBuddyEffectiveModel(undefined, fakeHome)).toBe("custom-local:gemini-pro-latest");

      process.env.TAKO_WORKBUDDY_DEFAULT_MODEL = "gpt-5";
      expect(resolveWorkBuddyEffectiveModel(undefined, fakeHome)).toBe("custom-local:gpt-5");
    } finally {
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevProxy;
      if (prevPatterns === undefined) delete process.env.TAKO_MESH_STRIP_PROXY_PATTERNS;
      else process.env.TAKO_MESH_STRIP_PROXY_PATTERNS = prevPatterns;
      if (prevDefaultModel === undefined) delete process.env.TAKO_WORKBUDDY_DEFAULT_MODEL;
      else process.env.TAKO_WORKBUDDY_DEFAULT_MODEL = prevDefaultModel;
    }
  });

  it("returns JSON-RPC -32602 on malformed tools/call string arguments without crashing MCP server", async () => {
    const dir = makeTmpDir("mcp-malformed-");
    const bus = new MeshBus({ dbPath: join(dir, "sessions.db"), takoHome: dir });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    stdout.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim()) lines.push(line.trim());
      }
    });

    const serverDone = runTakoMeshMcpServer({ stdin, stdout, bus });
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "tako_session_list", arguments: "{not valid json" },
      })}\n`,
    );
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tako_session_list", arguments: "[1,2,3]" },
      })}\n`,
    );
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`);
    stdin.end();
    await serverDone;

    const responses = lines.map((l) => JSON.parse(l));
    expect(responses).toHaveLength(3);
    expect(responses[0].id).toBe(1);
    expect(responses[0].error.code).toBe(-32602);
    expect(responses[1].id).toBe(2);
    expect(responses[1].error.code).toBe(-32602);
    expect(responses[2]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("resolves bare UUIDs before cycle checks, honors callChain across processes, and paginates readSession without skipping turns", async () => {
    const dir = makeTmpDir("mesh-bus-pagination-");
    const dbFile = join(dir, "sessions.db");
    const uuid = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
    const sessionFile = join(dir, `${uuid}.jsonl`);
    const lines = Array.from({ length: 5 }, (_, idx) =>
      JSON.stringify({
        type: "message",
        role: idx % 2 === 0 ? "user" : "assistant",
        sessionId: uuid,
        cwd: dir,
        timestamp: new Date(1700000000000 + idx * 1000).toISOString(),
        content: `Turn ${idx}`,
      }),
    ).join("\n");
    writeFileSync(sessionFile, lines, "utf8");

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [{ source: "workbuddy", path: sessionFile, size: Buffer.byteLength(lines), mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    const bus = new MeshBus({ dbPath: dbFile, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    // Bare UUID self-chat must be caught AFTER resolving bare UUID -> workbuddy:<uuid>
    const selfChat = await bus.chatSession({
      sessionId: uuid,
      callerSessionId: `workbuddy:${uuid}`,
      message: "talk to myself",
      wait: true,
    });
    expect(selfChat.ok).toBe(false);
    expect(selfChat.error).toContain("own session");

    // Cross-process callChain loop must be caught even on a fresh MeshBus and with bare UUID
    const chainLoop = await bus.chatSession({
      sessionId: uuid,
      message: formatMeshEnvelope("calling back ancestor", {
        fromSession: "claude:worker-1",
        hopCount: 1,
        callChain: [`workbuddy:${uuid}`, "claude:worker-1"],
      }),
      wait: false,
    });
    expect(chainLoop.ok).toBe(false);
    expect(chainLoop.error).toContain("Circular mesh call chain");

    // Default initial read (sinceTurn=0) returns ONLY the latest tail window to avoid replaying ancient history
    const tail = await bus.readSession({ sessionId: uuid, sinceTurn: 0, limit: 2 });
    expect(tail.ok).toBe(true);
    expect(tail.turns.map((t) => t.turn)).toEqual([3, 4]);
    expect(tail.nextTurn).toBe(5);
    expect(tail.hasMore).toBe(false);
    expect(tail.hasOlder).toBe(true);

    // Subsequent incremental poll after tail read returns 0 turns with zero replay storm
    const idlePoll = await bus.readSession({ sessionId: uuid, sinceTurn: tail.nextTurn, limit: 2 });
    expect(idlePoll.ok).toBe(true);
    expect(idlePoll.turns).toEqual([]);
    expect(idlePoll.nextTurn).toBe(5);
    expect(idlePoll.hasMore).toBe(false);

    // Explicit fromStart=true + incremental pagination walks turns 0..4 with zero skipped turns
    const p1 = await bus.readSession({ sessionId: uuid, sinceTurn: 0, limit: 2, fromStart: true });
    expect(p1.ok).toBe(true);
    expect(p1.turns.map((t) => t.turn)).toEqual([0, 1]);
    expect(p1.nextTurn).toBe(2);
    expect(p1.hasMore).toBe(true);

    const p2 = await bus.readSession({ sessionId: uuid, sinceTurn: p1.nextTurn, limit: 2 });
    expect(p2.turns.map((t) => t.turn)).toEqual([2, 3]);
    expect(p2.nextTurn).toBe(4);
    expect(p2.hasMore).toBe(true);

    const p3 = await bus.readSession({ sessionId: uuid, sinceTurn: p2.nextTurn, limit: 2 });
    expect(p3.turns.map((t) => t.turn)).toEqual([4]);
    expect(p3.nextTurn).toBe(5);
    expect(p3.hasMore).toBe(false);
  });

  it("keeps ordinals strictly stable and non-drifting on >2.5MB oversized AGY transcripts as new turns append", async () => {
    const dir = makeTmpDir("mesh-bus-large-agy-");
    const dbFile = join(dir, "sessions.db");
    const convId = "cccccccc-2222-4333-8444-dddddddddddd";
    const logsDir = join(dir, "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");

    // Generate >2.7MB AGY transcript (> MAX_SOURCE_TEXT 2.5MB) with monotonically increasing step_index
    const pad = "x".repeat(4000);
    const records: string[] = [];
    let step = 0;
    records.push(
      JSON.stringify({
        step_index: step++,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-22T00:00:00Z",
        content: `Active Workspaces:\n- ${dir}\n<USER_REQUEST>Ancient first turn from 2 days ago</USER_REQUEST>`,
      }),
    );
    for (let i = 0; i < 680; i++) {
      records.push(
        JSON.stringify({
          step_index: step++,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          created_at: new Date(1700000000000 + i * 1000).toISOString(),
          content: `Historical step ${i} ${pad}`,
        }),
      );
    }
    const baseText = `${records.join("\n")}\n`;
    expect(Buffer.byteLength(baseText)).toBeGreaterThan(2_600_000);
    writeFileSync(transcriptPath, baseText, "utf8");

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [{ source: "agy", path: transcriptPath, size: Buffer.byteLength(baseText), mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    const bus = new MeshBus({
      dbPath: dbFile,
      takoHome: dir,
      agyRpc: { getConversationState: async () => null },
    });
    (bus as any).lastRefreshAt = Date.now();

    // 1. Initial read returns ONLY the newest tail turns (NEVER the ancient 2-days-ago turn 0)
    const firstRead = await bus.readSession({ sessionId: `agy:${convId}`, sinceTurn: 0, limit: 5 });
    expect(firstRead.ok).toBe(true);
    expect(firstRead.hasMore).toBe(false);
    expect(firstRead.hasOlder).toBe(true);
    expect(firstRead.turns.length).toBe(5);
    expect(firstRead.turns.some((t) => t.text.includes("Ancient first turn"))).toBe(false);
    expect(firstRead.turns[firstRead.turns.length - 1].text).toContain("Historical step 679");
    const lastBeforeAppend = firstRead.turns[firstRead.turns.length - 1];

    // 2. Append 50KB of new records so the 1MB tail window slides forward
    const appendedLines = [
      JSON.stringify({
        step_index: step++,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-24T12:00:00Z",
        content: `<USER_REQUEST>Fresh question after sliding ${"y".repeat(25_000)}</USER_REQUEST>`,
      }),
      JSON.stringify({
        step_index: step++,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-24T12:00:05Z",
        content: `Brand new live answer ${"z".repeat(25_000)}`,
      }),
    ].join("\n");
    writeFileSync(transcriptPath, `${baseText}${appendedLines}\n`, "utf8");

    // 3. Incremental read with previous nextTurn returns ONLY the 2 new turns, with ZERO ordinal drift!
    const delta = await bus.readSession({
      sessionId: `agy:${convId}`,
      sinceTurn: firstRead.nextTurn,
      limit: 30,
    });
    expect(delta.ok).toBe(true);
    expect(delta.turns.length).toBe(2);
    expect(delta.turns[0].role).toBe("user");
    expect(delta.turns[0].text).toContain("Fresh question after sliding");
    expect(delta.turns[1].role).toBe("assistant");
    expect(delta.turns[1].text).toContain("Brand new live answer");
    expect(delta.turns[0].turn).toBeGreaterThan(lastBeforeAppend.turn);

    // 4. Re-reading from lastBeforeAppend.turn still resolves the exact same turn number & content!
    const overlap = await bus.readSession({
      sessionId: `agy:${convId}`,
      sinceTurn: lastBeforeAppend.turn,
      limit: 10,
    });
    expect(overlap.turns[0].turn).toBe(lastBeforeAppend.turn);
    expect(overlap.turns[0].text).toBe(lastBeforeAppend.text);

    // 5. Cursor crossing from pre-2.5MB small coordinates (e.g. sinceTurn=200) resets cleanly to tail window with zero historical replay!
    const crossed = await bus.readSession({
      sessionId: `agy:${convId}`,
      sinceTurn: 200,
      limit: 5,
    });
    expect(crossed.ok).toBe(true);
    expect(crossed.cursorReset).toBe(true);
    expect(crossed.hasMore).toBe(false);
    expect(crossed.hasOlder).toBe(true);
    expect(crossed.turns.length).toBe(5);
    expect(crossed.turns[crossed.turns.length - 1].text).toContain("Brand new live answer");

    // 6. Cursor ahead of file end (e.g. after transcript compaction/recreation) resets cleanly instead of deadlocking
    const ahead = await bus.readSession({
      sessionId: `agy:${convId}`,
      sinceTurn: 99_999_999,
      limit: 3,
    });
    expect(ahead.ok).toBe(true);
    expect(ahead.cursorReset).toBe(true);
    expect(ahead.hasMore).toBe(false);
    expect(ahead.turns.length).toBe(3);
    expect(ahead.nextTurn).toBeLessThan(99_999_999);
    expect(ahead.turns[ahead.turns.length - 1].text).toContain("Brand new live answer");
  });

  it("isolates corrupt .jsonl.zstd files during global indexing and enforces zstd decompression size caps", async () => {
    const dir = makeTmpDir("zstd-fault-");
    const badDir = join(dir, "session-aaaaaaaa-0000-4000-8000-000000000001");
    const goodDir = join(dir, "session-bbbbbbbb-0000-4000-8000-000000000002");
    mkdirSync(badDir, { recursive: true });
    mkdirSync(goodDir, { recursive: true });

    const badPath = join(badDir, "session.v4.jsonl.zstd");
    writeFileSync(badPath, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0xff, 0xff, 0xde, 0xad]));

    const goodJsonl = [
      JSON.stringify({
        type: "session",
        id: "bbbbbbbb-0000-4000-8000-000000000002",
        cwd: "/tmp/good",
        createdAt: "2026-12-17T09:00:00Z",
      }),
      JSON.stringify({
        type: "user/message",
        time: "2026-12-17T09:00:01Z",
        data: { content: "Survives corrupt sibling" },
      }),
    ].join("\n");
    const goodCompressed = Bun.zstdCompressSync(Buffer.from(goodJsonl, "utf8"));
    const goodPath = join(goodDir, "session.v4.jsonl.zstd");
    writeFileSync(goodPath, goodCompressed);

    const db = new SessionDatabase(join(dir, "sessions.db"));
    const changed = await indexSessionCandidates(
      db,
      [
        { source: "dsh-tako", path: badPath, size: 9, mtimeMs: Date.now() },
        { source: "dsh-tako", path: goodPath, size: goodCompressed.byteLength, mtimeMs: Date.now() },
      ],
      SESSION_PARSERS,
    );
    expect(changed).toBe(1);
    expect(db.getSession("dsh-tako:bbbbbbbb-0000-4000-8000-000000000002")).not.toBeNull();
    db.close();

    // Zstd decompression size limit check (highly compressible payload exceeding cap)
    const bombPayload = Buffer.alloc(64 * 1024, "A");
    const bombCompressed = Bun.zstdCompressSync(bombPayload);
    const bombPath = join(dir, "bomb.jsonl.zstd");
    writeFileSync(bombPath, bombCompressed);
    const peeked = peekZstdFrameContentSize(bombCompressed);
    if (peeked !== null) {
      expect(peeked).toBe(bombPayload.byteLength);
    }
    await expect(
      readBoundedSessionText(bombPath, bombCompressed.byteLength, { maxZstdDecompressedBytes: 4096 }),
    ).rejects.toThrow();
  });
});
