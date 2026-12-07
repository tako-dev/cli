import type { LaunchOption } from "./base";
import type { Provider } from "../providers/types";
import { PROXY_BASE_URL } from "../config";
import { filterChatModels, getTakoModels } from "../models/tako";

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
  return raw ? filterChatModels(raw).filter((entry) => isAgySupportedModelId(entry.id)) : null;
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
