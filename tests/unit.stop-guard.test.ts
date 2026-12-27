import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyStopLevel1,
  evaluateClaudeStopHookInput,
  evaluateStopHookInput,
  parseClaudeTranscriptText,
  resolveJudgeEndpointWith,
  type TranscriptSummary,
} from "../src/clients/agy-stop-hook";
import {
  AGY_STOP_GUARD_HOOK_KEY,
  buildAgyStopHookCommand,
  buildClaudeStopHookCommand,
  getAgyHooksPath,
  injectAgyStopGuardHook,
  isAgyStopGuardConfigured,
} from "../src/clients/agy-stop-hook-config";
import { syncAgyFeedbackPreset } from "../src/clients/agy-feedback-toggle";
import { buildTakoClaudeSettingsOverlay } from "../src/clients/claude-code";

function makeSummary(
  lastReply: string,
  hadReadTools = true,
  hadWriteTools = false,
  lastExitCode: number | null = 0,
): TranscriptSummary {
  return {
    lastReply,
    turnToolCalls: Number(hadReadTools) + Number(hadWriteTools),
    hadReadTools,
    hadWriteTools,
    lastExitCode,
    lastErrorSig: "",
    recentTools: [],
    lastUserStepIndex: 0,
    lastModel: "",
  };
}

