import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
  DEFAULT_AGY_GATEWAY_MODELS,
  GEMINI_38_FLASH_EFFORT_VARIANTS,
  agyClient,
  buildAgyModelOptions,
  expandAgyGatewayModelsWithEffort,
  isAgySupportedModelId,
  prepareAgyEnv,
  resolveAgyGatewayEffortMap,
  resolveAgyGatewayModels,
  resolveAgyTierModels,
} from "../src/clients/agy";
import {
  _resetTakoCatalog,
  _setCachePathForTest,
  getTakoModels,
  parseGeminiModels,
  refreshTakoModels,
} from "../src/models/tako";
import {
  MIN_MCP_VERSION,
  TAKO_DEFAULT_IMAGE_MODEL,
  TAKO_MCP_INITIALIZE_INSTRUCTIONS,
  TAKO_MCP_SERVER_NAME,
  TAKO_MCP_TOOLS,
  buildTakoMcpServerConfig,
  executeTakoAccountStatus,
  executeTakoConsult,
  executeTakoGenerateAudio,
  executeTakoGenerateImage,
  executeTakoGenerateMusic,
  executeTakoGenerateVideo,
  executeTakoWebSearch,
  getAgyMcpConfigPath,
  handleMcpRequest,
  injectAgyMcpConfig,
  removeAgyMcpConfig,
  resolveTakoMcpCredentials,
  runTakoMcpServer,
} from "../src/mcp";
import type { Provider } from "../src/providers/types";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_1X1_BYTES = Buffer.from(PNG_1X1_BASE64, "base64");

describe("Feature 1: Official Effort Slider expansion for gemini-3.8-flash", () => {
  it("expands bare gemini-3.8-flash in-place into high/medium/low variants and deduplicates preserving order", () => {
    expect(expandAgyGatewayModelsWithEffort(DEFAULT_AGY_GATEWAY_MODELS)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-3.1-pro-preview",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
      "gemini-3.5-flash-lite",
    ]);

    expect(
      expandAgyGatewayModelsWithEffort([
        "claude-opus-4-6",
        "Gemini-3.8-Flash",
        "models/gemini-3.8-flash",
        "claude-opus-4-6",
      ]),
    ).toEqual([
      "claude-opus-4-6",
      ...GEMINI_38_FLASH_EFFORT_VARIANTS,
    ]);
  });

  it("does not expand gemini-3.8-flash when an explicit effort variant already exists", () => {
    expect(
      expandAgyGatewayModelsWithEffort(["claude-opus-4-6", "gemini-3.8-flash", "gemini-3.8-flash-medium"]),
    ).toEqual(["claude-opus-4-6", "gemini-3.8-flash", "gemini-3.8-flash-medium"]);

    expect(
      expandAgyGatewayModelsWithEffort(["gemini-3.8-flash-high", "gemini-3.8-flash-low"]),
    ).toEqual(["gemini-3.8-flash-high", "gemini-3.8-flash-low"]);
  });

  it("leaves lists without gemini-3.8-flash unchanged and keeps UI / tier models canonical", () => {
    expect(expandAgyGatewayModelsWithEffort(["claude-opus-4-6", "gemini-3.5-flash-lite"])).toEqual([
      "claude-opus-4-6",
      "gemini-3.5-flash-lite",
    ]);
    expect(expandAgyGatewayModelsWithEffort([])).toEqual([]);

    const provider: Provider = {
      id: "prov-tako",
      name: "Tako",
      type: "tako",
      baseUrl: "https://effort-test.example/v1",
      apiKey: "cr_test",
      createdAt: "2026-11-19T00:00:00.000Z",
    };

    const canonical = resolveAgyGatewayModels(provider, undefined, {});
    expect(canonical).toEqual([...DEFAULT_AGY_GATEWAY_MODELS]);
    expect(resolveAgyTierModels(["gemini-3.8-flash", "gemini-3.5-flash-lite"])).toEqual({
      pro: "gemini-3.8-flash-high",
      flash: "gemini-3.8-flash-high",
      flashLite: "gemini-3.5-flash-lite",
    });

    const pickerIds = buildAgyModelOptions(provider).map((o) => o.id);
    expect(pickerIds).toEqual([
      "model-claude-opus-5-5",
      "model-claude-sonnet-5-5",
      "model-gemini-4-hydrogen",
      "model-gemini-3.1-pro-preview",
      "model-gemini-3.8-flash",
      "model-gemini-3.5-flash-lite",
    ]);

    // Explicit user override is preserved verbatim
    const overridden = prepareAgyEnv(
      { AGY_LLM_GATEWAY_MODELS: "claude-opus-4-6,gemini-3.8-flash" },
      provider,
    );
    expect(overridden.AGY_LLM_GATEWAY_MODELS).toBe("claude-opus-4-6,gemini-3.8-flash");
  });
});

