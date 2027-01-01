import { ClientConfig, type ClientLaunchSetupContext, LaunchOption, registerClient } from "./base";
import type { Provider, ProviderContext } from "../providers/types";
import { checkAgyManagedUpdate, installAgy } from "../installer";
import { syncAgyFeedbackPreset } from "./agy-feedback-toggle";
import {
  AGY_SKIP_PERMISSIONS_FLAG,
  agyBinaryName,
  agyStandardCandidates,
  buildAgySkipPermissionsSettings,
  findAgyBinary,
  type FindAgyBinaryOptions,
  splitAgyPathEnv,
  writeAgySessionSettingsFile,
} from "./agy-binary";
import {
  AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY,
  type AgyProviderLike,
  buildAgyModelOptions,
  computeAgyAutoCompactTokens,
  computeAgyGatewayEnvVars,
  normalizeAgyModelId,
  resolveAgyGatewayUrl,
  resolveAgyServerContextWindow,
} from "./agy-models";

export {
  AGY_SKIP_PERMISSIONS_FLAG,
  agyBinaryName,
  agyStandardCandidates,
  buildAgySkipPermissionsSettings,
  findAgyBinary,
  type FindAgyBinaryOptions,
  splitAgyPathEnv,
  writeAgySessionSettingsFile,
};

export {
  AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY,
  AGY_AUTO_COMPACT_RESERVE_TOKENS,
  AGY_BUILTIN_AUTO_COMPACT_THRESHOLD,
  AGY_EFFORT_LEVEL_ORDER,
  AGY_LAUNCH_CATALOG_TTL_MS,
  buildAgyModelOptions,
  computeAgyAutoCompactTokens,
  DEFAULT_AGY_GATEWAY_MODELS,
  expandAgyGatewayModelsWithEffort,
  GEMINI_38_FLASH_EFFORT_VARIANTS,
  isAgySupportedModelId,
  normalizeAgyGatewayUrl,
  normalizeAgyModelId,
  refreshAgyCatalogForLaunch,
  resolveAgyApiKey,
  resolveAgyAutoCompactOverride,
  resolveAgyGatewayEffortMap,
  resolveAgyGatewayModels,
  resolveAgyGatewayUrl,
  resolveAgyServerContextWindow,
  resolveAgyTierModels,
} from "./agy-models";

export const AGY_CONFLICTING_ENV_KEYS = [
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AICODE_ENDPOINT_URL",
] as const;

/**
 * 克隆子进程环境变量，删除所有冲突的 Gemini / Google / AICode 变量，
 * 并注入 AGY_LLM_GATEWAY_URL、AGY_LLM_GATEWAY_API_KEY、AGY_LLM_GATEWAY_MODELS 及 TIER_*。
 */
export function prepareAgyEnv(
  baseEnv: Record<string, string | undefined>,
  providerOrConfig?: AgyProviderLike,
  fallbackApiKey?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of AGY_CONFLICTING_ENV_KEYS) {
    delete env[key];
  }

  Object.assign(env, computeAgyGatewayEnvVars(providerOrConfig, fallbackApiKey, baseEnv));
  return env;
}

export function buildAgyArgs(opts?: {
  model?: string;
  skipPermissions?: boolean;
  extraArgs?: string[];
}): string[] {
  const args: string[] = [];
  if (opts?.skipPermissions) {
    args.push(AGY_SKIP_PERMISSIONS_FLAG);
  }
  if (opts?.model?.trim()) {
    args.push("--model", normalizeAgyModelId(opts.model));
  }
  if (opts?.extraArgs?.length) {
    args.push(...opts.extraArgs);
  }
  return args;
}

const NATIVE_AGY_BARE_MODEL_RE =
  /^(?:gemini-4-[a-z0-9]+|gemini-helium|claude-(?:opus|sonnet|haiku)-\d+(?:-\d+)*)$/i;
const NATIVE_AGY_EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh|max|minimal)$/i;

/**
 * Native Google Antigravity (`agy.real`) rejects bare family IDs such as
 * `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-argon`,
 * `gemini-helium`, or `claude-opus-5-5` unless an effort suffix is present.
 */
export function isUnsupportedNativeAgyBareModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id || NATIVE_AGY_EFFORT_SUFFIX_RE.test(id)) return false;
  return NATIVE_AGY_BARE_MODEL_RE.test(id);
}

/**
 * Strip bare proxy catalog model IDs (`--model <bare>` / `--model=<bare>`) on
 * native agy (cloud seat / local Google direct) launch paths so `agy.real` uses
 * its own native model settings without emitting "Model ... is not recognized".
 * Explicit effort-suffixed native IDs (e.g. `gemini-4-neon-high`) and custom
 * model IDs are preserved untouched; presence of `--settings` never bypasses cleanup.
 */
export function agySeatMenuArgs(args: string[], _agyHome?: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--model") {
      const value = args[i + 1];
      if (typeof value === "string" && isUnsupportedNativeAgyBareModelId(value)) {
        i += 1;
        continue;
      }
      out.push(arg);
      if (typeof value === "string") {
        out.push(value);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--model=")) {
      const value = arg.slice("--model=".length);
      if (isUnsupportedNativeAgyBareModelId(value)) {
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

export function parseAgyVersion(output: string): string | null {
  const match = output.trim().match(/\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.+]+)?)\b/);
  return match?.[1] ?? null;
}

