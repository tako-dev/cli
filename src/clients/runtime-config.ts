/**
 * 统一客户端运行时模型规格映射中心 (`runtime-config.ts`)
 *
 * 职责：
 * 1. 从服务端统一目录 (`/api/catalog/me` 或 `/v1/models?client_version=tako-cli`) 解析有效上下文窗口 `W_eff`、
 *    最大输出 `maxOutputTokens`、推理档位、多模态输入与客户端专属覆写（`append_1m_tag`、`effective_window_percent` 等）；
 * 2. 对 `tako` / `custom` 渠道坚持「服务端目录优先于本地静态 bundled 表」，彻底消除本地快照陈旧覆盖服务端窗口的问题；
 * 3. 严格执行「零二次扣减」铁律：Claude Code 直接接收原始 `W_eff`（由其内部自行扣减 `min(maxOut, 20000) + 13000`），
 *    切换至无窗口声明模型时显式清空旧窗口环境变量，防止大窗口泄漏到小窗口模型。
 */
import { BUNDLED_ENTRIES } from "../models/bundled";
import { getModelEntry } from "../models/catalog";
import {
  checkServerClientCompatibility,
  filterChatModels,
  getTakoCliPreset,
  getTakoModels,
  type TakoApiType,
  type TakoCliClientKey,
  type TakoModelEntry,
} from "../models/tako";
import type { Provider, ProviderContext } from "../providers/types";

export const CLAUDE_AUTO_COMPACT_WINDOW_KEY = "CLAUDE_CODE_AUTO_COMPACT_WINDOW" as const;
export const CLAUDE_MAX_CONTEXT_TOKENS_KEY = "CLAUDE_CODE_MAX_CONTEXT_TOKENS" as const;
export const TAKO_MODEL_CONTEXT_WINDOW_KEY = "TAKO_MODEL_CONTEXT_WINDOW" as const;

export interface EffectiveCliModelSpec {
  id: string;
  bareId: string;
  displayName: string;
  /** Effective usable context window (W_eff). 0 when unknown. */
  effectiveContextWindow: number;
  maxOutputTokens?: number;
  supportedEffortLevels?: string[];
  defaultReasoningLevel?: string;
  inputModalities?: string[];
  append1mTag?: boolean;
  codexEffectiveWindowPercent?: number;
}

export function stripOneMSuffix(modelId: string): string {
  return modelId.trim().replace(/\[1m\]$|:1m$/i, "");
}

export function findServerCatalogEntry(
  provider: Pick<ProviderContext, "baseUrl" | "apiKey"> | undefined,
  apiType: TakoApiType,
  modelId: string,
): TakoModelEntry | undefined {
  if (!provider?.baseUrl || !provider.apiKey || !modelId.trim()) return undefined;
  const entries = getTakoModels(provider.baseUrl, apiType, provider.apiKey);
  if (!entries?.length) return undefined;
  const trimmed = modelId.trim();
  const bare = stripOneMSuffix(trimmed);
  return entries.find((e) => e.id === bare || e.id === trimmed);
}

/**
 * Resolve effective model runtime spec for a CLI target.
 * Priority for context window (W_eff):
 *   1. User explicit `provider.modelContextWindow` (only when launching provider's own `provider.model`)
 *   2. Server catalog `effectiveContextWindow ?? contextWindow` (authoritative SOT for Tako/custom gateways!)
 *   3. Local `models.dev` / `BUNDLED_ENTRIES` fallback (for offline cold start or non-Tako providers)
 */
export function resolveEffectiveCliModelSpec(
  provider: ProviderContext | undefined,
  apiType: TakoApiType,
  modelId?: string,
): EffectiveCliModelSpec | undefined {
  const rawId = (modelId ?? provider?.model)?.trim();
  if (!rawId) return undefined;
  const bareId = stripOneMSuffix(rawId);

  const serverEntry = findServerCatalogEntry(provider, apiType, rawId);
  const localEntry = getModelEntry(rawId) ?? BUNDLED_ENTRIES.find((e) => e.id === bareId);

  let effectiveContextWindow = 0;
  if (
    provider &&
    (!modelId || stripOneMSuffix(modelId) === stripOneMSuffix(provider.model ?? "")) &&
    provider.modelContextWindow &&
    provider.modelContextWindow > 0
  ) {
    effectiveContextWindow = provider.modelContextWindow;
  } else if (serverEntry) {
    const serverWin = serverEntry.effectiveContextWindow ?? serverEntry.contextWindow;
    if (serverWin > 0) {
      effectiveContextWindow = serverWin;
    } else if (provider?.type !== "tako" && localEntry?.contextWindow) {
      // If a Tako server explicitly reports 0 for a model in its catalog, do not invent a window;
      // non-Tako custom providers without window metadata may still fall back to local catalog.
      effectiveContextWindow = localEntry.contextWindow;
    }
  } else if (localEntry?.contextWindow && localEntry.contextWindow > 0) {
    effectiveContextWindow = localEntry.contextWindow;
  }

  return {
    id: rawId,
    bareId,
    displayName: serverEntry?.displayName ?? localEntry?.displayName ?? bareId,
    effectiveContextWindow,
    maxOutputTokens: serverEntry?.maxOutputTokens ?? localEntry?.outputLimit,
    supportedEffortLevels: serverEntry?.supportedEffortLevels,
    defaultReasoningLevel: serverEntry?.defaultReasoningLevel,
    inputModalities: serverEntry?.inputModalities,
    append1mTag: serverEntry?.append1mTag,
    codexEffectiveWindowPercent: serverEntry?.codexEffectiveWindowPercent,
  };
}

