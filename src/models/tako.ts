/**
 * Tako 服务器统一模型目录缓存：
 * - 对 Tako 官方网关优先走 `GET /api/catalog/me`（单请求拿齐多协议可用模型、有效上下文窗口 W_eff、
 *   输出上限、推理档位、多模态输入/输出、能力 Tag 与 `client_presets`，支持 ETag 304 零流量续期）；
 * - 对旧版网关或自定义 OpenAI/Gemini 兼容网关无缝回退 `/v1/models?client_version=tako-cli` 与 `/v1beta/models?client=agy`；
 * - 磁盘快照全程走 `writeTextFileAtomic` 原子落盘，按 `baseUrl + apiType + keySha256` 严格隔离凭据。
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { PROXY_BASE_URL, TAKO_DIR } from "../config";
import { writeTextFileAtomic } from "./atomic-write";
import { getModelEntry, LOCAL_MODEL_OVERRIDES, normalizeModelId } from "./catalog";
import type { Provider } from "../providers/types";

export type TakoApiType = "openai" | "claude" | "gemini";

export interface TakoClientPresetEntry {
  default_model?: string;
  default_effort?: string;
  simple_models?: string[];
  featured_models?: string[];
  recommended_models?: string[];
  allowed_capabilities?: string[];
  extra_allowed_models?: string[];
  presets?: Record<string, string>;
}

export interface TakoClientPresets {
  desktop?: Record<string, TakoClientPresetEntry>;
  cli?: Record<string, TakoClientPresetEntry>;
  mcp?: Record<string, TakoClientPresetEntry>;
}

export interface TakoModelEntry {
  id: string;
  displayName: string;
  description: string;
  /** Effective usable context window (W_eff when server declares a clamp, otherwise physical context_window). */
  contextWindow: number;
  /** Physical context window when distinct from effectiveContextWindow. */
  rawContextWindow?: number;
  /** Explicit server-declared effective context window (W_eff). */
  effectiveContextWindow?: number;
  /** Optional server-declared max output tokens. */
  maxOutputTokens?: number;
  sortOrder: number;
  /**
   * 主能力分类（capability / model_category）：'chat' | 'router' | 'image' | 'video' | 'music' | 'tts' | 'asr' | ...
   * 缺省（旧缓存）按 'chat' 处理。非对话能力（包括未来新增如 '3d' / 'avatar'）由 filterChatModels 自动隔离。
   */
  category: string;
  /** Optional server-declared reasoning/effort tiers (e.g. ['low', 'medium', 'high', 'xhigh']). */
  supportedEffortLevels?: string[];
  defaultReasoningLevel?: string;
  /** Optional authoritative input/output modalities (e.g. ['text','image','audio','video','pdf']). */
  inputModalities?: string[];
  outputModalities?: string[];
  /** Optional sub-capability tags (e.g. ['reasoning','code','video.first_last_frame']). */
  capabilityTags?: string[];
  /** Optional authoritative list of clients this model supports (e.g. ['claude','codex','antigravity','workbuddy','claude_code','codex_cli','pi','grok']). */
  supportedClients?: string[];
  /** Optional negative list from client_overrides.unsupported_clients when top-level supported_clients wasn't materialized. */
  unsupportedClients?: string[];
  /** Optional explicit Claude Code [1m] flag from client_overrides.claude_code.append_1m_tag. */
  append1mTag?: boolean;
  /** Optional Codex effective_context_window_percent override. */
  codexEffectiveWindowPercent?: number;
}

export interface TakoModelLookupScope {
  baseUrl: string;
  apiType: TakoApiType;
  apiKey: string;
}

interface CacheBucket {
  fetchedAt: number;
  entries: TakoModelEntry[];
  etag?: string;
  clientPresets?: TakoClientPresets;
}

interface DiskSnapshot {
  version: 2;
  buckets: Record<string, CacheBucket>;
}

const REFRESH_TTL_MS = 60 * 60 * 1000; // 1h
const FETCH_TIMEOUT_MS = 8_000;

let cachePathOverride: string | null = null;
function cachePath(): string {
  return cachePathOverride ?? join(TAKO_DIR, "tako-models-cache.json");
}
export function _setCachePathForTest(p: string | null): void {
  cachePathOverride = p;
}

const memory = new Map<string, CacheBucket>();
let diskLoaded = false;
const inflight = new Map<string, Promise<void>>();
const unifiedInflight = new Map<string, Promise<boolean>>();

function normalizeBaseOrigin(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/(?:api|v1|v1beta)$/i, "").replace(/\/+$/, "");
}

