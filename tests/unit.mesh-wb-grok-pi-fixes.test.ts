import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshBus } from "../src/mesh/bus";
import { diffNewGrokSessionId, snapshotGrokSessionFiles } from "../src/mesh/grok-launch-output";
import { launchMeshSession } from "../src/mesh/launcher";
import {
  detectWorkBuddyAuthRequiredError,
  resolveWorkBuddyEffectiveModel,
} from "../src/mesh/live-probe";
import {
  appendManagedStreamEventSync,
  getManagedRunMetaPath,
  getManagedRunStreamPath,
  readManagedRunMeta,
  runManagedLaunchWorker,
  spawnDetachedManagedRun,
  writeManagedRunMetaSync,
} from "../src/mesh/managed-runs";
import { diffNewPiSessionId, snapshotPiSessionFiles } from "../src/mesh/pi-launch-output";
import { stripInternalModelPrefixes } from "../src/mesh/protocol";
import { buildMeshSessionViews } from "../src/mesh/runtime-state";
import { buildHeadlessResumeCommand } from "../src/mesh/wakers";
import {
  PARSER_VERSION as WORKBUDDY_PARSER_VERSION,
  parseWorkBuddySessionText,
} from "../src/sessions/adapters/workbuddy";
import { SessionDatabase } from "../src/sessions/database";
import { discoverNativeSessions } from "../src/sessions/discovery";
import { indexSessionCandidates } from "../src/sessions/indexer";
import { SESSION_PARSERS } from "../src/sessions/registry";
import type { UnifiedSession } from "../src/sessions/types";

const tempDirs: string[] = [];

