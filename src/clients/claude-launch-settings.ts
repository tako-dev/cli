import { homedir } from "os";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "path";
import { TAKO_DIR } from "../config";
import { t } from "../i18n";
import { log } from "../logger";

export const CLAUDE_SETTINGS_PATH = join(homedir(), ".claude", "settings.json");
export const TAKO_CLAUDE_SETTINGS_DIR = join(TAKO_DIR, "claude-code", "launch-settings");

export const CLAUDE_PROVIDER_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
] as const;

export const CLAUDE_MODEL_ENV_KEY = "ANTHROPIC_MODEL";
export const CLAUDE_SUBAGENT_MODEL_ENV_KEY = "CLAUDE_CODE_SUBAGENT_MODEL";
export const CLAUDE_DEFAULT_OPUS_MODEL_ENV_KEY = "ANTHROPIC_DEFAULT_OPUS_MODEL";
export const CLAUDE_DEFAULT_SONNET_MODEL_ENV_KEY = "ANTHROPIC_DEFAULT_SONNET_MODEL";
export const CLAUDE_DEFAULT_HAIKU_MODEL_ENV_KEY = "ANTHROPIC_DEFAULT_HAIKU_MODEL";
export const CLAUDE_DEFAULT_FABLE_MODEL_ENV_KEY = "ANTHROPIC_DEFAULT_FABLE_MODEL";
export const CLAUDE_CONTEXT_WINDOW_ENV_KEY = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
export const CLAUDE_MAX_CONTEXT_ENV_KEY = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";
export const TAKO_CONTEXT_WINDOW_ENV_KEY = "TAKO_MODEL_CONTEXT_WINDOW";

const CLAUDE_OPTION_ENV_KEYS = [
  CLAUDE_MODEL_ENV_KEY,
  CLAUDE_SUBAGENT_MODEL_ENV_KEY,
  CLAUDE_DEFAULT_OPUS_MODEL_ENV_KEY,
  CLAUDE_DEFAULT_SONNET_MODEL_ENV_KEY,
  CLAUDE_DEFAULT_HAIKU_MODEL_ENV_KEY,
  CLAUDE_DEFAULT_FABLE_MODEL_ENV_KEY,
  CLAUDE_CONTEXT_WINDOW_ENV_KEY,
  CLAUDE_MAX_CONTEXT_ENV_KEY,
  TAKO_CONTEXT_WINDOW_ENV_KEY,
] as const;

export interface ClaudeModelPicker {
  /** `/model` 选择器里的行，按服务端目录顺序排列。 */
  options: Array<{ model: string; label: string; description?: string; behavesAs?: string }>;
  /** 是否替换内置模型行；缺省为追加，保留内置行。 */
  replaceBuiltInOptions?: boolean;
}

export interface ClaudeSettingsLaunchSetup {
  args: string[];
  conflictingFields: string[];
  settingsPath: string;
  cleanupFiles: string[];
}

export function buildTakoClaudeSettingsOverlay(
  launchEnvVars: Record<string, string>,
  modelPicker?: ClaudeModelPicker,
  stopGuardCommand?: string,
): Record<string, unknown> {
  const env: Record<string, string> = {};
  for (const key of CLAUDE_PROVIDER_ENV_KEYS) {
    // Empty strings neutralize credentials/routing left by another provider.
    env[key] = launchEnvVars[key] ?? "";
  }
  for (const key of CLAUDE_OPTION_ENV_KEYS) {
    if (launchEnvVars[key] !== undefined) {
      env[key] = launchEnvVars[key];
    }
  }
  const overlay: Record<string, unknown> = { env };
  if (modelPicker && modelPicker.options.length > 0) {
    overlay.modelPicker = modelPicker;
  }
  if (stopGuardCommand && stopGuardCommand.trim()) {
    overlay.hooks = {
      Stop: [
        {
          hooks: [
            {
              type: "command",
              command: stopGuardCommand.trim(),
              timeout: 12,
            },
          ],
        },
      ],
    };
  }
  return overlay;
}

export function findClaudeSettingsConflicts(
  settings: Record<string, any>,
  overlay: Record<string, unknown>,
): string[] {
  const env = settings.env;
  if (!env || typeof env !== "object" || Array.isArray(env)) return [];

  const overlayEnv = overlay.env;
  if (!overlayEnv || typeof overlayEnv !== "object" || Array.isArray(overlayEnv)) return [];

  return Object.entries(overlayEnv)
    .filter(([key, value]) => Object.hasOwn(env, key) && String(env[key]) !== value)
    .map(([key]) => key);
}

/** Conservatively honor project/local menus in the target directory and its ancestors. */
export function claudeProjectSettingsPaths(workingDir: string): string[] {
  const paths: string[] = [];
  let directory = resolve(workingDir);
  while (true) {
    paths.push(
      join(directory, ".claude", "settings.json"),
      join(directory, ".claude", "settings.local.json"),
    );
    const parent = dirname(directory);
    if (parent === directory) return paths;
    directory = parent;
  }
}

export async function prepareTakoClaudeSettingsForLaunch(opts: {
  launchEnvVars: Record<string, string>;
  modelPicker?: ClaudeModelPicker;
  stopGuardCommand?: string;
  sourcePath?: string;
  targetPath?: string;
  /** Project/local settings are client-owned; unreadable layers disable only menu injection. */
  additionalSettingsPaths?: string[];
  logConflicts?: boolean;
}): Promise<ClaudeSettingsLaunchSetup> {
  const fs = await import("fs/promises");
  const sourcePath = opts.sourcePath ?? CLAUDE_SETTINGS_PATH;
  const targetPath =
    opts.targetPath ??
    join(TAKO_CLAUDE_SETTINGS_DIR, `${process.pid}-${Date.now()}-${randomUUID()}.json`);
  const overlay = buildTakoClaudeSettingsOverlay(
    opts.launchEnvVars,
    opts.modelPicker,
    opts.stopGuardCommand,
  );
  let conflictingFields: string[] = [];

  for (const path of [sourcePath, ...(opts.additionalSettingsPaths ?? [])]) {
    try {
      if ((await fs.stat(path)).size > 1024 * 1024) {
        delete overlay.modelPicker;
        continue;
      }
      const settings: unknown = JSON.parse(await fs.readFile(path, "utf-8"));
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
        delete overlay.modelPicker;
        continue;
      }
      conflictingFields.push(...findClaudeSettingsConflicts(settings, overlay));
      // Even an empty/null user lineup is intentional. Never override it.
      if (Object.hasOwn(settings, "modelPicker")) delete overlay.modelPicker;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") delete overlay.modelPicker;
    }
  }
  conflictingFields = [...new Set(conflictingFields)];

  if (opts.logConflicts !== false && conflictingFields.length > 0) {
    log.warn(t("claudeCode.settingsDetected", { fields: conflictingFields.join(", ") }));
    log.info(t("claudeCode.usingIsolatedSettings", { path: targetPath }));
  }

  await fs.mkdir(dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, JSON.stringify(overlay, null, 2) + "\n", {
    encoding: "utf-8",
    flag: "wx",
    mode: 0o600,
  });

  return {
    args: ["--settings", targetPath],
    conflictingFields,
    settingsPath: targetPath,
    cleanupFiles: [targetPath],
  };
}
