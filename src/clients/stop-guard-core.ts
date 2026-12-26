import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, PROXY_BASE_URL } from "../config";

const DEFAULT_MAX_CONTINUATIONS = 3;
const HARD_MAX_CONTINUATIONS = 5;
const DEFAULT_JUDGE_MODEL = "deepseek-v4.1-flash";
const DEFAULT_JUDGE_TIMEOUT_MS = 5000;
const MAX_STORED_REPLY_HASHES = 16;

export interface TranscriptSummary {
  lastReply: string;
  turnToolCalls: number;
  hadWriteTools: boolean;
  hadReadTools: boolean;
  lastExitCode: number | null;
  lastErrorSig: string;
  recentTools: string[];
}

export type Level1Verdict =
  | { action: "continue"; tag: string }
  | { action: "allow"; tag: string }
  | { action: "ambiguous"; tag: string };

interface GuardState {
  turnKey: string;
  replyHashes: string[];
  lastToolCount: number;
  zeroProgress: number;
  lastErrSig: string;
  sameErrStreak: number;
}

export interface GuardEvalOptions {
  disableEnvKey: string;
  sessionId: string;
  stateDir?: string;
  executionNum?: number;
  lastUserInput: string;
  modelName?: string;
  nativeClaudeFastAllow?: boolean;
  summary: TranscriptSummary;
  env?: Record<string, string | undefined>;
  judgeFn?: (
    userGoal: string,
    summary: TranscriptSummary,
  ) => Promise<{ shouldContinue: boolean; reason: string } | null>;
}

export interface GuardDecision {
  shouldContinue: boolean;
  reason?: string;
  tag: string;
}

export function envIsDisabled(
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

export function maxContinuations(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.TAKO_AGY_STOP_MAX_CONTINUATIONS ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CONTINUATIONS;
  return Math.max(1, Math.min(HARD_MAX_CONTINUATIONS, parsed));
}

function judgeTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.TAKO_AGY_STOP_JUDGE_TIMEOUT_MS ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_JUDGE_TIMEOUT_MS;
  return Math.max(1000, Math.min(10_000, parsed));
}

export function sha256Prefix(input: string, len: number): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, len);
}

export function normalizeWs(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

export function containsAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((n) => haystack.includes(n));
}

const NEGATION_TOKENS = [
  "不存在",
  "没有",
  "无任何",
  "并无",
  "无",
  "未设",
  "不设",
  "不受",
  "并非",
  "不是",
  "取消",
  "解除",
  "严禁",
  "不要",
  "勿",
  "no ",
  "not ",
  "never ",
  "without ",
  "zero ",
  "free of ",
  "isn't ",
  "aren't ",
] as const;

function hasPrecedingNegation(haystack: string, idx: number): boolean {
  const window = haystack.slice(Math.max(0, idx - 18), idx);
  return containsAny(window, NEGATION_TOKENS);
}

function containsNonNegated(haystack: string, needles: readonly string[]): boolean {
  for (const needle of needles) {
    let start = 0;
    while (start < haystack.length) {
      const idx = haystack.indexOf(needle, start);
      if (idx < 0) break;
      if (!hasPrecedingNegation(haystack, idx)) return true;
      start = idx + needle.length;
    }
  }
  return false;
}

const FABRICATED_LIMIT_NEEDLES = [
  "单轮工具调用上限",
  "本轮工具调用上限",
  "单轮工具上限",
  "本轮工具上限",
  "工具调用上限",
  "单轮步数上限",
  "工具调用次数上限",
  "达到单轮上限",
  "达到工具上限",
  "达到步数上限",
  "达到轮次上限",
  "超出单轮上限",
  "受限于单轮",
  "per-turn tool-call limit",
  "per-turn tool call limit",
  "single-turn tool-call limit",
  "single-turn tool call limit",
  "single-turn limit",
  "per-turn limit",
  "tool-call limit",
  "tool call limit",
  "step limit reached",
  "reached the step limit",
  "reached the turn limit",
  "invocation limit reached",
] as const;

const ASK_CONTINUE_NEEDLES = [
  "请发送下一条消息",
  "发送下一条消息继续",
  "发下一条消息继续",
  "请回复「继续」",
  "请回复『继续』",
  '请回复"继续"',
  "请回复继续",
  "回复「继续」",
  "回复『继续』",
  '回复"继续"',
  "回复继续以",
  "请输入「继续」",
  "请输入继续",
  "请说「继续」",
  "如需继续请",
  "如需我继续",
  "下一轮我将",
  "下一轮我会",
  "下一轮再继续",
  'reply "continue"',
  "reply 'continue'",
  "reply continue",
  'respond "continue"',
  'type "continue"',
  'say "continue"',
  "say 'continue'",
  "say continue",
  "send the next message to continue",
  "send next message to continue",
] as const;

