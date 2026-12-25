import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agyConversationIdFromPath,
  isAgyTranscriptPath,
  parseAgySessionText,
  stripAgyUserEnvelope,
} from "../src/sessions/adapters/agy";
import { resolveSessionRuntimeState } from "../src/mesh/runtime-state";
import { SessionDatabase } from "../src/sessions/database";
import { discoverNativeSessions, readAgyConversationSummaries } from "../src/sessions/discovery";
import { indexSessionCandidates } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";
import { searchSessions } from "../src/sessions/search";
import {
  isNativeSessionSource,
  NATIVE_SESSION_SOURCES,
  sessionSourceColor,
  sessionSourceLabel,
} from "../src/sessions/types";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("Antigravity (agy) native session adapter & discovery", () => {
  it("registers agy in NATIVE_SESSION_SOURCES and session display helpers", () => {
    expect(NATIVE_SESSION_SOURCES).toContain("agy");
    expect(isNativeSessionSource("agy")).toBe(true);
    expect(sessionSourceLabel("agy")).toBe("Antigravity");
    expect(sessionSourceColor("agy")).toBe("green");
    expect(SESSION_PARSERS.agy).toBe(parseAgySessionText);
  });

  it("matches transcript.jsonl paths across Unix and Windows and extracts conversation UUID", () => {
    const id = "3950030c-a9ed-4562-b388-d0eca579abf6";
    const unixPath = `/Users/me/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
    const winPath = `C:\\Users\\me\\.gemini\\antigravity-cli\\brain\\${id}\\.system_generated\\logs\\transcript.jsonl`;
    const fullPath = `/Users/me/.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl`;

    expect(isAgyTranscriptPath(unixPath)).toBe(true);
    expect(isAgyTranscriptPath(winPath)).toBe(true);
    expect(isAgyTranscriptPath(fullPath)).toBe(false);
    expect(agyConversationIdFromPath(unixPath)).toBe(id);
    expect(agyConversationIdFromPath(winPath)).toBe(id);
    expect(agyConversationIdFromPath(fullPath)).toBeUndefined();
  });

  it("strips Antigravity XML envelopes cleanly", () => {
    const wrapped = [
      "<CONTEXT_SUMMARY>old context</CONTEXT_SUMMARY>",
      "<USER_REQUEST>",
      "帮我优化 tako 启动速度",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
    ].join("\n");
    expect(stripAgyUserEnvelope(wrapped)).toBe("帮我优化 tako 启动速度");

    const multi = "<USER_REQUEST>part 1</USER_REQUEST>\nnoise\n<USER_REQUEST>part 2</USER_REQUEST>";
    expect(stripAgyUserEnvelope(multi)).toBe("part 1\n\npart 2");

    const plainWithMeta = "直接提问内容\n<USER_SETTINGS_CHANGE>mode=fast</USER_SETTINGS_CHANGE>\n<SYSTEM_MESSAGE>sys</SYSTEM_MESSAGE>";
    expect(stripAgyUserEnvelope(plainWithMeta)).toBe("直接提问内容");

    const subagentPrompt =
      "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>do work</SYSTEM_MESSAGE>";
    expect(stripAgyUserEnvelope(subagentPrompt)).toBe("");
  });

  it("parses main agy transcripts, extracts fallback cwd, and filters out subagent transcripts", () => {
    const convId = "11111111-2222-3333-4444-555555555555";
    const transcriptPath = `/tmp/.gemini/antigravity-cli/brain/${convId}/.system_generated/logs/transcript.jsonl`;
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_PROMPT",
        created_at: "2026-11-18T10:00:00Z",
        content: "Active Workspaces:\n- /work/tako-cli\nCommand Working Directory: /work/tako-cli/packages/core",
      }),
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-18T10:01:00Z",
        content: "<USER_REQUEST>实现 agy 历史会话检索</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        model: "claude-opus-4-6",
        created_at: "2026-11-18T10:02:00Z",
        thinking: "先检查 transcript.jsonl 结构",
        content: "已完成 agy 会话适配器实现。",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-11-18T10:02:30Z",
        content: "ignored generic step",
      }),
    ].join("\n");

    const parsed = parseAgySessionText(lines, transcriptPath, undefined, { title: "AGY 会话索引" });
    expect(parsed).not.toBeNull();
    expect(parsed?.session).toMatchObject({
      key: `agy:${convId}`,
      nativeId: convId,
      source: "agy",
      title: "AGY 会话索引",
      cwd: "/work/tako-cli/packages/core",
      projectName: "core",
      model: "claude-opus-4-6",
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "已完成 agy 会话适配器实现。",
      resumeCapability: "direct",
    });
    expect(parsed?.messages.map((m) => m.role)).toEqual(["user", "reasoning", "assistant"]);

    // Subagent session without USER_INPUT / USER_EXPLICIT must return null
    const subagentLines = [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: "2026-11-18T10:00:00Z",
        content: "<SYSTEM_MESSAGE>Subagent task brief</SYSTEM_MESSAGE>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-18T10:01:00Z",
        content: "Subagent finished.",
      }),
    ].join("\n");
    expect(parseAgySessionText(subagentLines, transcriptPath)).toBeNull();
  });

  it("reads conversation_summaries.db, skips subagents in discoverNativeSessions, and indexes into search", async () => {
    const home = join(tmpdir(), `tako-agy-home-${crypto.randomUUID()}`);
    tempDirs.push(home);
    const agyHome = join(home, ".gemini", "antigravity-cli");
    await mkdir(agyHome, { recursive: true });

    const mainId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const subId = "ffffffff-1111-2222-3333-444444444444";
    const projectDir = join(home, "workspace", "my-repo");
    await mkdir(projectDir, { recursive: true });

    const sumDb = new Database(join(agyHome, "conversation_summaries.db"), { create: true });
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      );
    `);
    sumDb
      .query(
        "INSERT INTO conversation_summaries(conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)",
      )
      .run(mainId, "主会话标题", JSON.stringify([pathToFileURL(projectDir).href]), "", 0);
    sumDb
      .query(
        "INSERT INTO conversation_summaries(conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)",
      )
      .run(subId, "子代理会话", JSON.stringify([pathToFileURL(projectDir).href]), mainId, 1);
    sumDb.close();

    const summaries = readAgyConversationSummaries(agyHome);
    expect(summaries.get(mainId)).toEqual({
      title: "主会话标题",
      cwd: projectDir,
      isSubagent: false,
    });
    expect(summaries.get(subId)?.isSubagent).toBe(true);

    // Write both main and subagent transcripts
    for (const id of [mainId, subId]) {
      const logsDir = join(agyHome, "brain", id, ".system_generated", "logs");
      await mkdir(logsDir, { recursive: true });
      await writeFile(
        join(logsDir, "transcript.jsonl"),
        [
          JSON.stringify({
            type: "USER_INPUT",
            created_at: "2026-11-18T12:00:00Z",
            content: `<USER_REQUEST>unique_keyword_${id.slice(0, 8)}</USER_REQUEST>`,
          }),
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            created_at: "2026-11-18T12:01:00Z",
            content: "assistant reply",
          }),
        ].join("\n"),
      );
    }

    const discovered = await discoverNativeSessions(home);
    const agyCandidates = discovered.filter((c) => c.source === "agy");
    expect(agyCandidates).toHaveLength(1);
    expect(agyCandidates[0]).toMatchObject({
      source: "agy",
      cwd: projectDir,
      title: "主会话标题",
    });

    const indexDb = new SessionDatabase(join(home, "sessions.db"));
    try {
      const indexed = await indexSessionCandidates(indexDb, agyCandidates, SESSION_PARSERS);
      expect(indexed).toBe(1);
      const hits = searchSessions(indexDb, "unique_keyword_aaaaaaaa", { sources: ["agy"] });
      expect(hits).toHaveLength(1);
      expect(hits[0].session).toMatchObject({
        key: `agy:${mainId}`,
        title: "主会话标题",
        cwd: projectDir,
        projectName: "my-repo",
      });
    } finally {
      indexDb.close();
    }
  });

  it("closes stale pending tool calls on next PLANNER_RESPONSE and tracks active AGY schedule timers through fire/kill/expiry", () => {
    const convId = "11111111-2222-4333-8444-555555555555";
    const transcriptPath = `/Users/demo/.gemini/antigravity-cli/brain/${convId}/.system_generated/logs/transcript.jsonl`;
    const t0 = Date.parse("2026-12-24T13:07:00Z");

    // 1. Previous PLANNER_RESPONSE emitted 2 tool calls but only 1 GENERIC arrived -> next PLANNER_RESPONSE MUST close stale tool #2
    //    Then schedule tool registers an active 150s timer (task-8480) -> tool itself becomes done, while runtimeHint reports live countdown!
    const activeLines = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: new Date(t0).toISOString(),
        content: "<USER_REQUEST>推进 PR #450</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 1000).toISOString(),
        tool_calls: [
          { name: "call_mcp_tool", args: { ServerName: "hq", ToolName: "ssh_exec" } },
          { name: "call_mcp_tool", args: { ServerName: "hq", ToolName: "hq_call" } },
        ],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 2000).toISOString(),
        content: "Created At: 2026-12-24T13:07:02Z\nCompleted At: 2026-12-24T13:07:03Z\nok",
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 5000).toISOString(),
        content: "已设 150 秒后自动复查全量 CI。",
        tool_calls: [
          {
            name: "schedule",
            args: { DurationSeconds: "150", Prompt: "检查 Barrierml/hq PR #450 全部 CI" },
          },
        ],
      }),
      JSON.stringify({
        step_index: 5,
        type: "GENERIC",
        source: "MODEL",
        status: "RUNNING",
        created_at: new Date(t0 + 6000).toISOString(),
        content: [
          "Created At: 2026-12-24T13:07:06Z",
          `Tool is running as a background task with task id: ${convId}/task-5`,
          "Task Description: Timer: 2m 30s, Prompt: 检查 Barrierml/hq PR #450 全部 CI",
        ].join("\n"),
      }),
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 8000).toISOString(),
        content: "等待 CI 绿灯后自动合入。",
      }),
    ].join("\n");

    const active = parseAgySessionText(activeLines, transcriptPath, "/work/hq", {
      nowMs: t0 + 66_000, // 60s elapsed out of 150s -> 90s (1分30秒) remaining
    });
    expect(active).not.toBeNull();
    // Both stale tools and the schedule registration tool itself MUST be done (zero stuck green running bubbles!)
    const toolTurns = active!.messages.filter((m) => m.role === "tool");
    expect(toolTurns.every((m) => m.tool?.status === "done")).toBe(true);
    // Runtime hint detects the active timer with remaining countdown
    expect(active!.runtimeHint?.hasActiveBackgroundTask).toBe(true);
    expect(active!.runtimeHint?.inFlightActivity).toContain("定时等待中");
    expect(active!.runtimeHint?.inFlightActivity).toContain("1 分 30 秒后触发");
    expect(active!.runtimeHint?.inFlightActivity).toContain("检查 Barrierml/hq PR #450");

    // 2. Once SYSTEM_MESSAGE with sender=<taskId> arrives, timer is cleared
    const firedLines = [
      activeLines,
      JSON.stringify({
        step_index: 7,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(t0 + 156_000).toISOString(),
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${convId}/task-5 content=检查 Barrierml/hq PR #450\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({
        step_index: 8,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 160_000).toISOString(),
        content: "已合入 PR #450。",
      }),
    ].join("\n");

    const fired = parseAgySessionText(firedLines, transcriptPath, "/work/hq", {
      nowMs: t0 + 161_000,
    });
    expect(fired!.runtimeHint?.hasActiveBackgroundTask).toBeUndefined();
    expect(fired!.runtimeHint?.inFlightActivity).toBeUndefined();

    // 3. Expired timer (past fireAtMs + 45s grace without firing) is not falsely reported active
    const expired = parseAgySessionText(activeLines, transcriptPath, "/work/hq", {
      nowMs: t0 + 300_000,
    });
    expect(expired!.runtimeHint?.hasActiveBackgroundTask).toBeUndefined();
    expect(expired!.runtimeHint?.inFlightActivity).toBeUndefined();

    // 4. manage_task(Action="kill") clears active timer immediately
    const killedLines = [
      activeLines,
      JSON.stringify({
        step_index: 7,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 20_000).toISOString(),
        tool_calls: [{ name: "manage_task", args: { Action: "kill", TaskId: `${convId}/task-5` } }],
      }),
    ].join("\n");
    const killed = parseAgySessionText(killedLines, transcriptPath, "/work/hq", {
      nowMs: t0 + 30_000,
    });
    expect(killed!.runtimeHint?.hasActiveBackgroundTask).toBeUndefined();

    // 5. Cron stays active after ordinary firing notification, but clears on explicit "was canceled" / "finished"
    const cronBase = [
      JSON.stringify({
        step_index: 1,
        type: "USER_INPUT",
        created_at: new Date(t0).toISOString(),
        content: "<USER_REQUEST>巡检服务</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        status: "DONE",
        created_at: new Date(t0 + 1000).toISOString(),
        tool_calls: [{ name: "schedule", args: { CronExpression: "*/5 * * * *", Prompt: "健康巡检" } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "GENERIC",
        source: "MODEL",
        status: "RUNNING",
        created_at: new Date(t0 + 2000).toISOString(),
        content: `Created At: 2026-12-24T13:07:02Z\nTool is running as a background task with task id: ${convId}/task-cron\nTask Description: Cron: */5 * * * *, Prompt: 健康巡检`,
      }),
      JSON.stringify({
        step_index: 4,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(t0 + 302_000).toISOString(),
        content: `[Message] sender=${convId}/task-cron content=健康巡检`,
      }),
    ].join("\n");
    const cronStillAlive = parseAgySessionText(cronBase, transcriptPath, "/work/hq", {
      nowMs: t0 + 310_000,
    });
    expect(cronStillAlive!.runtimeHint?.hasActiveBackgroundTask).toBe(true);
    expect(cronStillAlive!.runtimeHint?.inFlightActivity).toContain("周期定时中（*/5 * * * *）");

    const cronCanceled = parseAgySessionText(
      [
        cronBase,
        JSON.stringify({
          step_index: 5,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: new Date(t0 + 320_000).toISOString(),
          content: `Task id "${convId}/task-cron" was canceled with result: max iterations reached`,
        }),
      ].join("\n"),
      transcriptPath,
      "/work/hq",
      { nowMs: t0 + 325_000 },
    );
    expect(cronCanceled!.runtimeHint?.hasActiveBackgroundTask).toBeUndefined();

    // 6. tailOnly slice containing only an orphan background GENERIC still yields runtimeHint (never null)
    const orphanGeneric = JSON.stringify({
      step_index: 99,
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      created_at: new Date(t0 + 1000).toISOString(),
      content: `Created At: 2026-12-24T13:07:01Z\nTool is running as a background task with task id: ${convId}/task-orphan\nTask Description: Timer: 2m, Prompt: 尾窗孤立定时`,
    });
    const orphanParsed = parseAgySessionText(orphanGeneric, transcriptPath, "/work/hq", {
      tailOnly: true,
      nowMs: t0 + 31_000,
    });
    expect(orphanParsed).not.toBeNull();
    expect(orphanParsed!.runtimeHint?.hasActiveBackgroundTask).toBe(true);
    expect(orphanParsed!.runtimeHint?.inFlightActivity).toContain("1 分 30 秒后触发");

    // 7. resolveSessionRuntimeState NEVER marks a dead AGY session (hasAgyDaemon=false) as running even with a cron hint
    const deadResolved = resolveSessionRuntimeState({
      session: cronStillAlive!.session,
      agyState: null,
      runtimeHint: cronStillAlive!.runtimeHint,
      hasAgyDaemon: false,
      fileMtimeMs: t0 + 310_000,
    });
    expect(deadResolved.status).toBe("offline_resumable");

    // Alive AGY daemon (RUN_STATE_IDLE) WITH active background timer resolves cleanly to running
    const aliveTimerResolved = resolveSessionRuntimeState({
      session: active!.session,
      agyState: { runState: "RUN_STATE_IDLE" },
      runtimeHint: active!.runtimeHint,
      hasAgyDaemon: true,
      fileMtimeMs: t0 + 8000,
    });
    expect(aliveTimerResolved.status).toBe("running");
    expect(aliveTimerResolved.currentActivity).toContain("定时等待中");
  });
});
