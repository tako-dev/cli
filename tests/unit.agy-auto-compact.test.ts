import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY,
  agyClient,
  computeAgyAutoCompactTokens,
  prepareAgyEnv,
  refreshAgyCatalogForLaunch,
  resolveAgyAutoCompactOverride,
  resolveAgyServerContextWindow,
} from "../src/clients/agy";
import {
  _resetTakoCatalog,
  _setTakoCachePathForTest,
  type TakoModelEntry,
} from "../src/models";
import {
  ContextSegment,
  parseAgyAutoCompactOverride,
} from "../src/statusline/segments/context";
import type { ProviderContext } from "../src/providers/types";

const BASE = "https://tako.example.test";
const KEY = "cr_agy_compact_test_key";

function bucketKey(baseUrl: string, apiKey: string): string {
  const fp = createHash("sha256").update(apiKey).digest("hex");
  return `${baseUrl.replace(/\/+$/, "")}#agy-v2#${fp}`;
}

function seedAgyCatalog(
  cachePath: string,
  baseUrl: string,
  apiKey: string,
  entries: TakoModelEntry[],
  fetchedAt = Date.now(),
): void {
  writeFileSync(
    cachePath,
    JSON.stringify({
      version: 2,
      buckets: {
        [bucketKey(baseUrl, apiKey)]: { fetchedAt, entries },
      },
    }),
  );
  _resetTakoCatalog();
}

