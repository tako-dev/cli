import type { LaunchOption } from "./base";
import type { Provider } from "../providers/types";
import { PROXY_BASE_URL } from "../config";
import {
  checkServerClientCompatibility,
  filterChatModels,
  getTakoCliPreset,
  getTakoModels,
  getTakoModelsAgeMs,
  refreshTakoModels,
} from "../models/tako";

export type AgyProviderLike = {
  type?: string;
  baseUrl?: string;
  agyApiKey?: string;
  apiKey?: string;
};

/**
 * 规范化 Antigravity 网关地址：
 * 去掉末尾 `/` 以及末尾 `/v1` 或 `/v1beta`（agy 会自行拼接 `/v1beta/models...`）。
 */
export function normalizeAgyGatewayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.replace(/\/v1(?:beta)?$/i, "").replace(/\/+$/, "");
}

/**
 * 计算 AGY_LLM_GATEWAY_URL：
 * 优先级：env.TAKO_AGY_GATEWAY_URL > provider baseUrl > PROXY_BASE_URL
 */
export function resolveAgyGatewayUrl(
  baseUrl?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env.TAKO_AGY_GATEWAY_URL?.trim();
  if (override) return normalizeAgyGatewayUrl(override);
  const candidate = baseUrl?.trim() || PROXY_BASE_URL;
  return normalizeAgyGatewayUrl(candidate);
}

/**
 * 计算 AGY_LLM_GATEWAY_API_KEY：
 * 优先级：env.TAKO_AGY_API_KEY > providerOrConfig.agyApiKey > apiKey
 */
export function resolveAgyApiKey(
  providerOrConfig?: { agyApiKey?: string; apiKey?: string },
  fallbackApiKey?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  return (
    env.TAKO_AGY_API_KEY?.trim() ||
    providerOrConfig?.agyApiKey?.trim() ||
    providerOrConfig?.apiKey?.trim() ||
    fallbackApiKey?.trim() ||
    ""
  );
}

// 冷缓存兜底清单：线上 /v1beta/models?client=agy 实际下发、且经 agy CLI
// 端到端冒烟确认可路由的模型（2026-12-03 核验：claude-opus/sonnet-5-5 经
// 反重力自研反代渠道实机对话与工具调用全通，详见 AGY_UNHEALTHY_MODEL_RE 注释）。
export const DEFAULT_AGY_GATEWAY_MODELS = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "gemini-4-hydrogen",
  "gemini-3.1-pro-preview",
  "gemini-3.8-flash",
  "gemini-3.5-flash-lite",
] as const;

export const GEMINI_38_FLASH_EFFORT_VARIANTS = [
  "gemini-3.8-flash-high",
  "gemini-3.8-flash-medium",
  "gemini-3.8-flash-low",
] as const;

export const AGY_EFFORT_LEVEL_ORDER = ["max", "xhigh", "high", "medium", "low", "minimal"] as const;
const AGY_EFFORT_SUFFIX_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/;
const AGY_CANONICAL_EFFORT_SUFFIX_RE = /^(.+)-(high|medium|low|xhigh)$/;

/**
 * agy CLI 1.5.x 的官方 effort 变体不是任意服务端声明组合：
 * - gemini-4-*：high/medium/low 恒有，xhigh 仅当服务端显式声明（carbon 不支持）；
 * - gemini-3.x-flash：固定 high/medium/low；
 * - gemini-3.1-pro-preview：agy 只对 `-low` 有内置目录条目，`-high` 是历史误传；
 *   直接保留裸 preview ID，避免 `/model` 里同时出现两个都叫 Gemini 3.1 Pro 的行。
 */
const GEMINI_FLASH_EFFORTS = ["high", "medium", "low"] as const;
const GEMINI_4_BASE_EFFORTS = ["high", "medium", "low"] as const;

function normalizeAgyModelBase(modelId: string): string {
  const normalized = normalizeAgyModelId(modelId).toLowerCase();
  const stripped = normalized.match(AGY_EFFORT_SUFFIX_RE)?.[1] ?? normalized;
  return stripped === "gemini-3.1-pro" ? "gemini-3.1-pro-preview" : stripped;
}

