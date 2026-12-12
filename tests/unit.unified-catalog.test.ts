import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetCatalog,
  _resetTakoCatalog,
  _setCachePathForTest as _setBundledCachePathForTest,
  _setTakoCachePathForTest,
  filterChatModels,
  getModelEntry,
  getTakoCliPreset,
  getTakoModels,
  loadCatalog,
  lookupCachedTakoModelSync,
  parseUnifiedCatalogResponse,
  refreshAllTakoCatalogs,
  refreshTakoUnifiedCatalog,
} from "../src/models";
import {
  CLAUDE_CONTEXT_WINDOW_ENV_KEY,
  CLAUDE_MAX_CONTEXT_ENV_KEY,
  CLAUDE_MODEL_PICKER_MIN_VERSION,
  TAKO_CONTEXT_WINDOW_ENV_KEY,
  appendOneMTagIfNeeded,
  buildClaudeModelPicker,
  claudeCodeClient,
} from "../src/clients/claude-code";
import { codexClient } from "../src/clients/codex";
import { buildPiModelOptions } from "../src/clients/pi";
import { collectGrokCatalogModels } from "../src/clients/grok";
import { resolveAgyGatewayModels } from "../src/clients/agy-models";
import { resolveEffectiveCliModelSpec, resolveServerCliDefaultModel } from "../src/clients/runtime-config";
import { resolveContextLimit } from "../src/statusline/segments/context";
import { PROXY_BASE_URL } from "../src/config";
import type { Provider } from "../src/providers/types";

const originalFetch = globalThis.fetch;

