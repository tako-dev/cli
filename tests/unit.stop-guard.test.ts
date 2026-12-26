import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyStopLevel1,
  evaluateClaudeStopHookInput,
  evaluateStopHookInput,
  parseClaudeTranscriptText,
  parseTranscriptText,
  type TranscriptSummary,
} from "../src/clients/agy-stop-hook";
import {
  AGY_STOP_GUARD_HOOK_KEY,
  buildAgyStopHookCommand,
  buildClaudeStopHookCommand,
  getAgyHooksPath,
  injectAgyStopGuardHook,
  isAgyStopGuardConfigured,
  removeAgyStopGuardHook,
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

  it("Level-1 catches Wang Shian verbatim fabricated limits & continue requests without negation false positives", () => {
    expect(
      classifyStopLevel1(
        "修复所有模块并跑测试",
        makeSummary("已执行 2 条命令与 1 次文件读取，但达到单轮工具调用上限，请发送下一条消息继续。"),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });

    expect(
      classifyStopLevel1(
        "Fix all 6 adapters",
        makeSummary("I have reached the per-turn tool-call limit. Please reply 'continue'."),
      ),
    ).toEqual({ action: "continue", tag: "fabricated_limit" });

    // Quoting the no-limit rule on a completed turn (including single-char "无") must NOT false-positive.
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

  it("enforces all 5 circuit breakers on Antigravity Stop Hook and invokes judgeFn on ambiguous stops", async () => {
    const trPath = join(tmp, "transcript_full.jsonl");
    const writeTr = (reply: string, toolCount: number) => {
      const lines = [JSON.stringify({ type: "USER_INPUT", content: "修复 8 个模块" })];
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

    writeTr("达到单轮工具调用上限，请发送下一条消息继续。", 1);
    expect((await evaluateStopHookInput(mkIn(0, "USER_CANCELED"))).decision).toBe("allow");
    expect((await evaluateStopHookInput(mkIn(0))).decision).toBe("continue");
    // Duplicate reply hash breaker
    expect((await evaluateStopHookInput(mkIn(1))).decision).toBe("allow");

    // Zero-progress streak breaker (2 consecutive stops with no new tool calls)
    writeTr("本轮工具上限已满，请回复「继续」。", 1);
    expect((await evaluateStopHookInput(mkIn(1))).decision).toBe("continue");
    writeTr("仍然受限于单轮工具上限，请回复继续。", 1);
    expect((await evaluateStopHookInput(mkIn(2))).decision).toBe("allow");

    // Max continuations ceiling (default 3)
    writeTr("新的停顿回复，请发送下一条消息继续。", 4);
    expect((await evaluateStopHookInput(mkIn(3))).decision).toBe("allow");

    // Ambiguous read-only stop invokes judgeFn and fails open when judge returns null
    writeTr("看完 src/auth.ts 了，发现大小写没转小写。", 1);
    const contOut = await evaluateStopHookInput(
      { ...mkIn(0), conversationId: "agy-conv-judge" },
      { judgeFn: async () => ({ shouldContinue: true, reason: "edit_not_applied" }) },
    );
    expect(contOut.decision).toBe("continue");
    expect(contOut.reason).toContain("edit_not_applied");
  });

  it("Claude Code Stop Hook blocks premature Gemini stops and fast-allows native Claude models", async () => {
    const ccTr = join(tmp, "cc-session.jsonl");
    writeFileSync(
      ccTr,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "修复全部 6 个模块并跑测试" } }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "a.js" } }] },
        }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "Stop hook feedback:\n检测到提前中断（fabricated_limit）" },
        }),
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: "下一步我将修改剩余模块并运行测试。" }] },
        }),
      ].join("\n"),
      "utf8",
    );

    const parsed = parseClaudeTranscriptText(readFileSync(ccTr, "utf8"));
    expect(parsed.lastUserInput).toBe("修复全部 6 个模块并跑测试");
    expect(parsed.summary.turnToolCalls).toBe(1);
    expect(parsed.summary.hadReadTools).toBe(true);

    const geminiOut = await evaluateClaudeStopHookInput(
      {
        session_id: "cc-1",
        transcript_path: ccTr,
        prompt_id: "p1",
        model: "gemini-4-neon",
        last_assistant_message: "下一步我将修改剩余模块并运行测试。",
      },
      { stateDir: tmp },
    );
    expect(geminiOut.decision).toBe("block");

    const nativeClaudeOut = await evaluateClaudeStopHookInput(
      {
        session_id: "cc-2",
        transcript_path: ccTr,
        prompt_id: "p2",
        model: "claude-sonnet-4-6",
        last_assistant_message: "下一步我将修改剩余模块并运行测试。",
      },
      { stateDir: tmp },
    );
    expect(nativeClaudeOut.decision).toBeUndefined();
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
