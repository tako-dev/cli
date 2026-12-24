import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  detectClientFromCommandLine,
  detectRunningDesktopIdes,
  parseRunningDesktopIdesFromProcessList,
} from "../src/mesh/live-probe";
import {
  buildMeshSessionViews,
  inferClineHostIdeFromPath,
  isTraeCliSessionPath,
  resolveSessionRuntimeState,
  synthesizeLiveOnlySession,
} from "../src/mesh/runtime-state";
import { buildHeadlessResumeCommand } from "../src/mesh/wakers";
import {
  discoverClineAndRooSessions,
  parseClineSessionText,
  PARSER_VERSION as CLINE_PARSER_VERSION,
} from "../src/sessions/adapters/cline";
import {
  clearCursorWorkspaceCache,
  discoverCursorSessions,
  PARSER_VERSION as CURSOR_PARSER_VERSION,
  readSingleCursorSqliteEntry,
} from "../src/sessions/adapters/cursor";
import {
  discoverKiroSessions,
  PARSER_VERSION as KIRO_PARSER_VERSION,
} from "../src/sessions/adapters/kiro";
import {
  encodeTraeSqliteEntryId,
  PARSER_VERSION as TRAEX_PARSER_VERSION,
  readSingleTraeSqliteEntry,
} from "../src/sessions/adapters/traex";
import {
  discoverVscodeSessions,
  parseVscodeSessionText,
  PARSER_VERSION as VSCODE_PARSER_VERSION,
} from "../src/sessions/adapters/vscode";
import {
  encodeWindsurfSqliteEntryId,
  PARSER_VERSION as WINDSURF_PARSER_VERSION,
  readSingleWindsurfSqliteEntry,
} from "../src/sessions/adapters/windsurf";
import { SessionDatabase } from "../src/sessions/database";
import { discoverNativeSessions } from "../src/sessions/discovery";
import {
  fileUriToLocalPath,
  readVscodeWorkspaceCwd,
  resolveCursorUserDirs,
  resolveIdeUserDirs,
  resolveKiroDataDirs,
  resolveTraeUserDirs,
  resolveVscodeUserDirs,
  resolveWindsurfUserDirs,
} from "../src/sessions/ide-paths";
import {
  indexSessionCandidates,
  readBoundedSessionText,
  readSessionRuntimeHintFast,
  tailIncrementalSessionMessages,
} from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";
import { prepareResume, resumeArgs } from "../src/sessions/resume";
import {
  buildSqliteImmutableReadonlyUri,
  closeSqliteQuietly,
  encodeVirtualSourcePath,
  isVirtualSourcePath,
  openSqliteReadonly,
  parseVirtualSourcePath,
  resolvePhysicalSourcePath,
  statSqliteWithWal,
} from "../src/sessions/sqlite-source";
import {
  isNativeSessionSource,
  NATIVE_SESSION_SOURCES,
  sessionSourceColor,
  sessionSourceLabel,
  type LiveSessionRecord,
  type NativeSessionSource,
} from "../src/sessions/types";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = join(tmpdir(), `${prefix}-${crypto.randomUUID()}`);
  await mkdir(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  clearCursorWorkspaceCache();
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      try {
        await chmod(dir, 0o755);
      } catch {}
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

function createSqliteDb(filePath: string, setup: (db: Database) => void): void {
  const db = new Database(filePath, { create: true });
  try {
    setup(db);
  } finally {
    db.close();
  }
}

describe("IDE adapters types, paths, and virtual SQLite shards", () => {
  it("registers all new IDE/CLI sources with labels, colors, and aligned parser versions", () => {
    const expected: Array<[NativeSessionSource, string, number]> = [
      ["cursor", "Cursor", CURSOR_PARSER_VERSION],
      ["vscode", "VS Code", VSCODE_PARSER_VERSION],
      ["cline", "Cline", CLINE_PARSER_VERSION],
      ["roo", "Roo Code", CLINE_PARSER_VERSION],
      ["windsurf", "Windsurf", WINDSURF_PARSER_VERSION],
      ["kiro", "Kiro", KIRO_PARSER_VERSION],
      ["traex", "Trae", TRAEX_PARSER_VERSION],
    ];

    for (const [source, label, version] of expected) {
      expect(NATIVE_SESSION_SOURCES).toContain(source);
      expect(isNativeSessionSource(source)).toBe(true);
      expect(sessionSourceLabel(source)).toBe(label);
      expect(sessionSourceColor(source).length).toBeGreaterThan(0);
      expect(SESSION_PARSERS[source].parserVersion).toBe(version);
    }
  });

  it("resolves cross-platform IDE directories and isolates custom home from env overrides", () => {
    const fakeHome = "/tmp/isolated-home";
    expect(resolveIdeUserDirs(["Code", "Code - Insiders"], fakeHome, "VSCODE_USER_DIR", "darwin")).toEqual([
      join(fakeHome, "Library", "Application Support", "Code", "User"),
      join(fakeHome, "Library", "Application Support", "Code - Insiders", "User"),
    ]);
    expect(resolveIdeUserDirs(["Cursor"], fakeHome, "CURSOR_USER_DIR", "linux")).toEqual([
      join(fakeHome, ".config", "Cursor", "User"),
    ]);
    expect(resolveIdeUserDirs(["Trae", "Trae CN"], fakeHome, "TRAE_USER_DIR", "win32")).toEqual([
      join(fakeHome, "AppData", "Roaming", "Trae", "User"),
      join(fakeHome, "AppData", "Roaming", "Trae CN", "User"),
    ]);
    expect(resolveKiroDataDirs(fakeHome, "darwin")).toEqual([
      join(fakeHome, "Library", "Application Support", "kiro-cli"),
    ]);
    expect(resolveKiroDataDirs(fakeHome, "linux")).toEqual([
      join(fakeHome, ".local", "share", "kiro-cli"),
    ]);
    expect(resolveKiroDataDirs(fakeHome, "win32")).toEqual([
      join(fakeHome, "AppData", "Roaming", "kiro-cli"),
    ]);

    const prevEnv = process.env.CURSOR_USER_DIR;
    process.env.CURSOR_USER_DIR = "/should/be/ignored/for/custom/home";
    try {
      expect(resolveCursorUserDirs(fakeHome, "darwin")).toEqual([
        join(fakeHome, "Library", "Application Support", "Cursor", "User"),
      ]);
    } finally {
      if (prevEnv === undefined) delete process.env.CURSOR_USER_DIR;
      else process.env.CURSOR_USER_DIR = prevEnv;
    }
  });

  it("safely decodes file:// URIs and workspace.json across macOS, Linux, and Windows (including .code-workspace)", async () => {
    expect(fileUriToLocalPath("file:///Users/dev/my%20repo/%E9%A1%B9%E7%9B%AE")).toBe(
      "/Users/dev/my repo/项目",
    );
    expect(fileUriToLocalPath("file:///C:/Users/dev/my%20app")).toBe("C:\\Users\\dev\\my app");
    expect(fileUriToLocalPath("file:///d%3A/work/project")).toBe("D:\\work\\project");
    expect(fileUriToLocalPath("vscode-remote://ssh-remote+host/work")).toBeUndefined();
    expect(fileUriToLocalPath("not-a-uri")).toBeUndefined();

    const wsDir1 = await makeTempDir("ws-folder");
    await writeJson(join(wsDir1, "workspace.json"), {
      folder: "file:///Users/dev/work/payments-service",
    });
    expect(await readVscodeWorkspaceCwd(wsDir1)).toBe("/Users/dev/work/payments-service");

    const wsDir2 = await makeTempDir("ws-file");
    await writeJson(join(wsDir2, "workspace.json"), {
      workspace: { configPath: "file:///Users/dev/work/monorepo/main.code-workspace" },
    });
    expect(await readVscodeWorkspaceCwd(wsDir2)).toBe("/Users/dev/work/monorepo");

    // Windows drive-letter .code-workspace must resolve parent dir cleanly even on POSIX hosts
    const wsDirWin = await makeTempDir("ws-win-file");
    await writeJson(join(wsDirWin, "workspace.json"), {
      workspace: { configPath: "file:///C:/Users/dev/monorepo/main.code-workspace" },
    });
    expect(await readVscodeWorkspaceCwd(wsDirWin)).toBe("C:\\Users\\dev\\monorepo");

    const wsDir3 = await makeTempDir("ws-corrupt");
    await writeFile(join(wsDir3, "workspace.json"), "{broken json", "utf8");
    expect(await readVscodeWorkspaceCwd(wsDir3)).toBeUndefined();
  });

  it("round-trips virtual SQLite paths even when directory names contain # and spaces, and escapes SQLite URIs", () => {
    const weirdDbPath = "/Users/dev/My #1 Workspace/sub ?dir%/state.vscdb";
    const weirdEntryId = "kv:composer:abc/123#frag?x=1&y=2";
    const encoded = encodeVirtualSourcePath(weirdDbPath, weirdEntryId);

    expect(isVirtualSourcePath(encoded)).toBe(true);
    expect(parseVirtualSourcePath(encoded)).toEqual({
      dbPath: weirdDbPath,
      entryId: weirdEntryId,
    });
    expect(resolvePhysicalSourcePath(encoded)).toBe(weirdDbPath);

    const uri = buildSqliteImmutableReadonlyUri(weirdDbPath);
    expect(uri).toBe(
      "file:///Users/dev/My %231 Workspace/sub %3Fdir%25/state.vscdb?mode=ro&immutable=1",
    );
    expect(buildSqliteImmutableReadonlyUri("C:\\Users\\dev\\#1\\state.vscdb")).toBe(
      "file:///C:/Users/dev/%231/state.vscdb?mode=ro&immutable=1",
    );

    expect(isVirtualSourcePath("/normal/path/with #hash/file.jsonl")).toBe(false);
    expect(parseVirtualSourcePath("/normal/path/with #hash/file.jsonl")).toBeNull();
    expect(resolvePhysicalSourcePath("/normal/path/file.jsonl")).toBe("/normal/path/file.jsonl");
  });
});

describe("end-to-end IDE discovery, indexing, tailing, and Mesh runtime views", () => {
  it("discovers, indexes, searches, tails, and computes runtime views across all 7 IDE/CLI formats", async () => {
    const tmpHome = await makeTempDir("ide-home");
    const now = Date.now();

    // 1) Cursor: modern globalStorage/state.vscdb (cursorDiskKV) + workspaceStorage cwd correlation
    const cursorUserDir = resolveCursorUserDirs(tmpHome)[0];
    const cursorGlobalDb = join(cursorUserDir, "globalStorage", "state.vscdb");
    const cursorWsDir = join(cursorUserDir, "workspaceStorage", "ws-cursor-1");
    await mkdir(dirname(cursorGlobalDb), { recursive: true });
    await mkdir(cursorWsDir, { recursive: true });
    await writeJson(join(cursorWsDir, "workspace.json"), {
      folder: "file:///work/cursor-billing",
    });
    createSqliteDb(join(cursorWsDir, "state.vscdb"), (db) => {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO ItemTable(key, value) VALUES(?, ?)").run(
        "composer.composerData",
        JSON.stringify({
          allComposers: [
            {
              composerId: "comp-101",
              name: "排查账单签名异常",
              createdAt: now - 40_000,
              lastUpdatedAt: now - 10_000,
            },
            {
              composerId: "comp-102",
              name: "后台正在执行构建",
              createdAt: now - 30_000,
              lastUpdatedAt: now - 5_000,
            },
          ],
        }),
      );
    });
    createSqliteDb(cursorGlobalDb, (db) => {
      db.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      const ins = db.query("INSERT INTO cursorDiskKV(key, value) VALUES(?, ?)");
      ins.run(
        "composerData:comp-101",
        JSON.stringify({
          composerId: "comp-101",
          name: "排查账单签名异常",
          createdAt: now - 40_000,
          lastUpdatedAt: now - 10_000,
          modelConfig: { modelName: "claude-3.7-sonnet" },
          fullConversationHeadersOnly: [
            { bubbleId: "b1", type: 1 },
            { bubbleId: "b2", type: 2 },
            { bubbleId: "b3", type: 2 },
          ],
        }),
      );
      ins.run(
        "bubbleId:comp-101:b1",
        JSON.stringify({ type: 1, text: "帮我检查 webhook HMAC 校验逻辑", createdAt: now - 40_000 }),
      );
      ins.run(
        "bubbleId:comp-101:b2",
        JSON.stringify({
          type: 2,
          thinking: { text: "先读取签名校验文件" },
          text: "我先看一下 webhook.ts",
          createdAt: now - 30_000,
          toolFormerData: {
            toolCallId: "tc-1",
            name: "read_file",
            rawArgs: JSON.stringify({ path: "src/webhook.ts" }),
            result: JSON.stringify({ output: "export function verifyHmac() {}" }),
            status: "completed",
          },
        }),
      );
      ins.run(
        "bubbleId:comp-101:b3",
        JSON.stringify({
          type: 2,
          text: "已定位到 secret 末尾多了换行符，建议 trim 后再算摘要。",
          createdAt: now - 10_000,
        }),
      );

      // Active running Cursor composer with parallel tools (earlier running must NOT be clobbered by later completed)
      ins.run(
        "composerData:comp-102",
        JSON.stringify({
          composerId: "comp-102",
          name: "后台正在执行构建",
          createdAt: now - 30_000,
          lastUpdatedAt: now - 5_000,
          conversation: [
            { type: 1, text: "跑一下全量单测", createdAt: now - 20_000 },
            {
              type: 2,
              text: "正在执行 bun test",
              createdAt: now - 5_000,
              toolFormerData: {
                toolCallId: "tc-run",
                name: "run_command",
                rawArgs: JSON.stringify({ command: "bun test" }),
                status: "running",
              },
            },
            {
              type: 2,
              toolFormerData: {
                toolCallId: "tc-read-parallel",
                name: "read_file",
                rawArgs: JSON.stringify({ path: "package.json" }),
                status: "completed",
              },
            },
          ],
        }),
      );
    });

    // 2) VS Code Copilot Chat: workspaceStorage/<hash>/chatSessions/<id>.json + duplicate editing session skipped
    const vscodeUserDir = resolveVscodeUserDirs(tmpHome)[0];
    const vscodeWsDir = join(vscodeUserDir, "workspaceStorage", "ws-vscode-1");
    await writeJson(join(vscodeWsDir, "workspace.json"), {
      folder: "file:///work/vscode-dashboard",
    });
    await writeJson(join(vscodeWsDir, "chatSessions", "vs-chat-1.json"), {
      sessionId: "vs-chat-1",
      customTitle: "重构 React 表格虚拟滚动",
      creationDate: now - 50_000,
      lastMessageDate: now - 20_000,
      requests: [
        {
          timestamp: now - 50_000,
          modelId: "copilot/gpt-4.1",
          message: { text: "如何优化 10000 行表格渲染卡顿？" },
          response: [
            { value: "建议使用 " },
            { value: "`@tanstack/react-virtual` 做虚拟列表。" },
            {
              kind: "toolInvocationSerialized",
              toolId: "copilot_readFile",
              toolCallId: "vtc-1",
              invocationMessage: { value: "Read src/Table.tsx" },
              resultDetails: { output: [{ value: "line 1" }, { value: "line 2" }] },
              isComplete: true,
            },
            { value: "我已经核对过当前组件，可以按行高 40px 改造。" },
          ],
        },
      ],
    });
    // Same session ID in chatEditingSessions must be deduplicated cleanly
    await writeJson(join(vscodeWsDir, "chatEditingSessions", "vs-chat-1", "state.json"), {
      sessionId: "vs-chat-1",
      linearHistory: [{ prompt: "duplicate edit snapshot", response: "should be skipped" }],
    });

    // 3) Cline (installed in VS Code) & Roo Code (installed in Cursor)
    const clineTaskDir = join(
      vscodeUserDir,
      "globalStorage",
      "saoudrizwan.claude-dev",
      "tasks",
      "1770000001000",
    );
    await writeJson(join(clineTaskDir, "task_metadata.json"), {
      model_usage: [{ model_id: "anthropic/claude-sonnet-4" }],
    });
    await writeJson(join(clineTaskDir, "api_conversation_history.json"), [
      {
        role: "user",
        content: [
          { type: "text", text: "<task>修复 Redis 连接池泄漏</task>" },
          {
            type: "text",
            text: "<environment_details>\n# Current Working Directory (/work/cline-redis) Files\nsrc/pool.ts\n</environment_details>",
          },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "我先检查 pool.ts 并准备运行回归测试。" },
          {
            type: "tool_use",
            id: "tu-read-1",
            name: "read_file",
            input: { path: "src/pool.ts" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-read-1",
            content: "const pool = createPool({ max: 10 });",
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu-cmd-2",
            name: "execute_command",
            input: { command: "bun test tests/pool.test.ts" },
          },
        ],
      },
    ]);
    await writeJson(join(clineTaskDir, "ui_messages.json"), [
      { ts: now - 25_000, type: "say", say: "task", text: "修复 Redis 连接池泄漏" },
      {
        ts: now - 12_000,
        type: "ask",
        ask: "command",
        text: "bun test tests/pool.test.ts",
      },
    ]);

    const rooTaskDir = join(
      cursorUserDir,
      "globalStorage",
      "rooveterinaryinc.roo-cline",
      "tasks",
      "1770000002000",
    );
    await writeJson(join(rooTaskDir, "task_metadata.json"), {
      cwd: "/work/roo-gateway",
      model: "gemini-2.5-pro",
    });
    await writeJson(join(rooTaskDir, "api_conversation_history.json"), [
      {
        role: "user",
        content: "<task>新增限流中间件单测</task>",
      },
      {
        role: "assistant",
        content: "已补充令牌桶限流测试并全部通过。",
      },
    ]);
    await writeJson(join(rooTaskDir, "ui_messages.json"), [
      { ts: now - 15_000, type: "say", say: "task", text: "新增限流中间件单测" },
      { ts: now - 8_000, type: "say", say: "completion_result", text: "已完成" },
    ]);

    // 4) Windsurf: ~/.codeium/windsurf/cascade/ (JSON + ignored binary .pb) & workspaceStorage SQLite
    const cascadeDir = join(tmpHome, ".codeium", "windsurf", "cascade");
    await mkdir(cascadeDir, { recursive: true });
    await writeJson(join(cascadeDir, "ws-cascade-json.json"), {
      cascadeId: "ws-cascade-json",
      title: "Windsurf 排查内存峰值",
      cwd: "/work/windsurf-engine",
      model: "claude-3.5-sonnet",
      createdAt: now - 60_000,
      updatedAt: now - 18_000,
      steps: [
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          userInput: { items: [{ text: "分析堆快照里最大的 retainer" }] },
          timestamp: now - 60_000,
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          plannerResponse: {
            thinking: "检查缓存未设上限的 Map",
            response: "缓存对象缓存了原始 Buffer 导致堆膨胀。",
          },
          timestamp: now - 18_000,
        },
      ],
    });
    await writeFile(
      join(cascadeDir, "opaque-binary.pb"),
      Buffer.from([0x0a, 0x00, 0x08, 0xff, 0x00, 0x12]),
    );

    const windsurfUserDir = resolveWindsurfUserDirs(tmpHome)[0];
    const windsurfWsDir = join(windsurfUserDir, "workspaceStorage", "ws-windsurf-1");
    await writeJson(join(windsurfWsDir, "workspace.json"), {
      folder: "file:///work/windsurf-sqlite-app",
    });
    createSqliteDb(join(windsurfWsDir, "state.vscdb"), (db) => {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO ItemTable(key, value) VALUES(?, ?)").run(
        "windsurf::cascadeHistory",
        JSON.stringify({
          cascades: [
            {
              cascadeId: "ws::sql::1",
              title: "SQLite Cascade 对话",
              updatedAt: now - 22_000,
              messages: [
                { role: "user", content: "生成 OpenAPI schema" },
                { role: "assistant", content: "已生成 openapi.yaml 并通过校验。" },
              ],
            },
          ],
        }),
      );
    });

    // 5) Kiro CLI: data.sqlite3 (conversations_v2)
    const kiroDir = resolveKiroDataDirs(tmpHome)[0];
    await mkdir(kiroDir, { recursive: true });
    createSqliteDb(join(kiroDir, "data.sqlite3"), (db) => {
      db.exec(`
        CREATE TABLE conversations_v2 (
          key TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          value TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      db.query(
        "INSERT INTO conversations_v2(key, conversation_id, value, created_at, updated_at) VALUES(?,?,?,?,?)",
      ).run(
        "/work/kiro-infra",
        "kiro-conv-9",
        JSON.stringify({
          conversation_id: "kiro-conv-9",
          history: [
            {
              user: { content: { Prompt: { prompt: "检查 Terraform IAM 策略最小权限" } } },
              assistant: {
                ToolUse: {
                  content: "正在读取 iam.tf",
                  tool_uses: [
                    { id: "ktu-1", name: "read_file", args: { path: "infra/iam.tf" } },
                  ],
                },
              },
              request_metadata: {
                model_id: "claude-sonnet-4",
                request_start_timestamp_ms: now - 35_000,
                stream_end_timestamp_ms: now - 30_000,
              },
            },
            {
              user: {
                content: {
                  ToolUseResults: {
                    tool_use_results: [
                      {
                        tool_use_id: "ktu-1",
                        status: "Success",
                        content: [{ Text: 'resource "aws_iam_policy" "app" {}' }],
                      },
                    ],
                  },
                },
              },
              assistant: {
                Response: { content: "建议把 s3:* 收敛为 s3:GetObject 与 s3:PutObject。" },
              },
              request_metadata: {
                model_id: "claude-sonnet-4",
                request_start_timestamp_ms: now - 28_000,
                stream_end_timestamp_ms: now - 25_000,
              },
            },
          ],
        }),
        now - 35_000,
        now - 25_000,
      );
    });

    // 6) Trae CN Desktop state.vscdb (real inline + empty shell skipped) + legacy ~/.trae/sessions/*.jsonl
    const traeCnUserDir = resolveTraeUserDirs(tmpHome)[1];
    const traeWsDir = join(traeCnUserDir, "workspaceStorage", "ws-trae-cn-1");
    await writeJson(join(traeWsDir, "workspace.json"), {
      folder: "file:///work/trae-cn-storefront",
    });
    createSqliteDb(join(traeWsDir, "state.vscdb"), (db) => {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO ItemTable(key, value) VALUES(?, ?)").run(
        "chat.ChatSessionStore.index",
        JSON.stringify({
          version: 1,
          entries: {
            "trae-real-1": {
              sessionId: "trae-real-1",
              title: "Trae CN 接入埋点 SDK",
              lastMessageDate: now - 16_000,
              isEmpty: false,
              requests: [
                {
                  timestamp: now - 19_000,
                  message: { text: "帮我初始化前端性能埋点" },
                  response: [{ value: "已在 entry.tsx 注册 Web Vitals 上报钩子。" }],
                },
              ],
            },
            "trae-empty-shell": {
              sessionId: "trae-empty-shell",
              title: "空壳会话不应出现",
              lastMessageDate: now - 10_000,
              isEmpty: false,
            },
          },
        }),
      );
    });

    const traeCliDir = join(tmpHome, ".trae", "sessions");
    await mkdir(traeCliDir, { recursive: true });
    await writeFile(
      join(traeCliDir, "cli-trae-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { id: "trae-cli-legacy", cwd: "/work/trae-cli" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: new Date(now - 70_000).toISOString(),
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Trae CLI 兼容校验" }] },
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: new Date(now - 65_000).toISOString(),
          payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "JSONL 兼容正常" }] },
        }),
      ].join("\n"),
      "utf8",
    );

    // === Step A: Discover ===
    const candidates = await discoverNativeSessions(tmpHome);
    const bySource = new Map<string, typeof candidates>();
    for (const c of candidates) {
      const list = bySource.get(c.source) ?? [];
      list.push(c);
      bySource.set(c.source, list);
    }

    expect(bySource.get("cursor")?.length).toBe(2);
    expect(bySource.get("vscode")?.length).toBe(1); // editing session deduplicated
    expect(bySource.get("cline")?.length).toBe(1);
    expect(bySource.get("roo")?.length).toBe(1);
    expect(bySource.get("windsurf")?.length).toBe(2); // 1 JSON + 1 SQLite; .pb ignored!
    expect(bySource.get("kiro")?.length).toBe(1);
    expect(bySource.get("traex")?.length).toBe(2); // 1 Trae CN SQLite + 1 CLI JSONL; empty shell skipped!
    expect(candidates.some((c) => c.path.includes("opaque-binary.pb"))).toBe(false);
    expect(candidates.some((c) => c.path.includes("trae-empty-shell"))).toBe(false);

    // === Step B: Index & Incremental Cache Verification ===
    const dbDir = await makeTempDir("mesh-index");
    const db = new SessionDatabase(join(dbDir, "sessions.db"));
    try {
      expect(db.status().schemaVersion).toBe(6);
      const firstChanged = await indexSessionCandidates(db, candidates, SESSION_PARSERS);
      expect(firstChanged).toBe(10);

      // Re-indexing unchanged physical & virtual SQLite shards MUST be a no-op (0 changed)
      const secondChanged = await indexSessionCandidates(db, candidates, SESSION_PARSERS);
      expect(secondChanged).toBe(0);

      // Verify parsed metadata & cwd accuracy across every source
      const cursorSess = db.getSession("cursor:comp-101")!;
      expect(cursorSess).toMatchObject({
        source: "cursor",
        title: "排查账单签名异常",
        cwd: "/work/cursor-billing",
        projectName: "cursor-billing",
        model: "claude-3.7-sonnet",
        resumeCapability: "unsupported",
      });
      const cursorMsgs = db.getMessages("cursor:comp-101");
      expect(cursorMsgs.map((m) => m.role)).toEqual(["user", "reasoning", "assistant", "tool", "assistant"]);
      expect(cursorMsgs[3].tool?.toolName).toBe("read_file");

      // Resume guard uses resolvePhysicalSourcePath (doesn't falsely complain file missing for virtual path)
      expect(() => prepareResume(cursorSess)).toThrow(/Cursor 会话支持实时只读监控与检索/);
      expect(() => resumeArgs({ ...cursorSess, resumeHint: undefined })).toThrow(/Cursor sessions/);

      const vscodeSess = db.getSession("vscode:vs-chat-1")!;
      expect(vscodeSess).toMatchObject({
        source: "vscode",
        title: "重构 React 表格虚拟滚动",
        cwd: "/work/vscode-dashboard",
        model: "copilot/gpt-4.1",
      });
      const vscodeMsgs = db.getMessages("vscode:vs-chat-1");
      expect(vscodeMsgs.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(vscodeMsgs[1].text).toContain("@tanstack/react-virtual");
      // Array-form resultDetails.output parsed cleanly
      expect(vscodeMsgs[2].tool?.outputPreview).toContain("line 1");
      expect(vscodeMsgs[2].tool?.outputPreview).toContain("line 2");

      const clineSess = db.getSession("cline:1770000001000")!;
      expect(clineSess).toMatchObject({
        source: "cline",
        cwd: "/work/cline-redis",
        projectName: "cline-redis",
        model: "anthropic/claude-sonnet-4",
      });
      const clineMsgs = db.getMessages("cline:1770000001000");
      expect(clineMsgs.find((m) => m.role === "user")?.text).toBe("修复 Redis 连接池泄漏");
      const pairedReadTool = clineMsgs.find((m) => m.tool?.callId === "tu-read-1");
      expect(pairedReadTool?.tool?.status).toBe("done");
      expect(pairedReadTool?.tool?.outputPreview).toContain("createPool");

      const rooSess = db.getSession("roo:1770000002000")!;
      expect(rooSess).toMatchObject({
        source: "roo",
        cwd: "/work/roo-gateway",
        model: "gemini-2.5-pro",
      });

      const wsJsonSess = db.getSession("windsurf:ws-cascade-json")!;
      expect(wsJsonSess).toMatchObject({
        source: "windsurf",
        cwd: "/work/windsurf-engine",
        model: "claude-3.5-sonnet",
      });
      const wsSqlSess = db.getSession("windsurf:ws::sql::1")!;
      expect(wsSqlSess).toMatchObject({
        source: "windsurf",
        cwd: "/work/windsurf-sqlite-app",
      });

      const kiroSess = db.getSession("kiro:kiro-conv-9")!;
      expect(kiroSess).toMatchObject({
        source: "kiro",
        cwd: "/work/kiro-infra",
        projectName: "kiro-infra",
        model: "claude-sonnet-4",
      });
      const kiroMsgs = db.getMessages("kiro:kiro-conv-9");
      expect(kiroMsgs.find((m) => m.role === "tool")?.tool?.outputPreview).toContain("aws_iam_policy");

      const traeDesktopSess = db.getSession("traex:trae-real-1")!;
      expect(traeDesktopSess).toMatchObject({
        source: "traex",
        title: "Trae CN 接入埋点 SDK",
        cwd: "/work/trae-cn-storefront",
      });
      const traeLegacySess = db.getSession("traex:trae-cli-legacy")!;
      expect(traeLegacySess).toMatchObject({
        source: "traex",
        cwd: "/work/trae-cli",
      });

      // FTS5 / LIKE search works seamlessly over virtual-sharded SQLite sessions
      const searchHits = db.searchCandidates(["terraform"], false, 20);
      expect(searchHits.some((h) => h.session.key === "kiro:kiro-conv-9")).toBe(true);
      const zhHits = db.searchCandidates(["签名"], false, 20);
      expect(zhHits.some((h) => h.session.key === "cursor:comp-101")).toBe(true);

      // === Step C: tailIncrementalSessionMessages & readSessionRuntimeHintFast on virtual + file paths ===
      const cursorTail = await tailIncrementalSessionMessages(
        "cursor",
        cursorSess.sourcePath,
        SESSION_PARSERS.cursor,
        2,
      );
      expect(cursorTail.allTailMessages.length).toBe(5);
      expect(cursorTail.messages.length).toBe(3);
      expect(cursorTail.nextOrdinal).toBe(5);

      const kiroTail = await tailIncrementalSessionMessages(
        "kiro",
        kiroSess.sourcePath,
        SESSION_PARSERS.kiro,
        0,
      );
      expect(kiroTail.messages.length).toBeGreaterThanOrEqual(4);

      const clineFastHint = await readSessionRuntimeHintFast(
        "cline",
        clineSess.sourcePath,
        SESSION_PARSERS.cline,
      );
      expect(clineFastHint?.runtimeHint?.pendingInteraction).toMatchObject({
        kind: "run_command",
        command: "bun test tests/pool.test.ts",
        canRespondRemotely: false,
      });

      const cursorRunningFastHint = await readSessionRuntimeHintFast(
        "cursor",
        db.getSession("cursor:comp-102")!.sourcePath,
        SESSION_PARSERS.cursor,
      );
      expect(cursorRunningFastHint?.runtimeHint?.inFlightActivity).toContain("bun test");

      // === Step D: buildMeshSessionViews formFactor & runningIdes linkage ===
      // Scenario 1: VS Code is running -> Cline (installed in VS Code) surfaces waiting_approval
      const viewsAllOnline = await buildMeshSessionViews({
        sessions: db.listSessions(),
        liveMap: new Map(),
        agyLiveStates: new Map(),
        hasAgyDaemon: false,
        runningIdes: new Set(["vscode", "cursor", "traex"]),
        limit: 50,
      });
      const onlineById = new Map(viewsAllOnline.map((v) => [v.sessionId, v]));

      expect(onlineById.get("cursor:comp-101")?.formFactor).toBe("ide");
      expect(onlineById.get("vscode:vs-chat-1")?.formFactor).toBe("ide");
      expect(onlineById.get("cline:1770000001000")?.formFactor).toBe("ide");
      expect(onlineById.get("roo:1770000002000")?.formFactor).toBe("ide");
      expect(onlineById.get("windsurf:ws-cascade-json")?.formFactor).toBe("ide");
      expect(onlineById.get("kiro:kiro-conv-9")?.formFactor).toBe("cli");

      // Trae Desktop vs Trae CLI distinction
      expect(onlineById.get("traex:trae-real-1")?.formFactor).toBe("ide");
      expect(onlineById.get("traex:trae-real-1")?.capabilities).not.toContain("headless_resume");
      expect(onlineById.get("traex:trae-cli-legacy")?.formFactor).toBe("cli");
      expect(onlineById.get("traex:trae-cli-legacy")?.capabilities).toContain("headless_resume");

      expect(onlineById.get("cursor:comp-101")?.status).toBe("idle_online");
      expect(onlineById.get("cursor:comp-102")?.status).toBe("running");
      expect(onlineById.get("cline:1770000001000")?.status).toBe("waiting_approval");
      expect(onlineById.get("cline:1770000001000")?.pendingInteraction?.kind).toBe("run_command");
      expect(onlineById.get("roo:1770000002000")?.status).toBe("idle_online");
      expect(onlineById.get("windsurf:ws-cascade-json")?.status).toBe("offline_resumable");
      expect(onlineById.get("traex:trae-real-1")?.status).toBe("idle_online");

      // Scenario 2: VS Code is OFFLINE while Cursor is ONLINE -> Cline (installed in VS Code) MUST degrade to offline_resumable
      const viewsVscodeOffline = await buildMeshSessionViews({
        sessions: db.listSessions(),
        liveMap: new Map(),
        agyLiveStates: new Map(),
        hasAgyDaemon: false,
        runningIdes: new Set(["cursor"]),
        limit: 50,
      });
      const offlineById = new Map(viewsVscodeOffline.map((v) => [v.sessionId, v]));
      expect(offlineById.get("cline:1770000001000")?.status).toBe("offline_resumable");
      expect(offlineById.get("cline:1770000001000")?.pendingInteraction).toBeUndefined();
      // Roo Code (installed in Cursor) stays idle_online because its exact host Cursor is running
      expect(offlineById.get("roo:1770000002000")?.status).toBe("idle_online");
    } finally {
      db.close();
    }
  });

  it("falls back to legacy Cursor workspaceStorage ItemTable when globalStorage cursorDiskKV is absent", async () => {
    const tmpHome = await makeTempDir("cursor-legacy");
    const cursorUserDir = resolveCursorUserDirs(tmpHome)[0];
    const wsDir = join(cursorUserDir, "workspaceStorage", "legacy-ws");
    await writeJson(join(wsDir, "workspace.json"), {
      folder: "file:///work/legacy-cursor-app",
    });
    createSqliteDb(join(wsDir, "state.vscdb"), (db) => {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO ItemTable(key, value) VALUES(?, ?)").run(
        "workbench.panel.aichat.view.aichat.chatdata",
        JSON.stringify({
          tabs: [
            {
              tabId: "legacy-tab-1",
              chatTitle: "旧版 Cursor Chat",
              lastSendTime: Date.now() - 5_000,
              bubbles: [
                { type: "user", text: "帮我解释 Go channel 死锁" },
                { type: "ai", text: "无缓冲 channel 在同一 goroutine 内读写会直接阻塞。" },
              ],
            },
          ],
        }),
      );
    });

    const found = await discoverCursorSessions(tmpHome);
    expect(found.length).toBe(1);
    expect(found[0].cwd).toBe("/work/legacy-cursor-app");

    const dbDir = await makeTempDir("cursor-legacy-db");
    const db = new SessionDatabase(join(dbDir, "sessions.db"));
    try {
      const changed = await indexSessionCandidates(db, found, SESSION_PARSERS);
      expect(changed).toBe(1);
      const sess = db.getSession("cursor:legacy-tab-1");
      expect(sess?.title).toBe("旧版 Cursor Chat");
      expect(sess?.cwd).toBe("/work/legacy-cursor-app");
    } finally {
      db.close();
    }
  });
});

describe("audit regression tests (P0 / P1 / P2)", () => {
  it("(a) reads cleanly-closed WAL SQLite DB with missing -shm inside read-only directory via immutable=1 fallback", async () => {
    const roDir = await makeTempDir("wal-clean-ro");
    const dbPath = join(roDir, "state.vscdb");
    createSqliteDb(dbPath, (db) => {
      db.exec("PRAGMA journal_mode = WAL;");
      db.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO cursorDiskKV(key, value) VALUES(?, ?)").run(
        "composerData:offline-wal-1",
        JSON.stringify({
          composerId: "offline-wal-1",
          name: "干净退出 WAL 离线恢复",
          conversation: [
            { type: 1, text: "检查离线历史是否可读" },
            { type: 2, text: "已通过 immutable=1 只读模式完整恢复" },
          ],
        }),
      );
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    });

    // Ensure no -wal / -shm sidecars remain after clean shutdown
    await rm(`${dbPath}-wal`, { force: true });
    await rm(`${dbPath}-shm`, { force: true });

    if (process.platform !== "win32") {
      await chmod(roDir, 0o555);
    }
    try {
      const handle = openSqliteReadonly(dbPath);
      expect(handle).not.toBeNull();
      try {
        const row = handle!
          .query("SELECT value FROM cursorDiskKV WHERE key = 'composerData:offline-wal-1'")
          .get() as { value?: unknown } | null;
        expect(String(row?.value ?? "")).toContain("干净退出 WAL 离线恢复");
      } finally {
        closeSqliteQuietly(handle);
      }

      const raw = readSingleCursorSqliteEntry(dbPath, "kv:offline-wal-1", {
        skipWorkspaceLookup: true,
      });
      expect(raw).not.toBeNull();
      expect(raw!).toContain("已通过 immutable=1 只读模式完整恢复");
    } finally {
      if (process.platform !== "win32") {
        await chmod(roDir, 0o755);
      }
    }
  });

  it("(b) detects active WAL-only writes when main DB stat is unchanged and re-indexes ONLY the modified session", async () => {
    const tmpHome = await makeTempDir("wal-live-writer");
    const cursorUserDir = resolveCursorUserDirs(tmpHome)[0];
    const globalDbPath = join(cursorUserDir, "globalStorage", "state.vscdb");
    await mkdir(dirname(globalDbPath), { recursive: true });

    const now = Date.now();
    const writer = new Database(globalDbPath, { create: true });
    try {
      writer.exec("PRAGMA journal_mode = WAL;");
      writer.exec("PRAGMA wal_autocheckpoint = 0;");
      writer.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      const ins = writer.query("INSERT INTO cursorDiskKV(key, value) VALUES(?, ?)");
      ins.run(
        "composerData:sess-a",
        JSON.stringify({
          composerId: "sess-a",
          name: "Session A",
          lastUpdatedAt: now - 20_000,
          conversation: [
            { type: 1, text: "A 初始消息" },
            { type: 2, text: "A 初始回复" },
          ],
        }),
      );
      ins.run(
        "composerData:sess-b",
        JSON.stringify({
          composerId: "sess-b",
          name: "Session B",
          lastUpdatedAt: now - 15_000,
          conversation: [
            { type: 1, text: "B 保持不变" },
            { type: 2, text: "B 不变回复" },
          ],
        }),
      );
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");

      const mainStatBefore = await stat(globalDbPath);
      const walStatBefore = await statSqliteWithWal(globalDbPath);

      const indexDir = await makeTempDir("wal-index-db");
      const indexDb = new SessionDatabase(join(indexDir, "sessions.db"));
      try {
        const firstCandidates = await discoverCursorSessions(tmpHome);
        expect(firstCandidates.length).toBe(2);
        expect(await indexSessionCandidates(indexDb, firstCandidates, SESSION_PARSERS)).toBe(2);

        // Mutate ONLY sess-a with autocheckpoint=0 so ONLY -wal grows while main DB size stays unchanged
        ins.run(
          "composerData:sess-a",
          JSON.stringify({
            composerId: "sess-a",
            name: "Session A",
            lastUpdatedAt: now - 1_000,
            conversation: [
              { type: 1, text: "A 初始消息" },
              { type: 2, text: "A 初始回复" },
              { type: 1, text: "WAL 增量新追问" },
              { type: 2, text: "WAL 增量新回答" },
            ],
          }),
        );

        const mainStatAfter = await stat(globalDbPath);
        const walStatAfter = await statSqliteWithWal(globalDbPath);
        expect(mainStatAfter.size).toBe(mainStatBefore.size);
        expect(walStatAfter.size).toBeGreaterThan(walStatBefore.size);

        // Discovery sees the WAL mutation and ONLY 1 of 2 sessions re-indexes!
        const secondCandidates = await discoverCursorSessions(tmpHome);
        const reindexedCount = await indexSessionCandidates(indexDb, secondCandidates, SESSION_PARSERS);
        expect(reindexedCount).toBe(1);

        const updatedMsgs = indexDb.getMessages("cursor:sess-a");
        expect(updatedMsgs.some((m) => m.text.includes("WAL 增量新回答"))).toBe(true);

        // tailIncrementalSessionMessages also reads WAL-updated records and tracks WAL byteSize
        const sessA = indexDb.getSession("cursor:sess-a")!;
        const tailed = await tailIncrementalSessionMessages(
          "cursor",
          sessA.sourcePath,
          SESSION_PARSERS.cursor,
          0,
        );
        expect(tailed.byteSize).toBe(walStatAfter.size);
        expect(tailed.messages.some((m) => m.text.includes("WAL 增量新回答"))).toBe(true);
      } finally {
        indexDb.close();
      }
    } finally {
      writer.close();
    }
  });

  it("(c) reads >2.5MB whole .json sessions and Cline tasks with combined >2.5MB intact without splicing", async () => {
    const tmpHome = await makeTempDir("large-json-home");
    const vscodeUserDir = resolveVscodeUserDirs(tmpHome)[0];
    const wsDir = join(vscodeUserDir, "workspaceStorage", "ws-big-json");
    await writeJson(join(wsDir, "workspace.json"), { folder: "file:///work/big-json" });

    // >2.6MB valid VS Code chatSessions/*.json
    const largeChunk = "A".repeat(300_000);
    const bigVscodePath = join(wsDir, "chatSessions", "big-vs.json");
    await writeJson(bigVscodePath, {
      sessionId: "big-vs",
      customTitle: "超大 JSON 会话",
      creationDate: Date.now() - 10_000,
      lastMessageDate: Date.now() - 1_000,
      requests: Array.from({ length: 10 }, (_, idx) => ({
        timestamp: Date.now() - 10_000 + idx * 100,
        message: { text: `Question ${idx}: ${largeChunk}` },
        response: [{ value: `Answer ${idx}: tail-marker-${idx}` }],
      })),
    });
    const bigInfo = await stat(bigVscodePath);
    expect(bigInfo.size).toBeGreaterThan(2_500_000);

    // Must read entire JSON without head+tail splicing
    const fullText = await readBoundedSessionText(bigVscodePath, bigInfo.size);
    const parsedBig = parseVscodeSessionText(fullText, bigVscodePath, "/work/big-json");
    expect(parsedBig).not.toBeNull();
    expect(parsedBig?.session.userMessageCount).toBe(10);
    expect(parsedBig?.messages.at(-1)?.text).toContain("tail-marker-9");

    // Cline task where api_conversation_history.json (~1.6MB) + ui_messages.json (~1.6MB) > 3.2MB combined
    const clineDir = join(
      vscodeUserDir,
      "globalStorage",
      "saoudrizwan.claude-dev",
      "tasks",
      "1770000099000",
    );
    const pad = "B".repeat(1_600_000);
    const apiPath = join(clineDir, "api_conversation_history.json");
    const uiPath = join(clineDir, "ui_messages.json");
    await writeJson(apiPath, [
      { role: "user", content: `<task>检查大文件</task>\n${pad}` },
      { role: "assistant", content: "处理完成 cline-large-ok" },
    ]);
    await writeJson(uiPath, [
      { ts: Date.now() - 5_000, type: "say", say: "task", text: pad },
      { ts: Date.now() - 2_000, type: "say", say: "completion_result", text: "done" },
    ]);

    const discovered = await discoverClineAndRooSessions(tmpHome);
    expect(discovered.length).toBe(1);
    const apiStat = await stat(apiPath);
    // Candidate size MUST be primary file's real size, NOT combined with ui_messages.json
    expect(discovered[0].size).toBe(apiStat.size);

    const idxDir = await makeTempDir("big-json-idx");
    const db = new SessionDatabase(join(idxDir, "sessions.db"));
    try {
      const changed = await indexSessionCandidates(db, discovered, SESSION_PARSERS);
      expect(changed).toBe(1);
      expect(db.getSession("cline:1770000099000")?.preview).toContain("cline-large-ok");
    } finally {
      db.close();
    }
  });

  it("(d) ignores stale (>30m), partial, and terminal error Cline asks; enforces exact host offline gating", async () => {
    const tmpHome = await makeTempDir("cline-ask-guards");
    const now = Date.now();
    const vscodeUserDir = resolveVscodeUserDirs(tmpHome)[0];

    // 1) Stale ask (>45m ago)
    const staleDir = join(vscodeUserDir, "globalStorage", "saoudrizwan.claude-dev", "tasks", "task-stale");
    await writeJson(join(staleDir, "api_conversation_history.json"), [
      { role: "user", content: "old task" },
      { role: "assistant", content: "running old cmd" },
    ]);
    await writeJson(join(staleDir, "ui_messages.json"), [
      { ts: now - 45 * 60_000, type: "ask", ask: "command", text: "rm -rf /tmp/old" },
    ]);
    const staleParsed = parseClineSessionText(
      JSON.stringify([
        { role: "user", content: "old task" },
        { role: "assistant", content: "running old cmd" },
      ]),
      join(staleDir, "api_conversation_history.json"),
      undefined,
      { nowMs: now },
    );
    expect(staleParsed?.runtimeHint?.pendingInteraction).toBeUndefined();

    // 2) api_req_failed / mistake_limit_reached / partial ask must NOT trigger waiting_approval
    for (const askItem of [
      { ts: now - 2_000, type: "ask", ask: "api_req_failed", text: "429 rate limit" },
      { ts: now - 2_000, type: "ask", ask: "mistake_limit_reached", text: "too many errors" },
      { ts: now - 2_000, type: "ask", ask: "command", text: "partial stream...", partial: true },
      { type: "ask", ask: "command", text: "undated ask without ts or mtimeMs" },
    ]) {
      const dir = await makeTempDir("cline-nonblocking");
      await writeJson(join(dir, "ui_messages.json"), [askItem]);
      const p = parseClineSessionText(
        JSON.stringify([{ role: "user", content: "hi" }, { role: "assistant", content: "yo" }]),
        join(dir, "api_conversation_history.json"),
        undefined,
        { nowMs: now },
      );
      expect(p?.runtimeHint?.pendingInteraction).toBeUndefined();
    }

    // 3) Exact host path inference + cross-host taskId deduplication (keeps newest mtimeMs)
    const cursorUserDir = resolveCursorUserDirs(tmpHome)[0];
    const vscodeDupPath = join(vscodeUserDir, "globalStorage", "saoudrizwan.claude-dev", "tasks", "dup-1", "api_conversation_history.json");
    const cursorDupPath = join(cursorUserDir, "globalStorage", "saoudrizwan.claude-dev", "tasks", "dup-1", "api_conversation_history.json");
    expect(inferClineHostIdeFromPath(vscodeDupPath)).toBe("vscode");
    expect(inferClineHostIdeFromPath(cursorDupPath)).toBe("cursor");

    await writeJson(vscodeDupPath, [{ role: "user", content: "older" }]);
    await Bun.sleep(15);
    await writeJson(cursorDupPath, [{ role: "user", content: "newer" }]);
    const deduped = await discoverClineAndRooSessions(tmpHome);
    const dupMatches = deduped.filter((c) => c.path.includes("dup-1"));
    expect(dupMatches.length).toBe(1);
    expect(dupMatches[0].path).toBe(cursorDupPath);
  });

  it("(e) avoids false positives in parseRunningDesktopIdesFromProcessList and detectClientFromCommandLine", () => {
    // True positives (macOS & Linux)
    const unixTruePositives = [
      "/Applications/Cursor.app/Contents/MacOS/Cursor --enable-crashpad",
      "/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron --type=renderer",
      "/Applications/Windsurf.app/Contents/MacOS/Windsurf",
      "/Applications/Trae CN.app/Contents/MacOS/Trae CN",
    ].join("\n");
    const detected = parseRunningDesktopIdesFromProcessList(unixTruePositives, "darwin");
    expect(detected.has("cursor")).toBe(true);
    expect(detected.has("vscode")).toBe(true);
    expect(detected.has("windsurf")).toBe(true);
    expect(detected.has("traex")).toBe(true);

    // Negative examples that MUST NOT falsely match any IDE
    const unixNegatives = [
      "/Applications/Antigravity.app/Contents/MacOS/Electron --user-data-dir=/tmp/vscode-compat",
      "/Applications/Orca.app/Contents/MacOS/Orca --workspace=/work/cursor",
      "/bin/zsh -c open /Applications/Cursor.app/Contents/MacOS/Cursor",
      "bash -lc echo /Applications/Windsurf.app/Contents/MacOS/Windsurf",
      "/usr/local/bin/node /Applications/Visual Studio Code.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js",
      "node /Users/dev/project/node_modules/.bin/eslint --cache",
      "/Users/dev/myproject/code --serve",
      "/Users/dev/myproject/windsurf-demo --port 3000",
      "lsof /Applications/Cursor.app/Contents/MacOS/Cursor",
      "/usr/bin/codesign -dv /Applications/Cursor.app/Contents/MacOS/Cursor",
      "claude -p inspect /Applications/Cursor.app/Contents/MacOS/Cursor",
      "/System/Library/Frameworks/CoreServices.framework/Frameworks/Metadata.framework/Versions/A/Support/mdworker_shared /Applications/Visual Studio Code.app/Contents/MacOS/Electron",
      "grep -i cursor",
      "rg windsurf src/",
      "tako mesh list --client vscode",
    ].join("\n");
    const negDetected = parseRunningDesktopIdesFromProcessList(unixNegatives, "darwin");
    expect(negDetected.size).toBe(0);

    // Linux official install paths still match cleanly
    const linuxTrue = [
      "/usr/share/code/code --no-sandbox",
      "/opt/cursor/cursor",
    ].join("\n");
    const linuxDetected = parseRunningDesktopIdesFromProcessList(linuxTrue, "linux");
    expect(linuxDetected.has("vscode")).toBe(true);
    expect(linuxDetected.has("cursor")).toBe(true);

    // detectClientFromCommandLine does not falsely tag arbitrary shell command mentioning cursor/vscode
    expect(detectClientFromCommandLine("node /work/app/script.js --editor cursor")).toBeUndefined();
    expect(
      detectClientFromCommandLine("/Applications/Cursor.app/Contents/MacOS/Cursor"),
    ).toBe("cursor");

    // Windows tasklist CSV parsing
    const winTasklist = [
      '"Cursor.exe","1024","Console","1","120,000 K"',
      '"Code.exe","2048","Console","1","150,000 K"',
      '"Trae CN.exe","3096","Console","1","140,000 K"',
    ].join("\n");
    const winDetected = parseRunningDesktopIdesFromProcessList(winTasklist, "win32");
    expect(winDetected.has("cursor")).toBe(true);
    expect(winDetected.has("vscode")).toBe(true);
    expect(winDetected.has("traex")).toBe(true);
    expect(winDetected.has("windsurf")).toBe(false);

    // Live probe smoke check (never throws)
    expect(detectRunningDesktopIdes()).toBeInstanceOf(Set);
  });

  it("(f) distinguishes Trae Desktop vs Trae CLI formFactor/capabilities and honors live.meta.title", () => {
    const cliPath = "/Users/dev/.trae/sessions/abc.jsonl";
    const desktopVirtualPath = encodeVirtualSourcePath(
      "/Users/dev/Library/Application Support/Trae CN/User/workspaceStorage/ws1/state.vscdb",
      encodeTraeSqliteEntryId("chat.ChatSessionStore.index", "sess-1"),
    );
    const desktopJsonPath =
      "/Users/dev/Library/Application Support/Trae/User/workspaceStorage/ws1/chatSessions/sess-2.json";

    expect(isTraeCliSessionPath(cliPath)).toBe(true);
    expect(isTraeCliSessionPath(desktopVirtualPath)).toBe(false);
    expect(isTraeCliSessionPath(desktopJsonPath)).toBe(false);

    const now = Date.now();
    const cliResolved = resolveSessionRuntimeState({
      session: {
        key: "traex:cli-1",
        nativeId: "cli-1",
        source: "traex",
        updatedAt: now - 5_000,
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "hi",
        sourcePath: cliPath,
        resumeCapability: "unsupported",
      },
      hasAgyDaemon: false,
      runningIdes: new Set(["traex"]),
    });
    expect(cliResolved.formFactor).toBe("cli");
    expect(cliResolved.capabilities).toContain("headless_resume");
    expect(cliResolved.status).toBe("offline_resumable");

    const desktopResolved = resolveSessionRuntimeState({
      session: {
        key: "traex:desk-1",
        nativeId: "desk-1",
        source: "traex",
        updatedAt: now - 5_000,
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "hi",
        sourcePath: desktopVirtualPath,
        resumeCapability: "unsupported",
      },
      hasAgyDaemon: false,
      runningIdes: new Set(["traex"]),
    });
    expect(desktopResolved.formFactor).toBe("ide");
    expect(desktopResolved.capabilities).not.toContain("headless_resume");
    expect(desktopResolved.status).toBe("idle_online");

    // buildHeadlessResumeCommand rejects Trae Desktop sessions while allowing Trae CLI sessions
    expect(
      buildHeadlessResumeCommand(
        {
          key: "traex:desk-1",
          nativeId: "desk-1",
          source: "traex",
          updatedAt: now - 5_000,
          userMessageCount: 1,
          assistantMessageCount: 1,
          preview: "hi",
          sourcePath: desktopVirtualPath,
          resumeCapability: "unsupported",
        },
        "continue",
      ),
    ).toBeNull();
    expect(
      buildHeadlessResumeCommand(
        {
          key: "traex:desk-2",
          nativeId: "desk-2",
          source: "traex",
          updatedAt: now - 5_000,
          userMessageCount: 1,
          assistantMessageCount: 1,
          preview: "hi",
          sourcePath: desktopJsonPath,
          resumeCapability: "unsupported",
        },
        "continue",
      ),
    ).toBeNull();
    expect(
      buildHeadlessResumeCommand(
        {
          key: "traex:cli-1",
          nativeId: "cli-1",
          source: "traex",
          updatedAt: now - 5_000,
          userMessageCount: 1,
          assistantMessageCount: 1,
          preview: "hi",
          sourcePath: cliPath,
          resumeCapability: "unsupported",
        },
        "continue",
      ),
    ).toMatchObject({ cmd: "traex", args: ["exec", "resume", "cli-1", "continue"] });

    // synthesizeLiveOnlySession prefers live.meta.title
    const live: LiveSessionRecord = {
      sessionKey: "claude:managed-123",
      clientId: "claude",
      formFactor: "cli",
      cwd: "/work/app",
      status: "running",
      heartbeatAt: now,
      meta: {
        title: "修复 OAuth 刷新竞态",
        currentActivity: "正在启动...",
      },
    };
    expect(synthesizeLiveOnlySession(live).title).toBe("修复 OAuth 刷新竞态");
  });

  it("(g) stably sorts headerless Cursor bubbles by timestamp, rejects missing subId (no entries[0] fallback), and isolates Kiro tables", async () => {
    const dir = await makeTempDir("cursor-sort-and-subid");
    const cursorDbPath = join(dir, "cursor-state.vscdb");
    const t0 = Date.now() - 60_000;
    createSqliteDb(cursorDbPath, (db) => {
      db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID");
      const ins = db.query("INSERT INTO cursorDiskKV(key, value) VALUES(?, ?)");
      // Composer without inline conversation or fullConversationHeadersOnly
      ins.run(
        "composerData:no-hdr",
        JSON.stringify({ composerId: "no-hdr", name: "无 headers 排序验证" }),
      );
      // Insert bubbles deliberately out of chronological & lexicographical order
      ins.run(
        "bubbleId:no-hdr:z-third",
        JSON.stringify({ type: 2, text: "第三条", createdAt: t0 + 30_000 }),
      );
      ins.run(
        "bubbleId:no-hdr:m-first",
        JSON.stringify({ type: 1, text: "第一条", createdAt: t0 + 10_000 }),
      );
      ins.run(
        "bubbleId:no-hdr:a-second",
        JSON.stringify({ type: 2, text: "第二条", timingInfo: { clientRpcSendTime: t0 + 20_000 } }),
      );
    });

    const raw = readSingleCursorSqliteEntry(cursorDbPath, "kv:no-hdr", {
      skipWorkspaceLookup: true,
    });
    expect(raw).not.toBeNull();
    const parsed = SESSION_PARSERS.cursor(
      raw!,
      encodeVirtualSourcePath(cursorDbPath, "kv:no-hdr"),
    );
    expect(parsed?.messages.map((m) => m.text)).toEqual(["第一条", "第二条", "第三条"]);

    // Windsurf & Trae: missing subId MUST return null, NEVER fall back to entries[0]
    const wsDbPath = join(dir, "windsurf-state.vscdb");
    createSqliteDb(wsDbPath, (db) => {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO ItemTable(key, value) VALUES(?, ?)").run(
        "windsurf::key",
        JSON.stringify({
          cascades: [
            {
              cascadeId: "existing::1",
              messages: [{ role: "user", content: "only existing" }],
            },
          ],
        }),
      );
    });
    expect(
      readSingleWindsurfSqliteEntry(wsDbPath, encodeWindsurfSqliteEntryId("windsurf::key", "existing::1")),
    ).not.toBeNull();
    expect(
      readSingleWindsurfSqliteEntry(wsDbPath, encodeWindsurfSqliteEntryId("windsurf::key", "deleted::999")),
    ).toBeNull();

    const traeDbPath = join(dir, "trae-state.vscdb");
    createSqliteDb(traeDbPath, (db) => {
      db.exec("CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO ItemTable(key, value) VALUES(?, ?)").run(
        "trae::chat",
        JSON.stringify({
          sessions: [
            {
              sessionId: "tr::1",
              messages: [{ role: "user", content: "hello" }],
            },
          ],
        }),
      );
    });
    expect(
      readSingleTraeSqliteEntry(traeDbPath, encodeTraeSqliteEntryId("trae::chat", "tr::1")),
    ).not.toBeNull();
    expect(
      readSingleTraeSqliteEntry(traeDbPath, encodeTraeSqliteEntryId("trae::chat", "missing::2")),
    ).toBeNull();

    // Kiro: corrupt/incompatible conversations_v2 schema does NOT break legacy conversations table
    const kiroHome = await makeTempDir("kiro-dual-table");
    const kiroDir = resolveKiroDataDirs(kiroHome)[0];
    await mkdir(kiroDir, { recursive: true });
    createSqliteDb(join(kiroDir, "data.sqlite3"), (db) => {
      db.exec("CREATE TABLE conversations_v2 (wrong_col TEXT)");
      db.exec("CREATE TABLE conversations (key TEXT, value TEXT)");
      db.query("INSERT INTO conversations(key, value) VALUES(?, ?)").run(
        "/work/kiro-legacy",
        JSON.stringify({
          conversation_id: "kiro-v1-ok",
          messages: [
            { role: "user", content: "legacy kiro works" },
            { role: "assistant", content: "confirmed" },
          ],
        }),
      );
    });
    const kiroFound = await discoverKiroSessions(kiroHome);
    expect(kiroFound.length).toBe(1);
    expect(kiroFound[0].cwd).toBe("/work/kiro-legacy");
  });

  it("(h) prevents shared state.vscdb mtimeMs from reviving a 3-day-old zombie Cursor session", async () => {
    const dir = await makeTempDir("cursor-zombie-mtime");
    const dbPath = join(dir, "state.vscdb");
    const now = Date.now();
    const threeDaysAgo = now - 3 * 24 * 60 * 60_000;

    createSqliteDb(dbPath, (db) => {
      db.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
      db.query("INSERT INTO cursorDiskKV(key, value) VALUES(?, ?)").run(
        "composerData:zombie-3d",
        JSON.stringify({
          composerId: "zombie-3d",
          name: "三天前的未完成会话",
          createdAt: threeDaysAgo - 60_000,
          lastUpdatedAt: threeDaysAgo,
          conversation: [
            { type: 1, text: "三天前卡住的任务", createdAt: threeDaysAgo - 60_000 },
            {
              type: 2,
              text: "正在执行命令",
              createdAt: threeDaysAgo,
              toolFormerData: {
                toolCallId: "tc-zombie-run",
                name: "run_command",
                rawArgs: JSON.stringify({ command: "bun test" }),
                status: "running",
              },
            },
          ],
        }),
      );
    });

    const virtualPath = encodeVirtualSourcePath(dbPath, "kv:zombie-3d");
    // Shared state.vscdb was just written (`mtimeMs ≈ now`), yet session timestamp is 3 days old
    const fast = await readSessionRuntimeHintFast("cursor", virtualPath, SESSION_PARSERS.cursor);
    expect(fast).not.toBeNull();
    expect(fast!.mtimeMs).toBe(threeDaysAgo);
    expect(fast!.runtimeHint?.inFlightActivity).toBeUndefined();
    expect(fast!.runtimeHint?.pendingInteraction).toBeUndefined();

    const tailed = await tailIncrementalSessionMessages("cursor", virtualPath, SESSION_PARSERS.cursor, 0);
    expect(tailed.mtimeMs).toBe(threeDaysAgo);
    expect(tailed.runtimeHint?.inFlightActivity).toBeUndefined();

    const resolved = resolveSessionRuntimeState({
      session: {
        key: "cursor:zombie-3d",
        nativeId: "zombie-3d",
        source: "cursor",
        updatedAt: threeDaysAgo,
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "正在执行命令",
        sourcePath: virtualPath,
        resumeCapability: "unsupported",
      },
      runtimeHint: fast!.runtimeHint,
      fileMtimeMs: fast!.mtimeMs,
      hasAgyDaemon: false,
      runningIdes: new Set(["cursor"]),
    });
    expect(resolved.status).toBe("offline_resumable");
    expect(resolved.currentActivity).toBeUndefined();
  });
});
