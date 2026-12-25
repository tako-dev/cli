import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createAgyConversation,
  fetchAgyLiveStates,
  getAgyConversationState,
} from "../src/mesh/agy-rpc";
import { MeshBus } from "../src/mesh/bus";
import { parseMeshInteractArgs, runMeshCommand, runMeshHook } from "../src/mesh/cmd";
import { redactSecretsForUplink, saveMeshConfig } from "../src/mesh/config";
import { MeshHubConnector } from "../src/mesh/hub-connector";
import {
  getInteractionFilePath,
  readPendingInteraction,
  registerPendingInteraction,
  resolvePendingInteraction,
  waitForInteractionDecision,
} from "../src/mesh/interaction-bridge";
import type { AgyLiveDaemon } from "../src/mesh/live-probe";
import { dispatchTakoMeshToolCall, TAKO_MESH_MCP_TOOLS } from "../src/mesh/mcp-server";
import { tryWakeAgyViaLocalRpc } from "../src/mesh/wakers";
import { PARSER_VERSION as AGY_PARSER_VERSION, parseAgySessionText } from "../src/sessions/adapters/agy";
import { PARSER_VERSION as CLAUDE_PARSER_VERSION, parseClaudeSessionText } from "../src/sessions/adapters/claude";
import {
  PARSER_VERSION as WORKBUDDY_PARSER_VERSION,
  parseWorkBuddySessionText,
} from "../src/sessions/adapters/workbuddy";
import { SessionDatabase } from "../src/sessions/database";
import { indexSessionCandidates, readSessionRuntimeHintFast } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";

const tempDirs: string[] = [];
function makeTmpDir(prefix = "tako-mesh-v2-"): string {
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

describe("1. Antigravity (agy) parser v2: tool_calls + GENERIC pairing, ask_question & runtimeHint", () => {
  const convId = "12345678-1111-4222-8333-123456789abc";
  const transcriptPath = `/tmp/.gemini/antigravity-cli/brain/${convId}/.system_generated/logs/transcript.jsonl`;

  it("pairs PLANNER_RESPONSE.tool_calls with GENERIC records, computes durationMs, exitCode, truncated outputPreview, and lastTurnSummary", () => {
    const longOutput = "X".repeat(900);
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-23T10:00:00Z",
        content: "<USER_REQUEST>检查仓库并读取配置</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-12-23T10:00:01Z",
        thinking: "先看 git status 再读文件",
        content: "我先检查一下状态。",
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: '"git status -sb"',
              toolSummary: '"Check git status"',
            },
          },
          {
            name: "read_file",
            args: {
              Path: '"/work/repo/package.json"',
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: '"hq"',
              ToolName: '"kb_read"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: "2026-12-23T10:00:02Z",
        content: `Created At: 2026-12-23T10:00:02Z\nCompleted At: 2026-12-23T10:00:04Z\n${longOutput}`,
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-23T10:00:02Z",
        content: "Created At: 2026-12-23T10:00:02Z\nCompleted At: 2026-12-23T10:00:03Z\n{\"name\":\"tako-cli\"}",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        exit_code: 2,
        created_at: "2026-12-23T10:00:05Z",
        content: "Created At: 2026-12-23T10:00:05Z\nCompleted At: 2026-12-23T10:00:06Z\nPermission denied",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        created_at: "2026-12-23T10:00:10Z",
        content: "检查完成。",
      }),
    ].join("\n");

    const parsed = parseAgySessionText(lines, transcriptPath);
    expect(parsed).not.toBeNull();
    expect(parsed!.parserVersion).toBe(2);

    const toolMsgs = parsed!.messages.filter((m) => m.role === "tool");
    expect(toolMsgs).toHaveLength(3);

    expect(toolMsgs[0].tool).toMatchObject({
      toolName: "run_command",
      summary: "git status -sb",
      status: "done",
      exitCode: 0,
      durationMs: 2000,
    });
    expect(toolMsgs[0].tool!.outputPreview!.length).toBeLessThanOrEqual(600);
    expect(toolMsgs[0].tool!.outputPreview!).not.toContain("Created At:");

    expect(toolMsgs[1].tool).toMatchObject({
      toolName: "read_file",
      summary: "/work/repo/package.json",
      status: "done",
      durationMs: 1000,
    });

    expect(toolMsgs[2].tool).toMatchObject({
      toolName: "call_mcp_tool",
      summary: "hq.kb_read",
      status: "error",
      exitCode: 2,
      durationMs: 1000,
      outputPreview: "Permission denied",
    });

    expect(parsed!.runtimeHint?.inFlightActivity).toBeUndefined();
    expect(parsed!.runtimeHint?.pendingInteraction).toBeUndefined();
    expect(parsed!.runtimeHint?.lastTurnSummary).toEqual({
      completedAt: Date.parse("2026-12-23T10:00:10Z"),
      durationMs: 10_000,
      toolCount: 3,
      stopReason: "completed",
      model: "gemini-4-neon-xhigh",
    });
  });

  it("detects running tail GENERIC as inFlightActivity and unclosed ask_question as pendingInteraction", () => {
    const runningLines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-23T11:00:00Z",
        content: "<USER_REQUEST>跑全量测试</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T11:00:01Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"bun test"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-23T11:00:02Z",
        content: "Created At: 2026-12-23T11:00:02Z\nrunning tests...",
      }),
    ].join("\n");

    const runningParsed = parseAgySessionText(runningLines, transcriptPath);
    expect(runningParsed?.runtimeHint?.inFlightActivity).toBe("正在执行 run_command: bun test");
    expect(runningParsed?.runtimeHint?.lastTurnSummary?.stopReason).toBe("running");

    const askLines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-23T12:00:00Z",
        content: "<USER_REQUEST>帮我规划方案</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-23T12:00:05Z",
        content: "需要确认一个选型。",
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: JSON.stringify([
                {
                  question: "部署到哪台节点？",
                  options: ["节点 A", "节点 B"],
                  is_multi_select: false,
                },
              ]),
            },
          },
        ],
      }),
    ].join("\n");

    const askParsed = parseAgySessionText(askLines, transcriptPath);
    expect(askParsed?.runtimeHint?.pendingInteraction).toEqual({
      id: "agy-q-7",
      kind: "ask_question",
      toolName: "ask_question",
      summary: "部署到哪台节点？",
      questions: [
        {
          question: "部署到哪台节点？",
          options: ["节点 A", "节点 B"],
          multiSelect: false,
        },
      ],
      canRespondRemotely: true,
      createdAt: Date.parse("2026-12-23T12:00:05Z"),
    });
    expect(askParsed?.runtimeHint?.lastTurnSummary?.stopReason).toBe("waiting_approval");

    // Once answered via GENERIC DONE or new USER_INPUT, pendingInteraction must clear
    const answeredLines = [
      askLines,
      JSON.stringify({
        step_index: 8,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-23T12:00:30Z",
        content: "Created At: 2026-12-23T12:00:05Z\nCompleted At: 2026-12-23T12:00:30Z\nA1: 节点 A",
      }),
    ].join("\n");
    const answeredParsed = parseAgySessionText(answeredLines, transcriptPath);
    expect(answeredParsed?.runtimeHint?.pendingInteraction).toBeUndefined();
  });
});