function bucketKey(baseUrl: string, apiType: TakoApiType, apiKey: string): string {
  const bucketType = apiType === "gemini" ? "agy-v2" : apiType;
  const fingerprint = createHash("sha256").update(apiKey).digest("hex");
  return `${baseUrl.replace(/\/+$/, "")}#${bucketType}#${fingerprint}`;
}

function unifiedOriginKey(baseUrl: string, apiKey: string): string {
  const fingerprint = createHash("sha256").update(apiKey).digest("hex");
  return `${normalizeBaseOrigin(baseUrl)}#unified#${fingerprint}`;
}

function isUnifiedCatalogProvider(provider: Pick<Provider, "type" | "baseUrl">): boolean {
  if (process.env.TAKO_UNIFIED_CATALOG === "0") return false;
  if (process.env.TAKO_UNIFIED_CATALOG === "1") return provider.type === "tako" || provider.type === "custom";
  if (provider.type !== "tako" || !provider.baseUrl) return false;
  return normalizeBaseOrigin(provider.baseUrl).toLowerCase() === normalizeBaseOrigin(PROXY_BASE_URL).toLowerCase();
}

function loadDiskOnce(): void {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    const fs = require("node:fs") as typeof import("node:fs");
    const snap = JSON.parse(fs.readFileSync(cachePath(), "utf-8")) as DiskSnapshot;
    if (snap?.version !== 2 || typeof snap.buckets !== "object" || snap.buckets === null) return;
    for (const [k, v] of Object.entries(snap.buckets)) {
      if (typeof v?.fetchedAt === "number" && Array.isArray(v.entries)) {
        const sanitizedPresets = sanitizeClientPresets(v.clientPresets);
        const bucket: CacheBucket = {
          fetchedAt: v.fetchedAt,
          entries: v.entries,
        };
        if (typeof v.etag === "string" && v.etag.trim()) {
          bucket.etag = v.etag.trim();
        }
        if (sanitizedPresets) {
          bucket.clientPresets = sanitizedPresets;
        }
        memory.set(k, bucket);
      }
    }
  } catch {
    // no cache yet
  }
}

let writeDiskChain: Promise<void> = Promise.resolve();

function writeDisk(): Promise<void> {
  const target = cachePath();
  const next = writeDiskChain.then(async () => {
    try {
      const snap: DiskSnapshot = { version: 2, buckets: Object.fromEntries(memory) };
      await writeTextFileAtomic(target, JSON.stringify(snap));
    } catch {
      // 写不进就算了
    }
  });
  writeDiskChain = next;
  return next;
}

async function fetchWithHardTimeout(
  url: string | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "error" });
  } finally {
    clearTimeout(timer);
  }
}

const VALID_AGY_EFFORT_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function sanitizeSupportedEffortLevels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const levels: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const level = item.trim().toLowerCase();
    if (!VALID_AGY_EFFORT_LEVELS.has(level) || seen.has(level)) continue;
    seen.add(level);
    levels.push(level);
  }
  return levels.length > 0 ? levels : undefined;
}

function sanitizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function sanitizeStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    const val = sanitizeOptionalString(v);
    if (!key || !val) continue;
    out[key] = val;
    count++;
  }
  return count > 0 ? out : undefined;
}

function sanitizeClientPresetEntry(raw: unknown): TakoClientPresetEntry | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: TakoClientPresetEntry = {};
  let hasField = false;

  const defaultModel = sanitizeOptionalString(raw.default_model);
  if (defaultModel) { out.default_model = defaultModel; hasField = true; }

  const defaultEffort = sanitizeOptionalString(raw.default_effort);
  if (defaultEffort) { out.default_effort = defaultEffort; hasField = true; }

  const simpleModels = sanitizeStringArray(raw.simple_models);
  if (simpleModels) { out.simple_models = simpleModels; hasField = true; }

  const featuredModels = sanitizeStringArray(raw.featured_models);
  if (featuredModels) { out.featured_models = featuredModels; hasField = true; }

  const recommendedModels = sanitizeStringArray(raw.recommended_models);
  if (recommendedModels) { out.recommended_models = recommendedModels; hasField = true; }

  const allowedCapabilities = sanitizeStringArray(raw.allowed_capabilities);
  if (allowedCapabilities) { out.allowed_capabilities = allowedCapabilities; hasField = true; }

  const extraAllowedModels = sanitizeStringArray(raw.extra_allowed_models);
  if (extraAllowedModels) { out.extra_allowed_models = extraAllowedModels; hasField = true; }

  const presets = sanitizeStringRecord(raw.presets);
  if (presets) { out.presets = presets; hasField = true; }

  return hasField ? out : undefined;
}

