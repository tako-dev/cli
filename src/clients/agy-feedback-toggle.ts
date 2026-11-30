import { loadConfig, updateConfig } from "../config";
import {
  injectAgyFeedbackPreset,
  removeAgyFeedbackPreset,
  type AgyFeedbackPresetPathOptions,
} from "./agy-feedback-preset";

export interface AgyFeedbackPresetConfigLike {
  agyFeedbackPresetEnabled?: boolean;
}

/** Default-on: only an explicit persisted `false` disables the preset. */
export function isAgyFeedbackPresetEnabled(config: AgyFeedbackPresetConfigLike): boolean {
  return config.agyFeedbackPresetEnabled !== false;
}

/**
 * Reconcile `~/.gemini/GEMINI.md` with the persisted user preference.
 * Enabled (or never configured) upserts the managed block; explicitly disabled
 * strips it. Both directions are idempotent, so startup can call this on every
 * launch without ping-ponging against Tako Switch (same canonical body).
 */
export async function syncAgyFeedbackPreset(opts?: {
  paths?: AgyFeedbackPresetPathOptions;
  readConfig?: () => Promise<AgyFeedbackPresetConfigLike>;
}): Promise<boolean> {
  const config = await (opts?.readConfig ?? loadConfig)();
  const enabled = isAgyFeedbackPresetEnabled(config);
  if (enabled) {
    await injectAgyFeedbackPreset(opts?.paths);
  } else {
    await removeAgyFeedbackPreset(opts?.paths);
  }
  return enabled;
}

/** Persist the user's explicit choice and apply it immediately. */
export async function setAgyFeedbackPresetEnabled(enabled: boolean): Promise<void> {
  await updateConfig({ agyFeedbackPresetEnabled: enabled });
  if (enabled) {
    await injectAgyFeedbackPreset();
  } else {
    await removeAgyFeedbackPreset();
  }
}

/**
 * `tako agy feedback [on|off|status]` — persistent user switch for the
 * Antigravity progress preset. Returns the process exit code.
 */
export async function runAgyFeedbackCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? "status").toLowerCase();
  if (sub === "on" || sub === "enable" || sub === "enabled") {
    await setAgyFeedbackPresetEnabled(true);
    console.log("✓ Antigravity 进度反馈预设已开启，已写入 ~/.gemini/GEMINI.md");
    return 0;
  }
  if (sub === "off" || sub === "disable" || sub === "disabled") {
    await setAgyFeedbackPresetEnabled(false);
    console.log("✓ Antigravity 进度反馈预设已关闭，已从 ~/.gemini/GEMINI.md 摘除标记块（你的其他规则原样保留）");
    return 0;
  }
  if (sub === "status") {
    const config = await loadConfig();
    const enabled = isAgyFeedbackPresetEnabled(config);
    console.log(
      enabled
        ? "Antigravity 进度反馈预设：开启（默认）。关闭：tako agy feedback off"
        : "Antigravity 进度反馈预设：已关闭。重新开启：tako agy feedback on",
    );
    return 0;
  }
  console.error(`未知子命令: ${args[0]}\n用法: tako agy feedback [on|off|status]`);
  return 1;
}
