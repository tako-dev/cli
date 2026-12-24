import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readGrokSummary } from "../sessions/adapters/grok";
import {
  grokCwdFromEncodedName,
  grokSessionIdFromPath,
  isGrokSessionPath,
} from "../sessions/discovery";
import { normalizeComparablePath } from "./path-normalize";

export interface GrokSessionScanOptions {
  home?: string;
  grokHome?: string;
  cwd?: string;
  prompt?: string;
  excludeIds?: ReadonlySet<string>;
}

interface GrokSessionHeadMeta {
  filePath: string;
  nativeId: string;
  cwd?: string;
  firstUserPrompt?: string;
  mtimeMs: number;
}

const HEAD_CHUNK_BYTES = 65_536;

function expandHomePrefix(pathValue: string, home: string): string {
  if (pathValue === "~") return home;
  if (pathValue.startsWith("~/") || pathValue.startsWith("~\\")) {
    return join(home, pathValue.slice(2));
  }
  return pathValue;
}

function normalizePromptText(text?: string): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

function extractGrokChunkText(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(extractGrokChunkText);
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.text === "string" && rec.text.length > 0) return [rec.text];
    if (rec.content !== undefined) return extractGrokChunkText(rec.content);
  }
  return [];
}

function isExcludedGrokId(nativeId: string, excludeIds?: ReadonlySet<string>): boolean {
  if (!excludeIds || excludeIds.size === 0) return false;
  return excludeIds.has(nativeId) || excludeIds.has(`grok:${nativeId}`);
}

function resolveGrokSessionsDir(opts?: { home?: string; grokHome?: string }): string {
  const effectiveHome = opts?.home ?? homedir();
  if (opts?.grokHome?.trim()) {
    return join(expandHomePrefix(opts.grokHome.trim(), effectiveHome), "sessions");
  }
  if (!opts?.home && process.env.GROK_HOME?.trim()) {
    return join(expandHomePrefix(process.env.GROK_HOME.trim(), effectiveHome), "sessions");
  }
  return join(effectiveHome, ".grok", "sessions");
}

function collectGrokUpdateFilesSync(rootDir: string, out: string[]): void {
  if (!existsSync(rootDir)) return;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectGrokUpdateFilesSync(fullPath, out);
    } else if (entry.isFile() && isGrokSessionPath(fullPath)) {
      out.push(fullPath);
    }
  }
}

function readGrokUpdatesHeadInfo(filePath: string): {
  sessionId?: string;
  firstUserPrompt?: string;
} {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(HEAD_CHUNK_BYTES);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return {};
    const head = buf.subarray(0, bytesRead).toString("utf8");
    let sessionId: string | undefined;
    const userChunks: string[] = [];
    let collectingUser = false;
    let finishedFirstUser = false;

    for (const line of head.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (!record || typeof record !== "object") continue;
        const params = record.params;
        if (!sessionId && typeof params?.sessionId === "string" && params.sessionId.trim()) {
          sessionId = params.sessionId.trim();
        }
        if (!finishedFirstUser) {
          const update = params?.update;
          const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "";
          if (kind === "user_message_chunk") {
            const parts = extractGrokChunkText(update.content);
            if (parts.length > 0) {
              userChunks.push(...parts);
              collectingUser = true;
            }
          } else if (collectingUser && kind) {
            finishedFirstUser = true;
          }
        }
        if (sessionId && finishedFirstUser) break;
      } catch {
        // Ignore truncated trailing line in bounded head slice
      }
    }

    const firstUserPrompt =
      userChunks.length > 0 ? normalizePromptText(userChunks.join("")) || undefined : undefined;
    return { sessionId, firstUserPrompt };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function resolveGrokGroupCwdSync(updatesPath: string): string | undefined {
  const groupDir = dirname(dirname(updatesPath));
  try {
    const dotCwdPath = join(groupDir, ".cwd");
    if (existsSync(dotCwdPath)) {
      const fromFile = readFileSync(dotCwdPath, "utf8").trim();
      if (fromFile) return fromFile;
    }
  } catch {}
  return grokCwdFromEncodedName(basename(groupDir));
}

function readGrokSessionHeadMeta(filePath: string): GrokSessionHeadMeta | null {
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    return null;
  }

  const summary = readGrokSummary(filePath);
  const headInfo = readGrokUpdatesHeadInfo(filePath);
  const nativeId =
    (typeof summary?.info?.id === "string" && summary.info.id.trim()
      ? summary.info.id.trim()
      : undefined) ??
    headInfo.sessionId ??
    grokSessionIdFromPath(filePath);
  if (!nativeId) return null;

  const cwd =
    typeof summary?.info?.cwd === "string" && summary.info.cwd.trim()
      ? summary.info.cwd.trim()
      : resolveGrokGroupCwdSync(filePath);

  return {
    filePath,
    nativeId,
    cwd,
    ...(headInfo.firstUserPrompt ? { firstUserPrompt: headInfo.firstUserPrompt } : {}),
    mtimeMs,
  };
}

/**
 * Snapshots existing Grok Build `updates.jsonl` session files under `~/.grok/sessions`
 * (or `$GROK_HOME/sessions`).
 */
export function snapshotGrokSessionFiles(opts?: {
  home?: string;
  grokHome?: string;
}): Set<string> {
  const dir = resolveGrokSessionsDir(opts);
  const files: string[] = [];
  collectGrokUpdateFilesSync(dir, files);
  return new Set(files);
}

/**
 * Diffs newly created Grok Build session files after `grok -p` starts/finishes and extracts
 * the native session ID matching `parseGrokSessionText` (`src/sessions/adapters/grok.ts`).
 * - Excludes already-bound session IDs (`excludeIds`).
 * - Matches target `cwd` strictly (via cross-platform `normalizeComparablePath`) when provided.
 * - Excludes candidates whose written first user prompt does not match `prompt` when provided.
 * - Strictly returns `undefined` whenever more than 1 candidate remains (even with `cwd`)
 *   to prevent hijacking a concurrent session in the same directory.
 */
export function diffNewGrokSessionId(
  before: Set<string>,
  opts?: GrokSessionScanOptions,
): string | undefined {
  const dir = resolveGrokSessionsDir(opts);
  const currentFiles: string[] = [];
  collectGrokUpdateFilesSync(dir, currentFiles);

  const targetCwdNorm = opts?.cwd?.trim() ? normalizeComparablePath(opts.cwd.trim()) : undefined;
  const targetPromptNorm = normalizePromptText(opts?.prompt);
  const candidates: GrokSessionHeadMeta[] = [];

  for (const filePath of currentFiles) {
    if (before.has(filePath)) continue;
    const meta = readGrokSessionHeadMeta(filePath);
    if (!meta) continue;
    if (isExcludedGrokId(meta.nativeId, opts?.excludeIds)) continue;
    if (targetCwdNorm) {
      if (!meta.cwd) continue;
      if (normalizeComparablePath(meta.cwd) !== targetCwdNorm) continue;
    }
    if (targetPromptNorm && meta.firstUserPrompt && meta.firstUserPrompt !== targetPromptNorm) {
      continue;
    }
    candidates.push(meta);
  }

  if (candidates.length !== 1) return undefined;
  return candidates[0].nativeId;
}