function sanitizeClientPresetGroup(raw: unknown): Record<string, TakoClientPresetEntry> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, TakoClientPresetEntry> = {};
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (!key.trim()) continue;
    const entry = sanitizeClientPresetEntry(val);
    if (!entry) continue;
    out[key] = entry;
    count++;
  }
  return count > 0 ? out : undefined;
}

function sanitizeClientPresets(raw: unknown): TakoClientPresets | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: TakoClientPresets = {};
  const desktop = sanitizeClientPresetGroup(raw.desktop);
  if (desktop) out.desktop = desktop;
  const cli = sanitizeClientPresetGroup(raw.cli);
  if (cli) out.cli = cli;
  const mcp = sanitizeClientPresetGroup(raw.mcp);
  if (mcp) out.mcp = mcp;
  return (desktop || cli || mcp) ? out : undefined;
}

interface CodexModelDTO {
  slug?: string;
  display_name?: string;
  description?: string;
  context_window?: number | null;
  effective_context_window?: number | null;
  max_output_tokens?: number | null;
  priority?: number;
  model_category?: string;
  reasoning_levels?: unknown;
  default_reasoning_level?: string;
  input_modalities?: unknown;
  output_modalities?: unknown;
  capability_tags?: unknown;
  supported_clients?: unknown;
  append_1m_tag?: boolean;
  codex_effective_window_percent?: number;
}

export function parseCodexResponse(json: unknown, apiType?: TakoApiType): TakoModelEntry[] {
  const arr = (json as { models?: unknown })?.models;
  if (Array.isArray(arr)) {
    const out: TakoModelEntry[] = [];
    for (const raw of arr as CodexModelDTO[]) {
      const id = raw?.slug;
      if (typeof id !== "string" || !id) continue;
      const rawCtx = typeof raw.context_window === "number" && raw.context_window > 0 ? raw.context_window : 0;
      const effCtx = typeof raw.effective_context_window === "number" && raw.effective_context_window > 0
        ? raw.effective_context_window
        : rawCtx;
      const resolvedCtx = effCtx > 0 ? effCtx : (LOCAL_MODEL_OVERRIDES[id]?.contextWindow ?? 0);
      const entry: TakoModelEntry = {
        id,
        displayName: raw.display_name || id,
        description: raw.description || "",
        contextWindow: resolvedCtx,
        sortOrder: typeof raw.priority === "number" ? raw.priority : 0,
        category: typeof raw.model_category === "string" && raw.model_category
          ? raw.model_category
          : "chat",
      };
      if (rawCtx > 0 && rawCtx !== resolvedCtx) entry.rawContextWindow = rawCtx;
      if (effCtx > 0) entry.effectiveContextWindow = effCtx;
      if (typeof raw.max_output_tokens === "number" && raw.max_output_tokens > 0) {
        entry.maxOutputTokens = raw.max_output_tokens;
      }
      const efforts = sanitizeSupportedEffortLevels(raw.reasoning_levels);
      if (efforts) entry.supportedEffortLevels = efforts;
      if (typeof raw.default_reasoning_level === "string" && raw.default_reasoning_level.trim()) {
        entry.defaultReasoningLevel = raw.default_reasoning_level.trim();
      }
      const inMods = sanitizeStringArray(raw.input_modalities);
      if (inMods) entry.inputModalities = inMods;
      const outMods = sanitizeStringArray(raw.output_modalities);
      if (outMods) entry.outputModalities = outMods;
      const capTags = sanitizeStringArray(raw.capability_tags);
      if (capTags) entry.capabilityTags = capTags;
      if (Array.isArray(raw.supported_clients)) {
        entry.supportedClients = (sanitizeStringArray(raw.supported_clients) ?? []).map((c) => c.toLowerCase());
      }
      if (typeof raw.append_1m_tag === "boolean") entry.append1mTag = raw.append_1m_tag;
      if (typeof raw.codex_effective_window_percent === "number" && raw.codex_effective_window_percent > 0) {
        entry.codexEffectiveWindowPercent = raw.codex_effective_window_percent;
      }
      out.push(entry);
    }
    out.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    return out;
  }
  return parseOpenAIResponse(json, apiType ?? "openai");
}

interface OpenAIModelDTO {
  id?: string;
  object?: string;
  owned_by?: string;
  supported_endpoint_types?: string[];
}