function makeTmpDir(prefix = "tako-wb-grok-pi-"): string {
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

describe("Bug 1: WorkBuddy internal model prefix stripping, adapter requestModelId & login wall detection", () => {
  it("strips nested internal channel prefixes while preserving external provider prefixes", () => {
    expect(stripInternalModelPrefixes("workbuddy-ai/kimi-k3.2-flash")).toBe("kimi-k3.2-flash");
    expect(stripInternalModelPrefixes("custom-local:kimi-k3.2-flash")).toBe("kimi-k3.2-flash");
    expect(stripInternalModelPrefixes("custom-local:workbuddy-ai/kimi-k3.2-flash")).toBe("kimi-k3.2-flash");
    expect(stripInternalModelPrefixes("tako-internal/claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(stripInternalModelPrefixes("antigravity-internal:gemini-3-pro")).toBe("gemini-3-pro");
    expect(stripInternalModelPrefixes("kiro/claude-opus-5.5")).toBe("kiro/claude-opus-5.5");
    expect(stripInternalModelPrefixes("tako/grok-4.6")).toBe("tako/grok-4.6");
    expect(stripInternalModelPrefixes("<synthetic>")).toBeUndefined();
    expect(stripInternalModelPrefixes("workbuddy-ai/")).toBeUndefined();
    expect(stripInternalModelPrefixes("custom-local:")).toBeUndefined();
  });

  it("maps internal-prefixed models to custom-local:<bareId> in resolveWorkBuddyEffectiveModel", () => {
    const fakeHome = makeTmpDir("wb-models-");
    mkdirSync(join(fakeHome, ".workbuddy"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".workbuddy", "models.json"),
      JSON.stringify({
        models: [
          { id: "kimi-k3.2-flash", name: "Tako / kimi-k3.2-flash" },
          { id: "claude-sonnet-4-6", name: "Tako / claude-sonnet-4-6" },
        ],
      }),
      "utf8",
    );

    const prevEnv = process.env.TAKO_WORKBUDDY_DEFAULT_MODEL;
    try {
      delete process.env.TAKO_WORKBUDDY_DEFAULT_MODEL;
      expect(resolveWorkBuddyEffectiveModel("workbuddy-ai/kimi-k3.2-flash", fakeHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("custom-local:workbuddy-ai/kimi-k3.2-flash", fakeHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("tako-internal/kimi-k3.2-flash", fakeHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("antigravity-internal/kimi-k3.2-flash", fakeHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("custom-local:kimi-k3.2-flash", fakeHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("kimi-k3.2-flash", fakeHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      // Synthetic or bare internal prefix falls back cleanly to local default
      expect(resolveWorkBuddyEffectiveModel("<synthetic>", fakeHome)).toBe(
        "custom-local:claude-sonnet-4-6",
      );
      expect(resolveWorkBuddyEffectiveModel("workbuddy-ai/", fakeHome)).toBe(
        "custom-local:claude-sonnet-4-6",
      );

      // Env preferred model also strips internal prefixes
      process.env.TAKO_WORKBUDDY_DEFAULT_MODEL = "workbuddy-ai/kimi-k3.2-flash";
      expect(resolveWorkBuddyEffectiveModel(undefined, fakeHome)).toBe("custom-local:kimi-k3.2-flash");

      // Without models.json, custom-local:workbuddy-ai/... and workbuddy-ai/custom-local:... both normalize
      const emptyHome = makeTmpDir("wb-empty-home-");
      expect(resolveWorkBuddyEffectiveModel("custom-local:workbuddy-ai/kimi-k3.2-flash", emptyHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("workbuddy-ai/custom-local:kimi-k3.2-flash", emptyHome)).toBe(
        "custom-local:kimi-k3.2-flash",
      );
      expect(resolveWorkBuddyEffectiveModel("workbuddy-ai/kimi-k3.2-flash", emptyHome)).toBe(
        "kimi-k3.2-flash",
      );
    } finally {
      if (prevEnv === undefined) delete process.env.TAKO_WORKBUDDY_DEFAULT_MODEL;
      else process.env.TAKO_WORKBUDDY_DEFAULT_MODEL = prevEnv;
    }
  });

  it("prefers providerData.requestModelId in WorkBuddy adapter, strips internal prefixes, and bumps PARSER_VERSION", () => {
    const sid = "11111111-2222-4333-8444-555555555555";
    const linesWithRequestModel = [
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: "/tmp/wb-proj",
        timestamp: "2026-12-24T12:00:00Z",
        content: "hello",
        providerData: {
          model: "workbuddy-ai/kimi-k3.2-flash-upstream-alias",
          requestModelId: "custom-local:kimi-k3.2-flash",
        },
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        status: "completed",
        sessionId: sid,
        timestamp: "2026-12-24T12:00:02Z",
        content: [{ type: "text", text: "world" }],
        // Subsequent line only carries providerData.model without requestModelId: must NOT clobber requestModelId
        providerData: {
          model: "workbuddy-ai/kimi-k3.2-flash-upstream-alias",
        },
      }),
    ].join("\n");

    const parsed1 = parseWorkBuddySessionText(linesWithRequestModel, `/tmp/${sid}.jsonl`);
    expect(parsed1).not.toBeNull();
    expect(parsed1!.parserVersion).toBe(WORKBUDDY_PARSER_VERSION);
    expect(WORKBUDDY_PARSER_VERSION).toBeGreaterThanOrEqual(4);
    expect(SESSION_PARSERS.workbuddy.parserVersion).toBe(WORKBUDDY_PARSER_VERSION);
    expect(parsed1!.session.model).toBe("kimi-k3.2-flash");
    expect(parsed1!.runtimeHint?.lastTurnSummary?.model).toBe("kimi-k3.2-flash");

    // Fallback when requestModelId is absent still strips workbuddy-ai/ prefix
    const linesModelOnly = JSON.stringify({
      type: "message",
      role: "user",
      sessionId: sid,
      cwd: "/tmp/wb-proj",
      timestamp: "2026-12-24T12:00:00Z",
      content: "hello",
      providerData: { model: "workbuddy-ai/kimi-k3.2-flash" },
    });
    const parsed2 = parseWorkBuddySessionText(linesModelOnly, `/tmp/${sid}.jsonl`);
    expect(parsed2!.session.model).toBe("kimi-k3.2-flash");

    // [P1-5] Multi-turn model switch: Turn 1 has requestModelId, Turn 2 switches model with only providerData.model
    const multiTurnLines = [
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: "/tmp/wb-proj",
        timestamp: "2026-12-24T12:00:00Z",
        content: "turn 1 prompt",
        providerData: {
          requestModelId: "custom-local:kimi-k3.2-flash",
          model: "workbuddy-ai/kimi-k3.2-flash",
        },
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        status: "completed",
        sessionId: sid,
        timestamp: "2026-12-24T12:00:02Z",
        content: [{ type: "text", text: "turn 1 reply" }],
        providerData: { model: "workbuddy-ai/kimi-k3.2-flash" },
      }),
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: "/tmp/wb-proj",
        timestamp: "2026-12-24T12:01:00Z",
        content: "turn 2 switched model",
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        status: "completed",
        sessionId: sid,
        timestamp: "2026-12-24T12:01:03Z",
        content: [{ type: "text", text: "turn 2 reply" }],
        providerData: { model: "workbuddy-ai/claude-sonnet-4-6" },
      }),
    ].join("\n");
    const parsedSwitched = parseWorkBuddySessionText(multiTurnLines, `/tmp/${sid}.jsonl`);
    expect(parsedSwitched!.session.model).toBe("claude-sonnet-4-6");
    expect(parsedSwitched!.runtimeHint?.lastTurnSummary?.model).toBe("claude-sonnet-4-6");

    // If Turn 2 user was just sent with no model fields yet, fall back to Turn 1's requestModelId
    const turn2PendingModel = [
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: "/tmp/wb-proj",
        timestamp: "2026-12-24T12:00:00Z",
        content: "turn 1 prompt",
        providerData: { requestModelId: "custom-local:kimi-k3.2-flash" },
      }),
      JSON.stringify({
        type: "message",
        role: "user",
        sessionId: sid,
        cwd: "/tmp/wb-proj",
        timestamp: "2026-12-24T12:01:00Z",
        content: "turn 2 waiting",
      }),
    ].join("\n");
    expect(parseWorkBuddySessionText(turn2PendingModel, `/tmp/${sid}.jsonl`)!.session.model).toBe(
      "kimi-k3.2-flash",
    );
  });

  it("passes preferredModel and stripped custom-local model in wakers.ts for workbuddy, and uses sourcePath for pi", () => {
    const fakeHome = makeTmpDir("wb-waker-home-");
    mkdirSync(join(fakeHome, ".workbuddy"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".workbuddy", "models.json"),
      JSON.stringify({ models: [{ id: "kimi-k3.2-flash" }, { id: "gpt-5.4" }] }),
      "utf8",
    );

    const wbSession: UnifiedSession = {
      key: "workbuddy:11111111-2222-4333-8444-555555555555",
      nativeId: "11111111-2222-4333-8444-555555555555",
      source: "workbuddy",
      model: "workbuddy-ai/kimi-k3.2-flash",
      cwd: fakeHome,
      updatedAt: Date.now(),
      userMessageCount: 1,
      assistantMessageCount: 1,
      preview: "hi",
      sourcePath: join(fakeHome, "11111111-2222-4333-8444-555555555555.jsonl"),
      resumeCapability: "unsupported",
    };

    const fromSessionModel = buildHeadlessResumeCommand(wbSession, "follow up", {
      home: fakeHome,
      workbuddyCliEntry: "/fake/codebuddy-lite-wb.mjs",
    });
    expect(fromSessionModel?.args).toContain("--model");
    expect(fromSessionModel?.args[fromSessionModel.args.indexOf("--model") + 1]).toBe(
      "custom-local:kimi-k3.2-flash",
    );

    const fromPreferred = buildHeadlessResumeCommand(wbSession, "follow up", {
      home: fakeHome,
      workbuddyCliEntry: "/fake/codebuddy-lite-wb.mjs",
      preferredModel: "workbuddy-ai/gpt-5.4",
    });
    expect(fromPreferred?.args[fromPreferred.args.indexOf("--model") + 1]).toBe("custom-local:gpt-5.4");

    const ignoreSyntheticPreferred = buildHeadlessResumeCommand(wbSession, "follow up", {
      home: fakeHome,
      workbuddyCliEntry: "/fake/codebuddy-lite-wb.mjs",
      preferredModel: "<synthetic>",
    });
    expect(
      ignoreSyntheticPreferred?.args[ignoreSyntheticPreferred.args.indexOf("--model") + 1],
    ).toBe("custom-local:kimi-k3.2-flash");

    // Pi resume prefers existing sourcePath to avoid interactive global-fork prompt
    const piFile = join(fakeHome, "2026-12-24T12-00-00-000Z_01a0283b-b3d6-7b03-b37e-0498f8742df4.jsonl");
    writeFileSync(piFile, "{}\n", "utf8");
    const piExisting = buildHeadlessResumeCommand(
      {
        key: "pi:01a0283b-b3d6-7b03-b37e-0498f8742df4",
        nativeId: "01a0283b-b3d6-7b03-b37e-0498f8742df4",
        source: "pi",
        cwd: fakeHome,
        updatedAt: Date.now(),
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "hi",
        sourcePath: piFile,
        resumeCapability: "direct",
      },
      "next step",
    );
    expect(piExisting).toEqual({
      cmd: "pi",
      args: ["--session", piFile, "-p", "next step"],
      cwd: fakeHome,
    });

    // Pi resume falls back to nativeId when sourcePath is absent
    const piMissing = buildHeadlessResumeCommand(
      {
        key: "pi:01a0283b-b3d6-7b03-b37e-0498f8742df4",
        nativeId: "01a0283b-b3d6-7b03-b37e-0498f8742df4",
        source: "pi",
        cwd: fakeHome,
        updatedAt: Date.now(),
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "hi",
        sourcePath: join(fakeHome, "missing.jsonl"),
        resumeCapability: "direct",
      },
      "next step",
    );
    expect(piMissing).toEqual({
      cmd: "pi",
      args: ["--session", "01a0283b-b3d6-7b03-b37e-0498f8742df4", "-p", "next step"],
      cwd: fakeHome,
    });

    // Grok resume keeps --resume <nativeId> -p <message>
    const grokCmd = buildHeadlessResumeCommand(
      {
        key: "grok:01a0511f-64a7-7b51-b22a-2c642ccd20c1",
        nativeId: "01a0511f-64a7-7b51-b22a-2c642ccd20c1",
        source: "grok",
        cwd: fakeHome,
        updatedAt: Date.now(),
        userMessageCount: 1,
        assistantMessageCount: 1,
        preview: "hi",
        sourcePath: "",
        resumeCapability: "direct",
      },
      "next step",
    );
    expect(grokCmd).toEqual({
      cmd: "grok",
      args: ["--resume", "01a0511f-64a7-7b51-b22a-2c642ccd20c1", "-p", "next step"],
      cwd: fakeHome,
    });
  });

  it("detects WorkBuddy exit-0 Tencent login wall without false-positiving on short/long replies or truncated stdout", async () => {
    expect(
      detectWorkBuddyAuthRequiredError(
        "\x1b[31mAuthentication required. Please use /login command to sign in to your account\x1b[0m\n",
      ),
    ).toBe("Authentication required. Please use /login command to sign in to your account");

    // [P1-3] Standalone auth error preceded by >3 CLI warning lines MUST still be detected
    const manyWarningsPlusAuth = [
      "(node:12345) ExperimentalWarning: SQLite is an experimental feature",
      "(Use `node --trace-warnings ...` to show where the warning was created)",
      "[warn] MCP server timeout",
      "Warning: deprecated config field",
      "Warning 1: using fallback proxy",
      "Error: Authentication required. Please use /login command to sign in to your account.",
    ].join("\n");
    expect(detectWorkBuddyAuthRequiredError(manyWarningsPlusAuth)).toBe(
      "Error: Authentication required. Please use /login command to sign in to your account.",
    );

    // [P1-3] 1~3 line short assistant replies quoting the error message MUST NOT false-positive
    expect(
      detectWorkBuddyAuthRequiredError(
        "The CLI prints: Authentication required. Please use /login command to sign in to your account",
      ),
    ).toBeUndefined();
    expect(
      detectWorkBuddyAuthRequiredError(
        "When logged out, WorkBuddy outputs:\nAuthentication required. Please use /login command to sign in to your account",
      ),
    ).toBeUndefined();
    expect(
      detectWorkBuddyAuthRequiredError(
        "`Authentication required. Please use /login command to sign in to your account`",
      ),
    ).toBeUndefined();

    const normalLongReply = [
      "Here is how authentication errors are handled in the codebase:",
      "1. Check the response status.",
      "2. When CLI outputs `Authentication required. Please use /login command to sign in to your account`,",
      "   we prompt the user to reconfigure local models.",
    ].join("\n");
    expect(detectWorkBuddyAuthRequiredError(normalLongReply)).toBeUndefined();

    // [P1-3] Truncated >4KB stdout skips stdout check, while stderr auth error is still caught
    expect(
      detectWorkBuddyAuthRequiredError(
        "Authentication required. Please use /login command to sign in to your account\n",
        "",
        { stdoutTruncated: true },
      ),
    ).toBeUndefined();
    expect(
      detectWorkBuddyAuthRequiredError(
        "normal truncated output...",
        "Authentication required. Please use /login command to sign in to your account\n",
        { stdoutTruncated: true },
      ),
    ).toBe("Authentication required. Please use /login command to sign in to your account");

    // End-to-end managed worker test: exit 0 + login wall MUST fail with status="error"
    const dir = makeTmpDir("wb-worker-auth-wall-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const key = "workbuddy:99999999-1111-4222-8333-444444444444";
    const metaPath = getManagedRunMetaPath(key, dir);
    const streamPath = getManagedRunStreamPath(key, dir);
    const now = Date.now();
    writeManagedRunMetaSync(
      {
        sessionKey: key,
        client: "workbuddy",
        cwd: dir,
        prompt: "say hi",
        title: "say hi",
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write("Authentication required. Please use /login command to sign in to your account\\n"); process.exit(0);`,
        ],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
        preAssignedId: "99999999-1111-4222-8333-444444444444",
      },
      dir,
      metaPath,
    );
    appendManagedStreamEventSync(streamPath, { type: "user", text: "say hi", ts: now });

    const finalMeta = await runManagedLaunchWorker(metaPath, { refreshIndexFn: async () => {} });
    expect(finalMeta?.status).toBe("error");
    expect(finalMeta?.exitCode).toBe(1);
    expect(finalMeta?.error).toContain("Authentication required");

    // [P1-3] >4KB stdout containing the line in its tail/head must NOT fail when stdoutTruncated is triggered
    const bigKey = "workbuddy:99999999-1111-4222-8333-555555555555";
    const bigMetaPath = getManagedRunMetaPath(bigKey, dir);
    const bigStreamPath = getManagedRunStreamPath(bigKey, dir);
    writeManagedRunMetaSync(
      {
        sessionKey: bigKey,
        client: "workbuddy",
        cwd: dir,
        prompt: "explain auth wall",
        title: "explain auth wall",
        cmd: process.execPath,
        args: [
          "-e",
          `process.stdout.write("Authentication required. Please use /login command to sign in to your account\\n" + "x".repeat(5000) + "\\n"); process.exit(0);`,
        ],
        status: "starting",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
        preAssignedId: "99999999-1111-4222-8333-555555555555",
      },
      dir,
      bigMetaPath,
    );
    appendManagedStreamEventSync(bigStreamPath, { type: "user", text: "explain auth wall", ts: now });
    const bigFinal = await runManagedLaunchWorker(bigMetaPath, { refreshIndexFn: async () => {} });
    expect(bigFinal?.status).toBe("done");
  });
});

describe("Bug 2: Grok & Pi native session snapshot/diff, async late-binding & zero-duplicate cleanup", () => {
  it("snapshots and diffs Grok session IDs with cwd filtering, .cwd / summary.json / GROK_HOME support", () => {
    const fakeHome = makeTmpDir("grok-snap-home-");
    const projA = join(fakeHome, "proj-a");
    const projB = join(fakeHome, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    const oldId = "01a0511f-0000-7000-8000-000000000001";
    const oldDir = join(fakeHome, ".grok", "sessions", encodeURIComponent(projA), oldId);
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, "updates.jsonl"), "{}\n", "utf8");

    const before = snapshotGrokSessionFiles({ home: fakeHome });
    expect(before.size).toBe(1);

    // Create two new sessions in different cwds (one via hashed slug + .cwd, one via summary.json)
    const newIdA = "01a0511f-1111-7111-8111-111111111111";
    const groupA = join(fakeHome, ".grok", "sessions", "proj-a-hashed");
    const dirA = join(groupA, newIdA);
    mkdirSync(dirA, { recursive: true });
    writeFileSync(join(groupA, ".cwd"), `${projA}\n`, "utf8");
    writeFileSync(
      join(dirA, "updates.jsonl"),
      `${JSON.stringify({ method: "session/update", params: { sessionId: newIdA, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } } } })}\n`,
      "utf8",
    );

    const newIdB = "01a0511f-2222-7222-8222-222222222222";
    const dirB = join(fakeHome, ".grok", "sessions", "opaque-slug", newIdB);
    mkdirSync(dirB, { recursive: true });
    writeFileSync(join(dirB, "updates.jsonl"), "{}\n", "utf8");
    writeFileSync(join(dirB, "summary.json"), JSON.stringify({ info: { id: newIdB, cwd: projB } }), "utf8");

    expect(diffNewGrokSessionId(before, { home: fakeHome, cwd: projA })).toBe(newIdA);
    expect(diffNewGrokSessionId(before, { home: fakeHome, cwd: projB })).toBe(newIdB);
    // Ambiguous when cwd is omitted with >1 new sessions
    expect(diffNewGrokSessionId(before, { home: fakeHome })).toBeUndefined();

    // Verify GROK_HOME env support when home option is omitted
    const customGrokHome = makeTmpDir("custom-grok-home-");
    const prevGrokHome = process.env.GROK_HOME;
    try {
      process.env.GROK_HOME = customGrokHome;
      const beforeEnv = snapshotGrokSessionFiles();
      const envId = "01a0511f-3333-7333-8333-333333333333";
      const envDir = join(customGrokHome, "sessions", encodeURIComponent(projA), envId);
      mkdirSync(envDir, { recursive: true });
      writeFileSync(join(envDir, "updates.jsonl"), "{}\n", "utf8");
      expect(diffNewGrokSessionId(beforeEnv, { cwd: projA })).toBe(envId);
    } finally {
      if (prevGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = prevGrokHome;
    }
  });

  it("snapshots and diffs Pi session IDs with cwd filtering, fork exclusion & PI_CODING_AGENT_DIR discovery", async () => {
    const fakeHome = makeTmpDir("pi-snap-home-");
    const projA = join(fakeHome, "proj-a");
    const projB = join(fakeHome, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    const sessionsDir = join(fakeHome, ".pi", "agent", "sessions", "--proj-a--");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "2026-12-24T10-00-00-000Z_01a0283b-0000-7000-8000-000000000001.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "01a0283b-0000-7000-8000-000000000001", cwd: projA })}\n`,
      "utf8",
    );

    const before = snapshotPiSessionFiles({ home: fakeHome });
    expect(before.size).toBe(1);

    const newIdA = "01a0283b-1111-7111-8111-111111111111";
    const forkId = "01a0283b-ffff-7fff-8fff-ffffffffffff";
    const newIdB = "01a0283b-2222-7222-8222-222222222222";

    writeFileSync(
      join(sessionsDir, `2026-12-24T12-00-00-000Z_${newIdA}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id: newIdA, cwd: projA })}\n`,
      "utf8",
    );
    // Forked session in same cwd must be ignored
    writeFileSync(
      join(sessionsDir, `2026-12-24T12-00-01-000Z_${forkId}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id: forkId, cwd: projA, parentSession: newIdA })}\n`,
      "utf8",
    );
    const sessionsDirB = join(fakeHome, ".pi", "agent", "sessions", "--proj-b--");
    mkdirSync(sessionsDirB, { recursive: true });
    writeFileSync(
      join(sessionsDirB, `2026-12-24T12-00-02-000Z_${newIdB}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id: newIdB, cwd: projB })}\n`,
      "utf8",
    );

    expect(diffNewPiSessionId(before, { home: fakeHome, cwd: projA })).toBe(newIdA);
    expect(diffNewPiSessionId(before, { home: fakeHome, cwd: projB })).toBe(newIdB);
    expect(diffNewPiSessionId(before, { home: fakeHome })).toBeUndefined();

    // Verify PI_CODING_AGENT_DIR support in both diffNewPiSessionId and discoverNativeSessions
    const customAgentDir = makeTmpDir("custom-pi-agent-");
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const prevPiSessDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    try {
      delete process.env.PI_CODING_AGENT_SESSION_DIR;
      process.env.PI_CODING_AGENT_DIR = customAgentDir;
      const beforeEnv = snapshotPiSessionFiles();
      const envId = "01a0283b-3333-7333-8333-333333333333";
      const envDir = join(customAgentDir, "sessions", "--proj-a--");
      mkdirSync(envDir, { recursive: true });
      const envFile = join(envDir, `2026-12-24T12-05-00-000Z_${envId}.jsonl`);
      writeFileSync(
        envFile,
        `${JSON.stringify({ type: "session", version: 3, id: envId, cwd: projA })}\n`,
        "utf8",
      );
      expect(diffNewPiSessionId(beforeEnv, { cwd: projA })).toBe(envId);

      const discovered = await discoverNativeSessions();
      expect(discovered.some((c) => c.source === "pi" && c.path === envFile)).toBe(true);
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      if (prevPiSessDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = prevPiSessDir;
    }
  });

  it("late-binds real grok:<id> during async launch (<2s), cleans synthetic live row, and resolves aliases in bus list/read/chat", async () => {
    const dir = makeTmpDir("async-grok-e2e-");
    const grokHome = join(dir, "grok-home");
    const projCwd = join(dir, "workspace");
    mkdirSync(grokHome, { recursive: true });
    mkdirSync(projCwd, { recursive: true });
    const dbPath = join(dir, "session-index", "sessions.db");
    const realGrokId = "01a0511f-aaaa-7bbb-8ccc-dddddddddddd";

    const prevGrokHome = process.env.GROK_HOME;
    try {
      process.env.GROK_HOME = grokHome;

      // Child script creates native Grok session on disk after 60ms, outputs text, then exits at 220ms
      const grokSessionDir = join(grokHome, "sessions", encodeURIComponent(projCwd), realGrokId);
      const grokUpdatesPath = join(grokSessionDir, "updates.jsonl");
      const mockGrokScript = `
        import { mkdirSync, writeFileSync } from "node:fs";
        setTimeout(() => {
          mkdirSync(${JSON.stringify(grokSessionDir)}, { recursive: true });
          writeFileSync(${JSON.stringify(grokUpdatesPath)}, JSON.stringify({
            timestamp: Date.now(),
            method: "session/update",
            params: {
              sessionId: ${JSON.stringify(realGrokId)},
              update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "check grok" } }
            }
          }) + "\\n" + JSON.stringify({
            timestamp: Date.now(),
            method: "session/update",
            params: {
              sessionId: ${JSON.stringify(realGrokId)},
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "grok ready" } }
            }
          }) + "\\n");
          process.stdout.write("grok ready\\n");
        }, 60);
        setTimeout(() => process.exit(0), 220);
      `;

      let workerPromise: Promise<any> | undefined;
      let capturedSyntheticKey = "";

      const t0 = Date.now();
      const launchRes = await spawnDetachedManagedRun({
        client: "grok",
        cwd: projCwd,
        prompt: "check grok",
        cmd: process.execPath,
        args: ["-e", mockGrokScript],
        sessionKeyPrefix: "grok",
        takoHome: dir,
        dbPath,
        idWaitMs: 1_500,
        workerSpawner: (runFilePath, meta) => {
          capturedSyntheticKey = meta.sessionKey;
          workerPromise = runManagedLaunchWorker(runFilePath, {
            refreshIndexFn: async (targetDbPath) => {
              const db = new SessionDatabase(targetDbPath);
              try {
                if (existsSync(grokUpdatesPath)) {
                  const content = await Bun.file(grokUpdatesPath).text();
                  await indexSessionCandidates(
                    db,
                    [
                      {
                        source: "grok",
                        path: grokUpdatesPath,
                        size: Buffer.byteLength(content),
                        mtimeMs: Date.now(),
                        cwd: projCwd,
                      },
                    ],
                    SESSION_PARSERS,
                  );
                }
              } finally {
                db.close();
              }
            },
          });
          return { pid: process.pid };
        },
      });

      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(2_000);
      expect(launchRes.ok).toBe(true);
      expect(launchRes.async).toBe(true);
      // MUST return real grok:<uuid>, NOT grok:managed-...
      expect(launchRes.sessionId).toBe(`grok:${realGrokId}`);
      expect(capturedSyntheticKey).toMatch(/^grok:managed-/);

      const finalMeta = await workerPromise;
      expect(finalMeta?.status).toBe("done");
      expect(finalMeta?.aliasedSessionKey).toBe(`grok:${realGrokId}`);

      // Verify synthetic live_sessions row is deleted and real key is idle_online with clearPid
      const db = new SessionDatabase(dbPath);
      expect(db.getLiveSession(capturedSyntheticKey)).toBeNull();
      const realLive = db.getLiveSession(`grok:${realGrokId}`);
      expect(realLive?.status).toBe("idle_online");
      expect(realLive?.pid).toBeUndefined();
      db.close();

      // Verify bus.listSessions has strictly 1 grok entry (ZERO managed-* duplicate!)
      const bus = new MeshBus({ dbPath, takoHome: dir });
      (bus as any).lastRefreshAt = Date.now();
      const listed = await bus.listSessions({ client: "grok" });
      expect(listed.map((s) => s.sessionId)).toEqual([`grok:${realGrokId}`]);

      // Verify bus.readSession via old synthetic key still works and preserves requested sessionId
      const readOld = await bus.readSession({ sessionId: capturedSyntheticKey });
      expect(readOld.ok).toBe(true);
      expect(readOld.sessionId).toBe(capturedSyntheticKey);
      expect(readOld.turns.some((t) => t.text.includes("grok ready"))).toBe(true);

      // Verify bus.chatSession via old synthetic key resolves to real grok:<id> (verified via self-cycle guard, never "not found")
      const selfChatViaAlias = await bus.chatSession({
        sessionId: capturedSyntheticKey,
        callerSessionId: `grok:${realGrokId}`,
        message: "ping",
        wait: true,
      });
      expect(selfChatViaAlias.ok).toBe(false);
      expect(selfChatViaAlias.sessionId).toBe(`grok:${realGrokId}`);
      expect(selfChatViaAlias.error).toContain("own session");
      expect(selfChatViaAlias.error).not.toContain("not found");
    } finally {
      if (prevGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = prevGrokHome;
    }
  });

  it("late-binds real pi:<id> even when disk flush happens after idWaitMs timeout, eliminates mesh list duplicates, and allows follow-up chat", async () => {
    const dir = makeTmpDir("async-pi-e2e-");
    const piAgentDir = join(dir, "pi-agent");
    const projCwd = join(dir, "workspace");
    mkdirSync(piAgentDir, { recursive: true });
    mkdirSync(projCwd, { recursive: true });
    const dbPath = join(dir, "session-index", "sessions.db");
    const realPiId = "01a0283b-aaaa-7bbb-8ccc-eeeeeeeeeeee";

    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const prevPiSessDir = process.env.PI_CODING_AGENT_SESSION_DIR;
    try {
      delete process.env.PI_CODING_AGENT_SESSION_DIR;
      process.env.PI_CODING_AGENT_DIR = piAgentDir;

      const piSessionDir = join(piAgentDir, "sessions", "--workspace--");
      const piSessionFile = join(piSessionDir, `2026-12-24T12-30-00-000Z_${realPiId}.jsonl`);
      // Simulate slow Pi disk write: writes session file at 180ms (AFTER idWaitMs=60ms expires!) and exits at 240ms
      const mockPiScript = `
        import { mkdirSync, writeFileSync } from "node:fs";
        setTimeout(() => {
          mkdirSync(${JSON.stringify(piSessionDir)}, { recursive: true });
          writeFileSync(${JSON.stringify(piSessionFile)}, [
            JSON.stringify({ type: "session", version: 3, id: ${JSON.stringify(realPiId)}, cwd: ${JSON.stringify(projCwd)}, timestamp: "2026-12-24T12:30:00.000Z" }),
            JSON.stringify({ type: "message", timestamp: "2026-12-24T12:30:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello pi" }] } }),
            JSON.stringify({ type: "message", timestamp: "2026-12-24T12:30:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "pi ok" }] } })
          ].join("\\n") + "\\n");
          process.stdout.write("pi ok\\n");
        }, 180);
        setTimeout(() => process.exit(0), 240);
      `;

      let workerPromise: Promise<any> | undefined;
      let syntheticKey = "";

      const launchRes = await spawnDetachedManagedRun({
        client: "pi",
        cwd: projCwd,
        prompt: "hello pi",
        cmd: process.execPath,
        args: ["-e", mockPiScript],
        sessionKeyPrefix: "pi",
        takoHome: dir,
        dbPath,
        idWaitMs: 60, // intentionally shorter than 180ms disk write to test post-return late binding!
        workerSpawner: (runFilePath, meta) => {
          syntheticKey = meta.sessionKey;
          workerPromise = runManagedLaunchWorker(runFilePath, {
            refreshIndexFn: async () => {}, // intentionally skip indexing here to test chatSession forced refresh / alias!
          });
          return { pid: process.pid };
        },
      });

      expect(launchRes.ok).toBe(true);
      expect(launchRes.sessionId).toBe(syntheticKey);
      expect(syntheticKey).toMatch(/^pi:managed-/);

      const finalMeta = await workerPromise;
      expect(finalMeta?.status).toBe("done");
      expect(finalMeta?.aliasedSessionKey).toBe(`pi:${realPiId}`);
      expect(readManagedRunMeta(syntheticKey, dir)?.aliasedSessionKey).toBe(`pi:${realPiId}`);
      expect(readManagedRunMeta(`pi:${realPiId}`, dir)?.primarySessionKey).toBe(syntheticKey);

      // Synthetic live row MUST be gone; real pi:<id> row MUST be idle_online with clearPid
      const db = new SessionDatabase(dbPath);
      expect(db.getLiveSession(syntheticKey)).toBeNull();
      const realLive = db.getLiveSession(`pi:${realPiId}`);
      expect(realLive?.status).toBe("idle_online");
      expect(realLive?.pid).toBeUndefined();

      // Index the Pi file (simulating refreshSessionIndex)
      const piContent = await Bun.file(piSessionFile).text();
      await indexSessionCandidates(
        db,
        [{ source: "pi", path: piSessionFile, size: Buffer.byteLength(piContent), mtimeMs: Date.now() }],
        SESSION_PARSERS,
      );
      db.close();

      // bus.listSessions must show strictly 1 entry (`pi:<realPiId>`), zero `pi:managed-*`
      const bus = new MeshBus({ dbPath, takoHome: dir });
      (bus as any).lastRefreshAt = Date.now();
      const listed = await bus.listSessions({ client: "pi" });
      expect(listed.map((s) => s.sessionId)).toEqual([`pi:${realPiId}`]);

      // bus.chatSession using the returned synthetic key resolves to real pi:<realPiId>
      const selfChatViaAlias = await bus.chatSession({
        sessionId: syntheticKey,
        callerSessionId: `pi:${realPiId}`,
        message: "follow up",
        wait: true,
      });
      expect(selfChatViaAlias.ok).toBe(false);
      expect(selfChatViaAlias.sessionId).toBe(`pi:${realPiId}`);
      expect(selfChatViaAlias.error).toContain("own session");
      expect(selfChatViaAlias.error).not.toContain("not found");
    } finally {
      if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevPiDir;
      if (prevPiSessDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = prevPiSessDir;
    }
  });

  it("deduplicates transient synthetic live_sessions rows in bus.listSessions and captures real IDs in sync launchMeshSession for grok & pi", async () => {
    const dir = makeTmpDir("sync-grok-pi-dedup-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const realId = "01a0511f-4444-7444-8444-444444444444";
    const syntheticKey = "grok:managed-transient-race";
    const realKey = `grok:${realId}`;
    const updatesPath = join(dir, ".grok", "sessions", encodeURIComponent(dir), realId, "updates.jsonl");
    mkdirSync(join(dir, ".grok", "sessions", encodeURIComponent(dir), realId), { recursive: true });
    const updatesContent = `${JSON.stringify({
      timestamp: Date.now(),
      method: "session/update",
      params: {
        sessionId: realId,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "race test" } },
      },
    })}\n`;
    writeFileSync(updatesPath, updatesContent, "utf8");

    const now = Date.now();
    // Simulate brief race where meta already has aliasedSessionKey while synthetic row still exists in live_sessions
    writeManagedRunMetaSync(
      {
        sessionKey: syntheticKey,
        aliasedSessionKey: realKey,
        client: "grok",
        cwd: dir,
        prompt: "race test",
        title: "race test",
        cmd: "grok",
        args: ["-p", "race test"],
        status: "running",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
    );

    const db = new SessionDatabase(dbPath);
    await indexSessionCandidates(
      db,
      [{ source: "grok", path: updatesPath, size: Buffer.byteLength(updatesContent), mtimeMs: now, cwd: dir }],
      SESSION_PARSERS,
    );
    db.upsertLiveSession({
      sessionKey: syntheticKey,
      clientId: "grok",
      formFactor: "cli",
      cwd: dir,
      status: "running",
      heartbeatAt: now,
      meta: { title: "race test" },
    });
    db.close();

    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();
    const listed = await bus.listSessions({ client: "grok" });
    expect(listed.map((s) => s.sessionId)).toEqual([realKey]);

    // Sync launchMeshSession with mock grok & pi shims on PATH
    if (process.platform !== "win32") {
      const binDir = join(dir, "bin");
      const grokHome = join(dir, "sync-grok-home");
      const piAgentDir = join(dir, "sync-pi-agent");
      const projDir = join(dir, "sync-proj");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(grokHome, { recursive: true });
      mkdirSync(piAgentDir, { recursive: true });
      mkdirSync(projDir, { recursive: true });

      const syncGrokId = "01a0511f-5555-7555-8555-555555555555";
      const syncPiId = "01a0283b-6666-7666-8666-666666666666";
      const grokBin = join(binDir, "grok");
      const piBin = join(binDir, "pi");

      writeFileSync(
        grokBin,
        `#!/bin/sh
DEST="$GROK_HOME/sessions/$(node -e 'console.log(encodeURIComponent(process.cwd()))' 2>/dev/null || bun -e 'console.log(encodeURIComponent(process.cwd()))')/${syncGrokId}"
mkdir -p "$DEST"
printf '{"method":"session/update","params":{"sessionId":"${syncGrokId}","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"sync grok ok"}}}}\\n' > "$DEST/updates.jsonl"
echo "sync grok ok"
`,
        { mode: 0o755 },
      );
      writeFileSync(
        piBin,
        `#!/bin/sh
DEST="$PI_CODING_AGENT_DIR/sessions/--sync-proj--"
mkdir -p "$DEST"
printf '{"type":"session","version":3,"id":"${syncPiId}","cwd":"%s"}\\n' "$PWD" > "$DEST/2026-12-24T13-00-00-000Z_${syncPiId}.jsonl"
echo "sync pi ok"
`,
        { mode: 0o755 },
      );

      const prevPath = process.env.PATH;
      const prevGrokHome = process.env.GROK_HOME;
      const prevPiDir = process.env.PI_CODING_AGENT_DIR;
      const prevPiSessDir = process.env.PI_CODING_AGENT_SESSION_DIR;
      try {
        process.env.PATH = `${binDir}:${prevPath ?? ""}`;
        process.env.GROK_HOME = grokHome;
        delete process.env.PI_CODING_AGENT_SESSION_DIR;
        process.env.PI_CODING_AGENT_DIR = piAgentDir;

        const grokSyncRes = await launchMeshSession({
          client: "grok",
          cwd: projDir,
          prompt: "hello sync grok",
          wait: true,
          takoHome: dir,
        });
        expect(grokSyncRes.ok).toBe(true);
        expect(grokSyncRes.sessionId).toBe(`grok:${syncGrokId}`);
        expect(grokSyncRes.replyText).toBe("sync grok ok");

        const piSyncRes = await launchMeshSession({
          client: "pi",
          cwd: projDir,
          prompt: "hello sync pi",
          wait: true,
          takoHome: dir,
        });
        expect(piSyncRes.ok).toBe(true);
        expect(piSyncRes.sessionId).toBe(`pi:${syncPiId}`);
        expect(piSyncRes.replyText).toBe("sync pi ok");
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        if (prevGrokHome === undefined) delete process.env.GROK_HOME;
        else process.env.GROK_HOME = prevGrokHome;
        if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevPiDir;
        if (prevPiSessDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
        else process.env.PI_CODING_AGENT_SESSION_DIR = prevPiSessDir;
      }
    }
  });

  it("[P1-1] prevents same-cwd concurrent grok/pi session hijacking via strict ambiguity rejection, prompt matching & excludeIds", async () => {
    const fakeHome = makeTmpDir("concurrent-same-cwd-");
    const sharedCwd = join(fakeHome, "shared-repo");
    mkdirSync(sharedCwd, { recursive: true });

    // --- Grok same-cwd concurrent launches ---
    const beforeGrok = snapshotGrokSessionFiles({ home: fakeHome });
    const gId1 = "01a0511f-a111-7111-8111-111111111111";
    const gId2 = "01a0511f-a222-7222-8222-222222222222";
    const gGroup = join(fakeHome, ".grok", "sessions", encodeURIComponent(sharedCwd));
    mkdirSync(join(gGroup, gId1), { recursive: true });
    mkdirSync(join(gGroup, gId2), { recursive: true });

    // Interleaved arrival: gId2 flushes FIRST with prompt B while run A (prompt A) polls
    writeFileSync(
      join(gGroup, gId2, "updates.jsonl"),
      `${JSON.stringify({
        method: "session/update",
        params: {
          sessionId: gId2,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "fix payment bug" } },
        },
      })}\n`,
      "utf8",
    );
    expect(diffNewGrokSessionId(beforeGrok, { home: fakeHome, cwd: sharedCwd, prompt: "refactor auth" })).toBeUndefined();
    expect(diffNewGrokSessionId(beforeGrok, { home: fakeHome, cwd: sharedCwd, prompt: "fix   payment\nbug" })).toBe(gId2);

    // Both exist in same cwd with different prompts:
    writeFileSync(
      join(gGroup, gId1, "updates.jsonl"),
      `${JSON.stringify({
        method: "session/update",
        params: {
          sessionId: gId1,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "refactor auth" } },
        },
      })}\n`,
      "utf8",
    );
    // Without prompt (ambiguous even WITH cwd!), MUST strictly return undefined!
    expect(diffNewGrokSessionId(beforeGrok, { home: fakeHome, cwd: sharedCwd })).toBeUndefined();
    // With prompt, each resolves strictly to its own ID
    expect(diffNewGrokSessionId(beforeGrok, { home: fakeHome, cwd: sharedCwd, prompt: "refactor auth" })).toBe(gId1);
    expect(diffNewGrokSessionId(beforeGrok, { home: fakeHome, cwd: sharedCwd, prompt: "fix payment bug" })).toBe(gId2);
    // With excludeIds (even without prompt), excluding gId2 leaves strictly gId1
    expect(
      diffNewGrokSessionId(beforeGrok, {
        home: fakeHome,
        cwd: sharedCwd,
        excludeIds: new Set([`grok:${gId2}`]),
      }),
    ).toBe(gId1);

    // --- Pi same-cwd concurrent launches ---
    const beforePi = snapshotPiSessionFiles({ home: fakeHome });
    const pId1 = "01a0283b-b111-7111-8111-111111111111";
    const pId2 = "01a0283b-b222-7222-8222-222222222222";
    const pDir = join(fakeHome, ".pi", "agent", "sessions", "--shared-repo--");
    mkdirSync(pDir, { recursive: true });

    // Interleaved: pId2 flushes first with prompt B
    writeFileSync(
      join(pDir, `2026-12-24T14-00-01-000Z_${pId2}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: pId2, cwd: sharedCwd }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "audit sql" }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    expect(diffNewPiSessionId(beforePi, { home: fakeHome, cwd: sharedCwd, prompt: "write docs" })).toBeUndefined();
    expect(diffNewPiSessionId(beforePi, { home: fakeHome, cwd: sharedCwd, prompt: "audit sql" })).toBe(pId2);

    // Second file arrives with identical prompt "audit sql" -> >1 candidates MUST return undefined unless excludeIds filters pId2
    writeFileSync(
      join(pDir, `2026-12-24T14-00-02-000Z_${pId1}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: pId1, cwd: sharedCwd }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "audit sql" }] } }),
      ].join("\n") + "\n",
      "utf8",
    );
    expect(diffNewPiSessionId(beforePi, { home: fakeHome, cwd: sharedCwd, prompt: "audit sql" })).toBeUndefined();
    expect(
      diffNewPiSessionId(beforePi, {
        home: fakeHome,
        cwd: sharedCwd,
        prompt: "audit sql",
        excludeIds: new Set([pId2]),
      }),
    ).toBe(pId1);

    // End-to-end worker test: another run in runsDir already bound gBoundId; new worker with same cwd+prompt must NOT hijack gBoundId
    const prevGrokHome = process.env.GROK_HOME;
    try {
      const e2eGrokHome = join(fakeHome, "e2e-grok-exclude");
      mkdirSync(e2eGrokHome, { recursive: true });
      process.env.GROK_HOME = e2eGrokHome;
      const gBoundId = "01a0511f-a333-7333-8333-333333333333";
      const gOwnId = "01a0511f-a444-7444-8444-444444444444";
      const takoHome = join(fakeHome, "tako-exclude");
      const dbPath = join(takoHome, "session-index", "sessions.db");
      const now = Date.now();

      // Pre-existing sibling run already claimed gBoundId
      writeManagedRunMetaSync(
        {
          sessionKey: "grok:managed-sibling-1",
          aliasedSessionKey: `grok:${gBoundId}`,
          client: "grok",
          cwd: sharedCwd,
          prompt: "same prompt",
          title: "same prompt",
          cmd: "grok",
          args: [],
          status: "running",
          startedAt: now,
          updatedAt: now,
          takoHome,
          dbPath,
        },
        takoHome,
      );

      // Worker starts BEFORE both gBoundId and gOwnId appear; child creates gBoundId first (simulating sibling flush), then gOwnId
      const gBoundDir = join(e2eGrokHome, "sessions", encodeURIComponent(sharedCwd), gBoundId);
      const gOwnDir = join(e2eGrokHome, "sessions", encodeURIComponent(sharedCwd), gOwnId);
      const workerKey = "grok:managed-worker-2";
      const metaPath = getManagedRunMetaPath(workerKey, takoHome);
      const streamPath = getManagedRunStreamPath(workerKey, takoHome);
      writeManagedRunMetaSync(
        {
          sessionKey: workerKey,
          client: "grok",
          cwd: sharedCwd,
          prompt: "same prompt",
          title: "same prompt",
          cmd: process.execPath,
          args: [
            "-e",
            `
            import { mkdirSync, writeFileSync } from "node:fs";
            mkdirSync(${JSON.stringify(gBoundDir)}, { recursive: true });
            writeFileSync(${JSON.stringify(join(gBoundDir, "updates.jsonl"))}, JSON.stringify({
              method: "session/update",
              params: { sessionId: ${JSON.stringify(gBoundId)}, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "same prompt" } } }
            }) + "\\n");
            setTimeout(() => {
              mkdirSync(${JSON.stringify(gOwnDir)}, { recursive: true });
              writeFileSync(${JSON.stringify(join(gOwnDir, "updates.jsonl"))}, JSON.stringify({
                method: "session/update",
                params: { sessionId: ${JSON.stringify(gOwnId)}, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "same prompt" } } }
              }) + "\\n");
            }, 130);
            setTimeout(() => process.exit(0), 260);
            `,
          ],
          status: "starting",
          startedAt: now,
          updatedAt: now,
          takoHome,
          dbPath,
        },
        takoHome,
        metaPath,
      );
      appendManagedStreamEventSync(streamPath, { type: "user", text: "same prompt", ts: now });

      const workerFinal = await runManagedLaunchWorker(metaPath, { refreshIndexFn: async () => {} });
      expect(workerFinal?.status).toBe("done");
      // MUST bind gOwnId, NEVER hijack sibling's gBoundId!
      expect(workerFinal?.aliasedSessionKey).toBe(`grok:${gOwnId}`);
    } finally {
      if (prevGrokHome === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = prevGrokHome;
    }
  });

  it("matches symlinked vs realpath cwds (e.g. macOS /tmp -> /private/tmp) and degrades safely on missing dirs, corrupt JSON & empty files", () => {
    const fakeHome = makeTmpDir("symlink-and-corrupt-");

    // 1. Missing directories return empty snapshot & undefined diff without throwing
    const nonExistent = join(fakeHome, "does-not-exist");
    const emptyGrokSnap = snapshotGrokSessionFiles({ home: nonExistent });
    const emptyPiSnap = snapshotPiSessionFiles({ home: nonExistent });
    expect(emptyGrokSnap.size).toBe(0);
    expect(emptyPiSnap.size).toBe(0);
    expect(diffNewGrokSessionId(emptyGrokSnap, { home: nonExistent, cwd: nonExistent })).toBeUndefined();
    expect(diffNewPiSessionId(emptyPiSnap, { home: nonExistent, cwd: nonExistent })).toBeUndefined();

    // 2. Real symlink cross-matching (linkDir -> realDir)
    if (process.platform !== "win32") {
      const realDir = join(fakeHome, "real-workspace");
      const linkDir = join(fakeHome, "symlink-workspace");
      mkdirSync(realDir, { recursive: true });
      symlinkSync(realDir, linkDir);

      const gBefore = snapshotGrokSessionFiles({ home: fakeHome });
      const gId = "01a0511f-c111-7111-8111-111111111111";
      const gSessionDir = join(fakeHome, ".grok", "sessions", encodeURIComponent(realDir), gId);
      mkdirSync(gSessionDir, { recursive: true });
      writeFileSync(join(gSessionDir, "updates.jsonl"), "{}\n", "utf8");
      expect(diffNewGrokSessionId(gBefore, { home: fakeHome, cwd: linkDir })).toBe(gId);

      const pBefore = snapshotPiSessionFiles({ home: fakeHome });
      const pId = "01a0283b-c111-7111-8111-111111111111";
      const pSessionDir = join(fakeHome, ".pi", "agent", "sessions", "--link--");
      mkdirSync(pSessionDir, { recursive: true });
      writeFileSync(
        join(pSessionDir, `2026-12-24T14-10-00-000Z_${pId}.jsonl`),
        `${JSON.stringify({ type: "session", version: 3, id: pId, cwd: linkDir })}\n`,
        "utf8",
      );
      expect(diffNewPiSessionId(pBefore, { home: fakeHome, cwd: realDir })).toBe(pId);
    }

    // 3. Corrupt JSON / empty files degrade safely without throwing
    const corruptHome = makeTmpDir("corrupt-files-");
    const targetCwd = join(corruptHome, "proj");
    mkdirSync(targetCwd, { recursive: true });

    const gBefore2 = snapshotGrokSessionFiles({ home: corruptHome });
    const gBadId = "01a0511f-d111-7111-8111-111111111111";
    const gBadDir = join(corruptHome, ".grok", "sessions", "opaque-no-cwd", gBadId);
    mkdirSync(gBadDir, { recursive: true });
    writeFileSync(join(gBadDir, "summary.json"), "{corrupt json", "utf8");
    writeFileSync(join(gBadDir, "updates.jsonl"), "not-json\n{half", "utf8");
    // Missing cwd -> safely returns undefined when cwd filter is set; recovers path UUID when cwd is omitted
    expect(diffNewGrokSessionId(gBefore2, { home: corruptHome, cwd: targetCwd })).toBeUndefined();
    expect(diffNewGrokSessionId(gBefore2, { home: corruptHome })).toBe(gBadId);

    const pBefore2 = snapshotPiSessionFiles({ home: corruptHome });
    const pBadId = "01a0283b-d111-7111-8111-111111111111";
    const pBadDir = join(corruptHome, ".pi", "agent", "sessions", "--empty--");
    mkdirSync(pBadDir, { recursive: true });
    writeFileSync(join(pBadDir, `2026-12-24T14-20-00-000Z_${pBadId}.jsonl`), "", "utf8");
    expect(diffNewPiSessionId(pBefore2, { home: corruptHome, cwd: targetCwd })).toBeUndefined();
    expect(diffNewPiSessionId(pBefore2, { home: corruptHome })).toBe(pBadId);
  });

  it("[P1-2 & P2-3] deduplicates unindexed realKey across live_sessions and recent completed runs, and sanitizes lastTurnSummary.model", async () => {
    const dir = makeTmpDir("bus-unindexed-dedup-");
    const dbPath = join(dir, "session-index", "sessions.db");
    const now = Date.now();

    // Case A: realKey NOT in `sessions` table, BOTH syntheticKey (first!) and realKey alive in `live_sessions`
    const synA = "grok:managed-window-a";
    const realA = "grok:01a0511f-e111-7111-8111-111111111111";
    writeManagedRunMetaSync(
      {
        sessionKey: synA,
        aliasedSessionKey: realA,
        client: "grok",
        cwd: dir,
        prompt: "window a",
        title: "window a",
        cmd: "grok",
        args: ["-p", "window a"],
        status: "running",
        startedAt: now,
        updatedAt: now,
        takoHome: dir,
        dbPath,
      },
      dir,
    );

    // Case B: realKey NOT in `sessions` table and NOT in `live_sessions`; syntheticKey still alive in `live_sessions`,
    // while meta already flipped to `done` (so it appears in listRecentCompletedManagedRuns as realB!)
    const synB = "pi:managed-window-b";
    const realB = "pi:01a0283b-e222-7222-8222-222222222222";
    writeManagedRunMetaSync(
      {
        sessionKey: synB,
        aliasedSessionKey: realB,
        client: "pi",
        cwd: dir,
        prompt: "window b",
        title: "window b",
        cmd: "pi",
        args: ["-p", "window b"],
        status: "done",
        startedAt: now - 500,
        updatedAt: now,
        endedAt: now,
        exitCode: 0,
        takoHome: dir,
        dbPath,
      },
      dir,
    );

    const db = new SessionDatabase(dbPath);
    // Insert synA BEFORE realA to verify order-independent aliveLiveKeys check!
    db.upsertLiveSession({
      sessionKey: synA,
      clientId: "grok",
      formFactor: "cli",
      cwd: dir,
      status: "running",
      heartbeatAt: now,
      meta: { title: "window a" },
    });
    db.upsertLiveSession({
      sessionKey: realA,
      clientId: "grok",
      formFactor: "cli",
      cwd: dir,
      status: "running",
      heartbeatAt: now,
      meta: { title: "window a" },
    });
    db.upsertLiveSession({
      sessionKey: synB,
      clientId: "pi",
      formFactor: "cli",
      cwd: dir,
      status: "running",
      heartbeatAt: now,
      meta: { title: "window b" },
    });
    db.close();

    const bus = new MeshBus({ dbPath, takoHome: dir });
    (bus as any).lastRefreshAt = Date.now();

    const grokViews = await bus.listSessions({ client: "grok" });
    expect(grokViews.map((v) => v.sessionId)).toEqual([realA]);

    const piViews = await bus.listSessions({ client: "pi" });
    expect(piViews.map((v) => v.sessionId)).toEqual([realB]);

    // [P2-3] buildMeshSessionViews also strips internal prefixes from lastTurnSummary.model
    const views = await buildMeshSessionViews({
      sessions: [
        {
          key: "workbuddy:11111111-2222-4333-8444-555555555555",
          nativeId: "11111111-2222-4333-8444-555555555555",
          source: "workbuddy",
          cwd: dir,
          updatedAt: now,
          model: "workbuddy-ai/kimi-k3.2-flash",
          userMessageCount: 1,
          assistantMessageCount: 1,
          preview: "ok",
          sourcePath: "",
          resumeCapability: "unsupported",
        },
      ],
      liveMap: new Map([
        [
          "workbuddy:11111111-2222-4333-8444-555555555555",
          {
            sessionKey: "workbuddy:11111111-2222-4333-8444-555555555555",
            clientId: "workbuddy",
            formFactor: "ide",
            cwd: dir,
            status: "idle_online",
            heartbeatAt: now,
            meta: {
              lastTurnSummary: {
                completedAt: now,
                toolCount: 0,
                stopReason: "completed",
                model: "custom-local:workbuddy-ai/kimi-k3.2-flash",
              },
            },
          },
        ],
      ]),
      agyLiveStates: new Map(),
      hasAgyDaemon: false,
      runningIdes: new Set(),
      limit: 10,
      takoHome: dir,
    });
    expect(views[0].model).toBe("kimi-k3.2-flash");
    expect(views[0].lastTurnSummary?.model).toBe("kimi-k3.2-flash");
  });

  it("[P1-4] expands ~/ prefixes in GROK_HOME, PI_CODING_AGENT_DIR & PI_CODING_AGENT_SESSION_DIR inside discoverNativeSessions", () => {
    if (process.platform === "win32") return;
    const fakeHome = makeTmpDir("discovery-tilde-home-");
    const grokId = "01a0511f-f111-7111-8111-111111111111";
    const piId1 = "01a0283b-f222-7222-8222-222222222222";
    const piId2 = "01a0283b-f333-7333-8333-333333333333";

    const grokFile = join(fakeHome, "custom-grok", "sessions", encodeURIComponent(fakeHome), grokId, "updates.jsonl");
    mkdirSync(join(fakeHome, "custom-grok", "sessions", encodeURIComponent(fakeHome), grokId), { recursive: true });
    writeFileSync(grokFile, "{}\n", "utf8");

    const piAgentFile = join(fakeHome, "custom-pi-agent", "sessions", "--p--", `2026-12-24T15-00-00-000Z_${piId1}.jsonl`);
    mkdirSync(join(fakeHome, "custom-pi-agent", "sessions", "--p--"), { recursive: true });
    writeFileSync(piAgentFile, `${JSON.stringify({ type: "session", id: piId1, cwd: fakeHome })}\n`, "utf8");

    const piCustomSessFile = join(fakeHome, "custom-pi-sessions", "--p--", `2026-12-24T15-01-00-000Z_${piId2}.jsonl`);
    mkdirSync(join(fakeHome, "custom-pi-sessions", "--p--"), { recursive: true });
    writeFileSync(piCustomSessFile, `${JSON.stringify({ type: "session", id: piId2, cwd: fakeHome })}\n`, "utf8");

    // Run in an isolated child process with HOME=fakeHome so Bun's os.homedir() binds to fakeHome cleanly
    const discoveryModule = join(import.meta.dir, "..", "src", "sessions", "discovery.ts");
    const probeScript = `
      import { discoverNativeSessions } from ${JSON.stringify(discoveryModule)};
      const found = await discoverNativeSessions();
      process.stdout.write(JSON.stringify(found.map((c) => ({ source: c.source, path: c.path }))));
    `;

    const envBase: Record<string, string | undefined> = { ...process.env, HOME: fakeHome };
    delete envBase.PI_CODING_AGENT_SESSION_DIR;
    const run1 = Bun.spawnSync([process.execPath, "-e", probeScript], {
      env: {
        ...envBase,
        GROK_HOME: "~/custom-grok",
        PI_CODING_AGENT_DIR: "~/custom-pi-agent",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run1.exitCode).toBe(0);
    const discovered1 = JSON.parse(run1.stdout.toString()) as Array<{ source: string; path: string }>;
    expect(discovered1.some((c) => c.source === "grok" && c.path === grokFile)).toBe(true);
    expect(discovered1.some((c) => c.source === "pi" && c.path === piAgentFile)).toBe(true);

    const run2 = Bun.spawnSync([process.execPath, "-e", probeScript], {
      env: {
        ...envBase,
        GROK_HOME: "~/custom-grok",
        PI_CODING_AGENT_DIR: "~/custom-pi-agent",
        PI_CODING_AGENT_SESSION_DIR: "~/custom-pi-sessions",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run2.exitCode).toBe(0);
    const discovered2 = JSON.parse(run2.stdout.toString()) as Array<{ source: string; path: string }>;
    expect(discovered2.some((c) => c.source === "pi" && c.path === piCustomSessFile)).toBe(true);
  });
});