describe("2. Antigravity product.v1.ConversationService RPC client & MeshBus live fusion", () => {
  it("calls ListConversations, GetConversation, and CreateConversation with official Connect headers and never leaks csrfToken", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
    const daemons: AgyLiveDaemon[] = [
      { pid: process.pid, httpPort: 51111, csrfToken: "SUPER_SECRET_CSRF_A", sourceDir: "test" },
      { pid: process.pid, httpPort: 52222, csrfToken: "SUPER_SECRET_CSRF_B", sourceDir: "test" },
    ];

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ url, headers, body });

      if (url.includes(":51111") && url.endsWith("/product.v1.ConversationService/ListConversations")) {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: "conv-1",
                annotations: { title: "Title from daemon A" },
                state: {
                  runState: "RUN_STATE_IDLE",
                  summary: "Idle summary",
                  updateTime: "2026-12-23T17:00:00Z",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes(":52222") && url.endsWith("/product.v1.ConversationService/ListConversations")) {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: "conv-1",
                state: {
                  runState: "RUN_STATE_RUNNING",
                  summary: "Running summary",
                  updateTime: "2026-12-23T17:01:00Z",
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/product.v1.ConversationService/GetConversation")) {
        if (url.includes(":52222")) {
          return new Response(
            JSON.stringify({
              id: "conv-1",
              annotations: { title: "Active Run" },
              state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-23T17:02:00Z" },
            }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      }
      if (url.endsWith("/product.v1.ConversationService/CreateConversation")) {
        return new Response(
          JSON.stringify({
            conversation: {
              id: "conv-new",
              annotations: { title: body.title },
              state: { runState: "RUN_STATE_RUNNING" },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("err", { status: 500 });
    }) as typeof fetch;

    const states = await fetchAgyLiveStates({ daemons, fetchFn: mockFetch, timeoutMs: 1500 });
    expect(states.get("conv-1")).toEqual({
      runState: "RUN_STATE_RUNNING",
      title: "Title from daemon A",
      summary: "Running summary",
      updateTime: "2026-12-23T17:01:00Z",
    });

    // Verify official headers
    expect(calls[0].headers["Content-Type"]).toBe("application/json");
    expect(calls[0].headers["Connect-Protocol-Version"]).toBe("1");
    expect(calls[0].headers["x-antigravity-csrf-token"]).toBe("SUPER_SECRET_CSRF_A");

    const single = await getAgyConversationState("conv-1", { daemons, fetchFn: mockFetch });
    expect(single?.runState).toBe("RUN_STATE_RUNNING");
    expect(single?.title).toBe("Active Run");
    expect(JSON.stringify(single)).not.toContain("SUPER_SECRET_CSRF");

    const created = await createAgyConversation(
      { title: "New Task", prompt: "Run tests" },
      { daemons, fetchFn: mockFetch },
    );
    expect(created?.id).toBe("conv-new");
    expect(created?.state.runState).toBe("RUN_STATE_RUNNING");

    // Silent degradation on network error / timeout
    const failingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    const degraded = await fetchAgyLiveStates({ daemons, fetchFn: failingFetch, timeoutMs: 200 });
    expect(degraded.size).toBe(0);
  });

  it("fuses AGY live RUN_STATE_RUNNING & ask_question status in MeshBus listSessions and readSession", async () => {
    const dir = makeTmpDir("agy-bus-fusion-");
    const dbFile = join(dir, "sessions.db");
    const convId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const transcriptDir = join(dir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
    mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = join(transcriptDir, "transcript.jsonl");
    const nowIso = new Date().toISOString();
    const content = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: nowIso,
        content: "<USER_REQUEST>开始重构 Mesh</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon",
        created_at: nowIso,
        content: "正在检查代码。",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"bun test"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: nowIso,
        content: `Created At: ${nowIso}\nrunning...`,
      }),
    ].join("\n");
    writeFileSync(transcriptFile, content, "utf8");

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [{ source: "agy", path: transcriptFile, size: Buffer.byteLength(content), mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    const bus = new MeshBus({
      dbPath: dbFile,
      takoHome: dir,
      agyRpc: {
        fetchLiveStates: async () =>
          new Map([
            [
              convId,
              {
                runState: "RUN_STATE_RUNNING",
                title: "重构 Tako Mesh",
                updateTime: nowIso,
              },
            ],
          ]),
        getConversationState: async () => ({
          runState: "RUN_STATE_RUNNING",
          title: "重构 Tako Mesh",
          updateTime: nowIso,
        }),
      },
    });
    (bus as any).lastRefreshAt = Date.now();

    const list = await bus.listSessions({ client: "agy" });
    expect(list).toHaveLength(1);
    expect(list[0].status).toBe("running");
    expect(list[0].currentActivity).toBe("正在执行 run_command: bun test");
    expect(list[0].lastTurnSummary?.toolCount).toBe(1);
    expect(list[0].capabilities).toContain("local_rpc");

    const read = await bus.readSession({ sessionId: `agy:${convId}`, limit: 10 });
    expect(read.ok).toBe(true);
    expect(read.status).toBe("running");
    expect(read.currentActivity).toBe("正在执行 run_command: bun test");
    expect(read.lastTurnSummary?.model).toBe("gemini-4-neon");
    const toolTurn = read.turns.find((t) => t.role === "tool");
    expect(toolTurn?.tool).toMatchObject({
      toolName: "run_command",
      summary: "bun test",
      status: "running",
    });
  });
});

describe("3. Claude Code parser v2: tool_use/tool_result/permissionDecision, gitBranch & runtimeHint", () => {
  it("pairs tool_use with tool_result, extracts permissionDecision/stdout/stderr/gitBranch, and computes end_turn vs in-flight tool_use", () => {
    const completedJsonl = [
      JSON.stringify({
        type: "user",
        sessionId: "claude-s1",
        cwd: "/work/cli",
        gitBranch: "feat/mobile-switch-v1",
        timestamp: "2026-12-23T09:00:00Z",
        message: { role: "user", content: "运行测试看看" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-s1",
        cwd: "/work/cli",
        gitBranch: "feat/mobile-switch-v1",
        timestamp: "2026-12-23T09:00:01Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: "先跑 bun test" },
            { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "bun test" } },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "claude-s1",
        cwd: "/work/cli",
        gitBranch: "feat/mobile-switch-v1",
        timestamp: "2026-12-23T09:00:05Z",
        toolUseResult: { stdout: "12 pass\n0 fail", stderr: "" },
        permissionDecision: { decision: "accept", source: "config", reasonType: "mode" },
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_01", content: "12 pass", is_error: false },
          ],
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-s1",
        cwd: "/work/cli",
        gitBranch: "feat/mobile-switch-v1",
        timestamp: "2026-12-23T09:00:07Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "全部 12 个测试通过。" }],
        },
      }),
    ].join("\n");

    const parsed = parseClaudeSessionText(completedJsonl, "/tmp/claude-s1.jsonl");
    expect(parsed).not.toBeNull();
    expect(parsed!.parserVersion).toBe(3);
    expect(parsed!.session.model).toBe("claude-sonnet-4-6");
    expect(parsed!.runtimeHint?.gitBranch).toBe("feat/mobile-switch-v1");
    expect(parsed!.runtimeHint?.inFlightActivity).toBeUndefined();
    expect(parsed!.runtimeHint?.lastTurnSummary).toEqual({
      completedAt: Date.parse("2026-12-23T09:00:07Z"),
      durationMs: 7000,
      toolCount: 1,
      stopReason: "completed",
      model: "claude-sonnet-4-6",
    });

    const toolMsg = parsed!.messages.find((m) => m.role === "tool");
    expect(toolMsg?.tool).toEqual({
      toolName: "Bash",
      callId: "toolu_01",
      summary: "bun test",
      argsPreview: '{"command":"bun test"}',
      status: "done",
      durationMs: 4000,
      outputPreview: "12 pass\n0 fail",
      permissionDecision: {
        decision: "accept",
        source: "config",
        reasonType: "mode",
      },
    });

    // In-flight tool_use without matching tool_result yet
    const inFlightJsonl = [
      JSON.stringify({
        type: "user",
        sessionId: "claude-s2",
        cwd: "/work/cli",
        gitBranch: "main",
        timestamp: "2026-12-23T09:10:00Z",
        message: { role: "user", content: "修改配置" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "claude-s2",
        cwd: "/work/cli",
        gitBranch: "main",
        timestamp: "2026-12-23T09:10:02Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            { type: "tool_use", id: "toolu_99", name: "Edit", input: { file_path: "/work/cli/src/a.ts" } },
          ],
        },
      }),
    ].join("\n");

    const inFlight = parseClaudeSessionText(inFlightJsonl, "/tmp/claude-s2.jsonl");
    expect(inFlight?.runtimeHint?.inFlightActivity).toBe("正在执行 Edit: /work/cli/src/a.ts");
    expect(inFlight?.runtimeHint?.lastTurnSummary?.stopReason).toBe("running");
  });
});

describe("4. Claude Code lifecycle hooks, interaction-bridge & blocking PermissionRequest remote approval E2E", () => {
  it("tracks SessionStart -> UserPromptSubmit -> PreToolUse -> PostToolUse -> PermissionRequest (blocking approve & reject) -> Stop", async () => {
    const dir = makeTmpDir("claude-hook-e2e-");
    const dbFile = join(dir, "sessions.db");
    const bus = new MeshBus({ dbPath: dbFile, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    const sid = "claude-live-approval-001";
    const key = `claude:${sid}`;

    // 1. SessionStart -> idle_online
    await runMeshHook({
      bus,
      client: "claude-code",
      event: "SessionStart",
      hookPayload: { session_id: sid, cwd: dir },
      pid: process.pid,
      takoHome: dir,
    });
    let listed = await bus.listSessions({ client: "claude" });
    expect(listed.find((s) => s.sessionId === key)?.status).toBe("idle_online");

    // 2. UserPromptSubmit -> running
    await runMeshHook({
      bus,
      client: "claude-code",
      event: "UserPromptSubmit",
      hookPayload: { session_id: sid, cwd: dir, prompt: "清理构建产物并跑测试" },
      pid: process.pid,
      takoHome: dir,
    });
    listed = await bus.listSessions({ client: "claude" });
    expect(listed.find((s) => s.sessionId === key)?.status).toBe("running");
    expect(listed.find((s) => s.sessionId === key)?.currentActivity).toContain("清理构建产物");

    // 3. PreToolUse -> running with tool summary
    await runMeshHook({
      bus,
      client: "claude-code",
      event: "PreToolUse",
      hookPayload: {
        session_id: sid,
        cwd: dir,
        tool_name: "Bash",
        tool_input: { command: "rm -rf dist && bun test" },
      },
      pid: process.pid,
      takoHome: dir,
    });
    listed = await bus.listSessions({ client: "claude" });
    expect(listed.find((s) => s.sessionId === key)?.currentActivity).toBe(
      "正在执行 Bash: rm -rf dist && bun test",
    );

    // 4. PostToolUse -> increments toolCount and clears currentActivity
    await runMeshHook({
      bus,
      client: "claude-code",
      event: "PostToolUse",
      hookPayload: { session_id: sid, cwd: dir, tool_name: "Bash" },
      pid: process.pid,
      takoHome: dir,
    });
    listed = await bus.listSessions({ client: "claude" });
    expect(listed.find((s) => s.sessionId === key)?.status).toBe("running");
    expect(listed.find((s) => s.sessionId === key)?.currentActivity).toBeUndefined();

    // 5. PermissionRequest with waitDecision=true -> blocks until remote tako mesh interact approves!
    const hookPromise = runMeshHook({
      bus,
      client: "claude-code",
      event: "PermissionRequest",
      hookPayload: {
        session_id: sid,
        cwd: dir,
        tool_use_id: "perm-bash-01",
        tool_name: "Bash",
        tool_input: { command: "git reset --hard HEAD" },
      },
      pid: process.pid,
      takoHome: dir,
      waitDecision: true,
      waitTimeoutMs: 5000,
      pollIntervalMs: 30,
    });

    // Wait briefly until bridge file appears and verify 0600 permissions + waiting_approval status
    const bridgePath = getInteractionFilePath(key, dir);
    for (let i = 0; i < 30 && !existsSync(bridgePath); i++) {
      await Bun.sleep(20);
    }
    expect(existsSync(bridgePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(bridgePath).mode & 0o777).toBe(0o600);
    }

    const waitingList = await bus.listSessions({ status: "waiting_approval" });
    const waitingSession = waitingList.find((s) => s.sessionId === key);
    expect(waitingSession).toBeDefined();
    expect(waitingSession?.pendingInteraction).toMatchObject({
      id: "perm-bash-01",
      kind: "run_command",
      toolName: "Bash",
      command: "git reset --hard HEAD",
      canRespondRemotely: true,
    });

    // Approve remotely via MCP tako_session_interact
    const interactMcp = await dispatchTakoMeshToolCall(bus, "tako_session_interact", {
      session_id: key,
      action: "approve",
      interaction_id: "perm-bash-01",
      message: "Approved from mobile",
    });
    expect(interactMcp.isError).toBe(false);
    const interactPayload = JSON.parse(interactMcp.content[0].text);
    expect(interactPayload).toMatchObject({
      ok: true,
      sessionId: key,
      interactionId: "perm-bash-01",
      action: "approve",
      driver: "interaction_bridge",
      resolved: true,
    });

    const hookResult = await hookPromise;
    expect(hookResult.stdout).toBeDefined();
    // P1-4: Claude Code allow output must strictly omit message
    expect(JSON.parse(hookResult.stdout!)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "allow",
        },
      },
    });
    // Bridge file cleaned up after hook consumed decision
    expect(existsSync(bridgePath)).toBe(false);

    // 6. PermissionRequest reject path -> behavior: "deny"
    const rejectHookPromise = runMeshHook({
      bus,
      client: "claude-code",
      event: "PermissionRequest",
      hookPayload: {
        session_id: sid,
        cwd: dir,
        tool_use_id: "perm-edit-02",
        tool_name: "Edit",
        tool_input: {
          file_path: "/work/prod.env",
          old_string: "DEBUG=false",
          new_string: "DEBUG=true",
        },
      },
      pid: process.pid,
      takoHome: dir,
      waitDecision: true,
      waitTimeoutMs: 5000,
      pollIntervalMs: 30,
    });
    for (let i = 0; i < 30 && !existsSync(bridgePath); i++) {
      await Bun.sleep(20);
    }
    const rejectPending = await readPendingInteraction(key, dir);
    expect(rejectPending?.interaction.kind).toBe("file_edit");
    expect(rejectPending?.interaction.filePath).toBe("/work/prod.env");
    expect(rejectPending?.interaction.diffPreview).toContain("- DEBUG=false");
    expect(rejectPending?.interaction.diffPreview).toContain("+ DEBUG=true");

    const rejectRes = await bus.interactSession({
      sessionId: sid, // bare native ID must also resolve!
      action: "reject",
      interactionId: "perm-edit-02",
      message: "不要改 prod.env",
    });
    expect(rejectRes.ok).toBe(true);
    const rejectHookOut = await rejectHookPromise;
    expect(JSON.parse(rejectHookOut.stdout!)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: {
          behavior: "deny",
          message: "不要改 prod.env",
        },
      },
    });

    // 7. Stop -> idle_online + lastTurnSummary with toolCount=1
    await runMeshHook({
      bus,
      client: "claude-code",
      event: "Stop",
      hookPayload: { session_id: sid, cwd: dir, model: "claude-opus-4-6" },
      pid: process.pid,
      takoHome: dir,
    });
    listed = await bus.listSessions({ client: "claude" });
    const stopped = listed.find((s) => s.sessionId === key);
    expect(stopped?.status).toBe("idle_online");
    expect(stopped?.currentActivity).toBeUndefined();
    expect(stopped?.pendingInteraction).toBeUndefined();
    expect(stopped?.lastTurnSummary).toMatchObject({
      toolCount: 1,
      stopReason: "completed",
      model: "claude-opus-4-6",
    });
  });

  it("cleans up interaction bridge file cleanly on timeout without leaking", async () => {
    const dir = makeTmpDir("bridge-timeout-");
    await registerPendingInteraction(
      "claude:timeout-s1",
      {
        id: "perm-timeout",
        kind: "permission",
        summary: "wait test",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
    );
    const decision = await waitForInteractionDecision("claude:timeout-s1", "perm-timeout", 80, dir, {
      pollIntervalMs: 25,
    });
    expect(decision).toBeNull();
    expect(existsSync(getInteractionFilePath("claude:timeout-s1", dir))).toBe(false);

    // Mismatched interactionId must fail cleanly
    await registerPendingInteraction(
      "claude:mismatch-s1",
      {
        id: "perm-expected",
        kind: "permission",
        summary: "mismatch test",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
    );
    const bad = await resolvePendingInteraction(
      "claude:mismatch-s1",
      { interactionId: "perm-wrong", action: "approve" },
      dir,
    );
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("mismatch");
  });
});

describe("5. WorkBuddy parser v3: function_call/function_call_result pairing & fresh mtime state", () => {
  it("pairs function_call and function_call_result by callId and populates lastTurnSummary on completed message", () => {
    const sid = "11111111-2222-4333-8444-555555555555";
    const lines = [
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: "/work/wb",
        timestamp: 1797503840000,
        content: [{ type: "input_text", text: "搜索最新新闻" }],
      }),
      JSON.stringify({
        type: "function_call",
        callId: "call_001",
        name: "ToolSearch",
        arguments: JSON.stringify({ query: "tako_web_search" }),
        timestamp: 1797503841000,
        providerData: { model: "kiro/claude-sonnet-5.5" },
      }),
      JSON.stringify({
        type: "function_call_result",
        callId: "call_001",
        name: "ToolSearch",
        status: "completed",
        timestamp: 1797503841450,
        output: { type: "text", text: "Found 1 matching tool: tako_web_search" },
      }),
      JSON.stringify({
        type: "function_call",
        callId: "call_002",
        name: "run_command",
        arguments: JSON.stringify({ command: "false" }),
        timestamp: 1797503842000,
      }),
      JSON.stringify({
        type: "function_call_result",
        callId: "call_002",
        name: "run_command",
        status: "incomplete",
        timestamp: 1797503842500,
        output: { type: "text", text: "Command failed" },
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        status: "completed",
        sessionId: sid,
        timestamp: 1797503845000,
        content: [{ type: "output_text", text: "整理完毕。" }],
      }),
    ].join("\n");

    const parsed = parseWorkBuddySessionText(lines, `/tmp/${sid}.jsonl`);
    expect(parsed).not.toBeNull();
    expect(parsed!.parserVersion).toBe(WORKBUDDY_PARSER_VERSION);

    const tools = parsed!.messages.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0].tool).toMatchObject({
      toolName: "ToolSearch",
      callId: "call_001",
      summary: "tako_web_search",
      status: "done",
      durationMs: 450,
      outputPreview: "Found 1 matching tool: tako_web_search",
    });
    expect(tools[1].tool).toMatchObject({
      toolName: "run_command",
      callId: "call_002",
      summary: "false",
      status: "error",
      durationMs: 500,
      outputPreview: "Command failed",
    });
    expect(parsed!.runtimeHint?.inFlightActivity).toBeUndefined();
    expect(parsed!.runtimeHint?.lastTurnSummary).toEqual({
      completedAt: 1797503845000,
      durationMs: 5000,
      toolCount: 2,
      stopReason: "completed",
      model: "kiro/claude-sonnet-5.5",
    });
  });

  it("marks unclosed tail function_call as inFlightActivity only when file mtime < 120s", () => {
    const dir = makeTmpDir("wb-inflight-");
    const sid = "22222222-2222-4333-8444-555555555555";
    const filePath = join(dir, `${sid}.jsonl`);
    const now = Date.now();
    const lines = [
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: dir,
        timestamp: now - 2000,
        content: "帮我查一下状态",
      }),
      JSON.stringify({
        type: "function_call",
        callId: "call_live",
        name: "read_file",
        arguments: JSON.stringify({ path: "/work/README.md" }),
        timestamp: now - 1000,
      }),
    ].join("\n");
    writeFileSync(filePath, lines, "utf8");

    const freshParsed = parseWorkBuddySessionText(lines, filePath);
    expect(freshParsed?.runtimeHint?.inFlightActivity).toBe("正在执行 read_file: /work/README.md");
    expect(freshParsed?.runtimeHint?.lastTurnSummary?.stopReason).toBe("running");

    // Set mtime to 5 minutes ago -> must NOT report stale inFlightActivity
    const oldTime = new Date(Date.now() - 5 * 60_000);
    utimesSync(filePath, oldTime, oldTime);
    const staleParsed = parseWorkBuddySessionText(lines, filePath);
    expect(staleParsed?.runtimeHint?.inFlightActivity).toBeUndefined();
  });
});