function parseOpenAIResponse(json: unknown, apiType: TakoApiType): TakoModelEntry[] {
  const arr = (json as { data?: unknown })?.data;
  if (!Array.isArray(arr)) return [];
  const want = apiType === "claude" ? "anthropic" : "openai";
  const out: TakoModelEntry[] = [];
  for (const raw of arr as OpenAIModelDTO[]) {
    const id = raw?.id;
    if (typeof id !== "string" || !id) continue;
    const endpoints = raw.supported_endpoint_types;
    if (Array.isArray(endpoints) && endpoints.length > 0 && !endpoints.includes(want)) {
      continue;
    }
    const meta = getModelEntry(id);
    out.push({
      id,
      displayName: meta?.displayName || id,
      description: "",
      contextWindow: meta?.contextWindow ?? 0,
      sortOrder: 0,
      category: /^gpt-image|^grok-imagine|-image($|-)|-video($|-)|-tts($|-)|-audio($|-)|^lyria-|^speech_|^wan\d|^happywan|seedance|seedream/i.test(id)
        ? "image"
        : "chat",
    });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** Parse GET /api/catalog/me (or /api/catalog) unified catalog payload into per-protocol buckets. */
export function parseUnifiedCatalogResponse(
  json: unknown,
  apiType: TakoApiType,
): { entries: TakoModelEntry[]; etag?: string; clientPresets?: TakoClientPresets } | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const envelope = json as Record<string, unknown>;
  const root = (
    envelope.data && typeof envelope.data === "object" && !Array.isArray(envelope.data) &&
    Array.isArray((envelope.data as Record<string, unknown>).models)
  )
    ? (envelope.data as Record<string, unknown>)
    : envelope;

  if (!Array.isArray(root.models)) return null;
  const isUnifiedShape =
    typeof root.catalog_version === "string" ||
    typeof root.schema_version === "number" ||
    Array.isArray(root.capabilities) ||
    root.models.some((m) => m && typeof m === "object" && typeof (m as Record<string, unknown>).capability === "string");
  if (!isUnifiedShape) return null;

  const out: TakoModelEntry[] = [];
  for (let idx = 0; idx < root.models.length; idx++) {
    const rawItem = root.models[idx];
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return null;
    const raw = rawItem as Record<string, unknown>;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id) return null;

    const capability = typeof raw.capability === "string" && raw.capability.trim()
      ? raw.capability.trim().toLowerCase()
      : "chat";
    const isChatLike = capability === "chat" || capability === "router";
    if (apiType === "gemini" && !isChatLike) {
      continue;
    }
    const endpoints = sanitizeStringArray(raw.endpoints)?.map((e) => e.toLowerCase());
    if (endpoints && endpoints.length > 0) {
      if (apiType === "openai") {
        if (!endpoints.includes("openai") && !endpoints.includes("openai-response") && isChatLike) {
          continue;
        }
      } else if (apiType === "claude") {
        if (!endpoints.includes("anthropic") && isChatLike) {
          continue;
        }
      } else if (apiType === "gemini") {
        if (!endpoints.includes("gemini")) {
          continue;
        }
      }
    }

    const rawCtx = typeof raw.context_window === "number" && raw.context_window > 0 ? raw.context_window : 0;
    const effCtx = typeof raw.effective_context_window === "number" && raw.effective_context_window > 0
      ? raw.effective_context_window
      : rawCtx;
    const resolvedCtx = effCtx > 0 ? effCtx : (LOCAL_MODEL_OVERRIDES[id]?.contextWindow ?? 0);

    const clientOverrides = (raw.client_overrides && typeof raw.client_overrides === "object" && !Array.isArray(raw.client_overrides))
      ? (raw.client_overrides as Record<string, any>)
      : undefined;
    const claudeOverride = clientOverrides?.claude_code ?? clientOverrides?.claude;
    const codexOverride = clientOverrides?.codex_cli ?? clientOverrides?.codex;

    const entry: TakoModelEntry = {
      id,
      displayName: typeof raw.display_name === "string" && raw.display_name.trim() ? raw.display_name.trim() : id,
      description: typeof raw.description === "string" ? raw.description : "",
      contextWindow: resolvedCtx,
      sortOrder: typeof raw.sort_order === "number" ? raw.sort_order : idx,
      category: capability,
    };
    if (rawCtx > 0 && rawCtx !== resolvedCtx) entry.rawContextWindow = rawCtx;
    if (effCtx > 0) entry.effectiveContextWindow = effCtx;
    if (typeof raw.max_output_tokens === "number" && raw.max_output_tokens > 0) {
      entry.maxOutputTokens = raw.max_output_tokens;
    }
    const efforts = sanitizeSupportedEffortLevels(raw.reasoning_levels);
    if (efforts) entry.supportedEffortLevels = efforts;
    if (typeof raw.default_reasoning_level === "string" && raw.default_reasoning_level.trim()) {
      entry.defaultReasoningLevel = raw.default_reasoning_level.trim();
    }
    const inMods = sanitizeStringArray(raw.input_modalities);
    if (inMods) entry.inputModalities = inMods;
    const outMods = sanitizeStringArray(raw.output_modalities);
    if (outMods) entry.outputModalities = outMods;
    const capTags = sanitizeStringArray(raw.capability_tags ?? raw.features);
    if (capTags) entry.capabilityTags = capTags;
    const rawUnsup = sanitizeStringArray(clientOverrides?.unsupported_clients)?.map((c) => c.toLowerCase());
    if (rawUnsup && rawUnsup.length > 0) {
      entry.unsupportedClients = rawUnsup;
    }
    const rawSup = Array.isArray(raw.supported_clients)
      ? raw.supported_clients
      : (Array.isArray(clientOverrides?.supported_clients) ? clientOverrides.supported_clients : undefined);
    if (Array.isArray(rawSup)) {
      const blocked = new Set(rawUnsup ?? []);
      entry.supportedClients = (sanitizeStringArray(rawSup) ?? [])
        .map((c) => c.toLowerCase())
        .filter((c) => !blocked.has(c));
    }
    if (typeof claudeOverride?.append_1m_tag === "boolean") {
      entry.append1mTag = claudeOverride.append_1m_tag;
    }
    if (typeof codexOverride?.effective_window_percent === "number" && codexOverride.effective_window_percent > 0) {
      entry.codexEffectiveWindowPercent = codexOverride.effective_window_percent;
    }
    out.push(entry);
  }

  const etag = typeof root.etag === "string" && root.etag.trim() ? root.etag.trim() : undefined;
  const clientPresets = sanitizeClientPresets(root.client_presets);
  return { entries: out, etag, clientPresets };
}