/**
 * Claude 家族在 agy 1.5.x 里没有内置显示名表：`claude-*-(low|medium|high|…)`
 * 变体在 `/model` 里只会裸显原始 ID（实测 agy 1.5.22），而 Gemini 变体会折叠成
 * `Gemini X.Y (High)` 这类干净条目。因此 Claude 一律不展开 effort 变体，
 * 只输出裸 base ID——零重复且工具调用端到端可用；effort 由 agy 的 `--effort`
 * 会话级开关承载。Gemini 家族维持变体展开（折叠显示名表覆盖它们）。
 */
function isClaudeFamilyBase(base: string): boolean {
  return /^claude-(?:opus|sonnet|haiku)-\d/.test(base);
}

function defaultAgyEffortLevels(base: string): readonly string[] {
  if (isClaudeFamilyBase(base)) return [];
  if (/^gemini-3\.\d+-flash(?:-lite)?$/.test(base) && base !== "gemini-3.5-flash-lite") return GEMINI_FLASH_EFFORTS;
  if (/^gemini-4-[a-z0-9-]+$/.test(base)) return GEMINI_4_BASE_EFFORTS;
  return [];
}

function resolveAgyEffortLevels(base: string, effortByModel?: ReadonlyMap<string, readonly string[]>): readonly string[] {
  if (isClaudeFamilyBase(base)) return [];
  const fallback = defaultAgyEffortLevels(base);
  const configured = effortByModel?.get(base);
  const declared = configured?.filter((level): level is string => typeof level === "string").map((level) => level.trim().toLowerCase()) ?? [];
  const merged = new Set([...fallback, ...declared]);
  return AGY_EFFORT_LEVEL_ORDER.filter((level) => merged.has(level));
}

function canonicalAgyEffortVariants(base: string, levels: readonly string[]): string[] {
  return levels
    .filter((level) => AGY_CANONICAL_EFFORT_SUFFIX_RE.test(`${base}-${level}`))
    .map((level) => `${base}-${level}`);
}

function selectAgyTierVariant(base: string, effortByModel?: ReadonlyMap<string, readonly string[]>): string {
  const variants = canonicalAgyEffortVariants(base, resolveAgyEffortLevels(base, effortByModel));
  return variants.find((id) => id.endsWith("-xhigh")) ?? variants.find((id) => id.endsWith("-high")) ?? variants[0] ?? base;
}

/**
 * 为 agy 网关模式展开官方 Effort 滑块变体（按 max -> minimal 降序）：
 * 已带后缀或存在同 base 显式后缀变体的模型原样保留；优先按 `effortByModel` 动态展开，
 * Gemini 4 / Gemini 3.x Flash 家族叠加 agy CLI 内置的固定 high/medium/low 变体。
 */
export function expandAgyGatewayModelsWithEffort(
  models: readonly string[],
  effortByModel?: ReadonlyMap<string, readonly string[]>,
): string[] {
  const explicitEffortBases = new Set<string>();
  for (const raw of models) {
    const base = normalizeAgyModelId(raw).toLowerCase().match(AGY_EFFORT_SUFFIX_RE)?.[1];
    if (base) explicitEffortBases.add(base === "gemini-3.1-pro" ? "gemini-3.1-pro-preview" : base);
  }
  const effortLookup = new Map<string, readonly string[]>();
  if (effortByModel) {
    for (const [k, v] of effortByModel) {
      const key = normalizeAgyModelId(k).toLowerCase();
      if (key && !effortLookup.has(key)) effortLookup.set(key, v);
    }
  }

  const seen = new Set<string>();
  const expanded: string[] = [];
  const pushUnique = (id: string) => {
    const key = id.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    expanded.push(id);
  };

  for (const raw of models) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = normalizeAgyModelId(trimmed).toLowerCase();
    const base = normalizeAgyModelBase(trimmed);
    if (AGY_EFFORT_SUFFIX_RE.test(normalized) || explicitEffortBases.has(base)) {
      pushUnique(trimmed);
      continue;
    }
    const levels = resolveAgyEffortLevels(base, effortLookup);
    const variants = canonicalAgyEffortVariants(base, levels);
    if (variants.length > 0) for (const variant of variants) pushUnique(variant);
    else pushUnique(trimmed);
  }
  return expanded;
}