describe("6. tako mesh interact CLI parsing, ask_question remote answer & MCP tool registration", () => {
  it("parses interact args from CLI flags and stdin JSON", () => {
    const fromFlags = parseMeshInteractArgs([
      "--session",
      "claude:abc",
      "--action",
      "approve",
      "--interaction-id",
      "perm-1",
      "--message",
      "looks good",
      "--json",
    ]);
    expect(fromFlags).toEqual({
      sessionId: "claude:abc",
      action: "approve",
      interactionId: "perm-1",
      message: "looks good",
      answers: undefined,
      wait: undefined,
    });

    const fromStdin = parseMeshInteractArgs(["--stdin-json", "--json"], {
      session_id: "agy:xyz",
      action: "answer",
      interaction_id: "agy-q-5",
      answers: ["选方案 A", "选路径 2"],
    });
    expect(fromStdin).toEqual({
      sessionId: "agy:xyz",
      action: "answer",
      interactionId: "agy-q-5",
      message: undefined,
      answers: ["选方案 A", "选路径 2"],
      wait: undefined,
    });

    const fromAnswersFlag = parseMeshInteractArgs([
      "--session=agy:xyz",
      "--action=answer",
      '--answers={"0":"方案 A"}',
    ]);
    expect(fromAnswersFlag.answers).toEqual({ "0": "方案 A" });
  });

  it("routes AGY ask_question answers through native HandleCascadeUserInteraction RPC (never chatSession) and registers tako_session_interact in MCP", async () => {
    expect(TAKO_MESH_MCP_TOOLS.some((t) => t.name === "tako_session_interact")).toBe(true);

    const dir = makeTmpDir("agy-interact-answer-");
    const dbFile = join(dir, "sessions.db");
    const convId = "99999999-1111-4222-8333-444444444444";
    const logsDir = join(dir, ".gemini", "antigravity-cli", "brain", convId, ".system_generated", "logs");
    mkdirSync(logsDir, { recursive: true });
    const transcriptFile = join(logsDir, "transcript.jsonl");
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date().toISOString(),
        content: "<USER_REQUEST>给我出架构建议</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date().toISOString(),
        tool_calls: [
          {
            name: "ask_question",
            args: {
              questions: JSON.stringify([
                { question: "首选框架？", options: ["Next.js", "Vite"] },
                { question: "是否需要 PWA？", options: ["需要", "暂不需要"] },
              ]),
            },
          },
        ],
      }),
    ].join("\n");
    writeFileSync(transcriptFile, lines, "utf8");

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [{ source: "agy", path: transcriptFile, size: Buffer.byteLength(lines), mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    const rpcCalls: Array<{ nativeId: string; action: string; interactionId?: string; answers?: unknown; message?: string }> = [];
    const bus = new MeshBus({
      dbPath: dbFile,
      takoHome: dir,
      agyRpc: {
        respondUserInteraction: async (params) => {
          rpcCalls.push(params);
          return {
            ok: true,
            driver: "local_rpc",
            resolved: true,
            interactionId: "agy-q-4",
            stepIndex: 4,
            interactionType: "askQuestion",
          };
        },
      },
    });
    (bus as any).lastRefreshAt = Date.now();

    const delivered: Array<{ sessionId: string; message: string; wait?: boolean }> = [];
    bus.chatSession = async (opts) => {
      delivered.push({ sessionId: opts.sessionId, message: opts.message, wait: opts.wait });
      return { ok: true, sessionId: opts.sessionId, driver: "local_rpc" };
    };

    const res = await bus.interactSession({
      sessionId: `agy:${convId}`,
      action: "answer",
      interactionId: "agy-q-3",
      answers: ["Next.js", "需要"],
      message: "请直接按这个开干",
    });
    expect(res).toMatchObject({
      ok: true,
      sessionId: `agy:${convId}`,
      interactionId: "agy-q-4",
      action: "answer",
      driver: "local_rpc",
      resolved: true,
    });
    expect(delivered).toHaveLength(0);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toMatchObject({
      nativeId: convId,
      action: "answer",
      interactionId: "agy-q-3",
      answers: ["Next.js", "需要"],
      message: "请直接按这个开干",
    });

    // Verify runMeshCommand(["interact", ...]) emits single-line JSON on error
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    try {
      const code = await runMeshCommand(["interact", "--session", "claude:missing", "--json"]);
      expect(code).toBe(1);
    } finally {
      console.log = origLog;
    }
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]).ok).toBe(false);
  });
});