function makeEntry(id: string, contextWindow: number, sortOrder = 0): TakoModelEntry {
  return {
    id,
    displayName: id,
    description: "",
    contextWindow,
    sortOrder,
    category: "chat",
  };
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("agy server-driven auto-compact bridge", () => {
  let tmpDir: string;
  let cacheFile: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tako-agy-compact-"));
    cacheFile = join(tmpDir, "tako-models-cache.json");
    _setTakoCachePathForTest(cacheFile);
    _resetTakoCatalog();
    for (const key of [
      AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY,
      "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
      "TAKO_AGY_GATEWAY_URL",
      "TAKO_AGY_API_KEY",
      "TAKO_SKIP_AGY_CATALOG_REFRESH",
      "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
      "TAKO_MODEL_CONTEXT_WINDOW",
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    _setTakoCachePathForTest(null);
    _resetTakoCatalog();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("computes auto-compact token thresholds with 40K/20% reserve and skips uncapped windows", () => {
    expect(computeAgyAutoCompactTokens(400_000)).toBe(360_000);
    expect(computeAgyAutoCompactTokens(450_000)).toBe(410_000);
    expect(computeAgyAutoCompactTokens(380_000)).toBe(340_000);
    expect(computeAgyAutoCompactTokens(200_000)).toBe(160_000);
    expect(computeAgyAutoCompactTokens(100_000)).toBe(80_000);
    expect(computeAgyAutoCompactTokens(550_000)).toBe(510_000);
    expect(computeAgyAutoCompactTokens(551_999)).toBe(511_999);
    // Regression: agy gateway mode skips the 512K gemini_api_key cap and defaults to ~983K;
    // 552K..999K server caps (notably Gemini 4 at 600K below the 650K gateway cap) must still override.
    expect(computeAgyAutoCompactTokens(552_000)).toBe(512_000);
    expect(computeAgyAutoCompactTokens(600_000)).toBe(560_000);
    expect(computeAgyAutoCompactTokens(650_000)).toBe(610_000);
    expect(computeAgyAutoCompactTokens(800_000)).toBe(760_000);
    expect(computeAgyAutoCompactTokens(999_999)).toBe(959_999);
    // 1M+ yields >= agy's 960K gateway native threshold -> do not override
    expect(computeAgyAutoCompactTokens(1_000_000)).toBeNull();
    expect(computeAgyAutoCompactTokens(1_048_576)).toBeNull();
    expect(computeAgyAutoCompactTokens(0)).toBeNull();
    expect(computeAgyAutoCompactTokens(-100)).toBeNull();
    expect(computeAgyAutoCompactTokens(Number.NaN)).toBeNull();
  });

  it("injects AGY_CLI_AUTO_COMPACT_OVERRIDE from server inputTokenLimit and ignores lightweight helper models", () => {
    seedAgyCatalog(cacheFile, BASE, KEY, [
      makeEntry("claude-opus-5-5", 1_000_000, 0),
      makeEntry("claude-haiku-4-5", 200_000, 1),
      makeEntry("gemini-4-neon", 400_000, 2),
      makeEntry("gemini-4-hydrogen", 400_000, 3),
      makeEntry("gemini-4-carbon", 400_000, 4),
      makeEntry("gemini-3.8-flash", 400_000, 5),
      makeEntry("gemini-3.5-flash-lite", 128_000, 6),
      makeEntry("gpt-oss-120b", 128_000, 7),
    ]);

    const provider: ProviderContext = { type: "tako", baseUrl: `${BASE}/v1`, apiKey: KEY };
    const env = prepareAgyEnv({}, provider);
    // 400K - 40K = 360K; haiku (200K), flash-lite (128K), gpt-oss (128K) must not drag it lower
    expect(env[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("360000");

    // When server raises Gemini 4 models to 600K (650K gateway ceiling), override must stay active at 560K
    seedAgyCatalog(cacheFile, BASE, KEY, [
      makeEntry("claude-opus-5-5", 1_000_000, 0),
      makeEntry("gemini-4-neon", 600_000, 1),
      makeEntry("gemini-4-hydrogen", 600_000, 2),
      makeEntry("gemini-helium", 600_000, 3),
    ]);
    const env600k = prepareAgyEnv({}, provider);
    expect(env600k[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("560000");

    // When server raises all flagship/chat models to 1M, override disappears automatically
    seedAgyCatalog(cacheFile, BASE, KEY, [
      makeEntry("claude-opus-5-5", 1_000_000, 0),
      makeEntry("gemini-4-neon", 1_000_000, 1),
      makeEntry("gemini-3.8-flash", 1_048_576, 2),
    ]);
    const uncappedEnv = prepareAgyEnv({}, provider);
    expect(uncappedEnv[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBeUndefined();
  });

  it("stays silent on cold cache, respects user override, and yields to genai wire protocol", () => {
    const provider: ProviderContext = { type: "tako", baseUrl: `${BASE}/v1`, apiKey: KEY };
    // Cold cache -> no hardcoded number injected
    expect(prepareAgyEnv({}, provider)[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBeUndefined();

    seedAgyCatalog(cacheFile, BASE, KEY, [
      makeEntry("gemini-4-neon", 400_000, 0),
    ]);

    // User manual override always wins
    const withUser = prepareAgyEnv({ [AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "300K" }, provider);
    expect(withUser[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBe("300K");

    // genai wire protocol reads /v1beta/models inputTokenLimit natively per model
    const withGenai = prepareAgyEnv({ AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai" }, provider);
    expect(withGenai[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]).toBeUndefined();
  });

  it("resolves per-model override via getModelEnvVars and clears default override for uncapped explicit models", () => {
    seedAgyCatalog(cacheFile, BASE, KEY, [
      makeEntry("claude-opus-5-5", 1_000_000, 0),
      makeEntry("gemini-4-neon", 400_000, 1),
      makeEntry("gemini-3.8-flash", 380_000, 2),
    ]);

    const provider: ProviderContext = { type: "tako", baseUrl: BASE, apiKey: KEY };
    expect(resolveAgyServerContextWindow(provider, "models/gemini-4-neon-xhigh")).toBe(400_000);
    expect(agyClient.getModelEnvVars?.(provider, "gemini-4-neon-xhigh")).toEqual({
      [AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "360000",
    });
    expect(agyClient.getModelEnvVars?.(provider, "gemini-3.8-flash-high")).toEqual({
      [AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "340000",
    });
    // Per-model 600K window must inject 560000 rather than clearing the override
    seedAgyCatalog(cacheFile, BASE, KEY, [
      makeEntry("claude-opus-5-5", 1_000_000, 0),
      makeEntry("gemini-4-neon", 600_000, 1),
    ]);
    expect(agyClient.getModelEnvVars?.(provider, "gemini-4-neon-medium")).toEqual({
      [AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "560000",
    });
    // Explicitly launching a 1M server model clears the default session override
    expect(agyClient.getModelEnvVars?.(provider, "claude-opus-5-5-high")).toEqual({
      [AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]: "",
    });
    // Respects user explicit env override
    process.env[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY] = "280K";
    expect(agyClient.getModelEnvVars?.(provider, "gemini-4-neon-xhigh")).toEqual({});
  });

  it("refreshes stale/cold catalog on launch and picks up live server ModelContextWindows changes", async () => {
    let serverLimit = 400_000;
    let hits = 0;
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/v1beta/models") {
          hits++;
          return Response.json({
            models: [
              {
                name: "models/gemini-4-neon",
                displayName: "gemini-4-neon",
                inputTokenLimit: serverLimit,
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-3.8-flash",
                displayName: "gemini-3.8-flash",
                inputTokenLimit: serverLimit,
                supportedGenerationMethods: ["generateContent"],
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const provider: ProviderContext = { type: "tako", baseUrl, apiKey: KEY };

      // Cold launch refreshes immediately from server
      await refreshAgyCatalogForLaunch(provider, undefined, {});
      expect(hits).toBe(1);
      expect(resolveAgyAutoCompactOverride(provider, undefined, {})).toBe("360000");

      // Immediate second launch within TTL skips network
      await refreshAgyCatalogForLaunch(provider, undefined, {});
      expect(hits).toBe(1);

      // Server updates ModelContextWindows -> 350K; stale cache (> maxAgeMs) refreshes on launch
      serverLimit = 350_000;
      seedAgyCatalog(
        cacheFile,
        baseUrl,
        KEY,
        [makeEntry("gemini-4-neon", 400_000, 0)],
        Date.now() - 10 * 60 * 1000,
      );
      await refreshAgyCatalogForLaunch(provider, undefined, {});
      expect(hits).toBe(2);
      expect(resolveAgyAutoCompactOverride(provider, undefined, {})).toBe("310000");
    } finally {
      server.stop(true);
    }
  });

  it("aligns statusline ContextSegment percentage with AGY_CLI_AUTO_COMPACT_OVERRIDE", async () => {
    expect(parseAgyAutoCompactOverride("360000", 1_000_000)).toBe(360_000);
    expect(parseAgyAutoCompactOverride("360K", 1_000_000)).toBe(360_000);
    expect(parseAgyAutoCompactOverride("0.36M", 1_000_000)).toBe(360_000);
    expect(parseAgyAutoCompactOverride("40%", 1_000_000)).toBe(400_000);
    expect(parseAgyAutoCompactOverride("800K", 400_000)).toBe(400_000);
    expect(parseAgyAutoCompactOverride("invalid", 1_000_000)).toBeNull();

    const seg = new ContextSegment();
    process.env[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY] = "360000";
    const rendered = await seg.render({
      model: { id: "gemini-4-neon-xhigh", display_name: "Gemini 4 Neon" },
      context_window: {
        context_window_size: 1_048_576,
        total_input_tokens: 180_000,
      },
    } as never);
    // 180K used out of 360K override -> 50% remaining
    expect(stripAnsi(rendered ?? "")).toContain("50%");

    // CLAUDE_CODE_AUTO_COMPACT_WINDOW still takes precedence for Claude Code sessions
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "400000";
    const renderedClaude = await seg.render({
      model: { id: "claude-opus-4-6", display_name: "Claude Opus" },
      context_window: {
        context_window_size: 1_000_000,
        total_input_tokens: 180_000,
      },
    } as never);
    // Claude threshold = 400000 - 20000 - 13000 = 367000 -> ceil((367000 - 180000)/367000 * 100) = 51%
    expect(stripAnsi(renderedClaude ?? "")).toContain("51%");
  });
});