const AGY_NON_CHAT_MODEL_RE = /(?:^|-)(?:image|video|audio|tts|asr|embedding|veo|lyria|aqa)(?:$|-)/i;
const AGY_GEMMA_MODEL_RE = /^gemma-/i;
/**
 * 服务端 /v1beta/models 目录仍会广播这些 ID，但端到端实测不可作为反重力聊天
 * 模型使用：`gemini-4-hydrogen-sonar` 实际返回的是规则/安全 JSON，而不是聊天响应。
 * CLI 必须在注入 AGY_LLM_GATEWAY_MODELS 前过滤，否则用户会在 `/model` 里点到必挂项。
 *
 * 注意：claude-opus/sonnet/haiku 家族曾在此名单内——当时 agy CLI 的 genai 请求
 * 回落到普通 Kiro/Claude 渠道后被 `custom.input_schema` 400 拒绝。2026-12-03 实测
 * 根因已消除（回落路径 schema 大小写修复 + 反重力请求优先命中 agy 自研反代渠道
 * ch1000110），裸名与 low/medium/high 变体的对话与工具调用均实机验证通过，
 * 家族恢复放行；若未来再出现 400，应先核实服务端路由而非加回过滤。
 */
const AGY_UNHEALTHY_MODEL_RE = /^gemini-4-hydrogen-sonar(?:-(?:low|medium|high|xhigh|max|minimal))?$/i;
const AGY_SUPPORTED_MODEL_PATTERNS = [
  /^claude-(?:opus|sonnet|haiku)-\d+(?:-\d+)*(?:-(?:thinking|low|medium|high|minimal|xhigh|max))?$/,
  /^gemini-3\.1-pro(?:-preview)?(?:-(?:low|medium|high|minimal|xhigh|max))?$/,
  /^gemini-3\.\d+-flash(?:-(?:low|medium|high|minimal|xhigh|max))?$/,
  /^gemini-3\.5-flash-lite(?:-(?:low|medium|high|minimal|xhigh|max))?$/,
  /^gemini-4-[a-z0-9-]+$/,
  /^gpt-oss-\d+[a-z0-9-]*$/,
] as const;

/** 剥离可能残留的 `models/` 前缀（例如 `models/claude-opus-4-6` -> `claude-opus-4-6`） */
export function normalizeAgyModelId(modelId: string): string {
  const trimmed = modelId.trim();
  return /^models\//i.test(trimmed) ? trimmed.slice("models/".length) : trimmed;
}

export function isAgySupportedModelId(modelId: string): boolean {
  const id = normalizeAgyModelId(modelId).toLowerCase();
  if (!id || id.includes("/")) return false;
  if (AGY_NON_CHAT_MODEL_RE.test(id) || AGY_GEMMA_MODEL_RE.test(id) || AGY_UNHEALTHY_MODEL_RE.test(id)) return false;
  return AGY_SUPPORTED_MODEL_PATTERNS.some((pattern) => pattern.test(id));
}

export function getCachedAgyChatEntries(
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
  env: Record<string, string | undefined> = process.env,
) {
  const key = resolveAgyApiKey(providerOrConfig, fallbackApiKey, env);
  const gatewayUrl = resolveAgyGatewayUrl(providerOrConfig?.baseUrl, env);
  const raw =
    (gatewayUrl ? getTakoModels(gatewayUrl, "gemini", key) : null) ??
    (providerOrConfig?.baseUrl && gatewayUrl !== providerOrConfig.baseUrl
      ? getTakoModels(providerOrConfig.baseUrl, "gemini", key)
      : null);
  if (!raw) return null;
  const preset =
    (gatewayUrl ? getTakoCliPreset(gatewayUrl, key, "agy") : undefined) ??
    (providerOrConfig?.baseUrl ? getTakoCliPreset(providerOrConfig.baseUrl, key, "agy") : undefined);
  const extraSet = preset?.extra_allowed_models?.length
    ? new Set(preset.extra_allowed_models.map((id) => normalizeAgyModelId(id).toLowerCase()))
    : undefined;
  return filterChatModels(raw).filter(
    (entry) => checkServerClientCompatibility(entry, "agy", extraSet) ?? isAgySupportedModelId(entry.id),
  );
}

export function resolveAgyGatewayModels(
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const entries = getCachedAgyChatEntries(providerOrConfig, fallbackApiKey, env);
  if (entries?.length) {
    const filtered: string[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const id = normalizeAgyModelId(entry.id).toLowerCase();
      // 旧缓存/旧服务端可能广播手写 effort ID。agy 只认一小撮内置变体；
      // 其余先归一到 base，再由 expandAgyGatewayModelsWithEffort 生成有效变体，
      // 这样升级新版后脏缓存不会继续原样泄漏进 `/model`。
      const base = normalizeAgyModelBase(id);
      if (!base || seen.has(base)) continue;
      seen.add(base);
      filtered.push(base);
    }
    if (filtered.length > 0) return filtered;
  }
  return [...DEFAULT_AGY_GATEWAY_MODELS];
}