/** Only complete, explicitly shaped lists may replace an account's catalog (including with []). */
function parseCompleteModelList(json: unknown, apiType: TakoApiType): TakoModelEntry[] | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const unified = parseUnifiedCatalogResponse(json, apiType);
  if (unified) return unified.entries;
  const data = json as Record<string, unknown>;
  if (data.has_more !== undefined && data.has_more !== false) return null;
  const codex = Array.isArray(data.models);
  const rows = codex ? data.models : data.data;
  if (!Array.isArray(rows)) return null;
  if (rows.some(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return true;
    const id = (row as Record<string, unknown>)[codex ? "slug" : "id"];
    return typeof id !== "string" || !id.trim();
  })) return null;
  return parseCodexResponse(json, apiType);
}

/** Parse only Gemini-native models that advertise generateContent support. */
export function parseGeminiModels(json: unknown): TakoModelEntry[] {
  if (!json || typeof json !== "object" || !Array.isArray((json as { models?: unknown }).models)) return [];
  const out: TakoModelEntry[] = [];
  for (const raw of (json as { models: unknown[] }).models) {
    if (!raw || typeof raw !== "object") continue;
    const model = raw as Record<string, unknown>;
    if (typeof model.name !== "string" || !model.name.startsWith("models/")) continue;
    const id = model.name.slice("models/".length);
    if (!id || id.includes("/")) continue;
    if (!Array.isArray(model.supportedGenerationMethods) || !model.supportedGenerationMethods.includes("generateContent")) continue;
    const supportedEffortLevels = sanitizeSupportedEffortLevels(model.supportedEffortLevels);
    const entry: TakoModelEntry = {
      id,
      displayName: typeof model.displayName === "string" && model.displayName ? model.displayName : id,
      description: typeof model.description === "string" ? model.description : "",
      contextWindow: typeof model.inputTokenLimit === "number" && Number.isFinite(model.inputTokenLimit) && model.inputTokenLimit > 0
        ? model.inputTokenLimit : 0,
      sortOrder: out.length,
      category: "chat",
    };
    if (supportedEffortLevels) entry.supportedEffortLevels = supportedEffortLevels;
    out.push(entry);
  }
  return out;
}

