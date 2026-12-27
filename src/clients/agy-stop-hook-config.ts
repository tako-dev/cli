import { copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { TAKO_DIR } from "../config";
import { toCommandPath } from "../statusline/inject";
import {
  getAgyFeedbackBackupDir,
  getAgyGeminiDir,
  type AgyFeedbackPresetPathOptions,
} from "./agy-feedback-preset";

/**
 * Shared with Tako Switch (`AGY_STOP_GUARD_HOOK_KEY` in antigravity.rs).
 * Both clients manage only this single top-level key inside
 * `~/.gemini/config/hooks.json`, preserving every other hook entry intact.
 */
export const AGY_STOP_GUARD_HOOK_KEY = "tako-one-go-guard";

export interface AgyStopGuardConfigOptions extends AgyFeedbackPresetPathOptions {
  /** Override executable path for tests. */
  exePath?: string;
}

function shellSingleQuote(val: string): string {
  return `'${val.replace(/'/g, "'\"'\"'")}'`;
}

export function getAgyHooksPath(opts?: AgyFeedbackPresetPathOptions): string {
  return join(getAgyGeminiDir(opts), "config", "hooks.json");
}

export function buildAgyStopHookCommand(opts?: AgyStopGuardConfigOptions): string {
  const platform = opts?.platform ?? process.platform;
  const isDev = process.env.VERSION === "dev" && !opts?.exePath;
  const binPath =
    opts?.exePath ??
    (isDev
      ? process.argv[1] || join(TAKO_DIR, "bin", platform === "win32" ? "tako.cmd" : "tako")
      : join(TAKO_DIR, "bin", platform === "win32" ? "tako.cmd" : "tako"));

  if (platform === "win32") {
    const escaped = toCommandPath(binPath, "win32");
    return isDev ? `bun ${escaped} agy stop-hook` : `${escaped} agy stop-hook`;
  }
  const quoted = shellSingleQuote(binPath);
  return isDev ? `bun ${quoted} agy stop-hook` : `${quoted} agy stop-hook`;
}

export function buildClaudeStopHookCommand(opts?: AgyStopGuardConfigOptions): string {
  const platform = opts?.platform ?? process.platform;
  const isDev = process.env.VERSION === "dev" && !opts?.exePath;
  const binPath =
    opts?.exePath ??
    (isDev
      ? process.argv[1] || join(TAKO_DIR, "bin", platform === "win32" ? "tako.cmd" : "tako")
      : join(TAKO_DIR, "bin", platform === "win32" ? "tako.cmd" : "tako"));

  if (platform === "win32") {
    const escaped = toCommandPath(binPath, "win32");
    return isDev ? `bun ${escaped} claude stop-hook` : `${escaped} claude stop-hook`;
  }
  const quoted = shellSingleQuote(binPath);
  return isDev ? `bun ${quoted} claude stop-hook` : `${quoted} claude stop-hook`;
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeTextAtomic(path: string, content: string): Promise<void> {
  let target = path;
  try {
    target = await realpath(path);
  } catch {
    // Missing path: write directly.
  }
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.hooks.json.tmp.${process.pid}.${randomBytes(4).toString("hex")}`);
  await writeFile(tmp, content, "utf8");
  try {
    await rename(tmp, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
      await rm(target, { force: true });
      await rename(tmp, target);
    } else {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}

async function backupHooksOnce(path: string, backupDir: string): Promise<string> {
  const backupFile = join(backupDir, "hooks.json");
  const absentMarker = join(backupDir, "hooks.json.absent");
  if ((await readTextIfExists(backupFile)) !== null || (await readTextIfExists(absentMarker)) !== null) {
    return absentMarker;
  }
  const source = await readTextIfExists(path);
  await mkdir(backupDir, { recursive: true });
  if (source !== null) {
    await copyFile(path, backupFile);
  } else {
    await writeTextAtomic(absentMarker, "absent");
  }
  return absentMarker;
}

async function readHooksRoot(path: string): Promise<Record<string, unknown>> {
  const raw = await readTextIfExists(path);
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Corrupt JSON: do not clobber; throw so caller can fail gracefully.
    throw new Error(`Invalid JSON in ${path}`);
  }
  return {};
}

export async function isAgyStopGuardConfigured(opts?: AgyFeedbackPresetPathOptions): Promise<boolean> {
  try {
    const root = await readHooksRoot(getAgyHooksPath(opts));
    return Object.prototype.hasOwnProperty.call(root, AGY_STOP_GUARD_HOOK_KEY);
  } catch {
    return false;
  }
}

export async function injectAgyStopGuardHook(opts?: AgyStopGuardConfigOptions): Promise<void> {
  const path = getAgyHooksPath(opts);
  const backupDir = getAgyFeedbackBackupDir(opts);
  await backupHooksOnce(path, backupDir);

  const root = await readHooksRoot(path);
  const entry = {
    Stop: [
      {
        type: "command",
        command: buildAgyStopHookCommand(opts),
        timeout: 12,
      },
    ],
  };
  if (JSON.stringify(root[AGY_STOP_GUARD_HOOK_KEY]) === JSON.stringify(entry)) {
    return;
  }
  root[AGY_STOP_GUARD_HOOK_KEY] = entry;
  await writeTextAtomic(path, `${JSON.stringify(root, null, 2)}\n`);
}

export async function removeAgyStopGuardHook(opts?: AgyFeedbackPresetPathOptions): Promise<void> {
  const path = getAgyHooksPath(opts);
  const raw = await readTextIfExists(path);
  if (raw === null) return;

  const backupDir = getAgyFeedbackBackupDir(opts);
  const absentMarker = await backupHooksOnce(path, backupDir);
  const root = await readHooksRoot(path);
  if (!Object.prototype.hasOwnProperty.call(root, AGY_STOP_GUARD_HOOK_KEY)) {
    return;
  }
  delete root[AGY_STOP_GUARD_HOOK_KEY];

  if (Object.keys(root).length === 0 && (await readTextIfExists(absentMarker)) !== null) {
    await rm(path, { force: true });
    return;
  }
  await writeTextAtomic(path, `${JSON.stringify(root, null, 2)}\n`);
}