export async function readAgyVersion(binPath?: string): Promise<string | null> {
  const resolved = binPath ?? (await findAgyBinary());
  if (!resolved) return null;
  try {
    const proc = Bun.spawn([resolved, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, TAKO_AGY_SHIM_BYPASS: "1" },
    });
    const text = `${await new Response(proc.stdout).text()} ${await new Response(proc.stderr).text()}`;
    await proc.exited;
    if (proc.exitCode !== 0) return null;
    return parseAgyVersion(text);
  } catch {
    return null;
  }
}

const AGY_BASE_FLAGS: LaunchOption[] = [
  {
    id: "skip-permissions",
    label: { en: "Skip Permissions", zh: "跳过权限确认" },
    shortLabel: "Skip Perms",
    description: {
      en: "Auto-approve all tool permission requests without prompting",
      zh: "自动批准所有工具权限请求，无需确认",
    },
    flag: AGY_SKIP_PERMISSIONS_FLAG,
    args: [AGY_SKIP_PERMISSIONS_FLAG],
    defaultOn: true,
  },
];

export function buildAgyLaunchOptions(provider?: Provider): LaunchOption[] {
  return [...AGY_BASE_FLAGS, ...buildAgyModelOptions(provider)];
}

export const agyClient: ClientConfig = {
  id: "agy",
  name: "Antigravity (agy)",
  package: "system:agy",
  command: "agy",
  runtime: "native",
  install: "system",
  oneClickInstall: true,
  continueArg: "--continue",
  brandColor: "green",
  unsetEnvVars: AGY_CONFLICTING_ENV_KEYS,
  resolveBin: () => findAgyBinary(),
  readSystemVersion: () => readAgyVersion(),
  installSystem: (version?: string, opts?: { force?: boolean }) =>
    installAgy({ version, force: opts?.force }),
  checkSystemUpdate: async (opts?: { forceRefresh?: boolean }) => {
    const localVersion = await readAgyVersion();
    return checkAgyManagedUpdate({
      localVersion,
      forceRefresh: opts?.forceRefresh,
    });
  },

  getEnvVars(provider: ProviderContext) {
    return {
      AGY_LLM_GATEWAY_URL: resolveAgyGatewayUrl(provider.baseUrl, process.env),
      ...computeAgyGatewayEnvVars(provider, undefined, process.env),
    };
  },

  getModelEnvVars(provider: ProviderContext, modelId?: string) {
    if (!modelId?.trim()) return {};
    if (process.env[AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]?.trim()) return {};
    const wireProtocol = process.env.AGY_LLM_GATEWAY_WIRE_PROTOCOL?.trim().toLowerCase() || "openai";
    if (wireProtocol === "genai") return {};
    const serverCtx = resolveAgyServerContextWindow(provider, modelId, undefined, process.env);
    if (serverCtx === undefined) return {};
    const tokens = computeAgyAutoCompactTokens(serverCtx);
    return { [AGY_AUTO_COMPACT_OVERRIDE_ENV_KEY]: tokens ? String(tokens) : "" };
  },

  async setupConfigFiles(
    _provider: ProviderContext,
    selectedOptionIds?: string[],
    context?: ClientLaunchSetupContext,
  ) {
    // Default-on progress preset. Marked-block upsert never touches the user's
    // own rules, and a failure here must not block launching the client.
    // Honors the persisted `tako agy feedback off` choice (disabled syncs by
    // stripping the block instead of writing it back).
    // HOME resolution matches the CLI startup path: env first, then os.homedir(),
    // so both call sites always write the same file.
    // TAKO_SKIP_AGY_FEEDBACK_PRESET is the test/subprocess off switch; the
    // real `tako agy` launch does not set it.
    if (!context?.skipFeedbackPreset && process.env.TAKO_SKIP_AGY_FEEDBACK_PRESET !== "1") {
      await syncAgyFeedbackPreset({
        paths: context?.feedbackPresetDir ? { geminiDir: context.feedbackPresetDir } : undefined,
        readConfig:
          context?.feedbackPresetEnabledOverride !== undefined
            ? async () => ({ agyFeedbackPresetEnabled: context.feedbackPresetEnabledOverride })
            : undefined,
      }).catch(() => {});
    }

    if (context?.forLaunch !== true) return undefined;
    const launchArgs = context.launchArgs ?? [];
    const skipActive =
      launchArgs.includes(AGY_SKIP_PERMISSIONS_FLAG) ||
      Boolean(selectedOptionIds?.includes("skip-permissions"));
    if (!skipActive) return undefined;
    if (launchArgs.some((arg) => arg === "--settings" || arg.startsWith("--settings="))) {
      return undefined;
    }
    // --settings 传文件路径而非内联 JSON：内联 JSON 的引号会被 Windows
    // PowerShell 5.1 handoff 拆碎，agy 严格校验即拒启动（0.3.57 Windows 回归）。
    const settingsPath = await writeAgySessionSettingsFile(context.workingDir || process.cwd());
    return {
      args: ["--settings", settingsPath],
      cleanupFiles: [settingsPath],
    };
  },

  launchOptions: (provider?: Provider) => buildAgyLaunchOptions(provider),
};

export const AgyClient = agyClient;

registerClient(agyClient);