describe("Tako unified catalog (/api/catalog/me) + runtime-config SOT", () => {
  let tmpDir: string;
  let takoCacheFile: string;
  let bundledCacheFile: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tako-unified-catalog-test-"));
    takoCacheFile = join(tmpDir, "tako-models-cache.json");
    bundledCacheFile = join(tmpDir, "models-cache.json");
    _setTakoCachePathForTest(takoCacheFile);
    _setBundledCachePathForTest(bundledCacheFile);
    _resetTakoCatalog();
    _resetCatalog();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    _setTakoCachePathForTest(null);
    _setBundledCachePathForTest(null);
    _resetTakoCatalog();
    _resetCatalog();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("hydrates openai/claude/agy-v2 buckets + client_presets from a single GET /api/catalog/me and honors ETag 304", async () => {
    let calls = 0;
    let sawIfNoneMatch: string | null = null;
    const etag = 'W/"catalog-sha256-abc"';

    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++;
      const url = new URL(String(input));
      expect(url.pathname).toBe("/api/catalog/me");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer sk-unified");
      sawIfNoneMatch = headers.get("If-None-Match");
      if (sawIfNoneMatch === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return new Response(
        JSON.stringify({
          success: true,
          schema_version: 2,
          catalog_version: "abc",
          etag,
          client_presets: {
            cli: {
              codex_cli: {
                default_model: "gpt-6.2-sol",
                recommended_models: ["gpt-6.2-sol", "swe-2-1"],
              },
              claude_cli: {
                default_model: "claude-opus-5-5",
              },
            },
          },
          models: [
            {
              id: "claude-opus-5-5",
              display_name: "Claude Opus 5.5",
              capability: "chat",
              endpoints: ["anthropic", "openai", "gemini"],
              context_window: 1000000,
              effective_context_window: 950000,
              max_output_tokens: 64000,
              reasoning_levels: ["low", "medium", "high", "max"],
              input_modalities: ["text", "image", "pdf"],
              output_modalities: ["text"],
              capability_tags: ["reasoning", "code", "tool_use"],
              client_overrides: {
                claude_code: { append_1m_tag: true },
              },
            },
            {
              id: "gpt-6.2-sol",
              display_name: "GPT-6.2 Sol",
              capability: "chat",
              endpoints: ["openai", "openai-response", "anthropic", "gemini"],
              context_window: 1000000,
              effective_context_window: 450000,
              reasoning_levels: ["low", "medium", "high", "xhigh"],
              input_modalities: ["text", "image"],
              output_modalities: ["text"],
            },
            {
              id: "tako-auto",
              capability: "router",
              endpoints: ["openai", "anthropic", "gemini"],
              context_window: 272000,
            },
            {
              id: "happywan-prime",
              capability: "video",
              endpoints: ["openai-video", "openai-response"],
              capability_tags: ["video.first_last_frame", "video.audio_sync", "video.multi_reference"],
            },
            {
              id: "lyria-3.5",
              capability: "music",
              endpoints: ["flow-music", "openai-response"],
            },
            {
              id: "future-holo-avatar-1",
              capability: "avatar_3d",
              endpoints: ["avatar-generation"],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json", etag } },
      );
    }) as typeof fetch;

    const provider: Provider = {
      id: "tako-main",
      name: "Tako",
      type: "tako",
      baseUrl: PROXY_BASE_URL,
      apiKey: "sk-unified",
      createdAt: "2026-12-12T00:00:00Z",
    };

    await refreshAllTakoCatalogs([provider]);
    expect(calls).toBe(1);

    const openaiAll = getTakoModels(PROXY_BASE_URL, "openai", "sk-unified")!;
    const claudeAll = getTakoModels(PROXY_BASE_URL, "claude", "sk-unified")!;
    const agyAll = getTakoModels(PROXY_BASE_URL, "gemini", "sk-unified")!;

    // Media & future capabilities (video, music, avatar_3d) are strictly isolated out of chat pickers,
    // while chat + router (tako-auto) remain available.
    expect(filterChatModels(openaiAll).map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-sol",
      "tako-auto",
    ]);
    expect(filterChatModels(claudeAll).map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-sol",
      "tako-auto",
    ]);
    expect(filterChatModels(agyAll).map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-sol",
      "tako-auto",
    ]);

    // Effective context window (W_eff = 950K / 450K) wins over physical 1M window, with ZERO double deduction.
    const opus = claudeAll.find((m) => m.id === "claude-opus-5-5")!;
    expect(opus.contextWindow).toBe(950000);
    expect(opus.rawContextWindow).toBe(1000000);
    expect(opus.maxOutputTokens).toBe(64000);
    expect(opus.inputModalities).toEqual(["text", "image", "pdf"]);
    expect(opus.append1mTag).toBe(true);

    // Preset lookup works synchronously from disk/memory cache.
    expect(getTakoCliPreset(PROXY_BASE_URL, "sk-unified", "codex_cli")?.default_model).toBe("gpt-6.2-sol");
    expect(resolveServerCliDefaultModel(provider, "codex_cli", "openai", "gpt-5.5")).toBe("gpt-6.2-sol");

    // Second refresh sends If-None-Match and handles 304 Not Modified without losing cached data.
    const ok304 = await refreshTakoUnifiedCatalog(PROXY_BASE_URL, "sk-unified");
    expect(ok304).toBe(true);
    expect(calls).toBe(2);
    expect(sawIfNoneMatch).toBe(etag);
    expect(filterChatModels(getTakoModels(PROXY_BASE_URL, "claude", "sk-unified")!).map((m) => m.id)).toEqual([
      "claude-opus-5-5",
      "gpt-6.2-sol",
      "tako-auto",
    ]);

    // Cold reload from atomic disk snapshot preserves entries, ETag, and presets without leaking the raw API key.
    const rawDisk = readFileSync(takoCacheFile, "utf-8");
    expect(rawDisk).not.toContain("sk-unified");
    _resetTakoCatalog();
    expect(getTakoCliPreset(PROXY_BASE_URL, "sk-unified", "claude_cli")?.default_model).toBe("claude-opus-5-5");
  });

  it("prevents [1m] suffix from inflating non-1M >200K windows (e.g. 500K grok-4.6) while keeping 200K->1M upgrade", () => {
    loadCatalog();
    // 200K native Anthropic model with [1m] upgrades to 1M
    expect(getModelEntry("claude-haiku-4-5")?.contextWindow).toBe(200_000);
    expect(getModelEntry("claude-haiku-4-5[1m]")?.contextWindow).toBe(1_000_000);

    // 500K Grok 4.6 with [1m] MUST remain 500_000, NOT inflate to 1_000_000!
    expect(getModelEntry("grok-4.6")?.contextWindow).toBe(500_000);
    expect(getModelEntry("grok-4.6[1m]")?.contextWindow).toBe(500_000);

    // Explicit server client_overrides.claude_code.append_1m_tag overrides family heuristic
    expect(appendOneMTagIfNeeded("custom-1m-model", 450_000, true)).toBe("custom-1m-model[1m]");
    expect(appendOneMTagIfNeeded("claude-opus-4-7", 200_000, false)).toBe("claude-opus-4-7");
  });

  it("prioritizes Tako server W_eff over stale BUNDLED_ENTRIES and clears stale Claude window env on unknown models", async () => {
    // Seed unified catalog where deepseek-v4-flash (1M in BUNDLED_ENTRIES) is clamped to W_eff=400_000 by server
    const parsed = parseUnifiedCatalogResponse(
      {
        schema_version: 2,
        catalog_version: "v2",
        models: [
          {
            id: "deepseek-v4-flash",
            capability: "chat",
            endpoints: ["openai", "anthropic"],
            context_window: 1000000,
            effective_context_window: 400000,
          },
        ],
      },
      "openai",
    );
    expect(parsed).not.toBeNull();

    globalThis.fetch = mock(async () =>
      Response.json({
        schema_version: 2,
        catalog_version: "v2",
        models: [
          {
            id: "deepseek-v4-flash",
            capability: "chat",
            endpoints: ["openai", "anthropic"],
            context_window: 1000000,
            effective_context_window: 400000,
          },
          {
            id: "mystery-zero-win",
            capability: "chat",
            endpoints: ["openai", "anthropic"],
            context_window: 0,
          },
        ],
      }),
    ) as typeof fetch;

    await refreshTakoUnifiedCatalog(PROXY_BASE_URL, "sk-clamp");

    const providerCtx = {
      type: "tako" as const,
      baseUrl: PROXY_BASE_URL,
      apiKey: "sk-clamp",
      model: "deepseek-v4-flash",
    };

    // Server W_eff (400,000) beats BUNDLED_ENTRIES (1,000,000) for both OpenAI/Codex and Claude!
    const codexSpec = resolveEffectiveCliModelSpec(providerCtx, "openai", "deepseek-v4-flash");
    expect(codexSpec?.effectiveContextWindow).toBe(400_000);

    const claudeEnv = claudeCodeClient.getEnvVars(providerCtx);
    expect(claudeEnv[CLAUDE_CONTEXT_WINDOW_ENV_KEY]).toBe("400000");
    expect(claudeEnv[CLAUDE_MAX_CONTEXT_ENV_KEY]).toBe("400000");
    expect(claudeEnv[TAKO_CONTEXT_WINDOW_ENV_KEY]).toBe("400000");

    // Switching to a model with 0 declared window explicitly scrubs stale env vars to ""
    const clearedEnv = claudeCodeClient.getModelEnvVars!(providerCtx, "mystery-zero-win");
    expect(clearedEnv).toEqual({
      [CLAUDE_CONTEXT_WINDOW_ENV_KEY]: "",
      [CLAUDE_MAX_CONTEXT_ENV_KEY]: "",
      [TAKO_CONTEXT_WINDOW_ENV_KEY]: "",
    });

    // Statusline resolves custom Tako model window from disk cache with ZERO network calls
    globalThis.fetch = mock(async () => {
      throw new Error("statusline MUST NOT perform network calls");
    }) as typeof fetch;
    expect(lookupCachedTakoModelSync("deepseek-v4-flash")?.contextWindow).toBe(400_000);
    expect(resolveContextLimit("deepseek-v4-flash", "")).toBe(400_000);
  });

  it("enforces remote per-model supported_clients across CLI clients and unlocks Gemini everywhere", async () => {
    let phase: "day1-restricted" | "day2-unlocked" = "day1-restricted";

    globalThis.fetch = mock(async () =>
      Response.json({
        schema_version: 2,
        catalog_version: phase,
        client_presets: {
          cli: {
            codex_cli: {
              default_model: "nextgen-alpha-1",
              recommended_models: ["nextgen-alpha-1", "gemini-4-hydrogen"],
            },
          },
        },
        models: [
          {
            id: "gemini-4-hydrogen",
            display_name: "Gemini 4 Hydrogen",
            capability: "chat",
            endpoints: ["gemini", "openai", "openai-response", "anthropic"],
            context_window: 1000000,
            supported_clients: [
              "claude",
              "codex",
              "antigravity",
              "workbuddy",
              "claude_code",
              "codex_cli",
              "pi",
            ],
          },
          {
            id: "nextgen-alpha-1",
            display_name: "NextGen Alpha 1",
            capability: "chat",
            endpoints: ["gemini", "openai", "openai-response", "anthropic"],
            context_window: 512000,
            supported_clients:
              phase === "day1-restricted"
                ? ["antigravity"]
                : [
                    "claude",
                    "codex",
                    "antigravity",
                    "workbuddy",
                    "claude_code",
                    "codex_cli",
                    "pi",
                    "grok",
                  ],
          },
        ],
      }),
    ) as typeof fetch;

    const provider: Provider = {
      id: "tako-compat",
      name: "Tako",
      type: "tako",
      baseUrl: PROXY_BASE_URL,
      apiKey: "sk-compat",
      createdAt: "2026-12-12T00:00:00Z",
    };

    // Phase 1: Gemini 4 Hydrogen works across Claude Code, Codex, Pi, and AGY (but not Grok CLI),
    // while nextgen-alpha-1 is restricted to Antigravity only.
    await refreshTakoUnifiedCatalog(PROXY_BASE_URL, "sk-compat");

    const claudeIdsDay1 = (claudeCodeClient.launchOptions?.(provider) ?? [])
      .filter((o) => o.group === "model")
      .map((o) => o.id);
    const codexIdsDay1 = (codexClient.launchOptions?.(provider) ?? [])
      .filter((o) => o.group === "model")
      .map((o) => o.id);
    const piIdsDay1 = buildPiModelOptions(provider).map((o) => o.id);
    const agyIdsDay1 = resolveAgyGatewayModels(provider);
    const grokIdsDay1 = collectGrokCatalogModels(provider).map((m) => m.id);
    const pickerDay1 = buildClaudeModelPicker(provider, CLAUDE_MODEL_PICKER_MIN_VERSION, {
      ANTHROPIC_BASE_URL: `${PROXY_BASE_URL}/api`,
    });

    expect(claudeIdsDay1).toEqual(["model-gemini-4-hydrogen"]);
    expect(pickerDay1?.options.map((o) => o.model)).toEqual(["gemini-4-hydrogen"]);
    expect(codexIdsDay1).toEqual(["model-gemini-4-hydrogen"]);
    expect(piIdsDay1).toEqual(["model-gemini-4-hydrogen"]);
    expect(agyIdsDay1).toEqual(["gemini-4-hydrogen", "nextgen-alpha-1"]);
    expect(grokIdsDay1).toEqual([]);
    // codex_cli default_model ("nextgen-alpha-1") is incompatible on Day 1, so it falls back to recommended "gemini-4-hydrogen"
    expect(resolveServerCliDefaultModel(provider, "codex_cli", "openai", "gpt-5.5")).toBe("gemini-4-hydrogen");

    // Phase 2: Remote server unlocks nextgen-alpha-1 for all clients without any CLI update.
    phase = "day2-unlocked";
    await refreshTakoUnifiedCatalog(PROXY_BASE_URL, "sk-compat");

    const claudeIdsDay2 = (claudeCodeClient.launchOptions?.(provider) ?? [])
      .filter((o) => o.group === "model")
      .map((o) => o.id);
    const codexIdsDay2 = (codexClient.launchOptions?.(provider) ?? [])
      .filter((o) => o.group === "model")
      .map((o) => o.id);
    const piIdsDay2 = buildPiModelOptions(provider).map((o) => o.id);
    const agyIdsDay2 = resolveAgyGatewayModels(provider);
    const grokIdsDay2 = collectGrokCatalogModels(provider).map((m) => m.id);

    expect(claudeIdsDay2).toEqual(["model-gemini-4-hydrogen", "model-nextgen-alpha-1"]);
    expect(codexIdsDay2).toEqual(["model-gemini-4-hydrogen", "model-nextgen-alpha-1"]);
    expect(piIdsDay2).toEqual(["model-gemini-4-hydrogen", "model-nextgen-alpha-1"]);
    expect(agyIdsDay2).toEqual(["gemini-4-hydrogen", "nextgen-alpha-1"]);
    expect(grokIdsDay2).toEqual(["nextgen-alpha-1"]);
    expect(resolveServerCliDefaultModel(provider, "codex_cli", "openai", "gpt-5.5")).toBe("nextgen-alpha-1");
  });
});