/**
 * Determine whether Claude Code requires `[1m]` suffix on `modelId` to unlock >200K context tier.
 * Honors explicit server `client_overrides.claude_code.append_1m_tag` first, then family+window rules.
 */
export function formatClaudeWireModelId(
  modelId: string,
  contextWindow?: number,
  explicitAppend1mTag?: boolean,
): string {
  if (!modelId) return modelId;
  if (modelId.endsWith("[1m]") || /:1m$/i.test(modelId)) return modelId;
  if (explicitAppend1mTag === true) return `${modelId}[1m]`;
  if (explicitAppend1mTag === false) return modelId;
  if (!/^(?:full-)?(claude|deepseek|kimi|mimo|grok)[-_]/i.test(modelId)) return modelId;
  if (contextWindow !== undefined) {
    return contextWindow > 200_000 ? `${modelId}[1m]` : modelId;
  }
  const entry = BUNDLED_ENTRIES.find((e) => e.id === modelId);
  if (!entry || entry.contextWindow < 1_000_000) return modelId;
  return `${modelId}[1m]`;
}

/**
 * Build Claude Code context window environment variables from `W_eff` (never pre-deducting reserve!).
 * When `clearWhenUnknown` is true and no window is known, emits empty strings to scrub stale parent env.
 */
export function buildClaudeContextWindowEnv(
  effectiveWindow?: number,
  opts?: { clearWhenUnknown?: boolean },
): Record<string, string> {
  if (effectiveWindow && effectiveWindow > 0) {
    const val = String(Math.floor(effectiveWindow));
    return {
      [CLAUDE_AUTO_COMPACT_WINDOW_KEY]: val,
      [CLAUDE_MAX_CONTEXT_TOKENS_KEY]: val,
      [TAKO_MODEL_CONTEXT_WINDOW_KEY]: val,
    };
  }
  if (opts?.clearWhenUnknown) {
    return {
      [CLAUDE_AUTO_COMPACT_WINDOW_KEY]: "",
      [CLAUDE_MAX_CONTEXT_TOKENS_KEY]: "",
      [TAKO_MODEL_CONTEXT_WINDOW_KEY]: "",
    };
  }
  return {};
}

function presetKeyToCliClient(presetKey: string): TakoCliClientKey | undefined {
  switch (presetKey.trim().toLowerCase()) {
    case "claude_cli":
    case "claude-code":
    case "claude_code":
      return "claude-code";
    case "codex_cli":
    case "codex":
      return "codex";
    case "agy":
    case "antigravity":
    case "antigravity_cli":
      return "agy";
    case "pi":
    case "pi_cli":
      return "pi";
    case "grok":
    case "grok_cli":
      return "grok";
    default:
      return undefined;
  }
}

/**
 * Resolve server-recommended CLI default model (`client_presets.cli[presetKey].default_model`),
 * intersected with the caller's available & compatible chat models, falling back to `fallbackModel`.
 */
export function resolveServerCliDefaultModel(
  provider: Pick<Provider, "type" | "baseUrl" | "apiKey"> | undefined,
  presetKey: string,
  apiType: TakoApiType,
  fallbackModel: string,
): string {
  if (!provider || (provider.type !== "tako" && provider.type !== "custom") || !provider.baseUrl || !provider.apiKey) {
    return fallbackModel;
  }
  const preset = getTakoCliPreset(provider.baseUrl, provider.apiKey, presetKey);
  const raw = getTakoModels(provider.baseUrl, apiType, provider.apiKey);
  const cliClient = presetKeyToCliClient(presetKey);
  const extraIds = Array.isArray(preset?.extra_allowed_models)
    ? preset.extra_allowed_models
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        .map((id) => id.trim().toLowerCase())
    : [];
  const extraSet = extraIds.length > 0 ? new Set(extraIds) : undefined;
  const chatIds = raw
    ? new Set(
        filterChatModels(raw)
          .filter((m) => !cliClient || checkServerClientCompatibility(m, cliClient, extraSet) !== false)
          .map((m) => m.id),
      )
    : null;
  const defaultModel = typeof preset?.default_model === "string" ? preset.default_model.trim() : "";
  if (defaultModel) {
    if (!chatIds || chatIds.has(defaultModel)) {
      return defaultModel;
    }
  }
  if (Array.isArray(preset?.recommended_models) && chatIds && chatIds.size > 0) {
    const hit = preset.recommended_models.find((id) => typeof id === "string" && chatIds.has(id.trim()));
    if (hit) return hit.trim();
  }
  return fallbackModel;
}