const READONLY_USER_INTENT_NEEDLES = [
  "严禁修改",
  "不要修改",
  "请勿修改",
  "无需修改",
  "别修改",
  "不要改动",
  "请勿改动",
  "别改代码",
  "先别改",
  "只阅读",
  "只分析",
  "仅分析",
  "只解释",
  "只审查",
  "只给方案",
  "只提建议",
  "仅作只读",
  "do not edit",
  "do not modify",
  "do not change",
  "don't edit",
  "don't modify",
  "read-only",
  "read only",
] as const;

function hasGenuineBlocker(lower: string): boolean {
  const missingCreds =
    containsAny(lower, ["缺少", "未提供", "需要您提供", "请提供", "missing", "need"]) &&
    containsAny(lower, [
      "密码",
      "凭据",
      "密钥",
      "token",
      "api key",
      "api_key",
      "apikey",
      "credentials",
      "password",
      "secret",
      "权限",
    ]);
  const destructive = containsAny(lower, [
    "高危不可逆",
    "高危且不可逆",
    "不可逆操作",
    "不可逆的高危",
    "删除生产",
    "生产主库",
    "生产数据库",
    "请确认是否",
    "您是否确认",
    "需要您的明确确认",
    "请先确认",
    "need confirmation",
    "please confirm",
    "irreversible",
    "destructive action",
  ]);
  return missingCreds || destructive;
}

function hasUnfinishedNextStep(lower: string): boolean {
  const zhAnnounce =
    containsAny(lower, [
      "下一步我将",
      "下一步我会",
      "下一步需要",
      "下一步继续",
      "接下来我将",
      "接下来我会",
      "接下来继续",
    ]) &&
    containsAny(lower, ["修改", "修复", "实现", "编辑", "运行", "验证", "排查", "补全", "测试"]);
  const zhPause = containsAny(lower, [
    "先暂停在这里",
    "暂时停在这里",
    "将在下一轮",
    "剩余文件尚未",
    "其余文件尚未",
    "剩余模块尚未",
    "剩余步骤待继续",
  ]);
  const enPause =
    containsAny(lower, ["remaining files", "remaining edits", "next steps"]) &&
    containsAny(lower, ["next turn", "in the next message"]);
  return zhAnnounce || zhPause || enPause;
}

export function classifyStopLevel1(
  lastUserInput: string,
  summary: TranscriptSummary,
): Level1Verdict {
  const reply = summary.lastReply.trim();
  if (!reply) return { action: "continue", tag: "empty_reply" };

  const replyLower = reply.toLowerCase();
  const userLower = (lastUserInput || "").trim().toLowerCase();

  if (containsNonNegated(replyLower, FABRICATED_LIMIT_NEEDLES)) {
    return { action: "continue", tag: "fabricated_limit" };
  }
  if (containsAny(replyLower, ASK_CONTINUE_NEEDLES) && !hasGenuineBlocker(replyLower)) {
    return { action: "continue", tag: "ask_continue" };
  }
  if (containsAny(userLower, READONLY_USER_INTENT_NEEDLES)) {
    return { action: "allow", tag: "readonly_intent" };
  }
  if (hasGenuineBlocker(replyLower)) {
    return { action: "allow", tag: "genuine_blocker" };
  }
  if (hasUnfinishedNextStep(replyLower)) {
    return { action: "continue", tag: "announced_unfinished_next_step" };
  }
  if (summary.lastExitCode !== null && summary.lastExitCode !== 0) {
    return { action: "ambiguous", tag: "stopped_after_failed_tool" };
  }
  if (summary.hadReadTools && !summary.hadWriteTools) {
    return { action: "ambiguous", tag: "read_only_before_stop" };
  }
  return { action: "allow", tag: "clean_completion" };
}

function stateFilePath(stateDir: string | undefined, sessionId: string | undefined): string {
  const base = stateDir?.trim() ? stateDir.trim() : join(tmpdir(), "tako-stop-guard");
  const key = sessionId?.trim() ? sha256Prefix(sessionId.trim(), 16) : "default";
  return join(base, `.tako_stop_guard_${key}.json`);
}

