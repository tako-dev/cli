import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { saveMeshConfig } from "../src/mesh/config";
import {
  buildHeadlessLaunchCommand,
  diffNewCodexSessionId,
  launchMeshSession,
  snapshotCodexRolloutFiles,
} from "../src/mesh/launcher";
import { normalizeComparablePath } from "../src/mesh/path-normalize";
import { resolveMainRepoFromMeshWorktree } from "../src/mesh/resume-cwd";
import {
  escapeCmdExeArg,
  escapeCmdExeCommandPath,
  resolveCrossPlatformSpawn,
} from "../src/mesh/spawn-safe";
import {
  buildHeadlessResumeCommand,
  deliverMessageToSession,
  encodeClaudeProjectDir,
  resolveEffectiveResumeCwd,
  runSubprocessCapture,
  syncClaudeResumeSessionFile,
} from "../src/mesh/wakers";
import { parseCodexSessionText } from "../src/sessions/adapters/codex";
import { discoverNativeSessions } from "../src/sessions/discovery";
import type { UnifiedSession } from "../src/sessions/types";

const tempDirs: string[] = [];

function makeTmpDir(prefix = "tako-codex-win-"): string {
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

describe("1. Codex headless launch & resume command flags (with -- option terminator)", () => {
  it("builds codex exec with --skip-git-repo-check, opt-in bypass flag, and -- before prompt", () => {
    const defaultSpec = buildHeadlessLaunchCommand("codex", "-help", "gpt-5.5");
    expect(defaultSpec).toEqual({
      cmd: "codex",
      args: ["exec", "--skip-git-repo-check", "--model", "gpt-5.5", "--", "-help"],
      sessionKeyPrefix: "codex",
    });

    const skipPermsSpec = buildHeadlessLaunchCommand("codex", "--version", "gpt-5.5", {
      allowSkipPermissions: true,
    });
    expect(skipPermsSpec).toEqual({
      cmd: "codex",
      args: [
        "exec",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        "--model",
        "gpt-5.5",
        "--",
        "--version",
      ],
      sessionKeyPrefix: "codex",
    });
  });

  it("builds codex exec resume with official flag order and -- before positional id/message", () => {
    const dummyCodex: UnifiedSession = {
      key: "codex:01a29872-3358-75a0-a7bb-23300a7ca424",
      nativeId: "01a29872-3358-75a0-a7bb-23300a7ca424",
      source: "codex",
      cwd: "/tmp/work",
      updatedAt: 1,
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "",
      sourcePath: "/tmp/rollout.jsonl",
      resumeCapability: "direct",
    };

    const resumeDefault = buildHeadlessResumeCommand(dummyCodex, "-continue");
    expect(resumeDefault).toEqual({
      cmd: "codex",
      args: [
        "exec",
        "resume",
        "--skip-git-repo-check",
        "--",
        "01a29872-3358-75a0-a7bb-23300a7ca424",
        "-continue",
      ],
      cwd: "/tmp/work",
    });

    const resumeOptIn = buildHeadlessResumeCommand(dummyCodex, "apply patch", {
      allowSkipPermissions: true,
    });
    expect(resumeOptIn).toEqual({
      cmd: "codex",
      args: [
        "exec",
        "resume",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        "--",
        "01a29872-3358-75a0-a7bb-23300a7ca424",
        "apply patch",
      ],
      cwd: "/tmp/work",
    });
  });

  it("[P2-1] wait=false detached resume binds error listener and never throws unhandled ENOENT", async () => {
    const fakeTakoHome = makeTmpDir("waker-enoent-home-");
    const dummyCodex: UnifiedSession = {
      key: "codex:01a29872-3358-75a0-a7bb-23300a7ca424",
      nativeId: "01a29872-3358-75a0-a7bb-23300a7ca424",
      source: "codex",
      cwd: fakeTakoHome,
      updatedAt: 1,
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "",
      sourcePath: join(fakeTakoHome, "rollout.jsonl"),
      resumeCapability: "direct",
    };
    const prevPath = process.env.PATH;
    process.env.PATH = fakeTakoHome; // empty dir -> codex ENOENT
    try {
      const res = await deliverMessageToSession({
        session: dummyCodex,
        message: "ping",
        wait: false,
        takoHome: fakeTakoHome,
      });
      expect(res).toEqual({ ok: true, driver: "headless_resume", queued: true });
      await Bun.sleep(50); // allow async ENOENT event to fire safely
    } finally {
      process.env.PATH = prevPath;
    }
  });
});

describe("2. Codex rollout snapshot diff, cross-platform path normalization & CODEX_HOME discovery", () => {
  it("[P1-1] normalizes Windows extended prefixes (\\\\?\\, \\\\?\\UNC\\), slashes, trailing slash, and case identically", () => {
    const a = normalizeComparablePath("\\\\?\\C:\\Users\\Dev\\Work\\", "win32");
    const b = normalizeComparablePath("c:\\users\\dev\\work", "win32");
    const c = normalizeComparablePath("C:/Users/Dev/Work", "win32");
    expect(a).toBe("c:/users/dev/work");
    expect(b).toBe(a);
    expect(c).toBe(a);

    const unc1 = normalizeComparablePath("\\\\?\\UNC\\FileSrv\\Share\\Repo\\", "win32");
    const unc2 = normalizeComparablePath("\\\\filesrv\\share\\repo", "win32");
    expect(unc1).toBe("//filesrv/share/repo");
    expect(unc2).toBe(unc1);
  });

  it("[P1-2 & P1-3] filters all subthread variants, handles >256KB first line, prefers source=exec, and returns undefined on cwd-less ambiguity", () => {
    const fakeHome = makeTmpDir("codex-home-");
    const sessionsDay = join(fakeHome, ".codex", "sessions", "2026", "12", "24");
    mkdirSync(sessionsDay, { recursive: true });

    const projA = makeTmpDir("codex-proj-a-");
    const projB = makeTmpDir("codex-proj-b-");
    const projC = makeTmpDir("codex-proj-c-");

    const oldFile = join(sessionsDay, "rollout-2026-12-24T01-00-00-old.jsonl");
    writeFileSync(
      oldFile,
      `${JSON.stringify({ type: "session_meta", payload: { id: "old-id", cwd: projA } })}\n`,
      "utf8",
    );
    const before = snapshotCodexRolloutFiles({ home: fakeHome });

    // Subthreads across all 4 markers MUST be skipped even with newer mtimes
    const subPayloads = [
      { id: "sub-parent", parent_thread_id: "root-1", cwd: projA, source: "exec" },
      { id: "sub-fork", forked_from_id: "root-1", cwd: projA, source: "exec" },
      { id: "sub-src-obj", cwd: projA, source: { subagent: { kind: "review" } } },
      { id: "sub-src-str", cwd: projA, source: "subagent_worker" },
      { id: "sub-thread-src", cwd: projA, thread_source: { subagent: true } },
    ];
    for (const [idx, payload] of subPayloads.entries()) {
      const f = join(sessionsDay, `rollout-sub-${idx}.jsonl`);
      writeFileSync(f, `${JSON.stringify({ type: "session_meta", payload })}\n`, "utf8");
    }

    // Parallel IDE (vscode) session in projA with NEWER mtime
    const vscodeId = "01a29900-1111-7000-8000-111111111111";
    const vscodeFile = join(sessionsDay, `rollout-vscode-${vscodeId}.jsonl`);
    writeFileSync(
      vscodeFile,
      `${JSON.stringify({ type: "session_meta", payload: { id: vscodeId, cwd: realpathSync(projA), source: "vscode" } })}\n`,
      "utf8",
    );

    // Real codex exec session in projA with >300KB base_instructions on line 1 (exceeds 256KB!) and OLDER mtime
    const execId = "01a29900-2222-7000-8000-222222222222";
    const execFile = join(sessionsDay, `rollout-exec-${execId}.jsonl`);
    const hugeInstructions = "I".repeat(310_000);
    const execText = [
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: execId,
          cwd: realpathSync(projA),
          source: "exec",
          base_instructions: hugeInstructions,
        },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      }),
    ].join("\n");
    writeFileSync(execFile, execText, "utf8");
    expect(parseCodexSessionText(execText, execFile)?.session.nativeId).toBe(execId);

    const older = new Date(Date.now() - 20_000);
    const newer = new Date(Date.now() + 20_000);
    utimesSync(execFile, older, older);
    utimesSync(vscodeFile, newer, newer);

    // Must prefer source === "exec" over newer parallel vscode session AND handle >256KB line 1
    expect(diffNewCodexSessionId(before, { home: fakeHome, cwd: projA })).toBe(execId);

    // Another exec session in projB
    const execBId = "01a29900-3333-7000-8000-333333333333";
    const execBFile = join(sessionsDay, `rollout-execb-${execBId}.jsonl`);
    writeFileSync(
      execBFile,
      [
        JSON.stringify({ type: "session_meta", payload: { id: execBId, source: "exec" } }),
        JSON.stringify({ type: "turn_context", payload: { cwd: realpathSync(projB), model: "gpt-5.5" } }),
      ].join("\n"),
      "utf8",
    );

    expect(diffNewCodexSessionId(before, { home: fakeHome, cwd: projB })).toBe(execBId);
    expect(diffNewCodexSessionId(before, { home: fakeHome, cwd: projC })).toBeUndefined();

    // Without cwd, two top-level exec candidates (projA + projB) are ambiguous -> undefined
    expect(diffNewCodexSessionId(before, { home: fakeHome })).toBeUndefined();
  });

  it("[P1-4] discoverNativeSessions honors process.env.CODEX_HOME", async () => {
    const customCodexHome = makeTmpDir("discovery-codex-home-");
    const sessDir = join(customCodexHome, "sessions", "2026", "12", "24");
    mkdirSync(sessDir, { recursive: true });
    const rolloutPath = join(sessDir, "rollout-2026-12-24T07-00-00-custom-id.jsonl");
    writeFileSync(
      rolloutPath,
      `${JSON.stringify({ type: "session_meta", payload: { id: "custom-codex-home-id", cwd: "/tmp/demo" } })}\n`,
      "utf8",
    );

    const prevCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = customCodexHome;
    try {
      const discovered = await discoverNativeSessions();
      expect(discovered.some((c) => c.source === "codex" && c.path === rolloutPath)).toBe(true);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it("captures codex:<nativeId> end-to-end in launchMeshSession on non-git workspace with allowSkipPermissions", async () => {
    const workspace = makeTmpDir("codex-nongit-ws-");
    const fakeTakoHome = makeTmpDir("codex-tako-home-");
    const fakeCodexHome = makeTmpDir("codex-env-home-");
    const fakeBinDir = makeTmpDir("codex-fake-bin-");
    const expectedId = "01a29abc-def0-7123-8456-7890abcdef12";

    await saveMeshConfig(
      {
        enabled: true,
        deviceId: "test-dev",
        allowSkipPermissions: true,
      },
      fakeTakoHome,
    );

    const argsCapturePath = join(fakeBinDir, "captured-args.txt");
    writeFakeCli(
      fakeBinDir,
      "codex",
      `import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
writeFileSync(${JSON.stringify(argsCapturePath)}, process.argv.slice(2).join("\\n") + "\\n", "utf8");
const sessDir = join(process.env.CODEX_HOME || "", "sessions", "2026", "12", "24");
mkdirSync(sessDir, { recursive: true });
writeFileSync(
  join(sessDir, "rollout-2026-12-24T06-00-00-${expectedId}.jsonl"),
  JSON.stringify({ type: "session_meta", payload: { id: ${JSON.stringify(expectedId)}, cwd: realpathSync(process.cwd()), source: "exec" } }) + "\\n",
  "utf8",
);
console.log("CODEX_OK");
`,
    );

    const prevPath = process.env.PATH;
    const prevCodexHome = process.env.CODEX_HOME;
    process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ""}`;
    process.env.CODEX_HOME = fakeCodexHome;
    try {
      const res = await launchMeshSession({
        client: "codex",
        cwd: workspace,
        prompt: "-reply CODEX_OK",
        model: "gpt-5.5",
        mode: "headless",
        isolateWorktree: true,
        takoHome: fakeTakoHome,
      });
      expect(res.ok).toBe(true);
      expect(res.client).toBe("codex");
      expect(res.worktreeCreated).toBe(false);
      expect(res.sessionId).toBe(`codex:${expectedId}`);
      expect(res.replyText).toBe("CODEX_OK");

      const capturedArgs = (await Bun.file(argsCapturePath).text()).trim().split("\n");
      expect(capturedArgs).toEqual([
        "exec",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        "--model",
        "gpt-5.5",
        "--",
        "-reply CODEX_OK",
      ]);
    } finally {
      process.env.PATH = prevPath;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });
});

describe("3. Cross-platform Windows .cmd safe spawn resolution (P0-1 & P0-2 hardening)", () => {
  it("passes commands untouched on POSIX platforms", () => {
    const spec = resolveCrossPlatformSpawn("codex", ["exec", "hello & whoami\nline2"], {
      platform: "darwin",
    });
    expect(spec).toEqual({
      cmd: "codex",
      args: ["exec", "hello & whoami\nline2"],
    });
  });

  it("[P0-2] unwraps npm/pnpm .cmd shims, ignores REM/:: comments, preserves node flags & explicit absolute runtime path", () => {
    const npmDir = "C:\\Users\\dev\\AppData\\Roaming\\npm";
    const codexCmd = `${npmDir}\\codex.cmd`;
    const codexJs = `${npmDir}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    const claudeCmd = `${npmDir}\\claude.cmd`;
    const claudeJs = `${npmDir}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    const decoyJs = `${npmDir}\\decoy.js`;
    const pathNode = "C:\\Program Files\\nodejs\\node.exe";
    const pinnedNode = "D:\\nvm\\v22.14.0\\node.exe";

    const vfs: Record<string, string> = {
      [codexCmd]: [
        "@ECHO off",
        `REM old script "%dp0%\\decoy.js"`,
        `:: comment "%~dp0\\decoy.js"`,
        `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*`,
      ].join("\r\n"),
      [codexJs]: "// codex entry",
      [decoyJs]: "// decoy",
      [claudeCmd]: [
        "@ECHO off",
        `REM comment "%~dp0\\decoy.js"`,
        `"${pinnedNode}" --no-warnings --max-old-space-size=4096 "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*`,
      ].join("\r\n"),
      [claudeJs]: "// claude entry",
      [pathNode]: "MZ",
      [pinnedNode]: "MZ",
    };

    const env = { PATH: `${npmDir};C:\\Program Files\\nodejs` };
    const existsFn = (p: string) => Object.prototype.hasOwnProperty.call(vfs, p);
    const readFn = (p: string) => vfs[p];
    const maliciousPrompt = 'fix & calc.exe | echo %PATH% "quoted"\nsecond line';

    const codexResolved = resolveCrossPlatformSpawn("codex", ["exec", maliciousPrompt], {
      platform: "win32",
      env,
      existsSync: existsFn,
      readFileSync: readFn,
    });
    expect(codexResolved).toEqual({
      cmd: pathNode,
      args: [codexJs, "exec", maliciousPrompt],
    });

    const claudeResolved = resolveCrossPlatformSpawn("claude", ["-p", maliciousPrompt], {
      platform: "win32",
      env,
      existsSync: existsFn,
      readFileSync: readFn,
    });
    expect(claudeResolved).toEqual({
      cmd: pinnedNode,
      args: ["--no-warnings", "--max-old-space-size=4096", claudeJs, "-p", maliciousPrompt],
    });
  });

  it("[P0-2] unwraps native .exe wrapper .cmd shims directly without cmd.exe", () => {
    const binDir = "C:\\Users\\dev\\AppData\\Local\\codex";
    const wrapperCmd = `${binDir}\\codex.cmd`;
    const nativeExe = `${binDir}\\vendor\\codex.exe`;
    const vfs: Record<string, string> = {
      [wrapperCmd]: `@echo off\r\n"%~dp0\\vendor\\codex.exe" %*\r\n`,
      [nativeExe]: "MZ",
    };

    const resolved = resolveCrossPlatformSpawn("codex", ["exec", "--", "multi\nline & prompt"], {
      platform: "win32",
      env: { PATH: binDir },
      existsSync: (p) => Object.prototype.hasOwnProperty.call(vfs, p),
      readFileSync: (p) => vfs[p],
    });
    expect(resolved).toEqual({
      cmd: nativeExe,
      args: ["exec", "--", "multi\nline & prompt"],
    });
  });

  it("respects PATH directory precedence and prefers .exe over .cmd in the same directory", () => {
    const dir1 = "C:\\tools\\bin";
    const dir2 = "C:\\npm\\bin";
    const vfs = new Set([`${dir1}\\codex.exe`, `${dir1}\\codex.cmd`, `${dir2}\\codex.exe`]);
    const spec = resolveCrossPlatformSpawn("codex", ["exec", "hi"], {
      platform: "win32",
      env: { PATH: `${dir1};${dir2}` },
      existsSync: (p) => vfs.has(p),
      readFileSync: () => "",
    });
    expect(spec).toEqual({
      cmd: `${dir1}\\codex.exe`,
      args: ["exec", "hi"],
    });
  });

  it("[P0-1] quotes command path with plain double quotes (never ^\") separately from cmd.exe argument escaping", () => {
    const spacedBatch = "C:\\Program Files (x86)\\Custom Tools\\tool.cmd";
    const vfs: Record<string, string> = {
      [spacedBatch]: "@echo off\r\necho custom\r\n",
    };
    const spec = resolveCrossPlatformSpawn("tool", ["hello & whoami | %PATH%"], {
      platform: "win32",
      env: {
        PATH: "C:\\Program Files (x86)\\Custom Tools",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      existsSync: (p) => Object.prototype.hasOwnProperty.call(vfs, p),
      readFileSync: (p) => vfs[p],
    });
    expect(spec.cmd).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(spec.windowsVerbatimArguments).toBe(true);
    expect(spec.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    // Command path MUST be plain double-quoted ("C:\Program Files (x86)\Custom Tools\tool.cmd"), NEVER ^"..."^"
    expect(spec.args[3].startsWith(`""${spacedBatch}" `)).toBe(true);
    expect(spec.args[3]).not.toContain(`^"${spacedBatch}`);
    // Arguments still get full cross-spawn metacharacter escaping
    expect(spec.args[3]).toContain("^&");
    expect(spec.args[3]).toContain("^|");
    expect(spec.args[3]).toContain("^%PATH^%");

    // Dangerous command paths rejected explicitly
    expect(() => escapeCmdExeCommandPath("C:\\bad&dir\\tool.cmd")).toThrow(/forbidden/i);
    expect(() => escapeCmdExeCommandPath("C:\\bad%PATH%\\tool.cmd")).toThrow(/forbidden/i);
    expect(() => escapeCmdExeCommandPath('C:\\bad"dir\\tool.cmd')).toThrow(/forbidden/i);
    expect(() => escapeCmdExeCommandPath("C:\\bad\ndir\\tool.cmd")).toThrow(/forbidden/i);

    // Multiline / NUL arguments rejected explicitly
    expect(() => escapeCmdExeArg("line1\nwhoami")).toThrow(/multiline/i);
    expect(() => escapeCmdExeArg("line1\r\nwhoami")).toThrow(/multiline/i);
    expect(() => escapeCmdExeArg("bad\0arg")).toThrow(/multiline/i);
  });
});

