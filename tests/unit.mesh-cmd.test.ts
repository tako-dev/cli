import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  parseMeshChatArgs,
  parseMeshLaunchArgs,
  parseMeshReadArgs,
  runMeshCommand,
} from "../src/mesh/cmd";
import {
  buildHeadlessLaunchCommand,
  createIsolatedWorktree,
  diffNewAgyConversationId,
  launchMeshSession,
  normalizeMeshClient,
  parseAgyHeadlessOutput,
  resolveGitRepoRoot,
  sanitizeWorktreeSlug,
  snapshotAgyBrainIds,
} from "../src/mesh/launcher";
import { MeshBus } from "../src/mesh/bus";

const tempDirs: string[] = [];

function makeTmpDir(prefix = "tako-mesh-cmd-test-"): string {
  const dir = join(tmpdir(), `${prefix}${crypto.randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): { repoRoot: string; headCommit: string } {
  const parent = makeTmpDir("tako-git-parent-");
  const repoRoot = join(parent, "demo-repo");
  mkdirSync(repoRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoRoot });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoRoot });
  writeFileSync(join(repoRoot, "README.md"), "# Demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoRoot });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoRoot });
  const headCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  return { repoRoot, headCommit };
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    const wtContainer = join(dirname(d), ".mesh-worktrees");
    if (existsSync(wtContainer)) {
      rmSync(wtContainer, { recursive: true, force: true });
    }
    rmSync(d, { recursive: true, force: true });
  }
});

function writeFakeCli(binDir: string, name: string, jsBody: string): void {
  const scriptPath = join(binDir, `${name}-mock.js`);
  writeFileSync(scriptPath, jsBody, "utf8");
  if (process.platform === "win32") {
    writeFileSync(
      join(binDir, `${name}.cmd`),
      `@echo off\r\n"${process.execPath}" "%~dp0\\${name}-mock.js" %*\r\n`,
      "utf8",
    );
  } else {
    const binPath = join(binDir, name);
    writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
    chmodSync(binPath, 0o755);
  }
}

describe("tako mesh client normalization & worktree metadata", () => {
  it("normalizes antigravity -> agy and claude-code -> claude", () => {
    expect(normalizeMeshClient("antigravity")).toBe("agy");
    expect(normalizeMeshClient("Antigravity")).toBe("agy");
    expect(normalizeMeshClient("claude-code")).toBe("claude");
    expect(normalizeMeshClient("CLAUDE-CODE")).toBe("claude");
    expect(normalizeMeshClient("codex")).toBe("codex");
    expect(normalizeMeshClient("dsh-tako")).toBe("dsh-tako");
  });

  it("returns repoRoot and baseCommit and handles branch checkout conflict with 4-char suffix", () => {
    const { repoRoot, headCommit } = initTempGitRepo();

    const wt1 = createIsolatedWorktree(repoRoot, "task-abcdef12");
    expect(wt1.branchName).toBe("mesh/task-abcdef12");
    expect(realpathSync(wt1.repoRoot)).toBe(realpathSync(repoRoot));
    expect(wt1.baseCommit).toBe(headCommit);
    expect(existsSync(wt1.worktreePath)).toBe(true);

    // Creating another isolated worktree with the same slug must NOT fail with already checked out
    const wt2 = createIsolatedWorktree(repoRoot, "task-abcdef12");
    expect(wt2.branchName).toMatch(/^mesh\/task-abcdef12-[0-9a-f]{4}$/);
    expect(wt2.branchName).not.toBe(wt1.branchName);
    expect(realpathSync(wt2.repoRoot)).toBe(realpathSync(repoRoot));
    expect(wt2.baseCommit).toBe(headCommit);
    expect(existsSync(wt2.worktreePath)).toBe(true);
    expect(wt2.worktreePath).not.toBe(wt1.worktreePath);

    // Cleanup worktrees cleanly inside repo
    execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", wt1.worktreePath]);
    execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", wt2.worktreePath]);
  });

  it("degrades gracefully on non-git directory when isolateWorktree=true while keeping Git repo errors intact", async () => {
    const plainDir = makeTmpDir("non-git-");
    expect(resolveGitRepoRoot(plainDir)).toBeUndefined();
    expect(() => createIsolatedWorktree(plainDir, "task-1")).toThrow(/Git 仓库/);

    // Mock `agy` binary on PATH to verify full non-git graceful degradation + agy JSON sessionId extraction
    const fakeBinDir = makeTmpDir("fake-agy-bin-");
    const fakeConvId = "5b730a6a-d94f-4cf4-9b7f-892424970f5b";
    writeFakeCli(
      fakeBinDir,
      "agy",
      `console.log(JSON.stringify({ conversation_id: ${JSON.stringify(fakeConvId)}, status: "SUCCESS", response: "OK\\n" }));\n`,
    );

    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ""}`;
    try {
      const res = await launchMeshSession({
        client: "antigravity",
        cwd: plainDir,
        prompt: "Reply with OK",
        mode: "headless",
        isolateWorktree: true,
      });
      expect(res.ok).toBe(true);
      expect(res.client).toBe("agy");
      expect(res.worktreeCreated).toBe(false);
      expect(res.cwd).toBe(plainDir);
      expect(res.sessionId).toBe(`agy:${fakeConvId}`);
      expect(res.replyText).toBe("OK");
    } finally {
      process.env.PATH = prevPath;
    }

    // Inside a real Git repo whose worktree creation fails (e.g. empty repo without HEAD), error must still surface
    const emptyRepo = makeTmpDir("empty-git-launch-");
    execFileSync("git", ["init", "-b", "main"], { cwd: emptyRepo });
    expect(resolveGitRepoRoot(emptyRepo)).toBeDefined();
    const emptyRes = await launchMeshSession({
      client: "antigravity",
      cwd: emptyRepo,
      prompt: "hello",
      mode: "headless",
      isolateWorktree: true,
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toContain("初始提交");
  });

  it("extracts agy headless sessionId from --output-format json and falls back to brain snapshot diff", async () => {
    const spec = buildHeadlessLaunchCommand("agy", "Reply OK", "gemini-4-carbon");
    expect(spec?.cmd).toBe("agy");
    expect(spec?.args).toEqual([
      "--model",
      "gemini-4-carbon",
      "--output-format",
      "json",
      "-p",
      "Reply OK",
    ]);

    // Clean JSON output
    expect(
      parseAgyHeadlessOutput(
        '{"conversation_id":"11111111-2222-4333-8444-555555555555","status":"SUCCESS","response":"OK\\n"}',
      ),
    ).toEqual({
      conversationId: "11111111-2222-4333-8444-555555555555",
      replyText: "OK",
    });

    // Multi-line pretty-printed JSON preceded by warning/banner lines
    const prettyWithBanner = [
      "[warn] experimental daemon flag enabled",
      "Connected to local server.",
      JSON.stringify(
        {
          conversation_id: "22222222-3333-4444-8555-666666666666",
          status: "SUCCESS",
          response: "Pretty Done\n",
          usage: { input_tokens: 10, output_tokens: 5 },
        },
        null,
        2,
      ),
    ].join("\n");
    expect(parseAgyHeadlessOutput(prettyWithBanner)).toEqual({
      conversationId: "22222222-3333-4444-8555-666666666666",
      replyText: "Pretty Done",
    });

    // Plain JSON model answer (not an AGY envelope) MUST remain intact as replyText
    const modelJson = '{"answer":42,"ok":true}';
    expect(parseAgyHeadlessOutput(modelJson)).toEqual({
      replyText: modelJson,
    });

    // Object-shaped error.message + envelope error flag + invalid whitespace conversation_id ignored
    expect(
      parseAgyHeadlessOutput(
        JSON.stringify({
          conversation_id: "bad id\nwith newline",
          status: "ERROR",
          error: { code: 429, message: "Quota exhausted" },
        }),
      ),
    ).toEqual({
      replyText: "",
      errorText: "Quota exhausted",
      isEnvelopeError: true,
    });

    // Non-JSON plain text fallback
    expect(parseAgyHeadlessOutput("plain answer")).toEqual({
      replyText: "plain answer",
    });

    // Snapshot diff fallback when agy outputs non-JSON plain text (single new dir, no cwd filter)
    const fakeHome = makeTmpDir("fake-agy-home-");
    const agyHome = join(fakeHome, ".gemini", "antigravity-cli");
    const brainDir = join(agyHome, "brain");
    const existingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const createdId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    mkdirSync(join(brainDir, existingId), { recursive: true });
    const before = snapshotAgyBrainIds(fakeHome);
    expect(before.has(existingId)).toBe(true);
    mkdirSync(join(brainDir, createdId), { recursive: true });
    expect(diffNewAgyConversationId(before, fakeHome)).toBe(createdId);
  });

  it("[P1-1] diffNewAgyConversationId filters subagents, matches target cwd strictly, and returns undefined on ambiguity", () => {
    const fakeHome = makeTmpDir("agy-diff-strict-");
    const agyHome = join(fakeHome, ".gemini", "antigravity-cli");
    const brainDir = join(agyHome, "brain");
    const projA = makeTmpDir("agy-proj-a-");
    const projB = makeTmpDir("agy-proj-b-");
    const projC = makeTmpDir("agy-proj-c-");
    mkdirSync(brainDir, { recursive: true });

    const before = snapshotAgyBrainIds(fakeHome);
    const mainA = "11111111-aaaa-4111-8111-111111111111";
    const subA = "22222222-aaaa-4222-8222-222222222222";
    const mainB = "33333333-bbbb-4333-8333-333333333333";

    mkdirSync(join(brainDir, mainA), { recursive: true });
    mkdirSync(join(brainDir, subA), { recursive: true });
    mkdirSync(join(brainDir, mainB, ".system_generated", "logs"), { recursive: true });
    // mainB has no summary entry; cwd lives only in transcript.jsonl head
    writeFileSync(
      join(brainDir, mainB, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({
        type: "SYSTEM_PROMPT",
        content: `Command Working Directory: ${realpathSync(projB)}`,
      })}\n`,
      "utf8",
    );

    // Populate conversation_summaries.db marking mainA as top-level in projA and subA as subagent in projA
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
      .run(mainA, "Main A", JSON.stringify([pathToFileURL(projA).href]), "", 0);
    sumDb
      .query(
        "INSERT INTO conversation_summaries(conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)",
      )
      .run(subA, "Sub A", JSON.stringify([pathToFileURL(projA).href]), mainA, 1);
    sumDb.close();

    // Filters out subA and matches mainA for projA
    expect(diffNewAgyConversationId(before, { home: fakeHome, cwd: projA })).toBe(mainA);
    // Matches mainB via transcript.jsonl head realpath normalization for projB
    expect(diffNewAgyConversationId(before, { home: fakeHome, cwd: projB })).toBe(mainB);
    // Non-matching cwd returns undefined (never guesses by mtime)
    expect(diffNewAgyConversationId(before, { home: fakeHome, cwd: projC })).toBeUndefined();
    // Without cwd, two top-level concurrent candidates (mainA + mainB) are ambiguous -> undefined
    expect(diffNewAgyConversationId(before, { home: fakeHome })).toBeUndefined();

    // Two concurrent top-level sessions in the SAME cwd -> ambiguous -> undefined
    const mainA2 = "44444444-aaaa-4444-8444-444444444444";
    mkdirSync(join(brainDir, mainA2, ".system_generated", "logs"), { recursive: true });
    writeFileSync(
      join(brainDir, mainA2, ".system_generated", "logs", "transcript.jsonl"),
      `${JSON.stringify({ cwd: projA })}\n`,
      "utf8",
    );
    expect(diffNewAgyConversationId(before, { home: fakeHome, cwd: projA })).toBeUndefined();
  });

  it("[P1-2 & P2] fails launchMeshSession when agy exits 0 with error envelope and supports knownRepoRoot in createIsolatedWorktree", async () => {
    const plainDir = makeTmpDir("agy-env-err-");
    const fakeBinDir = makeTmpDir("fake-agy-err-bin-");
    writeFakeCli(
      fakeBinDir,
      "agy",
      `console.log(JSON.stringify({ conversation_id: "55555555-6666-4777-8888-999999999999", status: "ERROR", error: { message: "Upstream quota exceeded" } }));\n`,
    );

    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ""}`;
    try {
      const res = await launchMeshSession({
        client: "agy",
        cwd: plainDir,
        prompt: "hi",
        mode: "headless",
      });
      expect(res.ok).toBe(false);
      expect(res.error).toBe("Upstream quota exceeded");
      expect(res.sessionId).toBe("agy:55555555-6666-4777-8888-999999999999");
    } finally {
      process.env.PATH = prevPath;
    }

    // P2: createIsolatedWorktree reuses knownRepoRoot cleanly
    const { repoRoot, headCommit } = initTempGitRepo();
    const wt = createIsolatedWorktree(repoRoot, "known-root-slug", repoRoot);
    expect(wt.baseCommit).toBe(headCommit);
    expect(wt.branchName).toBe("mesh/known-root-slug");
    execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", wt.worktreePath]);
  });

  it("returns structured Chinese error for unsupported headless clients without leaking worktrees", async () => {
    const { repoRoot } = initTempGitRepo();
    for (const c of ["gemini", "dsh-tako", "traex"]) {
      const res = await launchMeshSession({
        client: c,
        cwd: repoRoot,
        mode: "headless",
        prompt: "hi",
        isolateWorktree: true,
        name: `leak-check-${c}`,
      });
      expect(res.ok).toBe(false);
      expect(res.client).toBe(c);
      expect(res.worktreeCreated).toBeUndefined();
      expect(res.error).toContain("不支持");
      expect(res.error).toContain("chat");
    }
    const wtList = execFileSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
    });
    expect(wtList).not.toContain("leak-check-");
    const branches = execFileSync("git", ["-C", repoRoot, "branch", "--list", "mesh/*"], {
      encoding: "utf8",
    }).trim();
    expect(branches).toBe("");
  });

  it("sanitizes unsafe worktree branch slugs and rejects empty git repos with Chinese message", () => {
    expect(sanitizeWorktreeSlug("..foo..bar.lock", "fallback")).toBe("foo-bar");
    expect(sanitizeWorktreeSlug(".hidden.lock.", "fallback")).toBe("hidden");
    expect(sanitizeWorktreeSlug("..", "safe123")).toBe("safe123");

    const emptyRepo = makeTmpDir("empty-git-");
    execFileSync("git", ["init", "-b", "main"], { cwd: emptyRepo });
    expect(() => createIsolatedWorktree(emptyRepo, "task-1")).toThrow(/初始提交/);
  });
});