export function resolveAgyGatewayEffortMap(
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
  env: Record<string, string | undefined> = process.env,
): Map<string, readonly string[]> | undefined {
  const entries = getCachedAgyChatEntries(providerOrConfig, fallbackApiKey, env);
  if (!entries?.length) return undefined;
  const effortMap = new Map<string, readonly string[]>();
  for (const entry of entries) {
    const levels = entry.supportedEffortLevels;
    if (!Array.isArray(levels) || levels.length === 0) continue;
    const normalized = normalizeAgyModelBase(entry.id);
    if (!effortMap.has(normalized)) effortMap.set(normalized, levels);
  }
  return effortMap.size > 0 ? effortMap : undefined;
}

/** Flagship / main-chat models. Background tiers must not fall through to these. */
function isExpensiveBackgroundModel(model: string): boolean {
  const base = model.match(AGY_EFFORT_SUFFIX_RE)?.[1] ?? model;
  return /^(?:claude-(?:opus|sonnet)-|gemini-4-|gemini-3\.1-pro)/.test(base);
}

/**
 * Background tiers (title generation, context compression) must not land on
 * Claude Opus/Sonnet or a Gemini flagship. `allowFlashLite` keeps the flash
 * tier from collapsing onto the even-cheaper lite bucket when a real flash
 * model exists later in the list.
 */
function selectCheapAgyBase(
  candidates: readonly string[],
  options: { allowFlashLite: boolean },
): string | undefined {
  return candidates.find((model) => {
    if (isExpensiveBackgroundModel(model)) return false;
    if (!options.allowFlashLite && /flash-lite/.test(model)) return false;
    return true;
  });
}

export function resolveAgyTierModels(
  models: readonly string[],
  effortByModel?: ReadonlyMap<string, readonly string[]>,
): { pro: string; flash: string; flashLite: string } {
  const list = models.length > 0 ? [...models] : [...DEFAULT_AGY_GATEWAY_MODELS];
  // pro 档优先选有 xhigh 变体的旗舰（gemini-4/claude-opus 家族里能力上限最高的），
  // 没有 xhigh 旗舰才退到列表里第一个 pro 形态模型；gemini-3.1-pro 仅作最后兜底。
  // 连这些都没有时，也不要落到列表第一个（常常是 claude-opus-* / claude-sonnet-*）。
  const flagshipBases = list.filter((m) => /^claude-opus-|^gemini-4-/.test(m));
  const xhighFlagship = flagshipBases.find((m) =>
    canonicalAgyEffortVariants(m, resolveAgyEffortLevels(m, effortByModel)).some((id) => id.endsWith("-xhigh")),
  );
  const proBase =
    xhighFlagship ??
    flagshipBases[0] ??
    list.find((m) => /^gemini-3\.1-pro/.test(m)) ??
    selectCheapAgyBase(list, { allowFlashLite: true }) ??
    list[0];
  // FLASH 是 agy 后台轻量任务（会话标题、上下文压缩）的默认模型。
  // 优先低价 Gemini Flash（含显式 medium 变体），没有再降到 flash-lite / gpt-oss。
  // 绝不把 claude-sonnet-* / claude-opus-* 当作该档的优先或兜底项：
  // 旧正则把 sonnet 写在 gemini flash 前面，列表顺序一变就会误扣贵价模型。
  const geminiFlash = list.filter((m) => /^gemini-\d+(?:\.\d+)?-flash(?!-lite)/.test(m));
  const preferredGeminiFlash =
    geminiFlash.find((m) => /-medium$/.test(m)) ??
    geminiFlash.find((m) => !AGY_EFFORT_SUFFIX_RE.test(m)) ??
    geminiFlash[0];
  const flashBase =
    preferredGeminiFlash ??
    selectCheapAgyBase(list, { allowFlashLite: true }) ??
    list.find((m) => !isExpensiveBackgroundModel(m)) ??
    list[0];
  const flashLiteBase =
    list.find((m) => /flash-lite|^gpt-oss-/.test(m) && !isExpensiveBackgroundModel(m)) ?? flashBase;
  // TIER_* 不能写裸 base：agy 会把裸 base 当作额外模型插进 `/model`，
  // 与 AGY_LLM_GATEWAY_MODELS 里的 effort 变体形成重复行。统一选列表中已有的
  // 最高档官方变体；没有变体的模型才保留裸 ID。
  return {
    pro: selectAgyTierVariant(proBase, effortByModel),
    flash: selectAgyTierVariant(flashBase, effortByModel),
    flashLite: selectAgyTierVariant(flashLiteBase, effortByModel),
  };
}

