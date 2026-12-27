import { loadConfig, updateConfig } from "../config";
import {
  injectAgyFeedbackPreset,
  removeAgyFeedbackPreset,
  type AgyFeedbackPresetPathOptions,
} from "./agy-feedback-preset";
import {
  injectAgyStopGuardHook,
  isAgyStopGuardConfigured,
  removeAgyStopGuardHook,
} from "./agy-stop-hook-config";

export interface AgyFeedbackPresetConfigLike {
  agyFeedbackPresetEnabled?: boolean;
}

/** Default-on: only an explicit persisted `false` disables the preset. */
export function isAgyFeedbackPresetEnabled(config: AgyFeedbackPresetConfigLike): boolean {
  return config.agyFeedbackPresetEnabled !== false;
}

/**
 * Reconcile `~/.gemini/GEMINI.md` and `~/.gemini/config/hooks.json`
 * (`tako-one-go-guard` Stop hook) with the persisted user preference.
 * Enabled (or never configured) upserts both managed entries; explicitly
 * disabled strips both while leaving all user rules and hooks untouched.
 */
export async function syncAgyFeedbackPreset(opts?: {
  paths?: AgyFeedbackPresetPathOptions;
  readConfig?: () => Promise<AgyFeedbackPresetConfigLike>;
}): Promise<boolean> {
  const config = await (opts?.readConfig ?? loadConfig)();
  const enabled = isAgyFeedbackPresetEnabled(config);
  if (enabled) {
    await injectAgyFeedbackPreset(opts?.paths);
    await injectAgyStopGuardHook(opts?.paths);
  } else {
    await removeAgyFeedbackPreset(opts?.paths);
    await removeAgyStopGuardHook(opts?.paths);
  }
  return enabled;
}

/** Persist the user's explicit choice and apply it immediately. */
export async function setAgyFeedbackPresetEnabled(enabled: boolean): Promise<void> {
  await updateConfig({ agyFeedbackPresetEnabled: enabled });
  if (enabled) {
    await injectAgyFeedbackPreset();
    await injectAgyStopGuardHook();
  } else {
    await removeAgyFeedbackPreset();
    await removeAgyStopGuardHook();
  }
}

/**
 * `tako agy feedback [on|off|status]` — persistent user switch for the
 * Antigravity one-go execution preset & Stop hook guard.
 */
export async function runAgyFeedbackCommand(args: string[]): Promise<number> {
  const sub = (args[0] ?? "status").toLowerCase();
  if (sub === "on" || sub === "enable" || sub === "enabled") {
    await setAgyFeedbackPresetEnabled(true);
    console.log("✓ Antigravity 一口气执行预设与防偷懒 Stop Hook 已开启（~/.gemini/GEMINI.md + ~/.gemini/config/hooks.json）");
    return 0;
  }
  if (sub === "off" || sub === "disable" || sub === "disabled") {
    await setAgyFeedbackPresetEnabled(false);
    console.log("✓ Antigravity 预设与 Stop Hook 已关闭，已摘除 Tako 托管块（你的其他规则与自定义 Hook 原样保留）");
    return 0;
  }
  if (sub === "status") {
    const config = await loadConfig();
    const enabled = isAgyFeedbackPresetEnabled(config);
    const guardConfigured = await isAgyStopGuardConfigured();
    console.log(
      enabled
        ? `Antigravity 进度反馈与防偷懒守护：开启（默认，Stop Hook=${guardConfigured ? "已写入" : "待同步"}）。关闭：tako agy feedback off`
        : "Antigravity 进度反馈与防偷懒守护：已关闭。重新开启：tako agy feedback on",
    );
    return 0;
  }
  console.error(`未知子命令: ${args[0]}\n用法: tako agy feedback [on|off|status]`);
  return 1;
}