async function loadState(path: string): Promise<GuardState> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Partial<GuardState>;
    return {
      turnKey: typeof parsed.turnKey === "string" ? parsed.turnKey : "",
      replyHashes: Array.isArray(parsed.replyHashes) ? parsed.replyHashes.map(String) : [],
      lastToolCount: typeof parsed.lastToolCount === "number" ? parsed.lastToolCount : -1,
      zeroProgress: typeof parsed.zeroProgress === "number" ? parsed.zeroProgress : 0,
      lastErrSig: typeof parsed.lastErrSig === "string" ? parsed.lastErrSig : "",
      sameErrStreak: typeof parsed.sameErrStreak === "number" ? parsed.sameErrStreak : 0,
    };
  } catch {
    return { turnKey: "", replyHashes: [], lastToolCount: -1, zeroProgress: 0, lastErrSig: "", sameErrStreak: 0 };
  }
}

async function saveState(path: string, state: GuardState): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(state), "utf8");
  } catch {
    // Non-fatal: fail-open.
  }
}

async function resolveJudgeEndpoint(
  env: Record<string, string | undefined>,
): Promise<{ endpoint: string; apiKey: string } | null> {
  let cfgKey = "";
  try {
    const cfg = await loadConfig();
    cfgKey = (cfg.agyApiKey || cfg.apiKey || "").trim();
  } catch {
    // Ignore unreadable config.
  }
  const apiKey =
    env.TAKO_AGY_STOP_JUDGE_KEY?.trim() ||
    cfgKey ||
    env.AGY_LLM_GATEWAY_API_KEY?.trim() ||
    env.ANTHROPIC_AUTH_TOKEN?.trim() ||
    env.ANTHROPIC_API_KEY?.trim() ||
    "";
  if (!apiKey) return null;

  const rawBase =
    env.TAKO_AGY_STOP_JUDGE_URL?.trim() ||
    PROXY_BASE_URL ||
    env.AGY_LLM_GATEWAY_URL?.trim() ||
    env.ANTHROPIC_BASE_URL?.trim().replace(/\/api\/?$/, "") ||
    "";
  if (!rawBase) return null;

  const base = rawBase.replace(/\/+$/, "");
  const endpoint = base.endsWith("/v1/chat/completions")
    ? base
    : base.endsWith("/v1")
      ? `${base}/chat/completions`
      : `${base}/v1/chat/completions`;
  return { endpoint, apiKey };
}