describe("4. Deleted worktree resume cwd fallback & Claude Code JSONL migration", () => {
  it("resolves deleted .mesh-worktrees/<repo>-<slug> back to the main Git repo (preferring .git & longest prefix)", () => {
    const parent = makeTmpDir("resume-wt-parent-");
    const decoyDir = join(parent, "demo");
    const mainRepo = join(parent, "demo-git-repo");
    mkdirSync(decoyDir, { recursive: true });
    mkdirSync(join(mainRepo, ".git"), { recursive: true });

    const deletedWorktree = join(parent, ".mesh-worktrees", "demo-git-repo-task-123");
    expect(existsSync(deletedWorktree)).toBe(false);

    expect(resolveEffectiveResumeCwd(deletedWorktree)).toBe(mainRepo);

    // P1-1: rejects "." / ".." wtDirName and blocks traversal / symlink escapes in subPathSegments
    expect(resolveMainRepoFromMeshWorktree(`${parent}/.mesh-worktrees/..`)).toBeUndefined();
    expect(resolveMainRepoFromMeshWorktree(`${parent}/.mesh-worktrees/.`)).toBeUndefined();
    expect(resolveEffectiveResumeCwd(`${parent}/.mesh-worktrees/..`)).toBe(parent);
    expect(resolveEffectiveResumeCwd(`${parent}/.mesh-worktrees/.`)).toBe(parent);
    const outsideDir = makeTmpDir("resume-wt-outside-");
    const escapeLink = join(mainRepo, "escape-link");
    if (process.platform !== "win32") {
      symlinkSync(outsideDir, escapeLink);
      // Symlink pointing outside bestRepo must NOT be followed; falls back to bestRepo
      expect(resolveEffectiveResumeCwd(`${deletedWorktree}/escape-link`)).toBe(mainRepo);
    }
    // ".." traversal inside subPathSegments falls back to bestRepo rather than escaping
    expect(resolveEffectiveResumeCwd(`${deletedWorktree}/../demo`)).toBe(mainRepo);

    // Non-worktree deleted nested path walks up to nearest existing parent
    const deletedNested = join(parent, "gone-a", "gone-b", "gone-c");
    expect(resolveEffectiveResumeCwd(deletedNested)).toBe(parent);

    // Missing cwd falls back to fallbackHome
    expect(resolveEffectiveResumeCwd(undefined, parent)).toBe(parent);
  });

  it("[P1-2] enforces nativeId whitelist, COPYFILE_EXCL no-overwrite semantics, Windows encodeClaudeProjectDir, and comparable same-cwd skip", () => {
    const parent = makeTmpDir("claude-sync-hardening-");
    const mainRepo = join(parent, "repo");
    mkdirSync(join(mainRepo, ".git"), { recursive: true });
    const fakeClaudeDir = makeTmpDir("claude-cfg-hardening-");
    const srcJsonl = join(parent, "src.jsonl");
    writeFileSync(srcJsonl, '{"old":true}\n', "utf8");

    // Rejects invalid nativeIds: ".", "..", leading dot, slashes, NUL
    for (const badId of [".", "..", ".hidden", "../evil", "a/b", "a\\b", "bad\0id", ""]) {
      expect(
        syncClaudeResumeSessionFile({
          session: { source: "claude", nativeId: badId, cwd: join(parent, "gone"), sourcePath: srcJsonl },
          effectiveCwd: mainRepo,
          claudeConfigDir: fakeClaudeDir,
        }),
      ).toBeUndefined();
    }

    // Comparable same-cwd (e.g. trailing slash / symlink alias) skips sync cleanly
    expect(
      syncClaudeResumeSessionFile({
        session: { source: "claude", nativeId: "valid-id-1", cwd: `${mainRepo}/`, sourcePath: srcJsonl },
        effectiveCwd: realpathSync(mainRepo),
        claudeConfigDir: fakeClaudeDir,
      }),
    ).toBeUndefined();

    // COPYFILE_EXCL: existing target file is NEVER overwritten
    const validId = "valid-session-99";
    const targetDir = join(fakeClaudeDir, "projects", encodeClaudeProjectDir(mainRepo));
    const targetPath = join(targetDir, `${validId}.jsonl`);
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(targetPath, '{"newer_turn":true}\n', "utf8");
    const kept = syncClaudeResumeSessionFile({
      session: { source: "claude", nativeId: validId, cwd: join(parent, "gone"), sourcePath: srcJsonl },
      effectiveCwd: mainRepo,
      claudeConfigDir: fakeClaudeDir,
    });
    expect(kept).toBe(targetPath);
    expect(readFileSync(targetPath, "utf8")).toBe('{"newer_turn":true}\n');

    // Windows encodeClaudeProjectDir strips \\?\ prefix & non-root trailing slash without POSIX resolve corruption
    const winEnc1 = encodeClaudeProjectDir("\\\\?\\C:\\Users\\Dev\\Work\\", "win32");
    const winEnc2 = encodeClaudeProjectDir("C:/Users/Dev/Work/", "win32");
    expect(winEnc1).toBe("C--Users-Dev-Work");
    expect(winEnc2).toBe("C--Users-Dev-Work");
    expect(winEnc1).not.toContain(process.cwd().replace(/[^A-Za-z0-9]/g, "-"));
  });

  it("syncs Claude session JSONL to encoded main-repo project dir (copy-not-move, 0600) and avoids ENOENT in runSubprocessCapture & deliverMessageToSession", async () => {
    const parent = makeTmpDir("claude-resume-fallback-");
    const mainRepo = join(parent, "demo-git-repo");
    mkdirSync(join(mainRepo, ".git"), { recursive: true });
    const deletedWorktree = join(parent, ".mesh-worktrees", "demo-git-repo-task-999");

    const fakeClaudeConfigDir = makeTmpDir("claude-config-dir-");
    const sid = "11111111-2222-4333-8444-555555555555";
    const oldProjDir = join(fakeClaudeConfigDir, "projects", encodeClaudeProjectDir(deletedWorktree));
    mkdirSync(oldProjDir, { recursive: true });
    const oldJsonlPath = join(oldProjDir, `${sid}.jsonl`);
    const sampleTranscript = `${JSON.stringify({
      type: "user",
      sessionId: sid,
      cwd: deletedWorktree,
      message: { role: "user", content: "round 1" },
    })}\n`;
    writeFileSync(oldJsonlPath, sampleTranscript, "utf8");

    // 1. Direct syncClaudeResumeSessionFile unit check
    const syncedPath = syncClaudeResumeSessionFile({
      session: {
        source: "claude",
        nativeId: sid,
        cwd: deletedWorktree,
        sourcePath: oldJsonlPath,
      },
      effectiveCwd: mainRepo,
      claudeConfigDir: fakeClaudeConfigDir,
    });
    const expectedTarget = join(
      fakeClaudeConfigDir,
      "projects",
      encodeClaudeProjectDir(mainRepo),
      `${sid}.jsonl`,
    );
    expect(syncedPath).toBe(expectedTarget);
    expect(existsSync(expectedTarget)).toBe(true);
    expect(readFileSync(expectedTarget, "utf8")).toBe(sampleTranscript);
    // Original file preserved (copy-not-move)
    expect(existsSync(oldJsonlPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(expectedTarget).mode & 0o777).toBe(0o600);
    }

    // 2. runSubprocessCapture with deleted worktree cwd MUST NOT fail with ENOENT
    if (process.platform !== "win32") {
      const cap = await runSubprocessCapture("/bin/pwd", [], deletedWorktree, 5_000, "claude");
      expect(cap.ok).toBe(true);
      expect(realpathSync(cap.stdout)).toBe(realpathSync(mainRepo));
    }

    // 3. Full deliverMessageToSession E2E for deleted worktree Claude session
    const fakeClaudeConfigDir2 = makeTmpDir("claude-config-dir-e2e-");
    const fakeBinDir = makeTmpDir("fake-claude-bin-");
    const fakeTakoHome = makeTmpDir("fake-tako-home-");
    writeFakeCli(
      fakeBinDir,
      "claude",
      `import { realpathSync } from "node:fs";
console.log("RESUMED_IN=" + realpathSync(process.cwd()));
`,
    );

    const session: UnifiedSession = {
      key: `claude:${sid}`,
      nativeId: sid,
      source: "claude",
      cwd: deletedWorktree,
      updatedAt: Date.now(),
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "round 1",
      sourcePath: oldJsonlPath,
      resumeCapability: "direct",
    };

    const prevPath = process.env.PATH;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ""}`;
    process.env.CLAUDE_CONFIG_DIR = fakeClaudeConfigDir2;
    try {
      const delivery = await deliverMessageToSession({
        session,
        message: "round 2 follow-up",
        wait: true,
        timeoutMs: 10_000,
        takoHome: fakeTakoHome,
      });
      expect(delivery.ok).toBe(true);
      expect(delivery.driver).toBe("headless_resume");
      expect(delivery.replyText).toBe(`RESUMED_IN=${realpathSync(mainRepo)}`);

      const migratedPath = join(
        fakeClaudeConfigDir2,
        "projects",
        encodeClaudeProjectDir(mainRepo),
        `${sid}.jsonl`,
      );
      expect(existsSync(migratedPath)).toBe(true);
    } finally {
      process.env.PATH = prevPath;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
    }
  });
});