export const AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY = "AGY_CLI_AUTO_COMPACT_OVERRIDE" as const;
/**
 * agy CLI 在 `gateway`（`openai` 协议）模式下内置 1M 模型表的原生自动压缩基线。
 *
 * 注意：agy 内部的 `512K` 默认封顶（`store.AutoCompactWindow`）仅对 `gemini_api_key` 生效；
 * `auth_method=gateway` 会跳过 512K，并按内置 Gemini 模型表（`MaxTokens=1,048,576`、
 * `MaxOutputTokens=65,536`）由 `GetCheckpointConfig` 推算 `983,040` tokens 才自动压缩。
 * 取 `960,000`（`1,000,000 - 40,000`）作为停止覆盖门限：任何 `< 1M` 的服务端受限窗口
 * （如 400K / 550K / 600K）都会注入 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，避免越过上游 650K 硬护栏；
 * 仅当服务端放开到 1M（`1,000,000` / `1,048,576`）及以上时返回 null，交回 agy 原生默认。
 */
export const AGY_BUILTIN_AUTO_COMPACT_THRESHOLD = 960_000;
/** 对齐 agy 内部 GetDefaultCheckpointConfigForModel 的 40K 输出/安全缓冲预留。 */
export const AGY_AUTO_COMPACT_RESERVE_TOKENS = 40_000;
/** agy 启动前刷新服务端 `/v1beta/models` 缓存的最大陈旧时长（5 分钟）。 */
export const AGY_LAUNCH_CATALOG_TTL_MS = 5 * 60 * 1000;
const AGY_LAUNCH_REFRESH_TIMEOUT_MS = 1_200;
const AGY_LIGHTWEIGHT_MODEL_RE = /^(?:claude-haiku-|gpt-oss-)|flash-lite/i;
const RFC2606_NON_ROUTABLE_HOST_RE = /(?:^|\.)(?:invalid|test|example)$/i;

/**
 * 将服务端下发的模型上下文窗口（`/v1beta/models` 的 `inputTokenLimit`，源自 Tako `ModelContextWindows`）
 * 换算为 `agy` 的自动压缩触发阈值。
 *
 * - 留出 `min(40K, 20%)` 安全缓冲，避免单次大工具输出在触发压缩前冲破上游硬顶（如 450K / 650K）。
 * - 仅当换算结果低于 `agy` 在 gateway 模式下的 1M 原生压缩门限（960K）时返回覆盖值；
 *   若服务端放开到 1M（`>= 1,000,000`）窗口，返回 null，自动恢复 `agy` 原生默认行为。
 */
export function computeAgyAutoCompactTokens(contextWindow: number): number | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  const windowTokens = Math.floor(contextWindow);
  const reserve = Math.min(AGY_AUTO_COMPACT_RESERVE_TOKENS, Math.floor(windowTokens * 0.2));
  const target = windowTokens - reserve;
  if (target <= 0 || target >= AGY_BUILTIN_AUTO_COMPACT_THRESHOLD) return null;
  return target;
}

/**
 * 读取服务端 `/v1beta/models?client=agy` 缓存里指定模型的上下文窗口（inputTokenLimit）。
 * 自动剥离 `models/` 前缀与 effort 后缀（如 `gemini-4-neon-xhigh` -> `gemini-4-neon`）。
 */
export function resolveAgyServerContextWindow(
  providerOrConfig?: AgyProviderLike,
  modelId?: string,
  fallbackApiKey?: string,
  baseEnv: Record<string, string | undefined> = process.env,
): number | undefined {
  const entries = getCachedAgyChatEntries(providerOrConfig, fallbackApiKey, baseEnv);
  if (!entries?.length || !modelId?.trim()) return undefined;
  const targetBase = normalizeAgyModelBase(modelId);
  let matched: number | undefined;
  for (const entry of entries) {
    const win = entry.effectiveContextWindow ?? entry.contextWindow;
    if (!Number.isFinite(win) || win <= 0) continue;
    if (normalizeAgyModelBase(entry.id) === targetBase) {
      matched = matched === undefined ? win : Math.min(matched, win);
    }
  }
  return matched;
}