describe("Feature 1b: Server-driven supportedEffortLevels parsing & dynamic agy effort expansion", () => {
  const originalFetch = globalThis.fetch;
  let tmp: string;
  let cacheFile: string;
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "AGY_LLM_GATEWAY_MODELS",
    "AGY_LLM_GATEWAY_TIER_PRO",
    "AGY_LLM_GATEWAY_TIER_FLASH",
    "AGY_LLM_GATEWAY_TIER_FLASH_LITE",
    "TAKO_AGY_GATEWAY_URL",
    "TAKO_AGY_API_KEY",
  ] as const;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-agy-server-effort-"));
    cacheFile = join(tmp, "tako-models-cache.json");
    _setCachePathForTest(cacheFile);
    _resetTakoCatalog();
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    _setCachePathForTest(null);
    _resetTakoCatalog();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it("parses and sanitizes supportedEffortLevels in parseGeminiModels and omits when empty/invalid", () => {
    const parsed = parseGeminiModels({
      models: [
        {
          name: "models/claude-opus-4-6",
          displayName: "Claude Opus 4.6",
          inputTokenLimit: 1000000,
          supportedGenerationMethods: ["generateContent"],
          supportedEffortLevels: [" low ", "HIGH", "off", "medium", "low", "XHIGH", "max", "minimal", "turbo", 42, null],
        },
        {
          name: "models/gemini-3.9-flash",
          displayName: "Gemini 3.9 Flash",
          inputTokenLimit: 1048576,
          supportedGenerationMethods: ["generateContent"],
          supportedEffortLevels: ["off", "unknown", "", 123],
        },
        {
          name: "models/gemini-3.5-flash-lite",
          displayName: "Gemini 3.5 Flash Lite",
          inputTokenLimit: 1048576,
          supportedGenerationMethods: ["generateContent"],
          supportedEffortLevels: "high",
        },
        {
          name: "models/claude-sonnet-4-6",
          displayName: "Claude Sonnet 4.6",
          inputTokenLimit: 1000000,
          supportedGenerationMethods: ["generateContent"],
        },
      ],
    });

    expect(parsed).toEqual([
      {
        id: "claude-opus-4-6",
        displayName: "Claude Opus 4.6",
        description: "",
        contextWindow: 1000000,
        sortOrder: 0,
        category: "chat",
        supportedEffortLevels: ["low", "high", "medium", "xhigh", "max", "minimal"],
      },
      {
        id: "gemini-3.9-flash",
        displayName: "Gemini 3.9 Flash",
        description: "",
        contextWindow: 1048576,
        sortOrder: 1,
        category: "chat",
      },
      {
        id: "gemini-3.5-flash-lite",
        displayName: "Gemini 3.5 Flash Lite",
        description: "",
        contextWindow: 1048576,
        sortOrder: 2,
        category: "chat",
      },
      {
        id: "claude-sonnet-4-6",
        displayName: "Claude Sonnet 4.6",
        description: "",
        contextWindow: 1000000,
        sortOrder: 3,
        category: "chat",
      },
    ]);

    expect(Object.hasOwn(parsed[0]!, "supportedEffortLevels")).toBe(true);
    expect(Object.hasOwn(parsed[1]!, "supportedEffortLevels")).toBe(false);
    expect(Object.hasOwn(parsed[2]!, "supportedEffortLevels")).toBe(false);
    expect(Object.hasOwn(parsed[3]!, "supportedEffortLevels")).toBe(false);
  });

  it("supports future gemini-3.x-flash and gemini-3.1-pro(-preview) models without matching image models", () => {
    for (const ok of [
      "gemini-3.9-flash",
      "gemini-3.9-flash-high",
      "gemini-3.10-flash-xhigh",
      "gemini-3.0-flash-minimal",
      "gemini-3.5-flash-lite",
      "gemini-3.5-flash-lite-low",
      "gemini-3.1-pro-preview",
      "gemini-3.1-pro-high",
      "gemini-3.1-pro-low",
    ]) {
      expect(isAgySupportedModelId(ok)).toBe(true);
    }

    for (const bad of [
      "gemini-3.9-flash-image",
      "gemini-3.1-flash-image",
      "gemini-3.1-pro-image",
      "gemini-2.5-flash",
    ]) {
      expect(isAgySupportedModelId(bad)).toBe(false);
    }

    // 2026-12-03 端到端实测：Claude 家族经反重力自研反代渠道对话与工具调用
    // 全通（input_schema 400 根因已消除），恢复放行；hydrogen-sonar 仍返回安全
    // 审核 JSON 而非聊天响应，客户端必须继续过滤，不能让它进 /model。
    for (const healthy of [
      "claude-opus-5-5",
      "claude-opus-5-5-high",
      "claude-sonnet-5-5",
      "claude-sonnet-5-5-low",
      "claude-haiku-4-5",
    ]) {
      expect(isAgySupportedModelId(healthy)).toBe(true);
    }
    for (const unhealthy of [
      "gemini-4-hydrogen-sonar",
      "gemini-4-hydrogen-sonar-high",
    ]) {
      expect(isAgySupportedModelId(unhealthy)).toBe(false);
    }

    expect(expandAgyGatewayModelsWithEffort(["gemini-3.1-pro-preview"])).toEqual([
      "gemini-3.1-pro-preview",
    ]);

    expect(
      resolveAgyTierModels(["claude-opus-4-6", "gemini-3.5-flash-lite", "gemini-3.9-flash"]),
    ).toEqual({
      pro: "claude-opus-4-6",
      flash: "gemini-3.9-flash-high",
      flashLite: "gemini-3.5-flash-lite",
    });
  });

  it("expands models dynamically via effortByModel in canonical highest->lowest order with per-base explicit-sibling guard", () => {
    const effortMap = new Map<string, readonly string[]>([
      ["claude-opus-4-6", ["low", "max", "medium", "off", "xhigh", "high", "HIGH"]],
      ["gemini-3.9-flash", ["minimal", "low", "high"]],
      ["gemini-3.8-flash", ["low", "minimal", "medium", "high"]],
    ]);

    expect(
      expandAgyGatewayModelsWithEffort(
        ["claude-opus-4-6", "gemini-3.9-flash", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
        effortMap,
      ),
    ).toEqual([
      "claude-opus-4-6",
      "gemini-3.9-flash-high",
      "gemini-3.9-flash-medium",
      "gemini-3.9-flash-low",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
      "gemini-3.5-flash-lite",
    ]);

    // Explicit suffixed sibling only suppresses expansion for that base model
    expect(
      expandAgyGatewayModelsWithEffort(
        ["claude-opus-4-6", "gemini-3.9-flash", "gemini-3.9-flash-low"],
        new Map([
          ["claude-opus-4-6", ["low", "high"]],
          ["gemini-3.9-flash", ["low", "high"]],
        ]),
      ),
    ).toEqual([
      "claude-opus-4-6",
      "gemini-3.9-flash",
      "gemini-3.9-flash-low",
    ]);

    // Already-suffixed models are never double-suffixed
    expect(
      expandAgyGatewayModelsWithEffort(
        ["claude-opus-4-6-max"],
        new Map([["claude-opus-4-6-max", ["low", "high"]]]),
      ),
    ).toEqual(["claude-opus-4-6-max"]);

    // Invalid entries in effortByModel contribute nothing, but flash family
    // fallback high/medium/low still applies (server declaring nothing useful
    // cannot revoke agy's built-in flash variants)
    expect(
      expandAgyGatewayModelsWithEffort(
        ["gemini-3.8-flash"],
        new Map([["gemini-3.8-flash", ["off", "invalid"]]]),
      ),
    ).toEqual(["gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low"]);

    // When gemini-3.8-flash is NOT in effortByModel, it still falls back to default high/medium/low;
    // non-canonical levels like max never produce variants (agy strips only canonical suffixes)
    expect(
      expandAgyGatewayModelsWithEffort(
        ["claude-opus-4-6", "gemini-3.8-flash"],
        new Map([["claude-opus-4-6", ["low", "max"]]]),
      ),
    ).toEqual([
      "claude-opus-4-6",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
    ]);
  });

  it("persists supportedEffortLevels through #agy-v2# disk cache and wires end-to-end env injection without bloating picker", async () => {
    const baseUrl = "https://server-effort.example.test";
    const apiKey = "cr_server_effort_key";
    const provider: Provider = {
      id: "prov-effort",
      name: "Tako",
      type: "tako",
      baseUrl: `${baseUrl}/v1`,
      apiKey: "cr_unused_main",
      agyApiKey: apiKey,
      createdAt: "2026-11-19T00:00:00.000Z",
    };

    // Cold cache -> effort map is undefined
    expect(resolveAgyGatewayEffortMap(provider, undefined, {})).toBeUndefined();

    globalThis.fetch = (async () =>
      Response.json({
        models: [
          {
            name: "models/claude-opus-4-6",
            displayName: "Claude Opus 4.6",
            inputTokenLimit: 1000000,
            supportedGenerationMethods: ["generateContent"],
            supportedEffortLevels: ["low", "medium", "high", "max"],
          },
          {
            name: "models/gemini-4-hydrogen",
            displayName: "Gemini 4 Hydrogen",
            inputTokenLimit: 1000000,
            supportedGenerationMethods: ["generateContent"],
            supportedEffortLevels: ["low", "medium", "high", "xhigh"],
          },
          {
            name: "models/gemini-3.9-flash",
            displayName: "Gemini 3.9 Flash",
            inputTokenLimit: 1048576,
            supportedGenerationMethods: ["generateContent"],
            supportedEffortLevels: ["minimal", "low", "medium", "high"],
          },
          {
            name: "models/gemini-3.5-flash-lite",
            displayName: "Gemini 3.5 Flash Lite",
            inputTokenLimit: 1048576,
            supportedGenerationMethods: ["generateContent"],
          },
          {
            name: "models/deepseek-v4-flash",
            displayName: "DeepSeek V4 Flash",
            inputTokenLimit: 128000,
            supportedGenerationMethods: ["generateContent"],
            supportedEffortLevels: ["low", "high"],
          },
        ],
      })) as unknown as typeof fetch;

    await refreshTakoModels(baseUrl, apiKey, "gemini");

    // Verify disk cache stays on #agy-v2# and survives full memory reset round-trip
    const rawDisk = readFileSync(cacheFile, "utf8");
    expect(rawDisk).toContain("#agy-v2#");
    expect(rawDisk).toContain("supportedEffortLevels");

    _resetTakoCatalog();
    const reloaded = getTakoModels(baseUrl, "gemini", apiKey);
    expect(reloaded?.find((e) => e.id === "gemini-4-hydrogen")?.supportedEffortLevels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);

    const effortMap = resolveAgyGatewayEffortMap(provider, undefined, {});
    expect(effortMap).toBeDefined();
    // deepseek 被 isAgySupportedModelId 过滤，不进 effort map、不进模型列表、
    // 不进 picker；claude-opus-4-6 自 2026-12-03 恢复放行（根因已消除，实机验通）。
    expect(effortMap?.has("claude-opus-4-6")).toBe(true);
    expect(effortMap?.get("gemini-4-hydrogen")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(effortMap?.get("gemini-3.9-flash")).toEqual(["minimal", "low", "medium", "high"]);
    expect(effortMap?.has("gemini-3.5-flash-lite")).toBe(false);
    expect(effortMap?.has("deepseek-v4-flash")).toBe(false);

    // Launcher picker & resolveAgyGatewayModels remain bare single-row IDs
    expect(resolveAgyGatewayModels(provider, undefined, {})).toEqual([
      "claude-opus-4-6",
      "gemini-4-hydrogen",
      "gemini-3.9-flash",
      "gemini-3.5-flash-lite",
    ]);
    expect(buildAgyModelOptions(provider).map((o) => o.id)).toEqual([
      "model-claude-opus-4-6",
      "model-gemini-4-hydrogen",
      "model-gemini-3.9-flash",
      "model-gemini-3.5-flash-lite",
    ]);

    // Gateway env expands only canonical agy variants (xhigh/high/medium/low);
    // max/minimal are never emitted because agy would render them as raw labels.
    // Claude family never expands — agy has no display table for claude effort
    // variants, so they would render as bare duplicate rows in /model.
    const expectedModelsCsv = [
      "claude-opus-4-6",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-3.9-flash-high",
      "gemini-3.9-flash-medium",
      "gemini-3.9-flash-low",
      "gemini-3.5-flash-lite",
    ].join(",");

    const prepared = prepareAgyEnv({}, provider);
    const clientVars = agyClient.getEnvVars(provider);
    for (const env of [prepared, clientVars]) {
      expect(env.AGY_LLM_GATEWAY_MODELS).toBe(expectedModelsCsv);
      // TIER_* use the highest canonical variant, never a bare base — bare IDs
      // would be inserted by agy as duplicate rows in /model.
      expect(env.AGY_LLM_GATEWAY_TIER_PRO).toBe("gemini-4-hydrogen-xhigh");
      expect(env.AGY_LLM_GATEWAY_TIER_FLASH).toBe("gemini-3.9-flash-high");
      expect(env.AGY_LLM_GATEWAY_TIER_FLASH_LITE).toBe("gemini-3.5-flash-lite");
    }

    // Explicit env override still wins verbatim
    const overridden = prepareAgyEnv({ AGY_LLM_GATEWAY_MODELS: "claude-opus-4-6,gemini-3.9-flash" }, provider);
    expect(overridden.AGY_LLM_GATEWAY_MODELS).toBe("claude-opus-4-6,gemini-3.9-flash");
  });
});

describe("Feature 2a: Tako MCP tool schemas, credential priority & API executors", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-mcp-tools-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("exposes valid JSON schemas with real JSON integers (never stringified ints)", () => {
    expect(TAKO_MCP_TOOLS.map((t) => t.name)).toEqual([
      "tako_generate_image",
      "tako_generate_video",
      "tako_generate_audio",
      "tako_generate_music",
      "tako_web_search",
      "tako_consult",
      "tako_account_status",
    ]);

    const byName = new Map(TAKO_MCP_TOOLS.map((t) => [t.name, t]));
    const imgSchema = byName.get("tako_generate_image")!.inputSchema as {
      required: string[];
      properties: Record<string, Record<string, unknown>>;
    };
    expect(imgSchema.required).toEqual(["prompt"]);
    expect(imgSchema.properties.aspect_ratio.enum).toEqual(["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"]);
    expect(imgSchema.properties.input_image_paths).toBeDefined();
    expect(imgSchema.properties.models.maxItems).toBe(4);
    expect(imgSchema.properties.size).toBeDefined();
    expect(imgSchema.properties.upscale.enum).toEqual(["1k", "2k", "4k"]);
    expect(imgSchema.properties.thinking.enum).toEqual(["low", "medium", "high"]);

    const vidSchema = byName.get("tako_generate_video")!.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(vidSchema.properties.model.enum).toContain("omni-1.2-flash");
    expect(vidSchema.properties.resolution.enum).toEqual(["360p", "480p", "720p", "1080p", "4k"]);
    expect(vidSchema.properties.last_frame_path).toBeDefined();
    expect(vidSchema.properties.reference_image_paths).toBeDefined();
    expect(vidSchema.properties.duration.minimum).toBe(1);
    expect(vidSchema.properties.duration.maximum).toBe(15);
    expect(typeof vidSchema.properties.wait_timeout_secs.minimum).toBe("number");

    const musicSchema = byName.get("tako_generate_music")!.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(musicSchema.properties.mode.enum).toEqual(["generate", "cover", "extend", "replace", "split_stems"]);
    expect(musicSchema.properties.format.enum).toEqual(["m4a", "wav", "both"]);
    expect(musicSchema.properties.bpm.minimum).toBe(40);
    expect(musicSchema.properties.bpm.maximum).toBe(240);
    expect(musicSchema.properties.length.minimum).toBe(10);
    expect(musicSchema.properties.length.maximum).toBe(300);
    expect(musicSchema.properties.extend_seconds.minimum).toBe(5);
    expect(musicSchema.properties.extend_seconds.maximum).toBe(180);

    const searchSchema = byName.get("tako_web_search")!.inputSchema as {
      required: string[];
      properties: Record<string, Record<string, unknown>>;
    };
    expect(searchSchema.required).toEqual(["query"]);
    expect(searchSchema.properties.count.type).toBe("integer");
    expect(searchSchema.properties.count.minimum).toBe(1);
    expect(searchSchema.properties.count.maximum).toBe(20);
    expect(typeof searchSchema.properties.count.minimum).toBe("number");
    expect(typeof searchSchema.properties.count.maximum).toBe("number");
  });

  it("resolves credentials with main apiKey prioritized over agyApiKey and strips /v1 or /v1beta", async () => {
    const takoHome = join(tmp, ".tako");
    mkdirSync(takoHome, { recursive: true });
    writeFileSync(
      join(takoHome, "config.json"),
      JSON.stringify({
        apiKey: "cr_config_main",
        agyApiKey: "cr_config_agy",
        defaultProviderId: "p-default",
        clientProviderMap: { agy: "p-agy" },
        providers: [
          {
            id: "p-default",
            name: "Default Tako",
            type: "tako",
            baseUrl: "https://default.tako.test/v1/",
            apiKey: "cr_default_main",
            agyApiKey: "cr_default_agy",
            createdAt: "2026-11-19T00:00:00.000Z",
          },
          {
            id: "p-agy",
            name: "Agy Tako",
            type: "tako",
            baseUrl: "https://agy.tako.test/v1beta/",
            apiKey: "cr_provider_main",
            agyApiKey: "cr_provider_agy",
            createdAt: "2026-11-19T00:00:00.000Z",
          },
        ],
      }),
    );

    // 1. Active Tako provider main apiKey wins over agyApiKey
    const fromProvider = await resolveTakoMcpCredentials({ takoHome, env: {} });
    expect(fromProvider).toEqual({
      baseUrl: "https://agy.tako.test",
      apiKey: "cr_provider_main",
    });

    // 2. Explicit TAKO_MCP_* overrides beat config
    const fromOverride = await resolveTakoMcpCredentials({
      takoHome,
      env: {
        TAKO_MCP_BASE_URL: "http://127.0.0.1:9999/v1/",
        TAKO_MCP_API_KEY: "cr_mcp_override",
        TAKO_API_KEY: "cr_env_tako",
      },
    });
    expect(fromOverride).toEqual({
      baseUrl: "http://127.0.0.1:9999",
      apiKey: "cr_mcp_override",
    });

    // 3. Fallback chain: config.apiKey > env.TAKO_API_KEY > provider.agyApiKey > config.agyApiKey
    writeFileSync(
      join(takoHome, "config.json"),
      JSON.stringify({
        apiKey: "",
        agyApiKey: "cr_config_agy",
        providers: [
          {
            id: "p1",
            name: "Tako",
            type: "tako",
            baseUrl: "https://only-agy.test/v1",
            agyApiKey: "cr_provider_agy",
            createdAt: "2026-11-19T00:00:00.000Z",
          },
        ],
      }),
    );
    expect(await resolveTakoMcpCredentials({ takoHome, env: { TAKO_API_KEY: "cr_env_main" } })).toEqual({
      baseUrl: "https://only-agy.test",
      apiKey: "cr_env_main",
    });
    expect(await resolveTakoMcpCredentials({ takoHome, env: {} })).toEqual({
      baseUrl: "https://only-agy.test",
      apiKey: "cr_provider_agy",
    });

    writeFileSync(join(takoHome, "config.json"), JSON.stringify({ agyApiKey: "cr_config_agy" }));
    expect(await resolveTakoMcpCredentials({ takoHome, env: {} })).toEqual({
      baseUrl: "https://tako.shiroha.tech",
      apiKey: "cr_config_agy",
    });
  });

  it("executes tako_generate_image (generation + editing + errors) against a mock HTTP server", async () => {
    const requests: Array<{ path: string; apiKey: string | null; body: Record<string, unknown> }> = [];
    let mode: "ok-camel" | "ok-snake" | "no-image" | "http-500" = "ok-camel";

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({ path: url.pathname, apiKey: req.headers.get("x-goog-api-key"), body });

        if (mode === "http-500") {
          return new Response("upstream image failed", { status: 500 });
        }
        if (mode === "no-image") {
          return Response.json({
            candidates: [{ content: { parts: [{ text: "Safety refusal" }] } }],
          });
        }
        if (mode === "ok-snake") {
          return Response.json({
            candidates: [
              {
                content: {
                  parts: [
                    { inline_data: { mime_type: "image/webp", data: PNG_1X1_BASE64 } },
                  ],
                },
              },
            ],
          });
        }
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  { text: "A tiny pixel icon" },
                  { inlineData: { mimeType: "image/png", data: PNG_1X1_BASE64 } },
                ],
              },
            },
          ],
        });
      },
    });

    try {
      const baseEnv = {
        TAKO_MCP_BASE_URL: `http://127.0.0.1:${server.port}/v1beta/`,
        TAKO_MCP_API_KEY: "cr_img_key",
      };
      const outDir = join(tmp, "work");
      mkdirSync(outDir, { recursive: true });

      // 1. Text-to-image with explicit Gemini model, nested custom output_path & aspect_ratio
      const res1 = await executeTakoGenerateImage(
        { prompt: "a blue octopus", model: "gemini-3.1-flash-image", output_path: "nested/out.png", aspect_ratio: "16:9" },
        { env: baseEnv, cwd: outDir },
      );
      expect(res1.isError).toBeUndefined();
      expect(res1.content).toHaveLength(2);
      const savedPath = resolve(outDir, "nested/out.png");
      expect(existsSync(savedPath)).toBe(true);
      expect(readFileSync(savedPath)).toEqual(PNG_1X1_BYTES);
      expect(res1.content[0]).toMatchObject({ type: "text" });
      expect((res1.content[0] as { text: string }).text).toContain(savedPath);
      expect((res1.content[0] as { text: string }).text).toContain("A tiny pixel icon");
      expect(res1.content[1]).toEqual({ type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" });

      expect(requests[0]?.path).toBe("/v1beta/models/gemini-3.1-flash-image:generateContent");
      expect(requests[0]?.apiKey).toBe("cr_img_key");
      expect(requests[0]?.body).toEqual({
        contents: [{ role: "user", parts: [{ text: "a blue octopus" }] }],
        generationConfig: {
          responseModalities: ["TEXT", "IMAGE"],
          imageConfig: { aspectRatio: "16:9" },
        },
      });

      // 2. Image editing with input_image_path + snake_case inline_data + default timestamped output path
      mode = "ok-snake";
      const res2 = await executeTakoGenerateImage(
        { prompt: "make it brighter", input_image_path: "nested/out.png", model: "gemini-3-pro-image" },
        { env: baseEnv, cwd: outDir, now: () => new Date(2026, 10, 19, 8, 9, 10) },
      );
      expect(res2.isError).toBeUndefined();
      const defaultPath = join(outDir, "tako-image-20261119-080910.webp");
      expect(existsSync(defaultPath)).toBe(true);
      expect(requests[1]?.path).toBe("/v1beta/models/gemini-3-pro-image:generateContent");
      const editParts = ((requests[1]?.body.contents as Array<{ parts: unknown[] }>)[0]?.parts) ?? [];
      expect(editParts).toEqual([
        { inlineData: { mimeType: "image/png", data: PNG_1X1_BASE64 } },
        { text: "make it brighter" },
      ]);

      // 3. Error cases never throw
      expect((await executeTakoGenerateImage({ prompt: "   " }, { env: baseEnv })).isError).toBe(true);
      expect(
        (await executeTakoGenerateImage({ prompt: "ok", aspect_ratio: "21:9" }, { env: baseEnv })).isError,
      ).toBe(true);
      expect(
        (await executeTakoGenerateImage({ prompt: "ok" }, { env: {}, takoHome: join(tmp, "empty") })).isError,
      ).toBe(true);
      expect(
        (await executeTakoGenerateImage({ prompt: "ok", input_image_path: "missing.png" }, { env: baseEnv, cwd: outDir })).isError,
      ).toBe(true);

      mode = "no-image";
      const noImg = await executeTakoGenerateImage({ prompt: "ok", model: "gemini-3.1-flash-image" }, { env: baseEnv, cwd: outDir });
      expect(noImg.isError).toBe(true);
      expect((noImg.content[0] as { text: string }).text).toContain("Safety refusal");

      mode = "http-500";
      const err500 = await executeTakoGenerateImage({ prompt: "ok", model: "gemini-3.1-flash-image" }, { env: baseEnv, cwd: outDir });
      expect(err500.isError).toBe(true);
      expect((err500.content[0] as { text: string }).text).toContain("HTTP 500");
    } finally {
      server.stop(true);
    }
  });

  it("executes default gpt-image-2.5-sunburst and multi-ref grok-imagine-image-quality against mock HTTP server", async () => {
    const requests: Array<{ path: string; auth: string | null; contentType: string; json?: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const contentType = req.headers.get("content-type") ?? "";
        const auth = req.headers.get("authorization");
        if (url.pathname === "/cdn/generated.png") {
          return new Response(PNG_1X1_BYTES, { headers: { "content-type": "image/png" } });
        }
        const json = contentType.includes("application/json")
          ? ((await req.json()) as Record<string, unknown>)
          : undefined;
        requests.push({ path: url.pathname, auth, contentType, json });

        if (url.pathname === "/v1/images/generations") {
          return Response.json({ data: [{ url: `http://127.0.0.1:${server.port}/cdn/generated.png` }] });
        }
        if (url.pathname === "/v1/images/edits") {
          return Response.json({ data: [{ b64_json: PNG_1X1_BASE64 }] });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const env = { TAKO_MCP_BASE_URL: `http://127.0.0.1:${server.port}`, TAKO_MCP_API_KEY: "cr_openai_key" };
      const outDir = join(tmp, "gpt-img");
      mkdirSync(outDir, { recursive: true });

      const genRes = await executeTakoGenerateImage(
        { prompt: "red minimalist logo", aspect_ratio: "16:9", output_path: "logo.png" },
        { env, cwd: outDir },
      );
      expect(genRes.isError).toBeUndefined();
      expect(existsSync(join(outDir, "logo.png"))).toBe(true);
      expect(requests[0]).toMatchObject({
        path: "/v1/images/generations",
        auth: "Bearer cr_openai_key",
        json: { model: "gpt-image-2.5-sunburst", prompt: "red minimalist logo", size: "1792x1024", response_format: "b64_json" },
      });

      const singleEditRes = await executeTakoGenerateImage(
        { prompt: "add glow", input_image_path: "logo.png", output_path: "edited1.png" },
        { env, cwd: outDir },
      );
      expect(singleEditRes.isError).toBeUndefined();
      expect(requests[1]?.path).toBe("/v1/images/edits");
      expect(requests[1]?.contentType).toContain("multipart/form-data");

      const ref2 = join(outDir, "ref2.png");
      writeFileSync(ref2, PNG_1X1_BYTES);
      const grokRes = await executeTakoGenerateImage(
        {
          prompt: "blend two logos",
          model: "grok-imagine-image-quality",
          input_image_paths: ["logo.png", ref2],
          output_path: "edited-grok.png",
        },
        { env, cwd: outDir },
      );
      expect(grokRes.isError).toBeUndefined();
      expect(requests[2]?.path).toBe("/v1/images/edits");
      expect((requests[2]?.json?.images as unknown[]).length).toBe(2);

      const grokTooMany = await executeTakoGenerateImage(
        { prompt: "too many", model: "grok-imagine-image-quality", input_image_paths: ["a.png", "b.png", "c.png", "d.png"] },
        { env, cwd: outDir },
      );
      expect(grokTooMany.isError).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  it("resolves image models: sunburst default, explicit passthrough, models[] dedupe and limits", async () => {
    const { imageModelSlug, resolveImageModels } = await import("../src/mcp/image-tool");

    expect(TAKO_DEFAULT_IMAGE_MODEL).toBe("gpt-image-2.5-sunburst");
    expect(resolveImageModels({ prompt: "x" })).toEqual({ models: ["gpt-image-2.5-sunburst"] });
    // An explicit user choice is never overridden by the new default.
    expect(resolveImageModels({ model: "gpt-image-2" })).toEqual({ models: ["gpt-image-2"] });
    expect(resolveImageModels({ model: "models/wan2.7-image-pro" })).toEqual({ models: ["wan2.7-image-pro"] });
    // models[] takes precedence, keeps order and dedupes.
    expect(
      resolveImageModels({
        model: "ignored",
        models: ["gpt-image-2.5-sunburst", "nano-banana-2.1", "gpt-image-2.5-sunburst"],
      }),
    ).toEqual({ models: ["gpt-image-2.5-sunburst", "nano-banana-2.1"] });
    // Empty / whitespace-only models[] falls back to model or the default.
    expect(resolveImageModels({ models: [] })).toEqual({ models: ["gpt-image-2.5-sunburst"] });
    expect(resolveImageModels({ models: ["  "], model: "gpt-image-2.5-flare" })).toEqual({
      models: ["gpt-image-2.5-flare"],
    });
    // At most 4 models; non-string entries are rejected.
    expect(resolveImageModels({ models: ["a", "b", "c", "d", "e"] }).error).toBeDefined();
    expect(resolveImageModels({ models: ["a", "b", "c", "d"] }).models).toHaveLength(4);
    expect(resolveImageModels({ models: [1] }).error).toBeDefined();

    expect(imageModelSlug("gpt-image-2.5-sunburst")).toBe("gpt-image-2.5-sunburst");
    expect(imageModelSlug("google/nano banana")).toBe("google-nano-banana");
    expect(imageModelSlug("  ")).toBe("model");
  });

  it("runs models[] in parallel with model-suffixed files and keeps partial successes", async () => {
    const pngAlt = Buffer.concat([PNG_1X1_BYTES, Buffer.from([1])]);
    const requests: Array<{ path: string; json?: Record<string, unknown> }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const contentType = req.headers.get("content-type") ?? "";
        const json = contentType.includes("application/json")
          ? ((await req.json()) as Record<string, unknown>)
          : undefined;
        requests.push({ path: url.pathname, json });

        if (url.pathname.startsWith("/v1beta/models/gemini-3.1-flash-image:generateContent")) {
          return Response.json({ error: { message: "upstream exploded" } }, { status: 500 });
        }
        if (url.pathname === "/v1/images/generations") {
          if (json?.model === "nano-banana-2.1") {
            return Response.json({ data: [{ b64_json: pngAlt.toString("base64") }] });
          }
          return Response.json({ data: [{ b64_json: PNG_1X1_BASE64 }] });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const env = { TAKO_MCP_BASE_URL: `http://127.0.0.1:${server.port}`, TAKO_MCP_API_KEY: "cr_parallel_key" };
      const outDir = join(tmp, "parallel-img");
      mkdirSync(outDir, { recursive: true });

      const res = await executeTakoGenerateImage(
        {
          prompt: "compare prompt",
          models: ["gpt-image-2.5-sunburst", "nano-banana-2.1", "gemini-3.1-flash-image"],
          output_path: "compare.png",
        },
        { env, cwd: outDir },
      );

      expect(res.isError).toBeUndefined();
      const summary = JSON.parse((res.content[0] as { text: string }).text);
      expect(summary.succeeded).toBe(2);
      expect(summary.failed).toBe(1);
      expect(summary.results).toHaveLength(3);
      const byModel = Object.fromEntries(
        (summary.results as Array<Record<string, unknown>>).map((r) => [r.model, r]),
      );
      expect(byModel["gpt-image-2.5-sunburst"]).toMatchObject({
        ok: true,
        saved_path: join(outDir, "compare-gpt-image-2.5-sunburst.png"),
      });
      expect(byModel["nano-banana-2.1"]).toMatchObject({
        ok: true,
        saved_path: join(outDir, "compare-nano-banana-2.1.png"),
      });
      expect(byModel["gemini-3.1-flash-image"]).toMatchObject({ ok: false });
      expect(String(byModel["gemini-3.1-flash-image"]!.error)).toContain("500");

      // Both successful images survive, with distinct model-suffixed names.
      expect(Buffer.compare(readFileSync(join(outDir, "compare-gpt-image-2.5-sunburst.png")), PNG_1X1_BYTES)).toBe(0);
      expect(Buffer.compare(readFileSync(join(outDir, "compare-nano-banana-2.1.png")), pngAlt)).toBe(0);
      expect(existsSync(join(outDir, "compare.png"))).toBe(false);
      // Both successful images are attached for inline comparison.
      expect(res.content.filter((item) => item.type === "image")).toHaveLength(2);
      // Exactly one paid request per model — failures are never retried.
      expect(requests).toHaveLength(3);

      // Explicit single model keeps the legacy single-image shape and file path.
      const single = await executeTakoGenerateImage(
        { prompt: "explicit model", model: "gpt-image-2", output_path: "single.png" },
        { env, cwd: outDir },
      );
      expect(single.isError).toBeUndefined();
      expect(requests).toHaveLength(4);
      expect(requests[3]?.json?.model).toBe("gpt-image-2");
      expect(existsSync(join(outDir, "single.png"))).toBe(true);
      const singleSummary = JSON.parse((single.content[0] as { text: string }).text);
      expect(singleSummary.model).toBe("gpt-image-2");
      expect(singleSummary.saved_path).toBe(join(outDir, "single.png"));
    } finally {
      server.stop(true);
    }
  });

  it("executes tako_generate_video, tako_generate_audio, tako_consult, and tako_account_status", async () => {
    const fakeMp4 = Buffer.concat([Buffer.from("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00"), Buffer.from("videodata")]);
    let polls = 0;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/v1/videos/generations") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body.model).toBe("grok-imagine-video-1.5");
          expect(body.resolution).toBe("480p");
          return Response.json({ id: "vid_123" });
        }
        if (req.method === "GET" && url.pathname === "/v1/videos/vid_123") {
          polls++;
          return Response.json(polls === 1 ? { status: "processing", progress: 40 } : { status: "succeeded", progress: 100 });
        }
        if (req.method === "GET" && url.pathname === "/v1/videos/vid_123/content") {
          return new Response(fakeMp4, { headers: { "content-type": "video/mp4" } });
        }
        if (req.method === "POST" && url.pathname === "/v1/audio/speech") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body.response_format).toBe("wav");
          return new Response(Buffer.from("RIFFDATA"), {
            headers: { "content-type": "audio/wav", "x-speech-final-text-preview": "hello" },
          });
        }
        if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
          const body = (await req.json()) as Record<string, unknown>;
          expect(body.model).toBe("gpt-6.2-sol");
          return Response.json({ choices: [{ message: { content: "Looks solid." } }] });
        }
        if (req.method === "GET" && url.pathname === "/api/desktop/me") {
          return Response.json({
            success: true,
            data: { user: { id: "42", name: "shiroha" }, plan: { name: "Pro" }, quota: { remain: 1_500_000, used: 500_000 } },
          });
        }
        if (req.method === "POST" && url.pathname === "/apiStats/api/user-quota") {
          return Response.json({ plan: { daily_cost_limit: 50 }, usage: { dailyCost: 3.5 } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const env = { TAKO_MCP_BASE_URL: `http://127.0.0.1:${server.port}`, TAKO_MCP_API_KEY: "cr_multi_key" };
      const outDir = join(tmp, "multi-tools");
      mkdirSync(outDir, { recursive: true });

      const vidRes = await executeTakoGenerateVideo(
        { prompt: "calm waves", output_path: "waves.mp4" },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(vidRes.isError).toBeUndefined();
      expect(readFileSync(join(outDir, "waves.mp4"))).toEqual(fakeMp4);

      const resumeRes = await executeTakoGenerateVideo(
        { resume_task_id: "vid_123", output_path: "waves-resume.mp4" },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(resumeRes.isError).toBeUndefined();
      expect(existsSync(join(outDir, "waves-resume.mp4"))).toBe(true);

      const audioRes = await executeTakoGenerateAudio(
        { input: "你好世界", output_path: "hello.wav" },
        { env, cwd: outDir },
      );
      expect(audioRes.isError).toBeUndefined();
      expect(existsSync(join(outDir, "hello.wav"))).toBe(true);
      expect((await executeTakoGenerateAudio({ input: "bad", response_format: "opus" }, { env, cwd: outDir })).isError).toBe(true);

      const consultRes = await executeTakoConsult({ question: "Review cache design" }, { env });
      expect(consultRes.isError).toBeUndefined();
      expect((consultRes.content[0] as { text: string }).text).toBe("[gpt-6.2-sol]\nLooks solid.");

      const acctRes = await executeTakoAccountStatus({}, { env });
      expect(acctRes.isError).toBeUndefined();
      const acctJson = JSON.parse((acctRes.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(acctJson.wallet_remain_usd).toBe(3);
      expect(acctJson.wallet_used_usd).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  it("supports Google Flow nano-banana-2.1 image, omni-1.2-flash video, and lyria-3.5 music generation/editing", async () => {
    const fakeMp4 = Buffer.concat([Buffer.from("\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00"), Buffer.from("flowvideo")]);
    const fakeM4a = Buffer.concat([Buffer.from("\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00"), Buffer.from("flowmusic")]);
    const fakeWav = Buffer.concat([Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt "), Buffer.from("wavdata")]);
    const fakeJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

    const seen: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
    let musicSeq = 0;

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        let body: Record<string, unknown> | undefined;
        if (req.method === "POST" && (req.headers.get("content-type") ?? "").includes("application/json")) {
          body = (await req.json()) as Record<string, unknown>;
        }
        seen.push({ method: req.method, path: url.pathname, body });

        if (req.method === "POST" && (url.pathname === "/v1/images/generations" || url.pathname === "/v1/images/edits")) {
          return Response.json({ data: [{ b64_json: PNG_1X1_BASE64 }] });
        }
        if (req.method === "POST" && url.pathname === "/v1/videos/generations") {
          return Response.json({ id: "flow_vid_1" });
        }
        if (req.method === "GET" && url.pathname === "/v1/videos/flow_vid_1") {
          return Response.json({ status: "completed", progress: 100 });
        }
        if (req.method === "GET" && url.pathname === "/v1/videos/flow_vid_1/content") {
          return new Response(fakeMp4, { headers: { "content-type": "video/mp4" } });
        }
        if (req.method === "POST" && url.pathname === "/v1/flow/music/generations") {
          musicSeq++;
          const id = body?.mode === "split_stems" ? "music_stems_1" : `music_${musicSeq}`;
          return Response.json({ task_id: id, status: "queued" });
        }
        if (req.method === "GET" && url.pathname === "/v1/flow/tasks/music_stems_1") {
          return Response.json({
            task_id: "music_stems_1",
            status: "completed",
            mode: "split_stems",
            source_clip_id: "clip_orig_1",
            files: [
              { index: 0, artifact_key: "audio", filename: "stem-vocals.m4a", mime_type: "audio/mp4", stem_type: "vocals" },
              { index: 1, artifact_key: "audio_1", filename: "stem-drums.m4a", mime_type: "audio/mp4", stem_type: "drums" },
            ],
          });
        }
        if (req.method === "GET" && url.pathname.startsWith("/v1/flow/tasks/music_")) {
          const tid = url.pathname.split("/").pop()!;
          return Response.json({
            task_id: tid,
            status: "completed",
            mode: tid === "music_2" ? "cover" : "generate",
            clip_id: `clip_${tid}`,
            title: "Neon Seoul",
            duration_sec: 120,
            lyrics: "[Verse]\nHello world",
            files: [
              { index: 0, artifact_key: "audio", filename: "song.m4a", mime_type: "audio/mp4" },
              { index: 1, artifact_key: "audio_wav", filename: "song.wav", mime_type: "audio/wav" },
              { index: 2, artifact_key: "cover", filename: "cover.jpg", mime_type: "image/jpeg" },
            ],
          });
        }
        if (req.method === "GET" && url.pathname.endsWith("/artifacts/audio/content")) {
          return new Response(fakeM4a, { headers: { "content-type": "audio/mp4" } });
        }
        if (req.method === "GET" && url.pathname.endsWith("/artifacts/audio_1/content")) {
          return new Response(fakeM4a, { headers: { "content-type": "audio/mp4" } });
        }
        if (req.method === "GET" && url.pathname.endsWith("/artifacts/audio_wav/content")) {
          return new Response(fakeWav, { headers: { "content-type": "audio/wav" } });
        }
        if (req.method === "GET" && url.pathname.endsWith("/artifacts/cover/content")) {
          return new Response(fakeJpg, { headers: { "content-type": "image/jpeg" } });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const env = { TAKO_MCP_BASE_URL: `http://127.0.0.1:${server.port}`, TAKO_MCP_API_KEY: "cr_flow_key" };
      const outDir = join(tmp, "flow-tools");
      mkdirSync(outDir, { recursive: true });

      // 1. nano-banana-2.1 image generation + upscale/thinking/aspect_ratio + 5-ref limit
      const imgRes = await executeTakoGenerateImage(
        {
          prompt: "cyberpunk skyline",
          model: "nano-banana-2.1",
          aspect_ratio: "16:9",
          upscale: "4k",
          thinking: "high",
          output_path: "flow.png",
        },
        { env, cwd: outDir },
      );
      expect(imgRes.isError).toBeUndefined();
      expect(seen[0]).toMatchObject({
        path: "/v1/images/generations",
        body: {
          model: "nano-banana-2.1",
          aspect_ratio: "16:9",
          upscale: "4k",
          thinking: "high",
        },
      });
      expect(seen[0]?.body?.size).toBeUndefined();

      const badAspect = await executeTakoGenerateImage(
        { prompt: "bad aspect", model: "nano-banana-2.1", aspect_ratio: "3:2" },
        { env, cwd: outDir },
      );
      expect(badAspect.isError).toBe(true);

      const refPng = join(outDir, "ref.png");
      writeFileSync(refPng, PNG_1X1_BYTES);
      const tooManyFlowRefs = await executeTakoGenerateImage(
        {
          prompt: "6 refs",
          model: "nano-banana-2.1",
          input_image_paths: [refPng, join(outDir, "r2.png"), join(outDir, "r3.png"), join(outDir, "r4.png"), join(outDir, "r5.png"), join(outDir, "r6.png")],
        },
        { env, cwd: outDir },
      );
      expect(tooManyFlowRefs.isError).toBe(true);

      // 2. omni-1.2-flash video generation (defaults 8s/720p, start+end frames without prompt)
      const vidRes = await executeTakoGenerateVideo(
        {
          model: "omni-1.2-flash",
          input_reference_path: refPng,
          last_frame_path: refPng,
          aspect_ratio: "16:9",
          output_path: "omni.mp4",
        },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(vidRes.isError).toBeUndefined();
      expect(readFileSync(join(outDir, "omni.mp4"))).toEqual(fakeMp4);
      const vidReq = seen.find((r) => r.path === "/v1/videos/generations");
      expect(vidReq?.body).toMatchObject({
        model: "omni-1.2-flash",
        duration: 8,
        resolution: "720p",
        aspect_ratio: "16:9",
      });
      expect(typeof vidReq?.body?.image).toBe("string");
      expect(typeof vidReq?.body?.last_frame).toBe("string");

      // omni-1.2-flash rejects duration < 3 or 480p
      expect((await executeTakoGenerateVideo({ model: "omni-1.2-flash", prompt: "x", duration: 2 }, { env, cwd: outDir })).isError).toBe(true);
      expect((await executeTakoGenerateVideo({ model: "omni-1.2-flash", prompt: "x", resolution: "480p" }, { env, cwd: outDir })).isError).toBe(true);

      // 3. tako_generate_music generate (m4a + wav + cover)
      const musicGen = await executeTakoGenerateMusic(
        {
          prompt: "K-pop dance anthem in Mandarin, 124 bpm",
          title: "Neon Seoul",
          bpm: 124,
          format: "both",
          output_path: "neon.m4a",
        },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(musicGen.isError).toBeUndefined();
      const genSummary = JSON.parse((musicGen.content[0] as { text: string }).text) as Record<string, unknown>;
      expect(genSummary.clip_id).toBe("clip_music_1");
      expect(readFileSync(join(outDir, "neon.m4a"))).toEqual(fakeM4a);
      expect(readFileSync(join(outDir, "neon.wav"))).toEqual(fakeWav);
      expect(readFileSync(join(outDir, "neon-cover.jpg"))).toEqual(fakeJpg);

      // 4. tako_generate_music cover with local reference audio
      const refAudio = join(outDir, "demo.mp3");
      writeFileSync(refAudio, Buffer.from("ID3fake-mp3-data"));
      const musicCover = await executeTakoGenerateMusic(
        {
          mode: "cover",
          prompt: "Acoustic ballad version",
          reference_audio_path: refAudio,
          strength: 0.7,
          auto_remove_vocals: true,
          output_path: "cover.m4a",
        },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(musicCover.isError).toBeUndefined();
      const coverReq = seen.filter((r) => r.path === "/v1/flow/music/generations")[1]?.body;
      expect(coverReq).toMatchObject({
        model: "lyria-3.5",
        mode: "cover",
        strength: 0.7,
        auto_remove_vocals: true,
        reference_audio: { mime_type: "audio/mpeg" },
      });

      // 5. split_stems saves multiple stems into output_dir
      const stemsDir = join(outDir, "stems");
      const stemsRes = await executeTakoGenerateMusic(
        {
          mode: "split_stems",
          source_clip_id: "clip_orig_1",
          output_dir: stemsDir,
        },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(stemsRes.isError).toBeUndefined();
      const stemsSummary = JSON.parse((stemsRes.content[0] as { text: string }).text) as {
        saved_files: Array<{ stem_type?: string; saved_path: string }>;
      };
      expect(stemsSummary.saved_files.map((f) => f.stem_type)).toEqual(["vocals", "drums"]);
      expect(existsSync(stemsSummary.saved_files[0]!.saved_path)).toBe(true);
      expect(existsSync(stemsSummary.saved_files[1]!.saved_path)).toBe(true);

      // 6. tako_generate_audio(model="lyria-3.5") delegates seamlessly to music tool
      const delegated = await executeTakoGenerateAudio(
        { model: "lyria-3.5", input: "Chill lofi study beat", instrumental: true, output_path: "delegated.m4a" },
        { env, cwd: outDir, pollIntervalMs: 1 },
      );
      expect(delegated.isError).toBeUndefined();
      expect(existsSync(join(outDir, "delegated.m4a"))).toBe(true);

      // 7. replace without regions fails before network call
      expect(
        (await executeTakoGenerateMusic({ mode: "replace", source_clip_id: "clip_1" }, { env, cwd: outDir })).isError,
      ).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  it("executes tako_web_search (clamping, formatting, empty results, errors) against a mock HTTP server", async () => {
    const requests: Array<{ path: string; auth: string | null; body: Record<string, unknown> }> = [];
    let mode: "ok" | "empty" | "http-401" | "bad-json" = "ok";

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({ path: url.pathname, auth: req.headers.get("authorization"), body });

        if (mode === "http-401") return new Response("unauthorized", { status: 401 });
        if (mode === "bad-json") return new Response("not-json", { status: 200 });
        if (mode === "empty") return Response.json({ query: body.query, provider: "tavily", results: [] });

        return Response.json({
          query: body.query,
          provider: "brave",
          results: [
            { title: "Tako CLI", url: "https://tako.shiroha.tech", snippet: "Unified AI coding launcher." },
            { title: "MCP Spec", url: "https://modelcontextprotocol.io", snippet: "Model Context Protocol." },
          ],
        });
      },
    });

    try {
      const baseEnv = {
        TAKO_MCP_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
        TAKO_MCP_API_KEY: "cr_search_key",
      };

      const res = await executeTakoWebSearch(
        { query: "tako cli", count: 50, provider: "brave" },
        { env: baseEnv },
      );
      expect(res.isError).toBeUndefined();
      expect(requests[0]).toEqual({
        path: "/v1/search",
        auth: "Bearer cr_search_key",
        body: { query: "tako cli", count: 20, provider: "brave" },
      });
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain("1. Tako CLI");
      expect(text).toContain("https://tako.shiroha.tech");
      expect(text).toContain("2. MCP Spec");

      // Clamp count < 1 to 1
      await executeTakoWebSearch({ query: "min clamp", count: 0 }, { env: baseEnv });
      expect(requests[1]?.body).toEqual({ query: "min clamp", count: 1 });

      // Empty results cleanly reported without isError
      mode = "empty";
      const emptyRes = await executeTakoWebSearch({ query: "nothing" }, { env: baseEnv });
      expect(emptyRes.isError).toBeUndefined();
      expect((emptyRes.content[0] as { text: string }).text).toContain("No web search results");

      // Error handling
      expect((await executeTakoWebSearch({ query: "" }, { env: baseEnv })).isError).toBe(true);
      expect(
        (await executeTakoWebSearch({ query: "x" }, { env: {}, takoHome: join(tmp, "empty") })).isError,
      ).toBe(true);

      mode = "http-401";
      expect((await executeTakoWebSearch({ query: "x" }, { env: baseEnv })).isError).toBe(true);

      mode = "bad-json";
      expect((await executeTakoWebSearch({ query: "x" }, { env: baseEnv })).isError).toBe(true);
    } finally {
      server.stop(true);
    }
  });
});

describe("Feature 2b: Tako MCP stdio JSON-RPC 2.0 server", () => {
  it("handles initialize, ping, notifications, tools/list, resources/list, prompts/list, and server/discover", async () => {
    const offlineDeps = { version: "0.3.58", env: { TAKO_MCP_CLOUD_BRIDGE: "0" } };
    expect(
      await handleMcpRequest(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        offlineDeps,
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "tako", version: "0.3.58" },
        instructions: TAKO_MCP_INITIALIZE_INSTRUCTIONS,
      },
    });

    // Notifications produce null (no stdout write)
    expect(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, offlineDeps)).toBeNull();
    expect(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/roots/list_changed" }, offlineDeps)).toBeNull();
    expect(await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/cancelled" }, offlineDeps)).toBeNull();

    // Critical for agy 1.5.12: server/discover MUST return -32601 immediately
    expect(await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "server/discover" }, offlineDeps)).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "Method not found: server/discover" },
    });

    expect(await handleMcpRequest({ jsonrpc: "2.0", id: 3, method: "ping" }, offlineDeps)).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });

    expect(await handleMcpRequest({ jsonrpc: "2.0", id: 4, method: "tools/list" }, offlineDeps)).toEqual({
      jsonrpc: "2.0",
      id: 4,
      result: { tools: TAKO_MCP_TOOLS },
    });

    expect(await handleMcpRequest({ jsonrpc: "2.0", id: 5, method: "resources/list" }, offlineDeps)).toEqual({
      jsonrpc: "2.0",
      id: 5,
      result: { resources: [] },
    });

    expect(await handleMcpRequest({ jsonrpc: "2.0", id: 6, method: "prompts/list" }, offlineDeps)).toEqual({
      jsonrpc: "2.0",
      id: 6,
      result: { prompts: [] },
    });

    // Unknown tool returns MCP tool isError result
    expect(
      await handleMcpRequest(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "nonexistent_tool", arguments: {} },
        },
        offlineDeps,
      ),
    ).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        isError: true,
        content: [{ type: "text", text: "Unknown tool: nonexistent_tool" }],
      },
    });
  });

  it("handles chunk splits, CRLF, blank lines, and malformed JSON over stdio streams", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on("data", (c) => chunks.push(c.toString("utf8")));

    const serverPromise = runTakoMcpServer({
      stdin,
      stdout,
      deps: { version: "0.3.58", env: { TAKO_MCP_CLOUD_BRIDGE: "0" } },
    });

    // Split a single JSON message across two chunks
    stdin.write('{"jsonrpc":"2.0","id":1,');
    stdin.write('"method":"initialize"}\r\n\n');
    // Notification (should emit nothing) + server/discover + malformed JSON + ping without trailing newline
    stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n' +
      '{"jsonrpc":"2.0","id":2,"method":"server/discover"}\n' +
      '{not-json\n' +
      '{"jsonrpc":"2.0","id":3,"method":"ping"}',
    );
    stdin.end();

    await serverPromise;

    const lines = chunks.join("").split("\n").filter(Boolean);
    expect(lines).toHaveLength(4);
    const responses = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(responses[0]).toMatchObject({ id: 1, result: { protocolVersion: "2025-11-25" } });
    expect(responses[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32601, message: "Method not found: server/discover" },
    });
    expect(responses[2]).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    expect(responses[3]).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
  });

  it("runs `tako mcp-server` end-to-end via CLI entrypoint with zero non-JSON stdout noise", async () => {
    const entry = resolve(import.meta.dir, "../src/index.ts");
    const proc = Bun.spawn([process.execPath, entry, "mcp-server"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TAKO_DEV: "1", TAKO_MCP_CLOUD_BRIDGE: "0" },
    });

    proc.stdin.write(
      [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover" }),
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
        "",
      ].join("\n"),
    );
    proc.stdin.end();

    const [stdoutText, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);

    const lines = stdoutText.trim().split("\n");
    expect(lines).toHaveLength(3);
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed[0]).toMatchObject({ id: 1, result: { serverInfo: { name: "tako" } } });
    expect(parsed[1]).toMatchObject({ id: 2, error: { code: -32601 } });
    expect((parsed[2].result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual([
      "tako_generate_image",
      "tako_generate_video",
      "tako_generate_audio",
      "tako_generate_music",
      "tako_web_search",
      "tako_consult",
      "tako_account_status",
    ]);
  });
});