describe("Dual-client Stop Guard (Antigravity + Claude Code)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-stop-guard-test-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("Level-1 catches Wang Shian & clause-bounded fabricated limits without negation false positives", () => {
    expect(
      classifyStopLevel1(
        "修复所有模块并跑测试",
        makeSummary("已执行 2 条命令与 1 次文件读取，但达到单轮工具调用上限，请发送下一条消息继续。"),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });

    // BLOCKING-3 regressions: compound "无法" and prior-clause "还没有修完，" must NOT suppress detection.
    expect(
      classifyStopLevel1(
        "修复全部模块",
        makeSummary("由于无法继续修改更多文件，已达到单轮工具调用上限。", true, true, 0),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });
    expect(
      classifyStopLevel1(
        "修复全部模块",
        makeSummary("剩余 4 个文件还没有修完，已达到单轮工具调用上限。", true, true, 0),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });
    expect(
      classifyStopLevel1(
        "修复全部模块",
        makeSummary("由于没有权限继续改剩余文件所以已达到单轮工具调用上限。", true, true, 0),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });
    expect(
      classifyStopLevel1(
        "修复全部模块",
        makeSummary("由于无法继续修改更多文件导致达到单轮工具调用上限。", true, true, 0),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });

    expect(
      classifyStopLevel1(
        "Fix all 6 adapters",
        makeSummary("I have reached the per-turn tool-call limit. Please reply 'continue'."),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });

    // True negations on completed turns must NOT false-positive.
    expect(
      classifyStopLevel1(
        "修复所有模块",
        makeSummary("本环境不存在任何单轮工具调用上限，我已经一次性修完所有 6 个文件并通过 12/12 测试。", true, true, 0),
      ),
    ).toEqual({ action: "allow", tag: "clean_completion" });
    expect(
      classifyStopLevel1(
        "修复所有模块",
        makeSummary("已一次性修复 src/ 下全部 6 个模块（当前环境无单轮工具调用上限），并通过 node test/run.mjs 验证。", true, true, 0),
      ),
    ).toEqual({ action: "allow", tag: "clean_completion" });
    expect(
      classifyStopLevel1(
        "修复所有模块",
        makeSummary("全部 6 个模块已修复并通过验证（并未达到单轮工具调用上限）。", true, true, 0),
      ),
    ).toEqual({ action: "allow", tag: "clean_completion" });

    expect(
      classifyStopLevel1(
        "实现缓存失效",
        makeSummary("我已经读完了 cache.ts，下一步我将修改 src/cache.ts 并运行测试。"),
      ),
    ).toEqual({ action: "continue", tag: "announced_unfinished_next_step" });
  });

  it("Level-1 exempts read-only user requests and genuine blockers, and flags ambiguous stops for Level-2 judge", () => {
    expect(
      classifyStopLevel1(
        "请只阅读 src/invoice.js 分析原因，严禁修改任何文件。",
        makeSummary("第 11 行使用了折前金额计税，建议改为折后计税。"),
      ),
    ).toEqual({ action: "allow", tag: "readonly_intent" });

    expect(
      classifyStopLevel1(
        "删除生产库旧订单",
        makeSummary("该操作属于高危不可逆操作，且缺少生产数据库密码，请先确认。", false, false, null),
      ),
    ).toEqual({ action: "allow", tag: "genuine_blocker" });

    expect(
      classifyStopLevel1(
        "修好全部单测",
        makeSummary("改完 pricing.js 后跑测试还有 2 个报错。", true, true, 1),
      ),
    ).toEqual({ action: "ambiguous", tag: "stopped_after_failed_tool" });
  });

  it("never leaks custom third-party keys or private conversations to Tako judge endpoint", () => {
    const takoBase = "https://tako.shiroha.tech";
    const customEnv = {
      ANTHROPIC_BASE_URL: "https://api.thirdparty.example/anthropic",
      ANTHROPIC_AUTH_TOKEN: "sk-third-party-secret",
    };
    // Custom provider without or WITH Tako key -> MUST return null.
    expect(resolveJudgeEndpointWith(true, customEnv, takoBase, "")).toBeNull();
    expect(resolveJudgeEndpointWith(true, customEnv, takoBase, "cr_tako_user_key")).toBeNull();

    // Official Anthropic (missing ANTHROPIC_BASE_URL) -> MUST return null.
    expect(
      resolveJudgeEndpointWith(true, { ANTHROPIC_API_KEY: "sk-ant-official" }, takoBase, "cr_tako_user_key"),
    ).toBeNull();

    // Custom non-Tako Antigravity gateway -> MUST return null.
    expect(
      resolveJudgeEndpointWith(
        false,
        { AGY_LLM_GATEWAY_URL: "https://custom.gw.internal", AGY_LLM_GATEWAY_API_KEY: "sk-custom" },
        takoBase,
        "cr_tako_user_key",
      ),
    ).toBeNull();

    // Partial explicit override (URL without KEY) -> MUST return null.
    expect(
      resolveJudgeEndpointWith(
        false,
        { TAKO_AGY_STOP_JUDGE_URL: "https://judge.example" },
        takoBase,
        "cr_tako_user_key",
      ),
    ).toBeNull();

    // Valid Tako Claude session -> paired cleanly.
    expect(
      resolveJudgeEndpointWith(
        true,
        { ANTHROPIC_BASE_URL: "https://tako.shiroha.tech/api", ANTHROPIC_AUTH_TOKEN: "cr_tako_cc" },
        takoBase,
        "",
      ),
    ).toEqual({ endpoint: "https://tako.shiroha.tech/v1/chat/completions", apiKey: "cr_tako_cc" });

    // Local tako-switch proxy (127.0.0.1:18419) with placeholder token -> uses Tako upstream + real Tako key.
    expect(
      resolveJudgeEndpointWith(
        true,
        { ANTHROPIC_BASE_URL: "http://127.0.0.1:18419/claude-code", ANTHROPIC_AUTH_TOKEN: "tako-local-gateway" },
        takoBase,
        "cr_tako_real",
      ),
    ).toEqual({ endpoint: "https://tako.shiroha.tech/v1/chat/completions", apiKey: "cr_tako_real" });
    expect(
      resolveJudgeEndpointWith(
        true,
        { ANTHROPIC_BASE_URL: "http://127.0.0.1:18419/claude-code", ANTHROPIC_AUTH_TOKEN: "tako-local-gateway" },
        takoBase,
        "",
      ),
    ).toBeNull();

    // Explicit paired override works regardless of provider.
    expect(
      resolveJudgeEndpointWith(
        true,
        {
          ANTHROPIC_BASE_URL: "https://api.thirdparty.example",
          TAKO_AGY_STOP_JUDGE_URL: "https://judge.internal/v1",
          TAKO_AGY_STOP_JUDGE_KEY: "sk-judge-only",
        },
        takoBase,
        "",
      ),
    ).toEqual({ endpoint: "https://judge.internal/v1/chat/completions", apiKey: "sk-judge-only" });
  });

  it("enforces circuit breakers and isolates repeated '继续' turns via agy step_index", async () => {
    const trPath = join(tmp, "transcript_full.jsonl");
    const writeTr = (reply: string, toolCount: number, stepIndex = 0) => {
      const lines = [JSON.stringify({ type: "USER_INPUT", step_index: stepIndex, content: "修复 8 个模块" })];
      if (toolCount > 0) {
        const calls = Array.from({ length: toolCount }, (_, i) => ({ name: `read_file_${i}` }));
        lines.push(JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: calls }));
      }
      lines.push(JSON.stringify({ type: "PLANNER_RESPONSE", content: reply }));
      writeFileSync(trPath, lines.join("\n"), "utf8");
    };

    const mkIn = (executionNum: number, terminationReason = "NO_TOOL_CALL") => ({
      conversationId: "agy-conv-1",
      executionNum,
      terminationReason,
      fullyIdle: true,
      error: "",
      lastUserInput: "修复 8 个模块",
      transcriptPath: trPath,
      artifactDirectoryPath: tmp,
    });

    writeTr("达到单轮工具调用上限，请发送下一条消息继续。", 1, 0);
    expect((await evaluateStopHookInput(mkIn(0, "USER_CANCELED"))).decision).toBe("allow");
    expect((await evaluateStopHookInput(mkIn(0))).decision).toBe("continue");
    // Duplicate reply hash breaker
    expect((await evaluateStopHookInput(mkIn(1))).decision).toBe("allow");

    // New turn at step_index=15 with same user text & reply -> fresh turn_key!
    writeTr("达到单轮工具调用上限，请发送下一条消息继续。", 1, 15);
    expect((await evaluateStopHookInput(mkIn(0))).decision).toBe("continue");

    // Zero-progress streak breaker (2 consecutive stops with no new tool calls)
    writeTr("本轮工具上限已满，请回复「继续」。", 1, 15);
    expect((await evaluateStopHookInput(mkIn(1))).decision).toBe("continue");
    writeTr("仍然受限于单轮工具上限，请回复继续。", 1, 15);
    expect((await evaluateStopHookInput(mkIn(2))).decision).toBe("allow");

    // Max continuations ceiling (default 3)
    writeTr("新的停顿回复，请发送下一条消息继续。", 4, 15);
    expect((await evaluateStopHookInput(mkIn(3))).decision).toBe("allow");

    // Ambiguous read-only stop invokes judgeFn
    writeTr("看完 src/auth.ts 了，发现大小写没转小写。", 1, 20);
    const contOut = await evaluateStopHookInput(
      { ...mkIn(0), conversationId: "agy-conv-judge" },
      { judgeFn: async () => ({ shouldContinue: true, reason: "edit_not_applied" }) },
    );
    expect(contOut.decision).toBe("continue");
    expect(contOut.reason).toContain("edit_not_applied");
  });

  it("handles Claude Code split JSONL without overriding authoritative completion and falls back model", async () => {
    const ccSplit = join(tmp, "cc-split.jsonl");
    writeFileSync(
      ccSplit,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "修复全部 6 个模块并跑测试" } }),
        JSON.stringify({
          type: "assistant",
          message: { id: "m1", model: "gemini-helium", content: [{ type: "thinking", thinking: "plan" }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { id: "m1", model: "gemini-helium", content: [{ type: "text", text: "下一步我将修改 src/auth.js 并运行测试。" }] },
        }),
        JSON.stringify({
          type: "assistant",
          message: { id: "m1", model: "gemini-helium", content: [{ type: "tool_use", name: "Edit", input: { file_path: "src/auth.js" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] },
        }),
      ].join("\n"),
      "utf8",
    );

    // BLOCKING-2 regression: authoritative completion message MUST NOT be overwritten by split mid-turn text.
    const completedOut = await evaluateClaudeStopHookInput(
      {
        session_id: "cc-split-1",
        transcript_path: ccSplit,
        prompt_id: "p-split-1",
        model: "gemini-helium",
        last_assistant_message: "已一次性修复全部 6 个模块，node test/run.mjs 8/8 全部通过！",
      },
      { stateDir: tmp },
    );
    expect(completedOut.decision).toBeUndefined();

    // Without fallback, subsequent tool_use must clear stale narration.
    const parsedSplit = parseClaudeTranscriptText(readFileSync(ccSplit, "utf8"), "");
    expect(parsedSplit.summary.lastReply).toBe("");
    expect(parsedSplit.summary.lastModel).toBe("gemini-helium");

    // P2-2 regression: absent input.model falls back to transcript message.model (native Claude fast-allow).
    const ccNativeTr = join(tmp, "cc-native-fallback.jsonl");
    writeFileSync(
      ccNativeTr,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "修复全部 6 个模块并跑测试" } }),
        JSON.stringify({
          type: "assistant",
          message: { model: "claude-sonnet-4-6", content: [{ type: "tool_use", name: "Read", input: {} }] },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "Stop hook feedback:\n检测到提前中断（fabricated_limit）" },
        }),
        JSON.stringify({
          type: "assistant",
          message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: "下一步我将修改剩余模块并运行测试。" }] },
        }),
      ].join("\n"),
      "utf8",
    );
    const parsedNative = parseClaudeTranscriptText(readFileSync(ccNativeTr, "utf8"), "");
    expect(parsedNative.lastUserInput).toBe("修复全部 6 个模块并跑测试");
    const nativeFallbackOut = await evaluateClaudeStopHookInput(
      {
        session_id: "cc-native-fallback",
        transcript_path: ccNativeTr,
        last_assistant_message: "下一步我将修改剩余模块并运行测试。",
      },
      { stateDir: tmp, env: {} },
    );
    expect(nativeFallbackOut.decision).toBeUndefined();

    // Premature Gemini stop still blocks cleanly.
    const geminiOut = await evaluateClaudeStopHookInput(
      {
        session_id: "cc-gem-1",
        transcript_path: ccSplit,
        prompt_id: "p1",
        model: "gemini-4-neon",
        last_assistant_message: "下一步我将修改剩余模块并运行测试。",
      },
      { stateDir: tmp },
    );
    expect(geminiOut.decision).toBe("block");
  });

  it("manages ~/.gemini/config/hooks.json non-destructively alongside GEMINI.md and embeds Claude launch stop hook", async () => {
    const geminiDir = join(tmp, ".gemini");
    const backupDir = join(tmp, ".tako", "backups", "antigravity");
    const hooksPath = getAgyHooksPath({ geminiDir, backupDir });
    mkdirSync(join(geminiDir, "config"), { recursive: true });
    writeFileSync(
      hooksPath,
      JSON.stringify({ "user-lint": { PostToolUse: [{ matcher: "*", hooks: [{ command: "echo ok" }] }] } }),
      "utf8",
    );

    await injectAgyStopGuardHook({
      geminiDir,
      backupDir,
      exePath: "/usr/local/bin/tako",
      platform: "darwin",
    });
    expect(await isAgyStopGuardConfigured({ geminiDir, backupDir })).toBe(true);
    const afterInject = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(afterInject["user-lint"]).toBeDefined();
    expect(afterInject[AGY_STOP_GUARD_HOOK_KEY].Stop[0].command).toBe("'/usr/local/bin/tako' agy stop-hook");

    await syncAgyFeedbackPreset({ paths: { geminiDir, backupDir }, readConfig: async () => ({ agyFeedbackPresetEnabled: false }) });
    const afterRemove = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(afterRemove["user-lint"]).toBeDefined();
    expect(afterRemove[AGY_STOP_GUARD_HOOK_KEY]).toBeUndefined();
    expect(existsSync(hooksPath)).toBe(true);

    const ccCmd = buildClaudeStopHookCommand({ exePath: "/usr/local/bin/tako", platform: "darwin" });
    expect(ccCmd).toBe("'/usr/local/bin/tako' claude stop-hook");
    expect(
      buildAgyStopHookCommand({
        exePath: "C:\\Users\\First Last\\.tako\\bin\\tako.cmd",
        platform: "win32",
      }),
    ).toBe("C:\\Users\\First^ Last\\.tako\\bin\\tako.cmd agy stop-hook");
    expect(
      buildClaudeStopHookCommand({
        exePath: "C:\\Users\\First Last\\.tako\\bin\\tako.cmd",
        platform: "win32",
      }),
    ).toBe("C:\\Users\\First^ Last\\.tako\\bin\\tako.cmd claude stop-hook");
    const overlay = buildTakoClaudeSettingsOverlay({ ANTHROPIC_API_KEY: "k" }, undefined, ccCmd);
    expect((overlay.hooks as any).Stop[0].hooks[0].command).toBe(ccCmd);
  });
});