/**
 * 根据 Tako 服务端下发的 `inputTokenLimit` 动态计算 `AGY_CLI_AUTO_COMPACT_OVERRIDE`。
 *
 * 规则：
 * 1. 用户显式设置了 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 时始终尊重用户值。
 * 2. `AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai` 时，`agy` 会直接读取 `/v1beta/models` 的
 *    `inputTokenLimit` 按模型各自钳制，不需要 CLI 侧注入全局覆盖。
 * 3. 默认 `openai` 协议下，`agy` 解析 `/v1/models` 会丢弃窗口字段；此时由 Tako CLI
 *    将服务端同步来的 `inputTokenLimit` 自动桥接为 `AGY_CLI_AUTO_COMPACT_OVERRIDE`：
 *    - 若指定了 `modelId`（如 `--model` / 面板选模 / 恢复会话），精确跟随该模型的服务端窗口；
 *    - 若未指定模型，取主力聊天模型（排除 haiku / flash-lite / gpt-oss 等小窗口轻量模型）中
 *      受服务端限制的最小压缩线，确保会话中切换到受限模型也不会先撞网关硬顶。
 */
export function resolveAgyAutoCompactOverride(
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
  baseEnv: Record<string, string | undefined> = process.env,
  opts?: { modelId?: string; wireProtocol?: string },
): string | undefined {
  const userOverride = baseEnv[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]?.trim();
  if (userOverride) return userOverride;

  const wireProtocol = (opts?.wireProtocol ?? baseEnv.AGY_LLM_GATEWAY_WIRE_PROTOCOL)?.trim().toLowerCase() || "openai";
  if (wireProtocol === "genai") return undefined;

  const entries = getCachedAgyChatEntries(providerOrConfig, fallbackApiKey, baseEnv);
  if (!entries?.length) return undefined;

  if (opts?.modelId?.trim()) {
    const serverCtx = resolveAgyServerContextWindow(providerOrConfig, opts.modelId, fallbackApiKey, baseEnv);
    if (serverCtx === undefined) return undefined;
    const tokens = computeAgyAutoCompactTokens(serverCtx);
    return tokens ? String(tokens) : undefined;
  }

  let minCompactTokens: number | null = null;
  for (const entry of entries) {
    const win = entry.effectiveContextWindow ?? entry.contextWindow;
    if (!Number.isFinite(win) || win <= 0) continue;
    const base = normalizeAgyModelBase(entry.id);
    if (!base || AGY_LIGHTWEIGHT_MODEL_RE.test(base)) continue;
    const tokens = computeAgyAutoCompactTokens(win);
    if (tokens !== null && (minCompactTokens === null || tokens < minCompactTokens)) {
      minCompactTokens = tokens;
    }
  }
  return minCompactTokens !== null ? String(minCompactTokens) : undefined;
}

/**
 * 启动 `agy` 前按需短超时刷新 Tako `/v1beta/models?client=agy` 缓存（默认 5 分钟 TTL，最长等 1.5s），
 * 让服务端 `ModelContextWindows` 调整能快速生效且绝不阻塞离线启动。
 */