describe("tako mesh CLI --stdin-json and flag parsing", () => {
  it("parses launch args from stdin JSON and CLI overrides while leaving omitted mode undefined", () => {
    const parsedFromStdin = parseMeshLaunchArgs(["--stdin-json", "--json"], {
      client: "antigravity",
      cwd: "/tmp/demo",
      prompt: "fix tests",
      isolate_worktree: true,
      name: "task-12345678",
      timeout_ms: 300000,
    });
    expect(parsedFromStdin.client).toBe("agy");
    expect(parsedFromStdin.cwd).toBe("/tmp/demo");
    expect(parsedFromStdin.prompt).toBe("fix tests");
    expect(parsedFromStdin.mode).toBeUndefined();
    expect(parsedFromStdin.isolateWorktree).toBe(true);
    expect(parsedFromStdin.name).toBe("task-12345678");
    expect(parsedFromStdin.timeoutMs).toBe(300000);

    const parsedFromFlags = parseMeshLaunchArgs([
      "--client",
      "claude-code",
      "--cwd",
      "/tmp/repo",
      "--prompt",
      "refactor",
      "--isolate-worktree",
      "--name",
      "task-9999",
      "--timeout-ms",
      "180000",
      "--json",
    ]);
    expect(parsedFromFlags.client).toBe("claude");
    expect(parsedFromFlags.mode).toBeUndefined();
    expect(parsedFromFlags.isolateWorktree).toBe(true);
    expect(parsedFromFlags.timeoutMs).toBe(180000);
  });

  it("parses chat and read args from stdin JSON and CLI flags", () => {
    const chatFromStdin = parseMeshChatArgs(["--stdin-json", "--json"], {
      session_id: "claude:abc-123",
      message: "continue please",
      wait: false,
      timeout_ms: 60000,
    });
    expect(chatFromStdin).toEqual({
      sessionId: "claude:abc-123",
      message: "continue please",
      wait: false,
      timeoutMs: 60000,
    });

    const chatFromFlags = parseMeshChatArgs([
      "--session",
      "agy:xyz",
      "--message",
      "status?",
      "--wait",
      "--json",
    ]);
    expect(chatFromFlags).toEqual({
      sessionId: "agy:xyz",
      message: "status?",
      wait: true,
      timeoutMs: undefined,
    });

    const readFromStdin = parseMeshReadArgs(["--stdin-json", "--json"], {
      session_id: "codex:111",
      since_turn: 4,
      limit: 15,
    });
    expect(readFromStdin).toEqual({
      sessionId: "codex:111",
      sinceTurn: 4,
      limit: 15,
    });

    const readFromFlags = parseMeshReadArgs([
      "--session",
      "codex:222",
      "--since-turn",
      "7",
      "--json",
    ]);
    expect(readFromFlags).toEqual({
      sessionId: "codex:222",
      sinceTurn: 7,
      limit: undefined,
    });
  });

  it("outputs single-line JSON error via runMeshCommand for unsupported headless launch client", async () => {
    const dir = makeTmpDir("cli-launch-err-");
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const code = await runMeshCommand([
        "launch",
        "--client",
        "dsh-tako",
        "--mode",
        "headless",
        "--cwd",
        dir,
        "--prompt",
        "hi",
        "--json",
      ]);
      expect(code).toBe(1);
    } finally {
      console.log = origLog;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
    const json = JSON.parse(lines[0]);
    expect(json.ok).toBe(false);
    expect(json.client).toBe("dsh-tako");
    expect(json.error).toContain("chat");
  });

  it("catches unexpected errors in launch/chat/read and always emits single-line JSON", async () => {
    const origLaunch = MeshBus.prototype.launchSession;
    const origChat = MeshBus.prototype.chatSession;
    const origRead = MeshBus.prototype.readSession;
    const origLog = console.log;

    const lines: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    MeshBus.prototype.launchSession = async () => {
      throw new Error("boom\nlaunch");
    };
    MeshBus.prototype.chatSession = async () => {
      throw new Error("boom\nchat");
    };
    MeshBus.prototype.readSession = async () => {
      throw new Error("boom\nread");
    };

    try {
      expect(await runMeshCommand(["launch", "--client", "codex", "--cwd", "/tmp", "--json"])).toBe(1);
      expect(await runMeshCommand(["chat", "--session", "codex:1", "--message", "hi", "--json"])).toBe(1);
      expect(await runMeshCommand(["read", "--session", "codex:1", "--json"])).toBe(1);
    } finally {
      MeshBus.prototype.launchSession = origLaunch;
      MeshBus.prototype.chatSession = origChat;
      MeshBus.prototype.readSession = origRead;
      console.log = origLog;
    }

    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toContain("\n");
      const parsed = JSON.parse(line);
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain("boom");
    }
  });
});