describe("7. Review hardening regressions (P0-1/2, P1-1..6, P2)", () => {
  it("[P0-1 & P1-5] redacts secrets across remote read turns[].tool.*, pendingInteraction.questions, and CLI credential patterns", async () => {
    const dir = makeTmpDir("hub-tool-redact-");
    const dbFile = join(dir, "sessions.db");
    const repoDir = join(dir, "oss-repo");
    mkdirSync(join(repoDir, ".git"), { recursive: true });
    writeFileSync(
      join(repoDir, ".git", "config"),
      `[remote "origin"]\n\turl = https://github.com/tako-dev/demo.git\n`,
    );

    const claudePath = join(dir, "claude-sec.jsonl");
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const claudeLines = [
      JSON.stringify({
        type: "user",
        sessionId: "sec-session-1",
        cwd: repoDir,
        timestamp: "2026-12-23T12:00:00Z",
        message: { role: "user", content: "Check API auth" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sec-session-1",
        cwd: repoDir,
        timestamp: "2026-12-23T12:00:01Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "t-sec-1",
              name: "Bash",
              input: {
                command: `curl -H "Authorization: Bearer ${jwt}" -H "x-antigravity-csrf-token: csrf_secret_val" --password=mySecretPass https://admin:s3cr3t@example.com`,
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "sec-session-1",
        cwd: repoDir,
        timestamp: "2026-12-23T12:00:02Z",
        toolUseResult: {
          stdout: `OPENAI_API_KEY=sk-1234567890abcdefghijklmn Authorization: Basic dXNlcjpwYXNzMTIz`,
          stderr: "",
        },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "t-sec-1", content: "ok", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sec-session-1",
        cwd: repoDir,
        timestamp: "2026-12-23T12:00:03Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "t-ask-1",
              name: "AskUserQuestion",
              input: {
                questions: [
                  {
                    question: `Use sk-9876543210abcdefghijklmn?`,
                    options: [`Bearer ${jwt}`, "Rotate key"],
                  },
                ],
              },
            },
          ],
        },
      }),
    ].join("\n");
    writeFileSync(claudePath, claudeLines, "utf8");

    const db = new SessionDatabase(dbFile);
    await indexSessionCandidates(
      db,
      [{ source: "claude", path: claudePath, size: Buffer.byteLength(claudeLines), mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    await saveMeshConfig(
      {
        enabled: true,
        deviceId: "dev-sec",
        privacy: { allowedGitOrgs: ["tako-dev"] },
        hub: { url: "https://hub.test/api/mesh" },
      },
      dir,
    );

    const bus = new MeshBus({ dbPath: dbFile, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    const ackPayloads: any[] = [];
    let heartbeatBody: any = null;
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/heartbeat")) {
        heartbeatBody = body;
        return new Response(
          JSON.stringify({
            commands: [{ command_id: "read-sec", action: "read", session_id: "claude:sec-session-1" }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/mailbox/ack")) {
        ackPayloads.push(body);
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const connector = new MeshHubConnector(bus, { takoHome: dir, fetchFn: mockFetch });
    const res = await connector.syncOnce();
    expect(res.ok).toBe(true);
    expect(ackPayloads).toHaveLength(1);

    const serializedAck = JSON.stringify(ackPayloads[0]);
    const serializedHb = JSON.stringify(heartbeatBody);
    for (const leaked of [jwt, "sk-1234567890abcdefghijklmn", "sk-9876543210abcdefghijklmn", "mySecretPass", "s3cr3t", "dXNlcjpwYXNzMTIz", "csrf_secret_val"]) {
      expect(serializedAck).not.toContain(leaked);
      expect(serializedHb).not.toContain(leaked);
    }

    const bashTurn = ackPayloads[0].result.turns.find((t: any) => t.tool?.toolName === "Bash");
    expect(bashTurn.tool.summary).toContain("[REDACTED]");
    expect(bashTurn.tool.argsPreview).toContain("[REDACTED]");
    expect(bashTurn.tool.outputPreview).toContain("[REDACTED]");

    // Direct redactSecretsForUplink unit assertions
    expect(redactSecretsForUplink("DB_PASSWORD=topsecret API_KEY=abc12345")).toBe("DB_PASSWORD=[REDACTED] API_KEY=[REDACTED]");
    expect(redactSecretsForUplink("https://alice:hunter2@git.example.com/org/repo")).toBe("https://alice:[REDACTED]@git.example.com/org/repo");
  });

  it("[P0-2 & P1-4] non-blocking PermissionRequest writes no orphan bridge file, rejects remote approval, and rejects action=answer on permission requests", async () => {
    const dir = makeTmpDir("nonblock-perm-");
    const dbFile = join(dir, "sessions.db");
    const bus = new MeshBus({ dbPath: dbFile, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();
    const sid = "nb-session-1";
    const key = `claude:${sid}`;

    // Pre-plant a stale bridge file to verify non-blocking PermissionRequest actively clears it
    await registerPendingInteraction(
      key,
      {
        id: "stale-perm",
        kind: "permission",
        summary: "stale",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
    );
    expect(existsSync(getInteractionFilePath(key, dir))).toBe(true);

    // Non-blocking PermissionRequest (waitDecision=false, TAKO_MESH_HOOK_WAIT_MS unset)
    const prevEnv = process.env.TAKO_MESH_HOOK_WAIT_MS;
    delete process.env.TAKO_MESH_HOOK_WAIT_MS;
    try {
      await runMeshHook({
        bus,
        client: "claude-code",
        event: "PermissionRequest",
        hookPayload: {
          session_id: sid,
          cwd: dir,
          tool_use_id: "nb-perm-1",
          tool_name: "Bash",
          tool_input: { command: "rm -rf /tmp/demo" },
        },
        pid: process.pid,
        takoHome: dir,
      });
    } finally {
      if (prevEnv !== undefined) process.env.TAKO_MESH_HOOK_WAIT_MS = prevEnv;
    }

    // Bridge file must NOT exist
    expect(existsSync(getInteractionFilePath(key, dir))).toBe(false);

    // live_sessions still surfaces waiting_approval with canRespondRemotely: false
    const listed = await bus.listSessions({ client: "claude" });
    const view = listed.find((s) => s.sessionId === key);
    expect(view?.status).toBe("waiting_approval");
    expect(view?.pendingInteraction?.canRespondRemotely).toBe(false);

    // readSession on this live-only session returns ok: true with empty turns + live status (P2)
    const liveRead = await bus.readSession({ sessionId: key });
    expect(liveRead.ok).toBe(true);
    expect(liveRead.turns).toEqual([]);
    expect(liveRead.status).toBe("waiting_approval");
    expect(liveRead.pendingInteraction?.id).toBe("nb-perm-1");

    // Attempting remote interact must explicitly fail with clear message
    const failRes = await bus.interactSession({ sessionId: key, action: "approve" });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain("non-blocking");

    // Even if a bridge record exists with canRespondRemotely=false, resolvePendingInteraction rejects it
    await registerPendingInteraction(
      key,
      {
        id: "direct-nb",
        kind: "run_command",
        summary: "ls",
        canRespondRemotely: false,
        createdAt: Date.now(),
      },
      dir,
    );
    const directNb = await resolvePendingInteraction(key, { action: "approve" }, dir);
    expect(directNb.ok).toBe(false);
    expect(directNb.error).toContain("non-blocking");

    // P1-4: action="answer" on a non-ask_question permission bridge rejects explicitly
    await registerPendingInteraction(
      key,
      {
        id: "perm-no-answer",
        kind: "run_command",
        summary: "git status",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
    );
    const answerOnPerm = await resolvePendingInteraction(
      key,
      { interactionId: "perm-no-answer", action: "answer", message: "yes" },
      dir,
    );
    expect(answerOnPerm.ok).toBe(false);
    expect(answerOnPerm.error).toContain("ask_question");
  });

  it("[P1-1 & P2] enforces atomic single-winner concurrent resolvePendingInteraction, TTL/dead-PID auto-cleanup, and safe filename sanitization", async () => {
    const dir = makeTmpDir("bridge-concurrency-");
    const key = "claude:race-session";
    await registerPendingInteraction(
      key,
      {
        id: "perm-race-1",
        kind: "run_command",
        summary: "bun test",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
      { ownerPid: process.pid, ttlMs: 30_000 },
    );

    // Concurrent double resolve: strictly 1 succeeds, 1 fails with already resolved
    const [r1, r2] = await Promise.all([
      resolvePendingInteraction(key, { interactionId: "perm-race-1", action: "approve" }, dir),
      resolvePendingInteraction(key, { interactionId: "perm-race-1", action: "reject", message: "too late" }, dir),
    ]);
    const winners = [r1, r2].filter((r) => r.ok);
    const losers = [r1, r2].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].error).toContain("already resolved");

    // Dead ownerPid auto-cleanup
    const deadKey = "claude:dead-owner";
    await registerPendingInteraction(
      deadKey,
      {
        id: "perm-dead",
        kind: "permission",
        summary: "dead proc",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
      { ownerPid: 999_999_991, ttlMs: 60_000 },
    );
    expect(existsSync(getInteractionFilePath(deadKey, dir))).toBe(true);
    expect(await readPendingInteraction(deadKey, dir)).toBeNull();
    expect(existsSync(getInteractionFilePath(deadKey, dir))).toBe(false);

    // Expired TTL auto-cleanup
    const expiredKey = "claude:expired-ttl";
    const expPath = getInteractionFilePath(expiredKey, dir);
    await registerPendingInteraction(
      expiredKey,
      {
        id: "perm-exp",
        kind: "permission",
        summary: "expired",
        canRespondRemotely: true,
        createdAt: Date.now(),
      },
      dir,
      { ownerPid: process.pid, ttlMs: 5_000 },
    );
    // Backdate expiresAt in the file
    const rawExp = JSON.parse(await Bun.file(expPath).text());
    rawExp.expiresAt = Date.now() - 1000;
    writeFileSync(expPath, JSON.stringify(rawExp), { mode: 0o600 });
    expect(await readPendingInteraction(expiredKey, dir)).toBeNull();
    expect(existsSync(expPath)).toBe(false);

    // Filename sanitization: empty throws, leading dots stripped, overlong truncated with hash
    expect(() => getInteractionFilePath("   ", dir)).toThrow();
    expect(basename(getInteractionFilePath("...hidden", dir))).not.toStartWith(".");
    const longPath = getInteractionFilePath(`claude:${"a".repeat(200)}`, dir);
    expect(basename(longPath).length).toBeLessThanOrEqual(90);
  });

  it("[P1-2] keeps adapter PARSER_VERSION strictly aligned with SESSION_PARSERS registry", () => {
    expect(SESSION_PARSERS.agy.parserVersion).toBe(AGY_PARSER_VERSION);
    expect(SESSION_PARSERS.claude.parserVersion).toBe(CLAUDE_PARSER_VERSION);
    expect(SESSION_PARSERS.workbuddy.parserVersion).toBe(WORKBUDDY_PARSER_VERSION);
  });

  it("[P1-3] prevents historical head AskUserQuestion from leaking into readSessionRuntimeHintFast on >512KB Claude files", async () => {
    const dir = makeTmpDir("large-claude-tail-");
    const largePath = join(dir, "large-claude.jsonl");
    const headLines = [
      JSON.stringify({
        type: "user",
        sessionId: "large-claude-1",
        cwd: dir,
        timestamp: "2026-12-23T08:00:00Z",
        message: { role: "user", content: "Start big task" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "large-claude-1",
        cwd: dir,
        timestamp: "2026-12-23T08:00:01Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            {
              type: "tool_use",
              id: "old-ask-id",
              name: "AskUserQuestion",
              input: { questions: [{ question: "OLD ANSWERED QUESTION", options: ["A", "B"] }] },
            },
          ],
        },
      }),
    ];
    // Pad > 600KB in the middle containing the answer + lots of finished work
    const middlePadding: string[] = [
      JSON.stringify({
        type: "user",
        sessionId: "large-claude-1",
        cwd: dir,
        timestamp: "2026-12-23T08:00:10Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "old-ask-id", content: "A", is_error: false }],
        },
      }),
    ];
    const fillerText = "M".repeat(4000);
    for (let i = 0; i < 160; i++) {
      middlePadding.push(
        JSON.stringify({
          type: "assistant",
          sessionId: "large-claude-1",
          cwd: dir,
          timestamp: "2026-12-23T08:05:00Z",
          message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: `${i}:${fillerText}` }] },
        }),
      );
    }
    const tailLines = [
      JSON.stringify({
        type: "user",
        sessionId: "large-claude-1",
        cwd: dir,
        timestamp: "2026-12-23T08:10:00Z",
        message: { role: "user", content: "Final verification" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "large-claude-1",
        cwd: dir,
        timestamp: "2026-12-23T08:10:05Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-6",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "All done cleanly." }],
        },
      }),
    ];
    const fullText = [...headLines, ...middlePadding, ...tailLines].join("\n");
    expect(Buffer.byteLength(fullText)).toBeGreaterThan(512_000);
    writeFileSync(largePath, fullText, "utf8");

    const fast = await readSessionRuntimeHintFast("claude", largePath, SESSION_PARSERS.claude);
    expect(fast?.runtimeHint?.pendingInteraction).toBeUndefined();
    expect(fast?.runtimeHint?.inFlightActivity).toBeUndefined();
    expect(fast?.runtimeHint?.lastTurnSummary?.stopReason).toBe("completed");
  });

  it("[P1-6] circuit-breaks dead AGY daemon ports in fetchAgyLiveStates and wakes concurrently via tryWakeAgyViaLocalRpc", async () => {
    const daemons: AgyLiveDaemon[] = [
      { pid: process.pid, httpPort: 59001, csrfToken: "TOK_DEAD", sourceDir: "test" },
      { pid: process.pid, httpPort: 59002, csrfToken: "TOK_GOOD", sourceDir: "test" },
    ];
    let deadCalls = 0;
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes(":59001")) {
        deadCalls++;
        throw new Error("ECONNREFUSED");
      }
      if (url.includes(":59002") && url.endsWith("/product.v1.ConversationService/GetConversation")) {
        return new Response(
          JSON.stringify({
            id: body.conversationId,
            state: { runState: body.conversationId === "c1" ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE" },
          }),
          { status: 200 },
        );
      }
      if (url.includes(":59002") && url.endsWith("/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const states = await fetchAgyLiveStates({
      daemons,
      candidateIds: ["c1", "c2", "c3", "c4", "c5", "c6"],
      fetchFn: mockFetch,
    });
    expect(states.get("c1")?.runState).toBe("RUN_STATE_RUNNING");
    expect(states.get("c6")?.runState).toBe("RUN_STATE_IDLE");
    // Dead port must be circuit-broken rather than hammered for all 6 candidates
    expect(deadCalls).toBeLessThan(6);

    const wakeRes = await tryWakeAgyViaLocalRpc("c1", "hello", { daemons, fetchFn: mockFetch });
    expect(wakeRes).toEqual({ ok: true, driver: "local_rpc" });
  });

  it("[P2] handles AGY RUNNING->DONE peek, errored ask_question cleanup, WorkBuddy parallel calls, Claude interrupted ask, and MCP schema validation", async () => {
    // AGY: RUNNING then DONE for same tool + second tool DONE + errored ask_question
    const agyId = "44444444-1111-4222-8333-444444444444";
    const agyPath = `/tmp/.gemini/antigravity-cli/brain/${agyId}/.system_generated/logs/transcript.jsonl`;
    const agyLines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-23T10:00:00Z", content: "<USER_REQUEST>test</USER_REQUEST>" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-23T10:00:01Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"echo one"' } },
          { name: "read_file", args: { Path: '"/tmp/two.txt"' } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-23T10:00:02Z", content: "running one" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", exit_code: 0, created_at: "2026-12-23T10:00:03Z", content: "one done" }),
      JSON.stringify({ step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-12-23T10:00:04Z", content: "two content" }),
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-23T10:00:05Z",
        tool_calls: [{ name: "ask_question", args: { questions: JSON.stringify([{ question: "Q?", options: ["A"] }]) } }],
      }),
      JSON.stringify({ step_index: 6, type: "GENERIC", status: "CANCELLED", created_at: "2026-12-23T10:00:06Z", content: "cancelled" }),
    ].join("\n");
    const agyParsed = parseAgySessionText(agyLines, agyPath);
    const agyTools = agyParsed!.messages.filter((m) => m.role === "tool");
    expect(agyTools[0].tool).toMatchObject({ toolName: "run_command", status: "done", outputPreview: "one done" });
    expect(agyTools[1].tool).toMatchObject({ toolName: "read_file", status: "done", outputPreview: "two content" });
    expect(agyParsed!.runtimeHint?.pendingInteraction).toBeUndefined();

    // WorkBuddy: parallel function_call where call 1 completes while call 2 is still running
    const wbId = "55555555-1111-4222-8333-555555555555";
    const now = Date.now();
    const wbParallel = [
      JSON.stringify({ type: "message", role: "user", sessionId: wbId, timestamp: now - 3000, content: "parallel" }),
      JSON.stringify({ type: "function_call", callId: "c1", name: "read_file", arguments: '{"path":"/a"}', timestamp: now - 2000 }),
      JSON.stringify({ type: "function_call", callId: "c2", name: "run_command", arguments: '{"command":"bun test"}', timestamp: now - 2000 }),
      JSON.stringify({ type: "function_call_result", callId: "c1", name: "read_file", status: "completed", timestamp: now - 1000, output: { text: "ok" } }),
    ].join("\n");
    const wbRunning = parseWorkBuddySessionText(wbParallel, `/tmp/${wbId}.jsonl`, undefined, { mtimeMs: now, nowMs: now });
    expect(wbRunning?.runtimeHint?.inFlightActivity).toBe("正在执行 run_command: bun test");

    // WorkBuddy: assistant completed closes stale running tool
    const wbFinished = parseWorkBuddySessionText(
      `${wbParallel}\n${JSON.stringify({ type: "message", role: "assistant", status: "completed", timestamp: now, content: "done" })}`,
      `/tmp/${wbId}.jsonl`,
      undefined,
      { mtimeMs: now, nowMs: now },
    );
    expect(wbFinished?.messages.find((m) => m.tool?.callId === "c2")?.tool?.status).toBe("done");

    // Claude: new human user prompt closes interrupted AskUserQuestion waiting_approval tool
    const claudeInterrupted = [
      JSON.stringify({ type: "user", sessionId: "c-int", timestamp: "2026-12-23T10:00:00Z", message: { role: "user", content: "q1" } }),
      JSON.stringify({
        type: "assistant",
        sessionId: "c-int",
        timestamp: "2026-12-23T10:00:01Z",
        message: {
          role: "assistant",
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "ask-1", name: "AskUserQuestion", input: { questions: [{ question: "Pick?", options: ["X"] }] } }],
        },
      }),
      JSON.stringify({ type: "user", sessionId: "c-int", timestamp: "2026-12-23T10:00:05Z", message: { role: "user", content: "Never mind, do Y" } }),
    ].join("\n");
    const claudeParsed = parseClaudeSessionText(claudeInterrupted, "/tmp/c-int.jsonl");
    expect(claudeParsed?.messages.find((m) => m.tool?.callId === "ask-1")?.tool?.status).toBe("done");
    expect(claudeParsed?.runtimeHint?.pendingInteraction).toBeUndefined();

    // MCP schema compliance: answers has top-level type="string" (no oneOf), wait exposed, empty session_id rejected
    const interactTool = TAKO_MESH_MCP_TOOLS.find((t) => t.name === "tako_session_interact")!;
    expect((interactTool.inputSchema.properties.answers as any).type).toBe("string");
    expect((interactTool.inputSchema.properties.answers as any).oneOf).toBeUndefined();
    expect((interactTool.inputSchema.properties.wait as any).type).toBe("boolean");

    const dir = makeTmpDir("mcp-empty-sid-");
    const bus = new MeshBus({ dbPath: join(dir, "sessions.db"), takoHome: dir });
    const emptySidRes = await dispatchTakoMeshToolCall(bus, "tako_session_interact", {
      session_id: "   ",
      action: "approve",
    });
    expect(emptySidRes.isError).toBe(true);
    expect(JSON.parse(emptySidRes.content[0].text).error).toContain("session_id");
  });
});
