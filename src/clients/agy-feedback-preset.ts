import { copyFile, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, win32 as win32Path } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Shared with Tako Switch. Both sides upsert or strip only this block so a
 * user's own rules are never overwritten, and a second writer does not
 * duplicate the preset.
 */
export const AGY_FEEDBACK_PRESET_START = "<!-- tako:agy-feedback-preset:start -->";
export const AGY_FEEDBACK_PRESET_END = "<!-- tako:agy-feedback-preset:end -->";

/**
 * Default-on progress preset for Antigravity.
 * Byte-identical to tako-dev/tako-switch's `AGY_FEEDBACK_PRESET_BODY`; both
 * products rewrite the same marker block in the same file, so any drift makes
 * them overwrite each other on alternating runs.
 * Wording stays generic on purpose: competitor product names can trip a fake
 * upstream 429, so they must never appear here.
 */
export const AGY_FEEDBACK_PRESET_BODY = [
  "- 默认使用简体中文回复。",
  "- 动手前先用一两句话说明接下来要做什么。",
  "- 不要逐步汇报。仅在有新发现、需要换方向、卡住或报错，或连续执行了 4 到 5 步时，用一两句话同步当前进展。",
  "- 在授权范围内尽量一口气把任务全部做完并完成验证；除非遇到高危不可逆操作、缺少必要凭据或需求存在根本歧义，不要在读完文件、列完计划或改到一半时停下来让用户回复「继续」。",
].join("\n");

export interface AgyFeedbackPresetPathOptions {
  home?: string;
  geminiDir?: string;
  backupDir?: string;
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
 * Global rule file the installed client actually loads for every workspace.
 * `AGENTS.md` is managed as a whole document by Tako Switch's prompts hub and
 * must never receive this block; only `GEMINI.md` is written here.
 */
export function getAgyFeedbackPresetPaths(opts?: AgyFeedbackPresetPathOptions): string[] {
  return [join(getAgyGeminiDir(opts), "GEMINI.md")];
}

/**
 * First-touch backup of `GEMINI.md` under `<backupDir>/antigravity` state,
 * mirroring Tako Switch's backup contract: `GEMINI.md.absent` records that the
 * file did not exist when this tool first touched it, so a later removal may
 * delete a file that becomes empty instead of leaving an empty file the user
 * never had.
 * Resolution follows the gemini dir so a sandboxed rules dir stays fully
 * self-contained: `<geminiDir>/../.tako/backups/antigravity`, which for the
 * real `~/.gemini` is exactly `~/.tako/backups/antigravity`.
 */
export function getAgyFeedbackBackupDir(opts?: AgyFeedbackPresetPathOptions): string {
  const explicit = opts?.backupDir?.trim();
  if (explicit) return explicit;
  return join(getAgyGeminiDir(opts), "..", ".tako", "backups", "antigravity");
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
 * Insert or replace the marked block in place, mirroring Tako Switch's
 * insertion rules so both products produce identical files.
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
      // Mirrors Tako Switch exactly: rewrite always terminates the block with
      // a newline, even when user content follows it.
      return next.endsWith(AGY_FEEDBACK_PRESET_END) ? `${next}\n` : next;
    }
  }

  if (!raw) return `${block}\n`;
  if (raw.endsWith("\n\n")) return `${raw}${block}\n`;
  if (raw.endsWith("\n")) return `${raw}\n${block}\n`;
  return `${raw}\n\n${block}\n`;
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
 * Atomic write (tmp file + rename). A symlinked target is written through its
 * real path so the link itself survives, matching the direct-write behavior
 * users expect for a dotfile they have linked elsewhere.
 */
async function writeTextAtomic(path: string, content: string): Promise<void> {
  let target = path;
  try {
    target = await realpath(path);
  } catch {
    // Does not exist (or unreadable link): write the path itself.
  }
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${target.split(/[\\/]/).pop()}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`);
  await writeFile(tmp, content, "utf8");
  try {
    await rename(tmp, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "EPERM" || code === "EACCES") {
      // Windows cannot rename over an existing file.
      await rm(target, { force: true });
      await rename(tmp, target);
    } else {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }
}

async function backupOnce(path: string, backupDir: string): Promise<{ backupFile: string; absentMarker: string }> {
  const backupFile = join(backupDir, "GEMINI.md");
  const absentMarker = join(backupDir, "GEMINI.md.absent");
  const existingBackup = await readTextIfExists(backupFile);
  const existingAbsent = await readTextIfExists(absentMarker);
  if (existingBackup !== null || existingAbsent !== null) {
    return { backupFile, absentMarker };
  }
  const source = await readTextIfExists(path);
  await mkdir(backupDir, { recursive: true });
  if (source !== null) {
    await copyFile(path, backupFile);
  } else {
    await writeFile(absentMarker, "absent", "utf8");
  }
  return { backupFile, absentMarker };
}

/**
 * Default-on write. Creates `GEMINI.md` when missing, otherwise updates only
 * the marked block. Unchanged files are not rewritten. The original content is
 * backed up once before the first modification.
 */
export async function injectAgyFeedbackPreset(
  opts?: AgyFeedbackPresetPathOptions,
): Promise<void> {
  for (const path of getAgyFeedbackPresetPaths(opts)) {
    const existing = await readTextIfExists(path);
    const next = upsertAgyFeedbackPresetBlock(existing ?? "", AGY_FEEDBACK_PRESET_BODY);
    if (existing === next) continue;
    const backupDir = getAgyFeedbackBackupDir(opts);
    await backupOnce(path, backupDir);
    await writeTextAtomic(path, next);
  }
}

/**
 * Disable / restore: strip only the marked block.
 * A file that becomes empty is removed only when the first-touch backup
 * proves this tool created it (`.absent` marker); if the user had an empty or
 * whitespace-only file before, the backup content is restored instead, so the
 * file is never silently left empty without provenance.
 */
export async function removeAgyFeedbackPreset(
  opts?: AgyFeedbackPresetPathOptions,
): Promise<void> {
  for (const path of getAgyFeedbackPresetPaths(opts)) {
    const existing = await readTextIfExists(path);
    if (existing === null) continue;
    const { text, removed } = stripAgyFeedbackPresetBlocks(existing);
    if (!removed) continue;
    const backupDir = getAgyFeedbackBackupDir(opts);
    const backupFile = join(backupDir, "GEMINI.md");
    const absentMarker = join(backupDir, "GEMINI.md.absent");
    if (text.trim().length === 0) {
      const backup = await readTextIfExists(backupFile);
      const absent = (await readTextIfExists(absentMarker)) !== null;
      if (backup !== null) {
        await writeTextAtomic(path, backup);
      } else if (absent) {
        await rm(path, { force: true });
      } else {
        // No provenance either way: keep the stripped empty file rather than
        // deleting something the user may have created by hand.
        await writeTextAtomic(path, text);
      }
      continue;
    }
    if (text !== existing) {
      await writeTextAtomic(path, text);
    }
  }
}
