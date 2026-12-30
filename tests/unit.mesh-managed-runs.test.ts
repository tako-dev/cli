import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshBus } from "../src/mesh/bus";
import { runMeshCommand } from "../src/mesh/cmd";
import { parseMeshChatArgs, parseMeshLaunchArgs } from "../src/mesh/cmd-args";
import {
  buildHeadlessLaunchCommand,
  launchMeshSession,
  shouldUseAsyncManagedLaunch,
} from "../src/mesh/launcher";
import { isProcessAlive, matchCallerToSession } from "../src/mesh/live-probe";
import { buildHeadlessResumeCommand } from "../src/mesh/wakers";
import {
  appendManagedStreamEventSync,
  cleanupExpiredManagedRuns,
  getManagedRunMetaPath,
  getManagedRunStreamPath,
  getManagedRunWorkerPidPath,
  nativeAlignsWithManaged,
  parseClaudeStreamJsonLine,
  parseCodexJsonLine,
  parsePlainTextChunk,
  readManagedRunMeta,
  readManagedRunTurns,
  resolveCliEntryForWorker,
  resolveManagedRunsDir,
  runManagedLaunchWorker,
  safeRunFileId,
  spawnDetachedManagedRun,
  writeManagedRunMetaSync,
  type ManagedRunMeta,
} from "../src/mesh/managed-runs";
import { pauseOrCancelSession } from "../src/mesh/pause-session";
import { SessionDatabase } from "../src/sessions/database";
import { indexSessionCandidates } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";

const tempDirs: string[] = [];