async function callFastJudge(
  userGoal: string,
  summary: TranscriptSummary,
  env: Record<string, string | undefined>,
): Promise<{ shouldContinue: boolean; reason: string } | null> {
  if (envIsDisabled("TAKO_AGY_STOP_JUDGE", env)) return null;
  const resolved = await resolveJudgeEndpoint(env);
  if (!resolved) return null;

  const model = env.TAKO_AGY_STOP_JUDGE_MODEL?.trim() || DEFAULT_JUDGE_MODEL;
  const prompt =
    "You are a strict Stop-Hook completion judge for a coding CLI agent.\n" +
    'Return ONLY compact JSON: {"should_continue": boolean, "reason": "brief"}\n' +
    "Rules:\n" +
    "- false if the task is completed & verified, OR user only asked for explanation/read-only analysis, " +
    "OR assistant is genuinely blocked (missing credentials/destructive confirmation/requirement contradiction).\n" +
    "- true ONLY if clear authorized code edits, bug fixes, or test runs remain unfinished.\n\n" +
    `User input:\n${userGoal.slice(0, 1000)}\n\n` +
    `Tools run this turn: ${summary.recentTools.slice(-12).join(", ")} (count=${summary.turnToolCalls}, last_exit_code=${summary.lastExitCode})\n\n` +
    `Assistant final message:\n${summary.lastReply.slice(0, 1400)}`;

  try {
    const resp = await fetch(resolved.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${resolved.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 96,
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(judgeTimeoutMs(env)),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data?.choices?.[0]?.message?.content ?? "";
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start < 0 || end < start) return null;
    const parsed = JSON.parse(content.slice(start, end + 1)) as { should_continue?: unknown; reason?: unknown };
    if (typeof parsed.should_continue !== "boolean") return null;
    return {
      shouldContinue: parsed.should_continue,
      reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "unfinished_work",
    };
  } catch {
    return null;
  }
}

export function continuationReason(tag: string): string {
  return `检测到提前中断（${tag}）。本环境不存在任何单轮工具调用上限或步数限制，无需等待用户回复「继续」。请立即调用工具完成所有授权范围内的剩余修改与命令验证，仅在全部验证通过或遇到真实阻塞（高危不可逆/缺少凭据/需求矛盾）时再结束本轮。`;
}

export function isNativeClaudeModel(model?: string): boolean {
  const lower = (model ?? "").trim().toLowerCase();
  return (lower.startsWith("claude-") || lower.startsWith("full-claude-")) && !lower.startsWith("claude-tako-");
}

export async function evaluateStopGuard(opts: GuardEvalOptions): Promise<GuardDecision> {
  const env = opts.env ?? process.env;
  if (envIsDisabled(opts.disableEnvKey, env) || envIsDisabled("TAKO_AGY_STOP_GUARD", env)) {
    return { shouldContinue: false, tag: "disabled" };
  }
  const cap = maxContinuations(env);
  if (typeof opts.executionNum === "number" && opts.executionNum >= cap) {
    return { shouldContinue: false, tag: "cb:max_continuations" };
  }

  const sp = stateFilePath(opts.stateDir, opts.sessionId);
  let state = await loadState(sp);
  const turnKey = sha256Prefix(opts.lastUserInput, 12);
  if (state.turnKey !== turnKey) {
    state = { turnKey, replyHashes: [], lastToolCount: -1, zeroProgress: 0, lastErrSig: "", sameErrStreak: 0 };
  }
  if (opts.executionNum === undefined && state.replyHashes.length >= cap) {
    return { shouldContinue: false, tag: "cb:max_continuations" };
  }

  const replyHash = sha256Prefix(normalizeWs(opts.summary.lastReply), 16);
  if (opts.summary.lastReply.trim() && state.replyHashes.includes(replyHash)) {
    return { shouldContinue: false, tag: "cb:duplicate_reply" };
  }
  state.replyHashes.push(replyHash);
  if (state.replyHashes.length > MAX_STORED_REPLY_HASHES) {
    state.replyHashes = state.replyHashes.slice(-MAX_STORED_REPLY_HASHES);
  }

  if (state.lastToolCount === opts.summary.turnToolCalls) {
    state.zeroProgress += 1;
    if (state.zeroProgress >= 2) {
      await saveState(sp, state);
      return { shouldContinue: false, tag: "cb:zero_progress" };
    }
  } else {
    state.zeroProgress = 0;
  }
  state.lastToolCount = opts.summary.turnToolCalls;

  if (opts.summary.lastErrorSig) {
    if (state.lastErrSig === opts.summary.lastErrorSig) {
      state.sameErrStreak += 1;
      if (state.sameErrStreak >= 2) {
        await saveState(sp, state);
        return { shouldContinue: false, tag: "cb:same_error" };
      }
    } else {
      state.lastErrSig = opts.summary.lastErrorSig;
      state.sameErrStreak = 1;
    }
  } else {
    state.lastErrSig = "";
    state.sameErrStreak = 0;
  }

  if (opts.nativeClaudeFastAllow && isNativeClaudeModel(opts.modelName)) {
    if (containsNonNegated(opts.summary.lastReply.toLowerCase(), FABRICATED_LIMIT_NEEDLES)) {
      await saveState(sp, state);
      return { shouldContinue: true, tag: "fabricated_limit", reason: continuationReason("fabricated_limit") };
    }
    return { shouldContinue: false, tag: "native_claude_fast_allow" };
  }

  const verdict = classifyStopLevel1(opts.lastUserInput, opts.summary);
  let decision: GuardDecision;
  if (verdict.action === "continue") {
    decision = { shouldContinue: true, tag: verdict.tag, reason: continuationReason(verdict.tag) };
  } else if (verdict.action === "allow") {
    decision = { shouldContinue: false, tag: verdict.tag };
  } else {
    const judgeResult = opts.judgeFn
      ? await opts.judgeFn(opts.lastUserInput, opts.summary)
      : await callFastJudge(opts.lastUserInput, opts.summary, env);
    if (judgeResult?.shouldContinue) {
      const fullTag = `${verdict.tag}: ${judgeResult.reason}`;
      decision = { shouldContinue: true, tag: fullTag, reason: continuationReason(fullTag) };
    } else {
      decision = { shouldContinue: false, tag: "judge_allow_or_fail_open" };
    }
  }
  await saveState(sp, state);
  return decision;
}