describe("Feature 2c: Antigravity mcp_config.json injection & opt-out preservation", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-agy-mcp-cfg-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("builds cross-platform server configs without writing any secrets or Windows .cmd wrappers", () => {
    expect(getAgyMcpConfigPath({ configDir: "/custom/dir" })).toBe(join("/custom/dir", "mcp_config.json"));
    expect(getAgyMcpConfigPath({ home: "/Users/alice" })).toBe(join("/Users/alice", ".gemini", "config", "mcp_config.json"));

    const devCfg = buildTakoMcpServerConfig({
      version: "dev",
      argv1: "/repo/src/index.ts",
      execPath: "/usr/local/bin/bun",
    });
    expect(devCfg).toEqual({
      command: "/usr/local/bin/bun",
      args: ["/repo/src/index.ts", "mcp-server"],
      disabled: false,
    });

    const unixCfg = buildTakoMcpServerConfig({
      takoHome: "/Users/alice/.tako",
      platform: "darwin",
      version: "0.3.58",
    });
    expect(unixCfg).toEqual({
      command: "/Users/alice/.tako/bin/tako",
      args: ["mcp-server"],
      disabled: false,
    });

    const winCfg = buildTakoMcpServerConfig({
      takoHome: "C:\\Users\\Alice\\.tako",
      platform: "win32",
      version: "0.3.58",
      execPath: "C:\\Users\\Alice\\.tako\\bun\\bin\\bun.exe",
    });
    expect(winCfg.command.toLowerCase().endsWith(".exe")).toBe(true);
    expect(winCfg.command.toLowerCase().endsWith(".cmd")).toBe(false);
    expect(winCfg).toEqual({
      command: "C:\\Users\\Alice\\.tako\\bun\\bin\\bun.exe",
      args: ["C:\\Users\\Alice\\.tako\\cli\\node_modules\\tako-cli\\dist\\index.js", "mcp-server"],
      disabled: false,
    });
    expect(Object.keys(winCfg)).toEqual(["command", "args", "disabled"]);

    const winFallbackCfg = buildTakoMcpServerConfig({
      takoHome: "C:\\Users\\Alice\\.tako",
      platform: "win32",
      version: "0.3.58",
      execPath: "C:\\Users\\runneradmin\\.bun\\bin\\bun.exe",
    });
    expect(winFallbackCfg.command.toLowerCase().endsWith(".exe")).toBe(true);
    expect(winFallbackCfg.command.toLowerCase().endsWith(".cmd")).toBe(false);
    expect(winFallbackCfg).toEqual({
      command:
        process.platform === "win32"
          ? "C:\\Users\\runneradmin\\.bun\\bin\\bun.exe"
          : "C:\\Users\\Alice\\.tako\\bun\\bin\\bun.exe",
      args: ["C:\\Users\\Alice\\.tako\\cli\\node_modules\\tako-cli\\dist\\index.js", "mcp-server"],
      disabled: false,
    });
    expect(Object.keys(winFallbackCfg)).toEqual(["command", "args", "disabled"]);

    const fakeWinTakoHome = join(tmp, "win-tako");
    const fakeWinBunExe = join(fakeWinTakoHome, "bun", "bin", "bun.exe");
    mkdirSync(join(fakeWinTakoHome, "bun", "bin"), { recursive: true });
    writeFileSync(fakeWinBunExe, "");
    const winExistingCfg = buildTakoMcpServerConfig({
      takoHome: fakeWinTakoHome,
      platform: "win32",
      version: "0.3.58",
      execPath: join(tmp, "fallback-bun.exe"),
    });
    expect(winExistingCfg.command.toLowerCase().endsWith(".exe")).toBe(true);
    expect(winExistingCfg.command.toLowerCase().endsWith(".cmd")).toBe(false);
    expect(winExistingCfg).toEqual({
      command: fakeWinBunExe,
      args: [join(fakeWinTakoHome, "cli", "node_modules", "tako-cli", "dist", "index.js"), "mcp-server"],
      disabled: false,
    });
    expect(Object.keys(winExistingCfg)).toEqual(["command", "args", "disabled"]);
  });

  it("injects idempotently, preserves other keys/servers, respects disabled:true opt-out, and removes cleanly", async () => {
    const fakeHome = join(tmp, "home");
    const takoHome = join(tmp, ".tako");
    const cfgPath = getAgyMcpConfigPath({ home: fakeHome });

    // 1. Fresh inject creates parent directory and writes mcpServers.tako
    await injectAgyMcpConfig({ home: fakeHome, takoHome, platform: "darwin", version: "0.3.58" });
    expect(existsSync(cfgPath)).toBe(true);
    const created = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    expect(created).toEqual({
      mcpServers: {
        [TAKO_MCP_SERVER_NAME]: {
          command: join(takoHome, "bin", "tako"),
          args: ["mcp-server"],
          disabled: false,
        },
      },
    });
    expect(JSON.stringify(created)).not.toContain("apiKey");

    // 2. Idempotent second call does not rewrite unchanged file
    const mtimeBefore = statSync(cfgPath).mtimeMs;
    await Bun.sleep(15);
    await injectAgyMcpConfig({ home: fakeHome, takoHome, platform: "darwin", version: "0.3.58" });
    expect(statSync(cfgPath).mtimeMs).toBe(mtimeBefore);

    // 3. Preserves all other top-level keys and other mcpServers entries
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          customTopLevel: { enabled: true },
          mcpServers: {
            github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], disabled: false },
          },
        },
        null,
        2,
      ),
    );
    await injectAgyMcpConfig({ home: fakeHome, takoHome, platform: "darwin", version: "0.3.58" });
    const merged = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    expect(merged).toEqual({
      customTopLevel: { enabled: true },
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], disabled: false },
        tako: {
          command: join(takoHome, "bin", "tako"),
          args: ["mcp-server"],
          disabled: false,
        },
      },
    });

    // 4. Respects user opt-out (disabled: true) and never re-enables or overwrites
    const optedOut = {
      customTopLevel: { enabled: true },
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], disabled: false },
        tako: { command: "/old/tako", args: ["mcp-server"], disabled: true },
      },
    };
    writeFileSync(cfgPath, JSON.stringify(optedOut, null, 2));
    await injectAgyMcpConfig({ home: fakeHome, takoHome, platform: "darwin", version: "0.3.58" });
    expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual(optedOut);

    // 5. removeAgyMcpConfig deletes ONLY mcpServers.tako
    await removeAgyMcpConfig({ home: fakeHome });
    expect(JSON.parse(readFileSync(cfgPath, "utf8"))).toEqual({
      customTopLevel: { enabled: true },
      mcpServers: {
        github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], disabled: false },
      },
    });
  });

  it("checks installed CLI version >= MIN_MCP_VERSION when auto-injecting without explicit home/configDir", async () => {
    const fakeHome = join(tmp, "auto-home");
    const takoHome = join(tmp, "auto-tako");
    const pkgDir = join(takoHome, "cli", "node_modules", "tako-cli");
    mkdirSync(pkgDir, { recursive: true });
    const cfgPath = getAgyMcpConfigPath({ env: { HOME: fakeHome } });

    // Older installed version (< 0.3.58) -> skips auto-injection
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: "0.3.57" }));
    await injectAgyMcpConfig({ env: { HOME: fakeHome, TAKO_HOME: takoHome }, version: "0.3.57" });
    expect(existsSync(cfgPath)).toBe(false);

    // Supported version (>= MIN_MCP_VERSION) -> injects
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ version: MIN_MCP_VERSION }));
    await injectAgyMcpConfig({ env: { HOME: fakeHome, TAKO_HOME: takoHome }, version: MIN_MCP_VERSION });
    expect(existsSync(cfgPath)).toBe(true);
  });
});
