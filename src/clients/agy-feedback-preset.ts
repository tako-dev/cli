import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, win32 as win32Path } from "node:path";

/**
 * Shared with Tako Switch. Both sides upsert or strip only this block so a
 * user's own rules are never overwritten, and a second writer does not
 * duplicate the preset.
 */
export const AGY_FEEDBACK_PRESET_START = "<!-- tako:agy-feedback-preset:start -->";
export const AGY_FEEDBACK_PRESET_END = "<!-- tako:agy-feedback-preset:end -->";

/**
 * Default-on progress preset for Antigravity.
 * Wording stays generic on purpose: competitor product names can trip a fake
 * upstream 429, so they must never appear here.
 */
export const AGY_FEEDBACK_PRESET_BODY = [
  "- 默认使用简体中文回复。",
  "- 动手前先用一句话说明接下来要做什么，再开始执行。",
  "- 不要每一步都汇报；也不要一直沉默。只在出现新发现、需要换方向、卡住或报错，或连续执行 4 到 5 步时，用一句话同步当前进展。",
].join("\n");

export interface AgyFeedbackPresetPathOptions {
  home?: string;
  geminiDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

function joinPlatformPath(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  if (/^[A-Za-z]:[\\/]/.test(base) || base.startsWith("\\\\")) {
    return win32Path.join(base, ...parts);
  }
  if (base.startsWith("/")) {
    return posixPath.join(base, ...parts);
  }
  return (platform === "win32" ? win32Path : posixPath).join(base, ...parts);
}

function resolveHomeDir(opts?: AgyFeedbackPresetPathOptions): string {
  const env = opts?.env ?? process.env;
  return opts?.home?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

/** Antigravity global rules directory (`~/.gemini`). */
export function getAgyGeminiDir(opts?: AgyFeedbackPresetPathOptions): string {
  const explicit = opts?.geminiDir?.trim();
  if (explicit) return explicit;
  const platform = opts?.platform ?? process.platform;
  return joinPlatformPath(platform, resolveHomeDir(opts), ".gemini");
}

/**
 * Global rule files the installed client actually loads.
 * `GEMINI.md` is the CLI global rules file; `AGENTS.md` is the desktop rules
 * file. A symlink pair is deduped by the client, so writing the same block to
 * both stays aligned with Tako Switch without doubling the prompt.
 */
export function getAgyFeedbackPresetPaths(opts?: AgyFeedbackPresetPathOptions): string[] {
  const dir = getAgyGeminiDir(opts);
  return [join(dir, "GEMINI.md"), join(dir, "AGENTS.md")];
}

export function buildAgyFeedbackPresetBlock(body: string = AGY_FEEDBACK_PRESET_BODY): string {
  return `${AGY_FEEDBACK_PRESET_START}\n${body.trim()}\n${AGY_FEEDBACK_PRESET_END}`;
}

/** Replace every complete marked block, leaving the surrounding user text intact. */
export function stripAgyFeedbackPresetBlocks(raw: string): { text: string; removed: boolean } {
  let current = raw;
  let removed = false;

  while (true) {
    const startIdx = current.indexOf(AGY_FEEDBACK_PRESET_START);
    if (startIdx < 0) break;
    const searchFrom = startIdx + AGY_FEEDBACK_PRESET_START.length;
    const endRel = current.indexOf(AGY_FEEDBACK_PRESET_END, searchFrom);
    if (endRel < 0) break;

    removed = true;
    const endIdx = endRel + AGY_FEEDBACK_PRESET_END.length;
    const before = current.slice(0, startIdx).replace(/[\r\n]+$/, "");
    const after = current.slice(endIdx).replace(/^[\r\n]+/, "");

    if (!before && !after) {
      current = "";
    } else if (!before) {
      current = after;
    } else if (!after) {
      current = `${before}\n`;
    } else {
      current = `${before}\n\n${after}`;
    }
  }

  return { text: current, removed };
}

/**
 * Insert or replace the marked block in place.
 * An incomplete start marker is left untouched and the block is appended, so a
 * half-written user note that happens to contain the start token is not eaten.
 */
export function upsertAgyFeedbackPresetBlock(
  raw: string,
  body: string = AGY_FEEDBACK_PRESET_BODY,
): string {
  const block = buildAgyFeedbackPresetBlock(body);
  const startIdx = raw.indexOf(AGY_FEEDBACK_PRESET_START);
  if (startIdx >= 0) {
    const searchFrom = startIdx + AGY_FEEDBACK_PRESET_START.length;
    const endRel = raw.indexOf(AGY_FEEDBACK_PRESET_END, searchFrom);
    if (endRel >= 0) {
      const endIdx = endRel + AGY_FEEDBACK_PRESET_END.length;
      const next = `${raw.slice(0, startIdx)}${block}${raw.slice(endIdx)}`;
      return next.endsWith("\n") ? next : `${next}\n`;
    }
  }

  const trimmed = raw.replace(/[\s﻿ ]+$/u, "");
  if (!trimmed) return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Default-on write. Creates the files when missing, otherwise updates only the
 * marked block. Unchanged files are not rewritten.
 */
export async function injectAgyFeedbackPreset(
  opts?: AgyFeedbackPresetPathOptions,
): Promise<void> {
  const blockBody = AGY_FEEDBACK_PRESET_BODY;
  for (const path of getAgyFeedbackPresetPaths(opts)) {
    const existing = await readTextIfExists(path);
    const next = upsertAgyFeedbackPresetBlock(existing ?? "", blockBody);
    if (existing === next) continue;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, next, "utf8");
  }
}

/**
 * Disable / restore: strip only the marked block.
 * A file that becomes empty (we created it) is removed; user text stays.
 */
export async function removeAgyFeedbackPreset(
  opts?: AgyFeedbackPresetPathOptions,
): Promise<void> {
  for (const path of getAgyFeedbackPresetPaths(opts)) {
    const existing = await readTextIfExists(path);
    if (existing === null) continue;
    const { text, removed } = stripAgyFeedbackPresetBlocks(existing);
    if (!removed) continue;
    if (text.trim().length === 0) {
      await rm(path, { force: true });
      continue;
    }
    if (text !== existing) {
      await writeFile(path, text, "utf8");
    }
  }
}