export async function refreshAgyCatalogForLaunch(
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
  baseEnv: Record<string, string | undefined> = process.env,
  opts?: { maxAgeMs?: number; timeoutMs?: number },
): Promise<void> {
  if (baseEnv.TAKO_SKIP_AGY_CATALOG_REFRESH === "1") return;
  if (!providerOrConfig || (providerOrConfig.type !== "tako" && providerOrConfig.type !== "custom")) {
    return;
  }
  const gatewayUrl = resolveAgyGatewayUrl(providerOrConfig.baseUrl, baseEnv);
  const apiKey = resolveAgyApiKey(providerOrConfig, fallbackApiKey, baseEnv);
  if (!gatewayUrl || !apiKey) return;

  try {
    const hostname = new URL(gatewayUrl).hostname;
    if (RFC2606_NON_ROUTABLE_HOST_RE.test(hostname)) return;
  } catch {
    return;
  }

  const maxAgeMs = opts?.maxAgeMs ?? AGY_LAUNCH_CATALOG_TTL_MS;
  const age = getTakoModelsAgeMs(gatewayUrl, "gemini", apiKey);
  if (age !== null && age < maxAgeMs) return;

  const timeoutMs = opts?.timeoutMs ?? AGY_LAUNCH_REFRESH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      refreshTakoModels(gatewayUrl, apiKey, "gemini", { timeoutMs }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
  } catch {
    // 刷新失败静默降级到已有缓存，绝不阻断客户端启动。
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function computeAgyGatewayEnvVars(
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const gatewayUrl = resolveAgyGatewayUrl(providerOrConfig?.baseUrl, baseEnv);
  const gatewayKey = resolveAgyApiKey(providerOrConfig, fallbackApiKey, baseEnv);
  const models = resolveAgyGatewayModels(providerOrConfig, fallbackApiKey, baseEnv);
  const effortMap = resolveAgyGatewayEffortMap(providerOrConfig, fallbackApiKey, baseEnv);
  const tiers = resolveAgyTierModels(models, effortMap);
  const gatewayModels = expandAgyGatewayModelsWithEffort(models, effortMap);

  const envVars: Record<string, string> = {};
  if (gatewayUrl) envVars.AGY_LLM_GATEWAY_URL = gatewayUrl;
  envVars.AGY_LLM_GATEWAY_API_KEY = gatewayKey;
  // 默认 openai：2026-12-03 真机实测 agy 1.5.22 + genai 协议时，claude-* 请求
  // 的工具 schema 被上游 Kiro 渠道以 custom.input_schema 400 拒绝（裸 ID 与 effort
  // 变体同挂）；openai 协议下 claude/gemini 家族的对话与工具调用全链路均通。
  envVars.AGY_LLM_GATEWAY_WIRE_PROTOCOL = baseEnv.AGY_LLM_GATEWAY_WIRE_PROTOCOL?.trim() || "openai";
  envVars.AGY_CLI_DISABLE_AUTO_UPDATE = baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE?.trim() || "1";
  envVars.AGY_LLM_GATEWAY_MODELS = baseEnv.AGY_LLM_GATEWAY_MODELS?.trim() || gatewayModels.join(",");
  envVars.AGY_LLM_GATEWAY_TIER_PRO = baseEnv.AGY_LLM_GATEWAY_TIER_PRO?.trim() || tiers.pro;
  envVars.AGY_LLM_GATEWAY_TIER_FLASH = baseEnv.AGY_LLM_GATEWAY_TIER_FLASH?.trim() || tiers.flash;
  envVars.AGY_LLM_GATEWAY_TIER_FLASH_LITE = baseEnv.AGY_LLM_GATEWAY_TIER_FLASH_LITE?.trim() || tiers.flashLite;
  const autoCompact = resolveAgyAutoCompactOverride(providerOrConfig, fallbackApiKey, baseEnv, {
    wireProtocol: envVars.AGY_LLM_GATEWAY_WIRE_PROTOCOL,
  });
  if (autoCompact) {
    envVars[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY] = autoCompact;
  }
  return envVars;
}

export function buildAgyModelOptions(provider?: Provider): LaunchOption[] {
  if (!provider || (provider.type !== "tako" && provider.type !== "custom") || !provider.baseUrl) {
    return [];
  }
  if (!resolveAgyApiKey(provider)) return [];
  const filtered = getCachedAgyChatEntries(provider) ?? [];
  const entries: Array<{ id: string; displayName: string; description: string }> =
    filtered.length > 0
      ? filtered
      : DEFAULT_AGY_GATEWAY_MODELS.map((id) => ({ id, displayName: id, description: "" }));

  const seen = new Set<string>();
  const options: LaunchOption[] = [];
  for (const entry of entries) {
    // 与 resolveAgyGatewayModels 一样归一到 base：旧缓存里的手写 effort ID
    // （如 gemini-3.1-pro-high/low）不能在 Launcher picker 里继续作为独立行出现。
    const modelId = normalizeAgyModelBase(entry.id);
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    options.push({
      id: `model-${modelId}`,
      label: { en: entry.displayName, zh: entry.displayName },
      shortLabel: entry.displayName,
      description: {
        en: entry.description || `Use ${entry.displayName}`,
        zh: entry.description || `使用 ${entry.displayName}`,
      },
      flag: `--model ${modelId}`,
      args: ["--model", modelId],
      group: "model",
    });
  }
  return options;
}