function makeTmpDir(prefix = "tako-managed-run-"): string {
  const dir = join(tmpdir(), `${prefix}${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function sendSignalIgnoringMissing(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") throw err;
  }
}

function killQuietly(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid || pid <= 1) return;
  try {
    process.kill(pid, signal);
  } catch {}
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("1. Pure stream parsers (Claude stream-json, Codex --json, plain text) & safeRunFileId", () => {
  it("sanitizes unsafe sessionKeys in safeRunFileId and handles Windows Bun compiled binary entry paths", () => {
    expect(safeRunFileId("claude:abc-123.def_4")).toBe("claude_abc-123.def_4");
    expect(safeRunFileId("../../etc/passwd")).not.toContain("/");
    expect(safeRunFileId("../../etc/passwd")).not.toStartWith(".");
    const longKey = `claude:${"a".repeat(200)}`;
    expect(safeRunFileId(longKey).length).toBeLessThanOrEqual(96);
    expect(() => safeRunFileId("   ")).toThrow();

    expect(resolveCliEntryForWorker("/$bunfs/root/tako")).toBeUndefined();
    expect(resolveCliEntryForWorker("B:\\~BUN\\root\\tako.exe")).toBeUndefined();
    expect(resolveCliEntryForWorker("/~BUN/root/tako")).toBeUndefined();
  });

  it("parses Claude stream-json events, deduplicates repeated assistant snapshots across tool_use, and preserves post-tool done.replyText", () => {
    const dir = makeTmpDir("claude-stream-parse-");
    const key = "claude:11111111-2222-4333-8444-555555555555";
    const startedAt = 1_700_000_000_000;
    const streamPath = getManagedRunStreamPath(key, dir);

    const meta: ManagedRunMeta = {
      sessionKey: key,
      client: "claude",
      cwd: dir,
      prompt: "检查当前目录",
      title: "检查当前目录",
      cmd: "claude",
      args: [],
      workerPid: process.pid,
      status: "running",
      startedAt,
      updatedAt: startedAt,
      takoHome: dir,
    };
    writeManagedRunMetaSync(meta, dir);
    appendManagedStreamEventSync(streamPath, { type: "user", text: "检查当前目录", ts: startedAt });

    // Realistic Claude --include-partial-messages sequence:
    // text_delta -> assistant([text], id=msg_01) -> tool_use start -> assistant([text, tool_use], id=msg_01)
    const rawClaudeLines = [
      JSON.stringify({ type: "system", subtype: "status", status: "requesting" }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先列出文件" } },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "我先检查" } },
      }),
      JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "一下目录。" } },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_01",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "我先检查一下目录。" }],
        },
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 2,
          content_block: { type: "tool_use", id: "toolu_01", name: "Bash", input: {} },
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_01",
          model: "claude-sonnet-4-6",
          content: [
            { type: "text", text: "我先检查一下目录。" },
            { type: "tool_use", id: "toolu_01", name: "Bash", input: { command: "ls -la" } },
          ],
        },
      }),
    ];

    let ts = startedAt + 100;
    for (const line of rawClaudeLines) {
      for (const ev of parseClaudeStreamJsonLine(line, ts)) {
        appendManagedStreamEventSync(streamPath, ev);
      }
      ts += 100;
    }

    // Mid-flight snapshot: MUST have strictly 3 turns (no duplicate assistant bubble after tool!)
    const mid = readManagedRunTurns(key, dir)!;
    expect(mid.isActive).toBe(true);
    expect(mid.turns).toHaveLength(3);
    expect(mid.turns[0].role).toBe("user");
    expect(mid.turns[1].role).toBe("assistant");
    expect(mid.turns[1].text).toBe("我先检查一下目录。");
    expect(mid.turns[2].role).toBe("tool");
    expect(mid.turns[2].tool).toMatchObject({
      toolName: "Bash",
      callId: "toolu_01",
      summary: "ls -la",
      status: "running",
    });
    expect(mid.runtimeHint.inFlightActivity).toBe("正在执行 Bash: ls -la");

    // Tool result + done.replyText WITHOUT a separate post-tool assistant event:
    // P2-4: post-tool replyText must NOT be swallowed because only pre-tool assistant text existed!
    const completionLines = [
      JSON.stringify({
        type: "user",
        tool_use_result: { stdout: "README.md\nsrc/", stderr: "", exitCode: 0 },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "README.md\nsrc/", is_error: false }],
        },
      }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "目录包含 README.md 和 src/。",
      }),
    ];

    for (const line of completionLines) {
      for (const ev of parseClaudeStreamJsonLine(line, ts)) {
        appendManagedStreamEventSync(streamPath, ev);
      }
      ts += 200;
    }

    meta.status = "done";
    meta.endedAt = ts;
    meta.exitCode = 0;
    writeManagedRunMetaSync(meta, dir);

    const final = readManagedRunTurns(key, dir)!;
    expect(final.isActive).toBe(false);
    expect(final.turns).toHaveLength(4);
    expect(final.turns[1].text).toBe("我先检查一下目录。");
    expect(final.turns[2].tool).toMatchObject({
      toolName: "Bash",
      callId: "toolu_01",
      summary: "ls -la",
      status: "done",
      exitCode: 0,
      outputPreview: "README.md\nsrc/",
    });
    expect(final.turns[2].tool!.durationMs).toBeGreaterThan(0);
    expect(final.turns[3].role).toBe("assistant");
    expect(final.turns[3].text).toBe("目录包含 README.md 和 src/。");
    expect(final.runtimeHint.inFlightActivity).toBeUndefined();
    expect(final.runtimeHint.lastTurnSummary).toMatchObject({
      toolCount: 1,
      stopReason: "completed",
      model: "claude-sonnet-4-6",
    });

    // Also verify result with is_error=true produces an error event
    const errEvents = parseClaudeStreamJsonLine(
      JSON.stringify({ type: "result", is_error: true, result: "API rate limit exceeded" }),
      ts,
    );
    expect(errEvents).toEqual([{ type: "error", message: "API rate limit exceeded", ts }]);
  });

  it("auto-degrades zombie running metadata when worker/child PIDs are dead", () => {
    const dir = makeTmpDir("zombie-detect-");
    const key = "claude:zombie-001";
    const now = Date.now();
    const streamPath = getManagedRunStreamPath(key, dir);

    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "claude",
        cwd: dir,
        prompt: "run build",
        title: "run build",
        cmd: "claude",
        args: [],
        workerPid: 999_999_991,
        childPid: 999_999_992,
        status: "running",
        startedAt: now - 5_000,
        updatedAt: now - 1_000,
        takoHome: dir,
      },
      dir,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "run build", ts: now - 5_000 });
    appendManagedStreamEventSync(streamPath, {
      type: "tool_start",
      callId: "t-1",
      toolName: "Bash",
      summary: "bun run build",
      ts: now - 3_000,
    });

    const res = readManagedRunTurns(key, dir)!;
    expect(res.isActive).toBe(false);
    expect(res.meta.status).toBe("error");
    expect(res.runtimeHint.inFlightActivity).toBeUndefined();
    expect(res.runtimeHint.lastTurnSummary?.stopReason).toBe("error");
    expect(res.turns[1].tool?.status).toBe("error");
  });

  it("parses Codex --json thread.started, item.started/updated/completed & errors cleanly", () => {
    const ts = 1_700_000_000_000;
    expect(
      parseCodexJsonLine(JSON.stringify({ type: "thread.started", thread_id: "0194-abc-def" }), ts),
    ).toEqual([{ type: "session_alias", realSessionKey: "codex:0194-abc-def", ts }]);

    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.started",
          item: { id: "item_1", type: "command_execution", command: "bun test" },
        }),
        ts,
      ),
    ).toEqual([
      {
        type: "tool_start",
        callId: "item_1",
        toolName: "exec_command",
        summary: "bun test",
        argsPreview: '{"command":"bun test"}',
        ts,
      },
    ]);

    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.updated",
          item: { id: "item_4", type: "agent_message", text: "All tests..." },
        }),
        ts + 10,
      ),
    ).toEqual([{ type: "assistant", text: "All tests...", messageId: "item_4", partial: true, ts: ts + 10 }]);

    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "item_1",
            type: "command_execution",
            command: "bun test",
            aggregated_output: "5 pass",
            exit_code: 0,
            status: "completed",
          },
        }),
        ts + 50,
      ),
    ).toEqual([
      {
        type: "tool_done",
        callId: "item_1",
        toolName: "exec_command",
        status: "done",
        outputPreview: "5 pass",
        exitCode: 0,
        ts: ts + 50,
      },
    ]);

    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.started",
          item: { id: "item_2", type: "mcp_tool_call", server: "hq", tool: "kb_read", arguments: { path: "ATLAS.md" } },
        }),
        ts,
      )[0],
    ).toMatchObject({
      type: "tool_start",
      callId: "item_2",
      toolName: "hq.kb_read",
      summary: "hq.kb_read",
    });

    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.completed",
          item: {
            id: "item_3",
            type: "file_change",
            changes: [{ path: "src/a.ts", kind: "update" }],
            status: "completed",
          },
        }),
        ts,
      ),
    ).toEqual([
      {
        type: "tool_done",
        callId: "item_3",
        toolName: "file_change",
        status: "done",
        outputPreview: "update: src/a.ts",
        ts,
      },
    ]);

    expect(
      parseCodexJsonLine(
        JSON.stringify({
          type: "item.completed",
          item: { id: "item_4", type: "agent_message", text: "All tests pass." },
        }),
        ts,
      ),
    ).toEqual([{ type: "assistant", text: "All tests pass.", messageId: "item_4", ts }]);

    expect(
      parseCodexJsonLine(
        JSON.stringify({ type: "turn.failed", error: { message: "Model quota exhausted" } }),
        ts,
      ),
    ).toEqual([{ type: "error", message: "Model quota exhausted", ts }]);
  });

  it("[P1-A] holds firstMutableOrdinal on Codex item.updated partial assistant until item.completed finalizes it", async () => {
    const dir = makeTmpDir("codex-partial-mutable-");
    const dbPath = join(dir, "sessions.db");
    const key = "codex:0194-partial-test";
    const streamPath = getManagedRunStreamPath(key, dir);
    const now = Date.now();

    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "codex",
        cwd: dir,
        prompt: "summarize repo",
        title: "summarize repo",
        cmd: "codex",
        args: [],
        workerPid: process.pid,
        status: "running",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "summarize repo", ts: now });
    for (const ev of parseCodexJsonLine(
      JSON.stringify({ type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Checking" } }),
      now + 100,
    )) {
      appendManagedStreamEventSync(streamPath, ev);
    }

    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    const r1 = await bus.readSession({ sessionId: key });
    expect(r1.ok).toBe(true);
    expect(r1.status).toBe("running");
    expect(r1.currentActivity).toBe("正在回复…");
    expect(r1.turns).toHaveLength(2);
    expect(r1.turns[1]).toMatchObject({ turn: 1, role: "assistant", text: "Checking" });
    // Cursor MUST stay at mutable partial turn 1 so next incremental poll gets growing updates
    expect(r1.nextTurn).toBe(1);

    for (const ev of parseCodexJsonLine(
      JSON.stringify({ type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Checking files..." } }),
      now + 200,
    )) {
      appendManagedStreamEventSync(streamPath, ev);
    }
    const r2 = await bus.readSession({ sessionId: key, sinceTurn: r1.nextTurn });
    expect(r2.turns).toHaveLength(1);
    expect(r2.turns[0]).toMatchObject({ turn: 1, role: "assistant", text: "Checking files..." });
    expect(r2.nextTurn).toBe(1);

    for (const ev of parseCodexJsonLine(
      JSON.stringify({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "All checks passed." } }),
      now + 300,
    )) {
      appendManagedStreamEventSync(streamPath, ev);
    }
    const r3 = await bus.readSession({ sessionId: key, sinceTurn: r2.nextTurn });
    expect(r3.turns).toHaveLength(1);
    expect(r3.turns[0]).toMatchObject({ turn: 1, role: "assistant", text: "All checks passed." });
    // Once item.completed clears partial flag, cursor advances cleanly to 2!
    expect(r3.nextTurn).toBe(2);

    const r4 = await bus.readSession({ sessionId: key, sinceTurn: r3.nextTurn });
    expect(r4.turns).toEqual([]);
    expect(r4.nextTurn).toBe(2);
  });

  it("strips ANSI/control characters in parsePlainTextChunk while preserving streaming text", () => {
    const ts = 1_700_000_000_000;
    expect(parsePlainTextChunk("\x1b[2K\x1b[1G\r\x00\x07", ts)).toEqual([]);
    expect(parsePlainTextChunk("\x1b[32mHello\x1b[0m 世界\r\n", ts)).toEqual([
      { type: "assistant_delta", text: "Hello 世界\n", ts },
    ]);
  });
});

describe("2. Async launch decision policy, stream-json CLI args & launch flag parsing", () => {
  it("enforces shouldUseAsyncManagedLaunch policy including old Switch task-xxxxxxxx fast-path & worktree guard", () => {
    expect(shouldUseAsyncManagedLaunch({ wait: true, async: true, name: "task-12ab34cd" }, false)).toBe(false);
    expect(shouldUseAsyncManagedLaunch({ async: true }, false)).toBe(true);
    expect(shouldUseAsyncManagedLaunch({ async: true }, true)).toBe(true);
    expect(shouldUseAsyncManagedLaunch({ wait: false }, true)).toBe(true);
    expect(shouldUseAsyncManagedLaunch({ name: "task-12ab34cd" }, false)).toBe(true);
    expect(shouldUseAsyncManagedLaunch({ name: "TASK-DEADBEEF" }, false)).toBe(true);
    expect(shouldUseAsyncManagedLaunch({ name: "task-12ab34cd" }, true)).toBe(false);
    expect(shouldUseAsyncManagedLaunch({}, false)).toBe(false);
    expect(shouldUseAsyncManagedLaunch({ name: "my-feature-branch" }, false)).toBe(false);
    expect(shouldUseAsyncManagedLaunch({ name: "task-short" }, false)).toBe(false);
  });

  it("injects stream-json flags for claude/codex only when streamJson=true", () => {
    const claudeSync = buildHeadlessLaunchCommand("claude", "hi", "sonnet");
    expect(claudeSync?.args).not.toContain("stream-json");
    expect(claudeSync?.args).not.toContain("--include-partial-messages");

    const claudeAsync = buildHeadlessLaunchCommand("claude", "hi", "sonnet", { streamJson: true });
    expect(claudeAsync?.args).toContain("--output-format");
    expect(claudeAsync?.args).toContain("stream-json");
    expect(claudeAsync?.args).toContain("--verbose");
    expect(claudeAsync?.args).toContain("--include-partial-messages");
    expect(claudeAsync?.preAssignedId).toBeDefined();

    const codexSync = buildHeadlessLaunchCommand("codex", "hi");
    expect(codexSync?.args[0]).toBe("exec");
    expect(codexSync?.args).not.toContain("--json");

    const codexAsync = buildHeadlessLaunchCommand("codex", "hi", undefined, { streamJson: true });
    expect(codexAsync?.args[0]).toBe("exec");
    expect(codexAsync?.args[1]).toBe("--json");
  });

  it("parses --async, --no-wait, --wait and stdin JSON async/wait in parseMeshLaunchArgs", () => {
    expect(parseMeshLaunchArgs(["--client", "claude", "--cwd", "/tmp", "--async"]).async).toBe(true);
    expect(parseMeshLaunchArgs(["--client", "claude", "--cwd", "/tmp", "--no-wait"]).wait).toBe(false);
    expect(parseMeshLaunchArgs(["--client", "claude", "--cwd", "/tmp", "--wait"]).wait).toBe(true);
    const a4 = parseMeshLaunchArgs(["--stdin-json"], { client: "codex", cwd: "/tmp", async: true, wait: false });
    expect(a4.async).toBe(true);
    expect(a4.wait).toBe(false);
    const a5 = parseMeshLaunchArgs(["--client", "claude", "--cwd", "/tmp"]);
    expect(a5.async).toBeUndefined();
    expect(a5.wait).toBeUndefined();
  });
});

describe("3. spawnDetachedManagedRun 0ms registration, sidecar PID (zero TOCTOU) & bus.readSession handoff", () => {
  it("writes live_sessions, stream.jsonl & worker.pid sidecar in <100ms without clobbering fast worker state", async () => {
    const dir = makeTmpDir("async-spawn-claude-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    // Warm up schema migration + file I/O once so the timed launch below measures
    // steady-state 0ms registration rather than first-run SQLite/OS file-scan cost
    // on shared CI runners (observed >700ms cold on windows-latest).
    await bus.launchSession({
      client: "claude",
      cwd: dir,
      prompt: "warmup",
      async: true,
      workerSpawner: () => ({ pid: process.pid }),
    });

    let spawnedRunFile = "";
    let spawnedAt = 0;
    let spawnerDoneAt = 0;
    let finishedAt = 0;
    let preSpawnState: { liveStatus?: string; metaExists: boolean; streamExists: boolean } | undefined;
    const t0 = Date.now();
    const res = await bus.launchSession({
      client: "claude",
      cwd: dir,
      prompt: "重构登录模块并补充单测",
      model: "claude-sonnet-4-6",
      async: true,
      idWaitMs: 5_000,
      workerSpawner: (runFilePath, meta) => {
        spawnedAt = Date.now();
        spawnedRunFile = runFilePath;
        // Registration must be durable synchronously before the worker spawns.
        const probeDb = new SessionDatabase(dbPath);
        preSpawnState = {
          liveStatus: probeDb.getLiveSession(meta.sessionKey)?.status,
          metaExists: existsSync(getManagedRunMetaPath(meta.sessionKey, dir)),
          streamExists: existsSync(getManagedRunStreamPath(meta.sessionKey, dir)),
        };
        probeDb.close();
        spawnerDoneAt = Date.now();
        return { pid: process.pid };
      },
    });
    finishedAt = Date.now();
    expect(preSpawnState).toEqual({ liveStatus: "running", metaExists: true, streamExists: true });
    expect(spawnedAt).toBeGreaterThanOrEqual(t0);
    expect(spawnerDoneAt).toBeGreaterThanOrEqual(spawnedAt);
    expect(finishedAt).toBeGreaterThanOrEqual(spawnerDoneAt);
    // POSIX runners finish registration in tens of ms; shared Windows runners can
    // stall for hundreds of ms on NTFS/Defender I/O, so allow a calibrated bound
    // there while keeping idWaitMs far above it to catch accidental polling waits.
    // Measure the full end-to-end launchSession duration, excluding only the
    // test-only probeDb inspection cost inside workerSpawner, so worker.pid
    // sidecar persistence and the post-spawn idWaitMs polling loop are both
    // covered by this bound (not just pre-spawn registration).
    const launchElapsedMs = (spawnedAt - t0) + (finishedAt - spawnerDoneAt);
    expect(launchElapsedMs).toBeLessThan(process.platform === "win32" ? 2_000 : 500);
    expect(res.ok).toBe(true);
    expect(res.async).toBe(true);
    expect(res.running).toBe(true);
    expect(res.sessionId).toMatch(/^claude:[0-9a-f-]{36}$/i);
    expect(res.pid).toBe(process.pid);
    expect(existsSync(spawnedRunFile)).toBe(true);
    expect(existsSync(getManagedRunWorkerPidPath(res.sessionId!, dir))).toBe(true);
    // Sidecar PID is seamlessly hydrated by readManagedRunMeta
    expect(readManagedRunMeta(res.sessionId!, dir)?.workerPid).toBe(process.pid);

    if (process.platform !== "win32") {
      expect(statSync(spawnedRunFile).mode & 0o777).toBe(0o600);
      expect(statSync(res.streamLogPath!).mode & 0o777).toBe(0o600);
      expect(statSync(getManagedRunWorkerPidPath(res.sessionId!, dir)).mode & 0o777).toBe(0o600);
    }

    // 0ms visibility in listSessions with prompt title
    const list = await bus.listSessions({ client: "claude" });
    const card = list.find((s) => s.sessionId === res.sessionId);
    expect(card).toBeDefined();
    expect(card!.status).toBe("running");
    expect(card!.title).toBe("重构登录模块并补充单测");
    expect(card!.currentActivity).toBe("正在启动本机 Agent…");

    // 0ms visibility in readSession + streaming delta cursor holding
    const read0 = await bus.readSession({ sessionId: res.sessionId! });
    expect(read0.ok).toBe(true);
    expect(read0.status).toBe("running");
    expect(read0.turns).toHaveLength(1);
    expect(read0.nextTurn).toBe(1);

    appendManagedStreamEventSync(res.streamLogPath!, {
      type: "assistant_delta",
      text: "好的，先看",
      ts: Date.now(),
    });
    const read1 = await bus.readSession({ sessionId: res.sessionId!, sinceTurn: read0.nextTurn });
    expect(read1.turns).toHaveLength(1);
    expect(read1.turns[0]).toMatchObject({ turn: 1, role: "assistant", text: "好的，先看" });
    expect(read1.nextTurn).toBe(1);

    // P2-1: forward pagination with limit=1 must NEVER loop backwards when mutable turn is at ordinal 1
    const pageStart = await bus.readSession({ sessionId: res.sessionId!, sinceTurn: 0, limit: 1, fromStart: true });
    expect(pageStart.turns.map((t) => t.turn)).toEqual([0]);
    expect(pageStart.nextTurn).toBe(1);
    expect(pageStart.hasMore).toBe(true);

    // P1-1 TOCTOU test: if a fast worker synchronously deletes synthetic live row and marks done during spawn,
    // parent must NOT overwrite meta.json or resurrect the deleted live_sessions row!
    const toctouRes = await spawnDetachedManagedRun({
      client: "codex",
      cwd: dir,
      prompt: "instant finish",
      cmd: "codex",
      args: ["exec", "--json", "--", "instant finish"],
      sessionKeyPrefix: "codex",
      takoHome: dir,
      dbPath,
      idWaitMs: 50,
      workerSpawner: (runFilePath, meta) => {
        const db = new SessionDatabase(dbPath);
        db.deleteLiveSession(meta.sessionKey);
        db.close();
        writeManagedRunMetaSync({ ...meta, status: "done", endedAt: Date.now(), exitCode: 0 }, dir, runFilePath);
        return { pid: process.pid };
      },
    });
    expect(toctouRes.ok).toBe(true);
    expect(toctouRes.running).toBe(false);
    const dbCheck = new SessionDatabase(dbPath);
    expect(dbCheck.getLiveSession(toctouRes.sessionId!)).toBeNull();
    dbCheck.close();
    expect(readManagedRunMeta(toctouRes.sessionId!, dir)?.status).toBe("done");
  });

  it("polls briefly for codex native session_alias and falls back cleanly on timeout", async () => {
    const dir = makeTmpDir("async-spawn-codex-alias-");
    const dbPath = join(dir, "session-index", "sessions.db");

    const resAliased = await spawnDetachedManagedRun({
      client: "codex",
      cwd: dir,
      prompt: "check status",
      cmd: "codex",
      args: ["exec", "--json", "--", "check status"],
      sessionKeyPrefix: "codex",
      takoHome: dir,
      dbPath,
      idWaitMs: 400,
      workerSpawner: (runFilePath, meta) => {
        setTimeout(() => {
          writeManagedRunMetaSync(
            {
              ...meta,
              workerPid: process.pid,
              status: "running",
              aliasedSessionKey: "codex:0194-real-thread",
              updatedAt: Date.now(),
            },
            dir,
            runFilePath,
          );
        }, 25);
        return { pid: process.pid };
      },
    });
    expect(resAliased.ok).toBe(true);
    expect(resAliased.sessionId).toBe("codex:0194-real-thread");

    const t0 = Date.now();
    const resTimeout = await spawnDetachedManagedRun({
      client: "codex",
      cwd: dir,
      prompt: "slow startup",
      cmd: "codex",
      args: ["exec", "--json", "--", "slow startup"],
      sessionKeyPrefix: "codex",
      takoHome: dir,
      dbPath,
      idWaitMs: 60,
      workerSpawner: () => ({ pid: process.pid }),
    });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(resTimeout.ok).toBe(true);
    expect(resTimeout.sessionId).toMatch(/^codex:managed-/);
  });

  it("[P0-3] serves exclusively from managed stream while active, emits a single cursorReset on divergent native handoff, and never loops", async () => {
    const dir = makeTmpDir("bus-single-source-handoff-");
    const dbPath = join(dir, "sessions.db");
    const sid = "22222222-3333-4444-8555-666666666666";
    const sessionKey = `claude:${sid}`;
    const nativePath = join(dir, `${sid}.jsonl`);

    // 1. Native file already exists with partial user + thinking + tool_use (divergent ordinals vs managed!)
    const nativePartial = [
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: dir,
        timestamp: "2026-12-24T10:00:00Z",
        message: { role: "user", content: "帮我看 package.json" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        cwd: dir,
        timestamp: "2026-12-24T10:00:01Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "tool_use",
          content: [
            { type: "thinking", thinking: "先读 package.json" },
            { type: "tool_use", id: "toolu_read_1", name: "Read", input: { file_path: "package.json" } },
          ],
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(nativePath, nativePartial, "utf8");

    const db = new SessionDatabase(dbPath);
    await indexSessionCandidates(
      db,
      [{ source: "claude", path: nativePath, size: Buffer.byteLength(nativePartial), mtimeMs: Date.now() }],
      SESSION_PARSERS,
    );
    db.close();

    // 2. Active managed run has [0: user, 1: tool(Read, running), 2: assistant("正在分析…")]
    const startedAt = Date.now() - 1000;
    const streamPath = getManagedRunStreamPath(sessionKey, dir);
    const meta: ManagedRunMeta = {
      sessionKey,
      client: "claude",
      cwd: dir,
      prompt: "帮我看 package.json",
      title: "帮我看 package.json",
      cmd: "claude",
      args: [],
      workerPid: process.pid,
      status: "running",
      startedAt,
      updatedAt: Date.now(),
      takoHome: dir,
      dbPath,
    };
    writeManagedRunMetaSync(meta, dir);
    appendManagedStreamEventSync(streamPath, { type: "user", text: "帮我看 package.json", ts: startedAt });
    appendManagedStreamEventSync(streamPath, {
      type: "tool_start",
      callId: "toolu_read_1",
      toolName: "Read",
      summary: "package.json",
      ts: startedAt + 100,
    });
    appendManagedStreamEventSync(streamPath, {
      type: "assistant_delta",
      text: "正在分析依赖…",
      ts: startedAt + 200,
    });

    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    // While active: serves EXCLUSIVELY from managed stream (ZERO duplicate tool or reasoning mix!)
    const activeRead = await bus.readSession({ sessionId: sessionKey });
    expect(activeRead.ok).toBe(true);
    expect(activeRead.status).toBe("running");
    expect(activeRead.turns.map((t) => t.role)).toEqual(["user", "tool", "assistant"]);
    expect(activeRead.turns.filter((t) => t.role === "tool")).toHaveLength(1);
    expect(activeRead.nextTurn).toBe(1);

    // 3. Managed run finishes; native transcript now has [0: user, 1: reasoning, 2: tool(done), 3: assistant("这是 tako-cli")]
    const nativeFull = [
      nativePartial.trim(),
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: dir,
        timestamp: "2026-12-24T10:00:02Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_read_1", content: '{"name":"tako-cli"}', is_error: false }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        cwd: dir,
        timestamp: "2026-12-24T10:00:03Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "这是一个 tako-cli 包。" }],
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(nativePath, nativeFull, "utf8");

    meta.status = "done";
    meta.endedAt = Date.now();
    meta.exitCode = 0;
    writeManagedRunMetaSync(meta, dir);

    // First poll after exit with `sinceTurn = activeRead.nextTurn (1)` detects divergent coordinates
    // (managed turn 1 was tool, native turn 1 is reasoning!) -> emits cursorReset: true ONCE!
    const handoff = await bus.readSession({ sessionId: sessionKey, sinceTurn: activeRead.nextTurn });
    expect(handoff.ok).toBe(true);
    expect(handoff.cursorReset).toBe(true);
    expect(handoff.turns.map((t) => t.role)).toEqual(["user", "reasoning", "tool", "assistant"]);
    expect(handoff.turns[3].text).toBe("这是一个 tako-cli 包。");
    expect(handoff.nextTurn).toBe(4);

    // Immediate next poll with `sinceTurn = handoff.nextTurn (4)` MUST NOT loop cursorReset!
    const settledPoll = await bus.readSession({ sessionId: sessionKey, sinceTurn: handoff.nextTurn });
    expect(settledPoll.ok).toBe(true);
    expect(settledPoll.cursorReset).toBeUndefined();
    expect(settledPoll.turns).toEqual([]);
    expect(settledPoll.nextTurn).toBe(4);

    // Follow-up turn appended to native transcript later is read incrementally without cursorReset!
    const nativeTurn2 = [
      nativeFull.trim(),
      JSON.stringify({
        type: "user",
        sessionId: sid,
        cwd: dir,
        timestamp: "2026-12-24T10:01:00Z",
        message: { role: "user", content: "再看下版本号" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        cwd: dir,
        timestamp: "2026-12-24T10:01:02Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "版本号是 0.3.81。" }],
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(nativePath, nativeTurn2, "utf8");

    const turn2Poll = await bus.readSession({ sessionId: sessionKey, sinceTurn: settledPoll.nextTurn });
    expect(turn2Poll.ok).toBe(true);
    expect(turn2Poll.cursorReset).toBeUndefined();
    expect(turn2Poll.turns.map((t) => t.text)).toEqual(["再看下版本号", "版本号是 0.3.81。"]);
    expect(turn2Poll.nextTurn).toBe(6);

    // Pure alignment helper check
    expect(
      nativeAlignsWithManaged(
        [
          { ordinal: 0, role: "user", text: "a", defaultSearchable: true, deepSearchable: true },
          { ordinal: 1, role: "reasoning", text: "b", defaultSearchable: false, deepSearchable: true },
        ],
        [
          { ordinal: 0, role: "user", text: "a", defaultSearchable: true, deepSearchable: true },
          { ordinal: 1, role: "tool", text: "c", defaultSearchable: false, deepSearchable: true },
        ],
        1,
      ),
    ).toBe(false);
  });
});

describe("4. [P0-2] pauseOrCancelSession signal priority, PID cmdline guard, rollback & Windows tree kill", () => {
  it("prefers SIGTERM on verified workerPid, blocks PID reuse, rolls back on child signal failure, and uses taskkill child-first on Windows", async () => {
    const dir = makeTmpDir("pause-managed-");
    const key = "claude:managed-pause-1";
    const meta: ManagedRunMeta = {
      sessionKey: key,
      client: "claude",
      cwd: dir,
      prompt: "long job",
      title: "long job",
      cmd: "claude",
      args: ["-p", "long job"],
      workerPid: 51001,
      childPid: 51002,
      status: "running",
      startedAt: Date.now(),
      updatedAt: Date.now(),
      takoHome: dir,
    };
    writeManagedRunMetaSync(meta, dir);

    const signals: Array<{ pid: number; sig: string }> = [];
    const markedKeys: string[] = [];

    // 1. Ancestor guard blocks signaling
    const blockedAnc = await pauseOrCancelSession({
      dbPath: join(dir, "sessions.db"),
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async (_db, k) => {
        markedKeys.push(k);
      },
      deps: {
        platform: "darwin",
        resolvePtySocket: () => undefined,
        checkPidAlive: () => true,
        inspectAncestors: () => [51001, 51002],
        readCmdline: () => "bun dist/index.js mesh _run-worker --run-file x",
        sendSignal: (pid, sig) => signals.push({ pid, sig }),
      },
    });
    expect(blockedAnc.ok).toBe(false);
    expect(signals).toEqual([]);
    expect(readManagedRunMeta(key, dir)?.status).toBe("running");

    // 2. PID reuse guard blocks unrelated processes for BOTH workerPid and childPid
    const blockedReuse = await pauseOrCancelSession({
      dbPath: join(dir, "sessions.db"),
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async () => {},
      deps: {
        platform: "darwin",
        resolvePtySocket: () => undefined,
        checkPidAlive: () => true,
        inspectAncestors: () => [1000],
        readCmdline: () => "/usr/bin/python3 unrelated-server.py",
        sendSignal: (pid, sig) => signals.push({ pid, sig }),
      },
    });
    expect(blockedReuse.ok).toBe(false);
    expect(signals).toEqual([]);
    expect(readManagedRunMeta(key, dir)?.status).toBe("running");

    // 3. Failed signal on childPid fallback MUST roll back disk meta status to "running" (never pollute!)
    const failedFallback = await pauseOrCancelSession({
      dbPath: join(dir, "sessions.db"),
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async () => {},
      deps: {
        platform: "darwin",
        resolvePtySocket: () => undefined,
        checkPidAlive: (pid) => pid === 51002,
        inspectAncestors: () => [1000],
        readCmdline: () => "/opt/homebrew/bin/claude -p long job",
        sendSignal: () => {
          throw new Error("ESRCH");
        },
      },
    });
    expect(failedFallback.ok).toBe(false);
    expect(readManagedRunMeta(key, dir)?.status).toBe("running");

    // 4. POSIX happy path: prefers SIGTERM on verified workerPid!
    const okWorker = await pauseOrCancelSession({
      dbPath: join(dir, "sessions.db"),
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async (_db, k) => {
        markedKeys.push(k);
      },
      deps: {
        platform: "darwin",
        resolvePtySocket: () => undefined,
        checkPidAlive: () => true,
        inspectAncestors: () => [1000],
        readCmdline: (pid) =>
          pid === 51001
            ? "bun /Users/dev/.tako/cli/dist/index.js mesh _run-worker --run-file claude_managed-pause-1.json"
            : "/opt/homebrew/bin/claude -p long job",
        sendSignal: (pid, sig) => signals.push({ pid, sig }),
      },
    });
    expect(okWorker).toEqual({
      ok: true,
      sessionId: key,
      action: "pause",
      driver: "process_signal",
      resolved: true,
      replyText: "已暂停后台托管的本机 Agent 执行",
    });
    expect(signals).toEqual([{ pid: 51001, sig: "SIGTERM" }]);
    expect(markedKeys).toEqual([key]);
    expect(readManagedRunMeta(key, dir)?.status).toBe("cancelled");

    // 5. Windows path writes cancelled before kill (preempting worker exit race), kills childPid FIRST,
    //    and rolls back disk status if both kills fail
    writeManagedRunMetaSync({ ...meta, status: "running" }, dir);
    const winFailRes = await pauseOrCancelSession({
      dbPath: join(dir, "sessions.db"),
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async () => {},
      deps: {
        platform: "win32",
        resolvePtySocket: () => undefined,
        checkPidAlive: () => true,
        inspectAncestors: () => [1000],
        killWindowsTree: () => false,
      },
    });
    expect(winFailRes.ok).toBe(false);
    expect(readManagedRunMeta(key, dir)?.status).toBe("running");

    const winKillOrder: number[] = [];
    let statusDuringKill: string | undefined;
    const winRes = await pauseOrCancelSession({
      dbPath: join(dir, "sessions.db"),
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async () => {},
      deps: {
        platform: "win32",
        resolvePtySocket: () => undefined,
        checkPidAlive: () => true,
        inspectAncestors: () => [1000],
        killWindowsTree: (pid) => {
          if (winKillOrder.length === 0) statusDuringKill = readManagedRunMeta(key, dir)?.status;
          winKillOrder.push(pid);
          return true;
        },
      },
    });
    expect(winRes.ok).toBe(true);
    expect(statusDuringKill).toBe("cancelled");
    expect(winKillOrder).toEqual([51002, 51001]);
  });
});

describe("5. End-to-end runManagedLaunchWorker with real Bun mock subprocesses", () => {
  it("streams real Claude stream-json output end-to-end and flips live_sessions from running to idle_online", async () => {
    const dir = makeTmpDir("e2e-worker-claude-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const key = "claude:eeeeeeee-1111-4222-8333-ffffffffffff";
    const metaPath = getManagedRunMetaPath(key, dir);
    const streamPath = getManagedRunStreamPath(key, dir);

    const script = [
      `const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");`,
      `write({ type: "system", subtype: "status", status: "requesting" });`,
      `write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "第一段" } } });`,
      `setTimeout(() => {`,
      `  write({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", id: "call_1", name: "Bash", input: {} } } });`,
      `  write({ type: "assistant", message: { id: "msg_1", model: "claude-sonnet-4-6", content: [{ type: "text", text: "第一段" }, { type: "tool_use", id: "call_1", name: "Bash", input: { command: "echo ok" } }] } });`,
      `  write({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok", is_error: false }] } });`,
      `  write({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "完成！" } } });`,
      `  write({ type: "assistant", message: { id: "msg_2", model: "claude-sonnet-4-6", content: [{ type: "text", text: "完成！" }] } });`,
      `  write({ type: "result", is_error: false, result: "完成！" });`,
      `}, 60);`,
    ].join("\n");

    const now = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "claude",
        cwd: dir,
        prompt: "执行 echo ok",
        title: "执行 echo ok",
        cmd: process.execPath,
        args: ["-e", script],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "执行 echo ok", ts: now });

    let indexRefreshed = 0;
    const finalMeta = await runManagedLaunchWorker(metaPath, {
      refreshIndexFn: async () => {
        indexRefreshed++;
      },
    });

    expect(finalMeta?.status).toBe("done");
    expect(finalMeta?.exitCode).toBe(0);
    expect(finalMeta?.childPid).toBeGreaterThan(0);
    expect(indexRefreshed).toBe(1);

    const db = new SessionDatabase(dbPath);
    const live = db.getLiveSession(key);
    db.close();
    expect(live?.status).toBe("idle_online");
    expect(live?.pid).toBeUndefined();
    expect((live?.meta as any)?.currentActivity).toBeUndefined();
    expect((live?.meta as any)?.lastTurnSummary).toMatchObject({
      stopReason: "completed",
      toolCount: 1,
      model: "claude-sonnet-4-6",
    });

    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();
    const readRes = await bus.readSession({ sessionId: key });
    expect(readRes.ok).toBe(true);
    expect(readRes.status).toBe("idle_online");
    expect(readRes.turns).toHaveLength(4);
    expect(readRes.turns[2].tool).toMatchObject({
      toolName: "Bash",
      summary: "echo ok",
      status: "done",
      outputPreview: "ok",
    });
    expect(readRes.turns[3].text).toBe("完成！");
  });

  it("[P0-1] binds Codex thread.started alias while preserving requested sessionId in bus.readSession (Hub 502 guard)", async () => {
    const dir = makeTmpDir("e2e-worker-codex-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const tempKey = "codex:managed-temp-001";
    const realThreadId = "0194-live-codex-999";
    const realKey = `codex:${realThreadId}`;
    const metaPath = getManagedRunMetaPath(tempKey, dir);
    const streamPath = getManagedRunStreamPath(tempKey, dir);

    const script = [
      `const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");`,
      `w({ type: "thread.started", thread_id: "${realThreadId}" });`,
      `w({ type: "item.started", item: { id: "cmd_1", type: "command_execution", command: "pwd" } });`,
      `w({ type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "pwd", aggregated_output: "${dir.replace(/\\/g, "\\\\")}", exit_code: 0, status: "completed" } });`,
      `w({ type: "item.updated", item: { id: "msg_1", type: "agent_message", text: "Done checking" } });`,
      `w({ type: "item.completed", item: { id: "msg_1", type: "agent_message", text: "Done checking pwd." } });`,
    ].join("\n");

    const now = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: tempKey,
        client: "codex",
        cwd: dir,
        prompt: "check pwd",
        title: "check pwd",
        cmd: process.execPath,
        args: ["-e", script],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "check pwd", ts: now });

    const finalMeta = await runManagedLaunchWorker(metaPath, { refreshIndexFn: async () => {} });
    expect(finalMeta?.status).toBe("done");
    expect(finalMeta?.aliasedSessionKey).toBe(realKey);

    const db = new SessionDatabase(dbPath);
    expect(db.getLiveSession(realKey)?.status).toBe("idle_online");
    expect(db.getLiveSession(tempKey)).toBeNull();
    db.close();

    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    // Requesting via pre-alias managed ID MUST return exact requested sessionId so Hub Go never 502s!
    const viaOld = await bus.readSession({ sessionId: tempKey });
    const viaReal = await bus.readSession({ sessionId: realKey });
    expect(viaOld.ok).toBe(true);
    expect(viaOld.sessionId).toBe(tempKey);
    expect(viaReal.ok).toBe(true);
    expect(viaReal.sessionId).toBe(realKey);
    expect(viaOld.turns).toEqual(viaReal.turns);
    expect(viaReal.turns.map((t) => t.role)).toEqual(["user", "tool", "assistant"]);
    expect(viaReal.turns[2].text).toBe("Done checking pwd.");
  });

  it("[P0-2] escalates SIGINT -> SIGTERM -> SIGKILL against a stubborn child ignoring SIGINT & SIGTERM via a real worker process", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir("e2e-worker-escalation-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const key = "grok:stubborn-cancel-1";
    const metaPath = getManagedRunMetaPath(key, dir);
    const streamPath = getManagedRunStreamPath(key, dir);

    // Child stubbornly ignores BOTH SIGINT and SIGTERM; only SIGKILL can stop it!
    const stubbornChildScript = `
      process.on("SIGINT", () => {});
      process.on("SIGTERM", () => {});
      process.stdout.write("ignoring signals\\n");
      setInterval(() => {}, 1000);
    `;
    const now = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "grok",
        cwd: dir,
        prompt: "stubborn job",
        title: "stubborn job",
        cmd: process.execPath,
        args: ["-e", stubbornChildScript],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "stubborn job", ts: now });

    // Spawn a real separate worker process whose cmdline contains `_run-worker` & runFilePath
    const workerModulePath = join(import.meta.dir, "..", "src", "mesh", "managed-runs.ts");
    const workerDriver = `
      import { runManagedLaunchWorker } from ${JSON.stringify(workerModulePath)};
      await runManagedLaunchWorker(${JSON.stringify(metaPath)}, {
        refreshIndexFn: async () => {},
        cancelTermDelayMs: 80,
        cancelKillDelayMs: 120,
      });
    `;
    const workerProc = spawn(
      process.execPath,
      ["-e", workerDriver, "--", "_run-worker", metaPath],
      { stdio: "ignore" },
    );
    const workerExited = new Promise<number | null>((r) => workerProc.on("close", (code) => r(code)));

    // Wait until real worker spawned the stubborn child
    let liveMeta: ManagedRunMeta | null = null;
    for (let i = 0; i < 60; i++) {
      liveMeta = readManagedRunMeta(key, dir);
      if (liveMeta?.childPid && liveMeta.workerPid === workerProc.pid) break;
      await Bun.sleep(25);
    }
    expect(liveMeta?.workerPid).toBe(workerProc.pid);
    expect(liveMeta?.childPid).toBeGreaterThan(0);
    const stubbornPid = liveMeta!.childPid!;
    expect(isProcessAlive(stubbornPid)).toBe(true);

    // Pause via pauseOrCancelSession -> sends SIGTERM to workerPid -> worker escalates SIGINT -> SIGTERM -> SIGKILL!
    const pauseRes = await pauseOrCancelSession({
      dbPath,
      takoHome: dir,
      resolvedKey: key,
      candidateBridgeKeys: [key],
      action: "pause",
      targetSession: null,
      liveRow: null,
      isLiveAlive: () => false,
      markCompleted: async () => {},
    });
    expect(pauseRes.ok).toBe(true);
    expect(pauseRes.driver).toBe("process_signal");

    const exitCode = await workerExited;
    expect(exitCode).toBe(0);
    expect(isProcessAlive(stubbornPid)).toBe(false);
    expect(readManagedRunMeta(key, dir)?.status).toBe("cancelled");

    const db = new SessionDatabase(dbPath);
    expect(db.getLiveSession(key)?.status).toBe("idle_online");
    db.close();
  });

  it("[P1-regression] disk-cancelled + persistMetaSafely + SIGTERM still escalates quickly to SIGKILL a stubborn child", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir("e2e-worker-disk-cancel-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const key = "codex:managed-temp-cancel-1";
    const realThreadId = "0199-disk-cancel-1";
    const realKey = `codex:${realThreadId}`;
    const metaPath = getManagedRunMetaPath(key, dir);
    const streamPath = getManagedRunStreamPath(key, dir);

    // Stubborn child ignores SIGINT/SIGTERM and emits thread.started after 250ms, which makes the
    // worker call bindRealSessionKey -> persistMetaSafely while the run is already cancelled on disk.
    const stubbornScript = `
      process.on("SIGINT", () => {});
      process.on("SIGTERM", () => {});
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: ${JSON.stringify(realThreadId)} }) + "\\n");
      }, 250);
      setInterval(() => {}, 1000);
    `;
    const now = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "codex",
        cwd: dir,
        prompt: "stubborn disk cancel",
        title: "stubborn disk cancel",
        cmd: process.execPath,
        args: ["-e", stubbornScript],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        timeoutMs: 5000,
        takoHome: dir,
        dbPath,
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "stubborn disk cancel", ts: now });

    const workerModulePath = join(import.meta.dir, "..", "src", "mesh", "managed-runs.ts");
    const workerDriver = `
      import { runManagedLaunchWorker } from ${JSON.stringify(workerModulePath)};
      await runManagedLaunchWorker(${JSON.stringify(metaPath)}, {
        refreshIndexFn: async () => {},
        cancelTermDelayMs: 60,
        cancelKillDelayMs: 80,
      });
    `;
    const workerProc = spawn(
      process.execPath,
      ["-e", workerDriver, "--", "_run-worker", metaPath],
      { stdio: "ignore" },
    );
    const workerExited = new Promise<number | null>((r) => workerProc.on("close", (code) => r(code)));

    let stubbornPid: number | undefined;
    try {
      let liveMeta: ManagedRunMeta | null = null;
      const spawnDeadline = Date.now() + 3_000;
      while (Date.now() < spawnDeadline) {
        liveMeta = readManagedRunMeta(key, dir);
        if (liveMeta?.childPid && liveMeta.workerPid === workerProc.pid) break;
        await Bun.sleep(25);
      }
      expect(liveMeta?.workerPid).toBe(workerProc.pid);
      stubbornPid = liveMeta!.childPid!;
      expect(stubbornPid).toBeGreaterThan(0);
      expect(isProcessAlive(stubbornPid)).toBe(true);

      // Simulate pause-session persisting `cancelled` on disk right after signaling the worker.
      const cancelledMeta = readManagedRunMeta(key, dir)!;
      cancelledMeta.status = "cancelled";
      cancelledMeta.updatedAt = Date.now();
      writeManagedRunMetaSync(cancelledMeta, dir, metaPath);

      // Wait until the worker's persistMetaSafely observed the disk cancellation (aliased key written).
      let aliasedMeta: ManagedRunMeta | null = null;
      const aliasDeadline = Date.now() + 3_000;
      while (Date.now() < aliasDeadline) {
        aliasedMeta = readManagedRunMeta(key, dir);
        if (aliasedMeta?.aliasedSessionKey === realKey) break;
        await Bun.sleep(25);
      }
      expect(aliasedMeta?.aliasedSessionKey).toBe(realKey);
      expect(aliasedMeta?.status).toBe("cancelled");

      const signaledAt = Date.now();
      // persistMetaSafely may already have started escalation and let the worker exit; tolerate ESRCH.
      sendSignalIgnoringMissing(workerProc.pid!, "SIGTERM");
      const exitCode = await Promise.race([
        workerExited,
        Bun.sleep(3_500).then(() => "timed-out" as const),
      ]);
      const elapsedMs = Date.now() - signaledAt;
      expect(exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(2_500);
      expect(isProcessAlive(stubbornPid)).toBe(false);
      expect(readManagedRunMeta(key, dir)?.status).toBe("cancelled");
    } finally {
      killQuietly(stubbornPid);
      killQuietly(workerProc.pid);
    }
  });

  it("[P2-regression] pre-cancelled and spawn-failure early returns do not leak SIGINT/SIGTERM listeners", async () => {
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");

    // 1) Pre-cancelled run on disk: returns immediately without spawning.
    const dir1 = makeTmpDir("e2e-worker-pre-cancelled-");
    const dbPath1 = join(dir1, "session-index", "sessions.db");
    const key1 = "grok:pre-cancelled-1";
    const metaPath1 = getManagedRunMetaPath(key1, dir1);
    const now1 = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key1,
        client: "grok",
        cwd: dir1,
        prompt: "already cancelled",
        title: "already cancelled",
        cmd: process.execPath,
        args: ["-e", "process.exit(0)"],
        status: "cancelled",
        startedAt: now1,
        updatedAt: now1,
        takoHome: dir1,
        dbPath: dbPath1,
      },
      dir1,
      metaPath1,
    );
    const preCancelled = await runManagedLaunchWorker(metaPath1, { refreshIndexFn: async () => {} });
    expect(preCancelled?.status).toBe("cancelled");
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);

    // 2) Spawn failure: child process errors out and finalize cleans up listeners.
    const dir2 = makeTmpDir("e2e-worker-spawn-fail-");
    const dbPath2 = join(dir2, "session-index", "sessions.db");
    const key2 = "grok:spawn-fail-1";
    const metaPath2 = getManagedRunMetaPath(key2, dir2);
    const now2 = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key2,
        client: "grok",
        cwd: dir2,
        prompt: "missing binary",
        title: "missing binary",
        cmd: join(dir2, "definitely-missing-binary-xyz"),
        args: [],
        status: "starting",
        startedAt: now2,
        updatedAt: now2,
        takoHome: dir2,
        dbPath: dbPath2,
      },
      dir2,
      metaPath2,
    );
    const failed = await runManagedLaunchWorker(metaPath2, { refreshIndexFn: async () => {} });
    expect(failed?.status).toBe("error");
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });

  it("[P0-2-regression] handles SIGTERM arriving immediately after workerPid is published (startup race)", async () => {
    if (process.platform === "win32") return;
    const dir = makeTmpDir("e2e-worker-early-sigterm-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const key = "grok:early-sigterm-1";
    const metaPath = getManagedRunMetaPath(key, dir);
    const streamPath = getManagedRunStreamPath(key, dir);

    const stubbornChildScript = `
      process.on("SIGINT", () => {});
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    `;
    const now = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "grok",
        cwd: dir,
        prompt: "early cancel",
        title: "early cancel",
        cmd: process.execPath,
        args: ["-e", stubbornChildScript],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "early cancel", ts: now });

    const workerModulePath = join(import.meta.dir, "..", "src", "mesh", "managed-runs.ts");
    const workerDriver = `
      import { runManagedLaunchWorker } from ${JSON.stringify(workerModulePath)};
      await runManagedLaunchWorker(${JSON.stringify(metaPath)}, {
        refreshIndexFn: async () => {},
        cancelTermDelayMs: 60,
        cancelKillDelayMs: 80,
      });
    `;
    const workerProc = spawn(
      process.execPath,
      ["-e", workerDriver, "--", "_run-worker", metaPath],
      { stdio: "ignore" },
    );
    const workerExited = new Promise<number | null>((r) => workerProc.on("close", (code) => r(code)));

    let childPid: number | undefined;
    try {
      // Signal as soon as workerPid is published — BEFORE childPid exists.
      let liveMeta: ManagedRunMeta | null = null;
      const publishDeadline = Date.now() + 3_000;
      while (Date.now() < publishDeadline) {
        liveMeta = readManagedRunMeta(key, dir);
        if (liveMeta?.workerPid === workerProc.pid) break;
        await Bun.sleep(5);
      }
      expect(liveMeta?.workerPid).toBe(workerProc.pid);
      sendSignalIgnoringMissing(workerProc.pid!, "SIGTERM");

      const exitCode = await Promise.race([
        workerExited,
        Bun.sleep(3_500).then(() => "timed-out" as const),
      ]);
      expect(exitCode).toBe(0);
      const finalMeta = readManagedRunMeta(key, dir);
      childPid = finalMeta?.childPid;
      expect(finalMeta?.status).toBe("cancelled");
      if (childPid) {
        expect(isProcessAlive(childPid)).toBe(false);
      }
    } finally {
      killQuietly(childPid ?? readManagedRunMeta(key, dir)?.childPid);
      killQuietly(workerProc.pid);
    }
  });

  it("[P1-3 & P1-4] handles in-stream emittedError with exit 0 as error, and finalizes even if a grandchild holds stdout FD open", async () => {
    const dir = makeTmpDir("e2e-worker-err-and-fd-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const now = Date.now();

    // 1. P1-4: Claude emits result(is_error=true) then exits 0 -> MUST mark status="error" with lastErrorMessage
    const errKey = "claude:in-stream-err-exit0";
    const errMetaPath = getManagedRunMetaPath(errKey, dir);
    const errStreamPath = getManagedRunStreamPath(errKey, dir);
    writeManagedRunMetaSync(
      {
        sessionKey: errKey,
        client: "claude",
        cwd: dir,
        prompt: "trigger rate limit",
        title: "trigger rate limit",
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "Quota exceeded on upstream" }) + "\\n"); process.exit(0);`,
        ],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      errMetaPath,
    );
    appendManagedStreamEventSync(errStreamPath, { type: "user", text: "trigger rate limit", ts: now });

    const errFinal = await runManagedLaunchWorker(errMetaPath, { refreshIndexFn: async () => {} });
    expect(errFinal?.status).toBe("error");
    expect(errFinal?.error).toBe("Quota exceeded on upstream");
    expect(errFinal?.exitCode).toBe(1);

    // 2. P1-3: Child spawns a background grandchild inheriting stdout/stderr FDs and exits immediately
    if (process.platform !== "win32") {
      const fdKey = "grok:grandchild-fd-leak";
      const fdMetaPath = getManagedRunMetaPath(fdKey, dir);
      const fdStreamPath = getManagedRunStreamPath(fdKey, dir);
      const pidOutFile = join(dir, "grandchild.pid");
      const leakScript = `
        import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const gc = spawn("sleep", ["30"], { detached: true, stdio: "inherit" });
        writeFileSync(${JSON.stringify(pidOutFile)}, String(gc.pid));
        gc.unref();
        process.stdout.write("main finished\\n");
        process.exit(0);
      `;
      writeManagedRunMetaSync(
        {
          sessionKey: fdKey,
          client: "grok",
          cwd: dir,
          prompt: "spawn bg helper",
          title: "spawn bg helper",
          cmd: process.execPath,
          args: ["-e", leakScript],
          status: "starting",
          startedAt: now,
          updatedAt: now,
          takoHome: dir,
          dbPath,
        },
        dir,
        fdMetaPath,
      );
      appendManagedStreamEventSync(fdStreamPath, { type: "user", text: "spawn bg helper", ts: now });

      const t0 = Date.now();
      const fdFinal = await runManagedLaunchWorker(fdMetaPath, {
        refreshIndexFn: async () => {},
        exitCloseGraceMs: 120,
      });
      const elapsed = Date.now() - t0;

      // Clean up the sleep grandchild immediately
      try {
        const gcPid = Number.parseInt(await Bun.file(pidOutFile).text(), 10);
        if (gcPid > 1) process.kill(gcPid, "SIGKILL");
      } catch {}

      expect(elapsed).toBeLessThan(3_000);
      expect(fdFinal?.status).toBe("done");

      // P2-2: Recently completed grok run (no native transcript) stays visible in bus.listSessions()!
      const bus = new MeshBus({ dbPath, takoHome: dir });
      (bus as any).lastRefreshAt = Date.now();
      const db = new SessionDatabase(dbPath);
      db.deleteLiveSession(fdKey); // even if live row expired/absent
      db.close();
      const listed = await bus.listSessions({ client: "grok" });
      expect(listed.some((s) => s.sessionId === fdKey)).toBe(true);
    }
  });

  it("triggers old Switch fast-path async launch on non-git dir via launchMeshSession", async () => {
    const dir = makeTmpDir("switch-fastpath-");
    const dbPath = join(dir, "sessions.db");
    let capturedArgs: string[] = [];

    const res = await launchMeshSession({
      client: "claude",
      cwd: dir,
      prompt: "Quick check",
      isolateWorktree: true,
      name: "task-a1b2c3d4",
      takoHome: dir,
      dbPath,
      workerSpawner: (_runFile, meta) => {
        capturedArgs = meta.args;
        return { pid: process.pid };
      },
    });

    expect(res.ok).toBe(true);
    expect(res.async).toBe(true);
    expect(res.running).toBe(true);
    expect(res.worktreeCreated).toBe(false);
    expect(capturedArgs).toContain("stream-json");
    expect(capturedArgs).toContain("--include-partial-messages");
  });

  it("handles agy JSON envelope reply & error, _run-worker CLI subcommand, and >24h run cleanup", async () => {
    const dir = makeTmpDir("e2e-worker-agy-misc-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const now = Date.now();

    const agyTempKey = "agy:managed-agy-ok";
    const agyRealId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
    const agyOkMetaPath = getManagedRunMetaPath(agyTempKey, dir);
    const agyOkStreamPath = getManagedRunStreamPath(agyTempKey, dir);
    writeManagedRunMetaSync(
      {
        sessionKey: agyTempKey,
        client: "agy",
        cwd: dir,
        prompt: "say hi",
        title: "say hi",
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write(JSON.stringify({ conversation_id: "${agyRealId}", status: "SUCCESS", response: "Hello from AGY!" }) + "\\n");`,
        ],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      agyOkMetaPath,
    );
    appendManagedStreamEventSync(agyOkStreamPath, { type: "user", text: "say hi", ts: now });

    const okMeta = await runManagedLaunchWorker(agyOkMetaPath, { refreshIndexFn: async () => {} });
    expect(okMeta?.status).toBe("done");
    expect(okMeta?.aliasedSessionKey).toBe(`agy:${agyRealId}`);
    const agyTurns = readManagedRunTurns(`agy:${agyRealId}`, dir)!;
    expect(agyTurns.turns.map((t) => `${t.role}:${t.text}`)).toEqual([
      "user:say hi",
      "assistant:Hello from AGY!",
    ]);

    const agyErrKey = "agy:managed-agy-err";
    const agyErrMetaPath = getManagedRunMetaPath(agyErrKey, dir);
    const agyErrStreamPath = getManagedRunStreamPath(agyErrKey, dir);
    writeManagedRunMetaSync(
      {
        sessionKey: agyErrKey,
        client: "agy",
        cwd: dir,
        prompt: "fail please",
        title: "fail please",
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write(JSON.stringify({ status: "ERROR", error: { message: "Quota exhausted" } }) + "\\n");`,
        ],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      agyErrMetaPath,
    );
    appendManagedStreamEventSync(agyErrStreamPath, { type: "user", text: "fail please", ts: now });

    const errMeta = await runManagedLaunchWorker(agyErrMetaPath, { refreshIndexFn: async () => {} });
    expect(errMeta?.status).toBe("error");
    expect(errMeta?.error).toBe("Quota exhausted");
    const errTurns = readManagedRunTurns(agyErrKey, dir)!;
    expect(errTurns.runtimeHint.lastTurnSummary?.stopReason).toBe("error");
    expect(errTurns.turns.some((t) => t.text.includes("Quota exhausted"))).toBe(true);

    expect(await runMeshCommand(["_run-worker"])).toBe(1);

    const runsDir = resolveManagedRunsDir(dir);
    const oldFile = join(runsDir, "old_session.json");
    const oldPidFile = join(runsDir, "old_session.worker.pid");
    const protectedOldFile = join(runsDir, "keep_me.json");
    writeFileSync(oldFile, "{}\n", "utf8");
    writeFileSync(oldPidFile, "12345\n", "utf8");
    writeFileSync(protectedOldFile, "{}\n", "utf8");
    const staleDate = new Date(Date.now() - 26 * 60 * 60_000);
    utimesSync(oldFile, staleDate, staleDate);
    utimesSync(oldPidFile, staleDate, staleDate);
    utimesSync(protectedOldFile, staleDate, staleDate);

    const removed = cleanupExpiredManagedRuns(runsDir, new Set(["keep_me"]));
    expect(removed).toBe(2);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(oldPidFile)).toBe(false);
    expect(existsSync(protectedOldFile)).toBe(true);
  });

  it("[P1-regression] never overwrites idle_online back to running when finalize emits agy reply during slow refreshIndexFn", async () => {
    const dir = makeTmpDir("e2e-worker-agy-final-timer-race-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const now = Date.now();
    const agyTempKey = "agy:managed-agy-race-check";
    const agyRealId = "88888888-9999-4aaa-8bbb-cccccccccccc";
    const agyRealKey = `agy:${agyRealId}`;
    const metaPath = getManagedRunMetaPath(agyTempKey, dir);
    const streamPath = getManagedRunStreamPath(agyTempKey, dir);

    writeManagedRunMetaSync(
      {
        sessionKey: agyTempKey,
        client: "agy",
        cwd: dir,
        prompt: "fast reply",
        title: "fast reply",
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write(JSON.stringify({ conversation_id: "${agyRealId}", status: "SUCCESS", response: "Quick AGY reply" }) + "\\n");`,
        ],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "fast reply", ts: now });

    // Default 250ms activityThrottleMs + 350ms refreshIndexFn would trigger any leaked liveFlushTimer
    // before runManagedLaunchWorker resolves.
    const finalMeta = await runManagedLaunchWorker(metaPath, {
      refreshIndexFn: async () => {
        await Bun.sleep(350);
      },
    });
    expect(finalMeta?.status).toBe("done");
    expect(finalMeta?.aliasedSessionKey).toBe(agyRealKey);

    const db = new SessionDatabase(dbPath);
    const live = db.getLiveSession(agyRealKey);
    db.close();
    expect(live?.status).toBe("idle_online");
    expect(live?.pid).toBeUndefined();
    expect((live?.meta as any)?.workerPid).toBeUndefined();
    expect((live?.meta as any)?.currentActivity).toBeUndefined();
    expect((live?.meta as any)?.lastTurnSummary?.stopReason).toBe("completed");
  });

  it("never misattributes Tako Switch control plane or unknown callers to an unrelated agent session, preserves Claude model on resume, and parses --no-envelope", () => {
    const sessions = [
      {
        key: "agy:eda0a84e-c032-4a1a-9483-4aacfe20d65c",
        nativeId: "eda0a84e-c032-4a1a-9483-4aacfe20d65c",
        source: "agy" as const,
        cwd: "/Users/dev/surgeonfish",
        updatedAt: Date.now(),
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "hi",
        sourcePath: "/tmp/transcript.jsonl",
        resumeCapability: "direct" as const,
      },
    ];
    // Control plane (Tako Switch) must NEVER match an agent session
    expect(
      matchCallerToSession(
        {
          pid: 9999,
          ancestorPids: [9999],
          isControlPlane: true,
          cwd: "/Users/dev/surgeonfish",
        },
        sessions,
        new Map(),
      ),
    ).toBeUndefined();
    // Caller with no detectedClient and no live PID match must NOT blindly guess by cwd
    expect(
      matchCallerToSession(
        {
          pid: 9998,
          ancestorPids: [9998],
          cwd: "/Users/dev/surgeonfish",
        },
        sessions,
        new Map(),
      ),
    ).toBeUndefined();
    // Actual detected AGY client in same cwd still matches
    expect(
      matchCallerToSession(
        {
          pid: 9997,
          ancestorPids: [9997],
          detectedClient: "agy",
          cwd: "/Users/dev/surgeonfish",
        },
        sessions,
        new Map(),
      )?.key,
    ).toBe("agy:eda0a84e-c032-4a1a-9483-4aacfe20d65c");

    // parseMeshChatArgs supports no_envelope / --no-envelope / --raw
    expect(
      parseMeshChatArgs(["--stdin-json"], {
        session_id: "claude:1",
        message: "Kimi",
        no_envelope: true,
      }).noEnvelope,
    ).toBe(true);
    expect(
      parseMeshChatArgs(["--session", "claude:1", "--message", "Kimi", "--raw"]).noEnvelope,
    ).toBe(true);

    // Claude headless resume preserves valid session.model and rejects synthetic/malicious values
    const claudeWithKimi = buildHeadlessResumeCommand(
      {
        key: "claude:11111111-2222-4333-8444-555555555555",
        nativeId: "11111111-2222-4333-8444-555555555555",
        source: "claude",
        model: "workbuddy-ai/kimi-k3.2-flash",
        cwd: "/tmp",
        updatedAt: 1,
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "",
        sourcePath: "/tmp/s.jsonl",
        resumeCapability: "direct",
      },
      "Kimi",
    );
    expect(claudeWithKimi?.args).toEqual([
      "--resume",
      "11111111-2222-4333-8444-555555555555",
      "--model",
      "kimi-k3.2-flash",
      "-p",
      "Kimi",
    ]);

    const claudeBadModel = buildHeadlessResumeCommand(
      {
        key: "claude:11111111-2222-4333-8444-555555555555",
        nativeId: "11111111-2222-4333-8444-555555555555",
        source: "claude",
        model: "<synthetic>",
        cwd: "/tmp",
        updatedAt: 1,
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "",
        sourcePath: "/tmp/s.jsonl",
        resumeCapability: "direct",
      },
      "hello",
    );
    expect(claudeBadModel?.args).not.toContain("--model");
  });
});