async function fetchGeminiModels(
  baseUrl: string,
  apiKey: string,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<TakoModelEntry[] | null> {
  const base = new URL(baseUrl);
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/v1beta/models`;
  const entries = new Map<string, TakoModelEntry>();
  const seen = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < 100; page++) {
    const url = new URL(base);
    url.searchParams.set("client", "agy");
    url.searchParams.set("pageSize", "1000");
    if (token) url.searchParams.set("pageToken", token);
    const response = await fetchWithHardTimeout(url, {
      headers: { "x-goog-api-key": apiKey },
    }, timeoutMs);
    if (!response.ok) return null;
    const json: unknown = await response.json();
    if (!json || typeof json !== "object" || Array.isArray(json)) return null;
    const data = json as Record<string, unknown>;
    if (!Array.isArray(data.models)) return null;
    for (const entry of parseGeminiModels(json)) entries.set(entry.id, entry);
    if (data.nextPageToken === undefined || data.nextPageToken === "") return [...entries.values()];
    if (typeof data.nextPageToken !== "string" || seen.has(data.nextPageToken)) return null;
    token = data.nextPageToken;
    seen.add(token);
  }
  return null;
}

/**
 * Refresh all protocol buckets for a Tako gateway via a single `GET /api/catalog/me` call
 * (with `If-None-Match` ETag 304 support). Returns `true` when the gateway served a valid
 * unified catalog (or 304 hit), or `false` when the caller should fall back to legacy endpoints.
 */
export async function refreshTakoUnifiedCatalog(
  baseUrl: string,
  apiKey: string,
  opts?: { timeoutMs?: number; includeGemini?: boolean },
): Promise<boolean> {
  if (!apiKey || !baseUrl) return false;
  loadDiskOnce();
  const uKey = unifiedOriginKey(baseUrl, apiKey);
  const existing = unifiedInflight.get(uKey);
  if (existing) return existing;

  const timeoutMs = opts?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const includeGemini = opts?.includeGemini !== false;
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const origin = normalizeBaseOrigin(baseUrl);

  const job = (async (): Promise<boolean> => {
    try {
      const apiTypes: TakoApiType[] = includeGemini ? ["openai", "claude", "gemini"] : ["openai", "claude"];
      const existingBuckets = apiTypes.map((t) => memory.get(bucketKey(normalizedBase, t, apiKey)));
      const firstEtag = existingBuckets[0]?.etag?.trim();
      const canUseConditionalEtag =
        Boolean(firstEtag) &&
        existingBuckets.every((bucket) => bucket !== undefined && bucket.etag?.trim() === firstEtag);
      const cachedEtag = canUseConditionalEtag ? firstEtag : undefined;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        Accept: "application/json",
      };
      if (cachedEtag) headers["If-None-Match"] = cachedEtag;

      const res = await fetchWithHardTimeout(`${origin}/api/catalog/me`, { headers }, timeoutMs);
      const now = Date.now();
      if (res.status === 304) {
        if (!cachedEtag) return false;
        const currentBuckets = apiTypes.map((t) => {
          const bk = bucketKey(normalizedBase, t, apiKey);
          return { bk, cur: memory.get(bk) };
        });
        if (!currentBuckets.every(({ cur }) => cur !== undefined && cur.etag?.trim() === cachedEtag)) {
          return false;
        }
        for (const { bk, cur } of currentBuckets) {
          memory.set(bk, { ...cur!, fetchedAt: now });
        }
        await writeDisk();
        return true;
      }
      if (!res.ok) return false;
      const json: unknown = await res.json();
      const responseEtag = res.headers.get("etag")?.trim() || undefined;
      const parsedByType: Array<{ t: TakoApiType; parsed: NonNullable<ReturnType<typeof parseUnifiedCatalogResponse>> }> = [];
      for (const t of apiTypes) {
        const parsed = parseUnifiedCatalogResponse(json, t);
        if (!parsed) return false;
        parsedByType.push({ t, parsed });
      }
      for (const { t, parsed } of parsedByType) {
        memory.set(bucketKey(normalizedBase, t, apiKey), {
          fetchedAt: now,
          entries: parsed.entries,
          etag: responseEtag ?? parsed.etag,
          clientPresets: parsed.clientPresets,
        });
      }
      await writeDisk();
      return true;
    } catch {
      return false;
    } finally {
      unifiedInflight.delete(uKey);
    }
  })();

  unifiedInflight.set(uKey, job);
  return job;
}

/**
 * 只保留对话/路由模型（chat | router），把所有非对话能力（image / video / music / tts / asr / search /
 * systemone 以及未来新增的 3d / avatar 等任何能力）从 Claude Code / Codex / Pi / Grok / AGY 对话选模里隔离。
 */
export function filterChatModels(entries: TakoModelEntry[]): TakoModelEntry[] {
  return entries.filter((e) => !e.category || e.category === "chat" || e.category === "router");
}

export type TakoCliClientKey = "claude-code" | "codex" | "agy" | "pi" | "grok";

const CLI_CLIENT_ALIASES: Record<TakoCliClientKey, readonly string[]> = {
  "claude-code": ["claude_code", "claude-code", "claude", "claude_cli", "claude-cli"],
  codex: ["codex_cli", "codex-cli", "codex"],
  agy: ["antigravity", "agy", "antigravity_cli", "antigravity-cli", "gemini_cli", "gemini-cli"],
  pi: ["pi", "pi_cli", "pi-cli", "pi_web", "pi-web"],
  grok: ["grok", "grok_cli", "grok-cli", "grok_build", "grok-build"],
};

/**
 * Authoritatively checks whether a catalog entry supports the given CLI client.
 * - When the remote server provides `supportedClients` (`supported_clients`), that list is strictly authoritative
 *   (so models that only support one client do not leak into others, and newly unlocked models work everywhere
 *   without updating CLI hardcoded patterns).
 * - When talking to a legacy `/v1/models` or `/v1beta/models` gateway without `supported_clients`, returns `undefined`
 *   for client-specific legacy fallbacks (`agy` / `grok`) or `true` for general chat clients.
 */
export function checkServerClientCompatibility(
  entry: Pick<TakoModelEntry, "id" | "category" | "supportedClients" | "unsupportedClients">,
  client: TakoCliClientKey,
  extraAllowedIds?: ReadonlySet<string>,
): boolean | undefined {
  if (entry.category && entry.category !== "chat" && entry.category !== "router") {
    return false;
  }
  if (typeof entry.id !== "string" || !entry.id.trim()) {
    return false;
  }
  const lowerId = entry.id.trim().toLowerCase().replace(/^models\//, "");
  if (extraAllowedIds?.has(lowerId)) {
    return true;
  }
  const aliases = CLI_CLIENT_ALIASES[client];
  if (
    Array.isArray(entry.unsupportedClients) &&
    entry.unsupportedClients.some((c) => typeof c === "string" && aliases.includes(c.trim().toLowerCase()))
  ) {
    return false;
  }
  if (Array.isArray(entry.supportedClients)) {
    return entry.supportedClients.some((c) => typeof c === "string" && aliases.includes(c.trim().toLowerCase()));
  }
  return undefined;
}

export function filterClientCompatibleChatModels(
  entries: TakoModelEntry[],
  client: Exclude<TakoCliClientKey, "agy" | "grok">,
): TakoModelEntry[] {
  return filterChatModels(entries).filter(
    (entry) => checkServerClientCompatibility(entry, client) !== false,
  );
}

export function getTakoModels(baseUrl: string, apiType: TakoApiType, apiKey?: string): TakoModelEntry[] | null {
  if (!apiKey) return null;
  loadDiskOnce();
  return memory.get(bucketKey(baseUrl, apiType, apiKey))?.entries ?? null;
}

export function getFreshTakoModels(baseUrl: string, apiType: TakoApiType, apiKey?: string): TakoModelEntry[] | null {
  if (!apiKey) return null;
  loadDiskOnce();
  const bucket = memory.get(bucketKey(baseUrl, apiType, apiKey));
  if (!bucket) return null;
  const age = Date.now() - bucket.fetchedAt;
  return age >= 0 && age < REFRESH_TTL_MS ? bucket.entries : null;
}

export function getTakoModelsAgeMs(baseUrl: string, apiType: TakoApiType, apiKey?: string): number | null {
  if (!apiKey) return null;
  loadDiskOnce();
  const bucket = memory.get(bucketKey(baseUrl, apiType, apiKey));
  if (!bucket) return null;
  const age = Date.now() - bucket.fetchedAt;
  return age >= 0 ? age : null;
}

/** Read cached server `client_presets.cli[clientKey]` without network calls. */
export function getTakoCliPreset(
  baseUrl: string | undefined,
  apiKey: string | undefined,
  clientKey: string,
): TakoClientPresetEntry | undefined {
  if (!baseUrl || !apiKey) return undefined;
  loadDiskOnce();
  for (const apiType of ["openai", "claude", "gemini"] as const) {
    const cliPresets = memory.get(bucketKey(baseUrl, apiType, apiKey))?.clientPresets?.cli;
    if (!cliPresets || !Object.hasOwn(cliPresets, clientKey)) continue;
    const preset = sanitizeClientPresetEntry(cliPresets[clientKey]);
    if (preset) return preset;
  }
  return undefined;
}

/**
 * Pure synchronous disk/memory lookup for short-lived read-only commands (`tako statusline`).
 * Strictly 0 network calls (<2ms). Requires explicit account/gateway scope and TTL freshness
 * so another account's or expired bucket can never leak into the current session.
 */
export function lookupCachedTakoModelSync(
  modelId: string,
  scope?: TakoModelLookupScope,
): TakoModelEntry | undefined {
  const trimmed = modelId?.trim();
  if (!trimmed || !scope?.baseUrl?.trim() || !scope.apiKey) return undefined;
  const entries = getFreshTakoModels(scope.baseUrl.trim(), scope.apiType, scope.apiKey);
  if (!entries?.length) return undefined;
  const { lookupId } = normalizeModelId(trimmed);
  return entries.find((entry) => entry.id === lookupId || entry.id === trimmed);
}

export async function refreshTakoModels(
  baseUrl: string,
  apiKey: string,
  apiType: TakoApiType,
  opts?: { timeoutMs?: number },
): Promise<void> {
  if (!apiKey) return;
  loadDiskOnce();
  const key = bucketKey(baseUrl, apiType, apiKey);

  const existing = inflight.get(key);
  if (existing) return existing;

  const timeoutMs = opts?.timeoutMs ?? FETCH_TIMEOUT_MS;
  const job = (async () => {
    try {
      let entries: TakoModelEntry[] | null;
      if (apiType === "gemini") {
        entries = await fetchGeminiModels(baseUrl, apiKey, timeoutMs);
      } else {
        const url = baseUrl.replace(/\/+$/, "") + `/v1/models?client_version=tako-cli&api_type=${apiType}`;
        const res = await fetchWithHardTimeout(url, {
          headers: { Authorization: `Bearer ${apiKey}` },
        }, timeoutMs);
        if (!res.ok) return;
        entries = parseCompleteModelList(await res.json(), apiType);
      }
      if (entries === null) return;
      memory.set(key, { fetchedAt: Date.now(), entries });
      await writeDisk();
    } catch {
      // 网络/解析失败 — 保留旧缓存
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, job);
  return job;
}

export function refreshAllTakoCatalogs(providers: Provider[]): Promise<void> {
  loadDiskOnce();
  const now = Date.now();
  const coldJobs: Promise<void>[] = [];
  for (const p of providers) {
    if (p.type !== "tako" && p.type !== "custom") continue;
    if (!p.apiKey || !p.baseUrl) continue;
    const apiTypes: TakoApiType[] = ["openai", "claude"];
    const supportsGeminiOrAgy =
      !p.supportedClients?.length ||
      p.supportedClients.includes("gemini") ||
      p.supportedClients.includes("agy");
    if (supportsGeminiOrAgy) apiTypes.push("gemini");

    const needsTypes = apiTypes.filter((apiType) => {
      const bucket = memory.get(bucketKey(p.baseUrl!, apiType, p.apiKey!));
      return !bucket || now < bucket.fetchedAt || now - bucket.fetchedAt >= REFRESH_TTL_MS;
    });
    const anyCold = apiTypes.some((apiType) => {
      const bucket = memory.get(bucketKey(p.baseUrl!, apiType, p.apiKey!));
      return !bucket || now < bucket.fetchedAt;
    });

    if (needsTypes.length > 0) {
      if (isUnifiedCatalogProvider(p)) {
        const baseUrl = p.baseUrl;
        const apiKey = p.apiKey;
        const unifiedJob = (async () => {
          const ok = await refreshTakoUnifiedCatalog(baseUrl, apiKey, {
            includeGemini: supportsGeminiOrAgy,
          });
          if (!ok) {
            await Promise.all(needsTypes.map((t) => refreshTakoModels(baseUrl, apiKey, t)));
          }
        })();
        if (anyCold) coldJobs.push(unifiedJob);
      } else {
        for (const apiType of needsTypes) {
          const bucket = memory.get(bucketKey(p.baseUrl, apiType, p.apiKey));
          const job = refreshTakoModels(p.baseUrl, p.apiKey, apiType);
          if (!bucket || now < bucket.fetchedAt) coldJobs.push(job);
        }
      }
    }

    if (!p.supportedClients?.length || p.supportedClients.includes("agy")) {
      const agyUrl = (process.env.TAKO_AGY_GATEWAY_URL?.trim() || p.baseUrl)
        .replace(/\/+$/, "")
        .replace(/\/v1(?:beta)?$/i, "")
        .replace(/\/+$/, "");
      const agyKey = process.env.TAKO_AGY_API_KEY?.trim() || p.agyApiKey?.trim() || p.apiKey;
      if (agyUrl && agyKey && (agyUrl !== p.baseUrl.replace(/\/+$/, "") || agyKey !== p.apiKey)) {
        const bucket = memory.get(bucketKey(agyUrl, "gemini", agyKey));
        if (!bucket || now < bucket.fetchedAt || now - bucket.fetchedAt >= REFRESH_TTL_MS) {
          const job = refreshTakoModels(agyUrl, agyKey, "gemini");
          if (!bucket || now < bucket.fetchedAt) coldJobs.push(job);
        }
      }
    }
  }
  return Promise.all(coldJobs).then(() => undefined);
}

/** 测试用 */
export function _resetTakoCatalog(): void {
  memory.clear();
  diskLoaded = false;
  inflight.clear();
  unifiedInflight.clear();
}
