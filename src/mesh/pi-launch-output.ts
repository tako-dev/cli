import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isPiSessionPath, piSessionIdFromPath } from "../sessions/discovery";
import { extractText, isBoilerplateUserText } from "../sessions/parser-utils";
import { normalizeComparablePath } from "./path-normalize";

export interface PiSessionScanOptions {
  home?: string;
  piAgentDir?: string;
  piSessionDir?: string;
  cwd?: string;
  prompt?: string;
  excludeIds?: ReadonlySet<string>;
}

interface PiSessionHeadMeta {
  filePath: string;
  nativeId: string;
  cwd?: string;
  firstUserPrompt?: string;
  isForked: boolean;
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

function isExcludedPiId(nativeId: string, excludeIds?: ReadonlySet<string>): boolean {
  if (!excludeIds || excludeIds.size === 0) return false;
  return excludeIds.has(nativeId) || excludeIds.has(`pi:${nativeId}`);
}

function resolvePiSessionsDir(opts?: {
  home?: string;
  piAgentDir?: string;
  piSessionDir?: string;
}): string {
  const effectiveHome = opts?.home ?? homedir();
  if (opts?.piSessionDir?.trim()) {
    return expandHomePrefix(opts.piSessionDir.trim(), effectiveHome);
  }
  if (opts?.piAgentDir?.trim()) {
    return join(expandHomePrefix(opts.piAgentDir.trim(), effectiveHome), "sessions");
  }
  if (!opts?.home && process.env.PI_CODING_AGENT_SESSION_DIR?.trim()) {
    return expandHomePrefix(process.env.PI_CODING_AGENT_SESSION_DIR.trim(), effectiveHome);
  }
  if (!opts?.home && process.env.PI_CODING_AGENT_DIR?.trim()) {
    return join(expandHomePrefix(process.env.PI_CODING_AGENT_DIR.trim(), effectiveHome), "sessions");
  }
  return join(effectiveHome, ".pi", "agent", "sessions");
}

function collectPiSessionFilesSync(rootDir: string, out: string[]): void {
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
      collectPiSessionFilesSync(fullPath, out);
    } else if (entry.isFile() && isPiSessionPath(fullPath)) {
      out.push(fullPath);
    }
  }
}

function readPiSessionHeadMeta(filePath: string): PiSessionHeadMeta | null {
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    return null;
  }

  let nativeId: string | undefined;
  let cwd: string | undefined;
  let firstUserPrompt: string | undefined;
  let isForked = false;

  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(HEAD_CHUNK_BYTES);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead > 0) {
      const head = buf.subarray(0, bytesRead).toString("utf8");
      for (const line of head.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line);
          if (!record || typeof record !== "object") continue;
          if (record.type === "session") {
            if (!nativeId && typeof record.id === "string" && record.id.trim()) {
              nativeId = record.id.trim();
            }
            if (!cwd && typeof record.cwd === "string" && record.cwd.trim()) {
              cwd = record.cwd.trim();
            }
            if (typeof record.parentSession === "string" && record.parentSession.trim()) {
              isForked = true;
            }
          } else if (!firstUserPrompt && (record.type === "message" || record.type === "custom_message")) {
            const payload =
              record.message && typeof record.message === "object" ? record.message : record;
            if (payload.role === "user") {
              const texts = extractText(payload.content ?? payload.summary ?? payload.output).filter(
                (t) => !isBoilerplateUserText(t),
              );
              const joined = normalizePromptText(texts.join(" "));
              if (joined) firstUserPrompt = joined;
            }
          }
          if (nativeId && cwd && firstUserPrompt) break;
        } catch {
          // Ignore incomplete line during concurrent flush
        }
      }
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  nativeId ??= piSessionIdFromPath(filePath);
  if (!nativeId) return null;

  return {
    filePath,
    nativeId,
    cwd,
    ...(firstUserPrompt ? { firstUserPrompt } : {}),
    isForked,
    mtimeMs,
  };
}

/**
 * Snapshots existing Pi session JSONL files under `~/.pi/agent/sessions`
 * (or `$PI_CODING_AGENT_SESSION_DIR` / `$PI_CODING_AGENT_DIR/sessions`).
 */
export function snapshotPiSessionFiles(opts?: {
  home?: string;
  piAgentDir?: string;
  piSessionDir?: string;
}): Set<string> {
  const dir = resolvePiSessionsDir(opts);
  const files: string[] = [];
  collectPiSessionFilesSync(dir, files);
  return new Set(files);
}

/**
 * Diffs newly created Pi session JSONL files after `pi -p` starts/finishes and extracts
 * the native session ID matching `parsePiSessionText` (`src/sessions/adapters/pi.ts`).
 * - Excludes forked sessions (`header.parentSession`) and already-bound IDs (`excludeIds`).
 * - Matches target `cwd` strictly (via cross-platform `normalizeComparablePath`) when provided.
 * - Excludes candidates whose written first user prompt does not match `prompt` when provided.
 * - Strictly returns `undefined` whenever more than 1 candidate remains (even with `cwd`)
 *   to prevent hijacking a concurrent session in the same directory.
 */
export function diffNewPiSessionId(
  before: Set<string>,
  opts?: PiSessionScanOptions,
): string | undefined {
  const dir = resolvePiSessionsDir(opts);
  const currentFiles: string[] = [];
  collectPiSessionFilesSync(dir, currentFiles);

  const targetCwdNorm = opts?.cwd?.trim() ? normalizeComparablePath(opts.cwd.trim()) : undefined;
  const targetPromptNorm = normalizePromptText(opts?.prompt);
  const candidates: PiSessionHeadMeta[] = [];

  for (const filePath of currentFiles) {
    if (before.has(filePath)) continue;
    const meta = readPiSessionHeadMeta(filePath);
    if (!meta || meta.isForked) continue;
    if (isExcludedPiId(meta.nativeId, opts?.excludeIds)) continue;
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
