import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeComparablePath } from "./path-normalize";

export interface CodexSessionScanOptions {
  home?: string;
  codexHome?: string;
  cwd?: string;
}

interface CodexRolloutMeta {
  filePath: string;
  nativeId: string;
  cwd?: string;
  isSubthread: boolean;
  isExecSource: boolean;
  mtimeMs: number;
}

const INITIAL_HEAD_CHUNK_BYTES = 262_144;
const MAX_FIRST_LINE_BYTES = 2 * 1024 * 1024;
const FOLLOWUP_CHUNK_BYTES = 65_536;

function resolveCodexSessionsDir(opts?: { home?: string; codexHome?: string }): string {
  if (opts?.codexHome?.trim()) {
    return join(opts.codexHome.trim(), "sessions");
  }
  if (!opts?.home && process.env.CODEX_HOME?.trim()) {
    return join(process.env.CODEX_HOME.trim(), "sessions");
  }
  return join(opts?.home ?? homedir(), ".codex", "sessions");
}

function collectJsonlFilesSync(rootDir: string, out: string[]): void {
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
      collectJsonlFilesSync(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(fullPath);
    }
  }
}

function readHeadUntilFirstNewline(filePath: string): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const chunks: Buffer[] = [];
    let totalRead = 0;
    let position = 0;
    let foundNewline = false;

    while (totalRead < MAX_FIRST_LINE_BYTES) {
      const remaining = MAX_FIRST_LINE_BYTES - totalRead;
      const chunkLen = Math.min(INITIAL_HEAD_CHUNK_BYTES, remaining);
      const buf = Buffer.allocUnsafe(chunkLen);
      const bytesRead = readSync(fd, buf, 0, chunkLen, position);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      chunks.push(slice);
      totalRead += bytesRead;
      position += bytesRead;
      if (slice.indexOf(0x0a) !== -1) {
        foundNewline = true;
        break;
      }
    }

    if (totalRead === 0) return null;

    // If the first line was large and ended near the end of the chunk, grab one extra small slice
    // so a following turn_context record (holding cwd when session_meta omits it) is also visible.
    if (foundNewline && totalRead < MAX_FIRST_LINE_BYTES) {
      const extraLen = Math.min(FOLLOWUP_CHUNK_BYTES, MAX_FIRST_LINE_BYTES - totalRead);
      const extraBuf = Buffer.allocUnsafe(extraLen);
      const extraRead = readSync(fd, extraBuf, 0, extraLen, position);
      if (extraRead > 0) {
        chunks.push(extraBuf.subarray(0, extraRead));
      }
    }

    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function detectSubagentSource(sourceVal: unknown): boolean {
  if (!sourceVal) return false;
  if (typeof sourceVal === "string") {
    return /subagent/i.test(sourceVal);
  }
  if (typeof sourceVal === "object" && !Array.isArray(sourceVal)) {
    const obj = sourceVal as Record<string, unknown>;
    return Boolean(obj.subagent);
  }
  return false;
}

function isSubthreadSessionMeta(payload: Record<string, any>): boolean {
  if (typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()) {
    return true;
  }
  if (typeof payload.forked_from_id === "string" && payload.forked_from_id.trim()) {
    return true;
  }
  if (detectSubagentSource(payload.source) || detectSubagentSource(payload.thread_source)) {
    return true;
  }
  return false;
}

function readCodexRolloutHeadMeta(filePath: string): CodexRolloutMeta | null {
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    return null;
  }

  const head = readHeadUntilFirstNewline(filePath);
  if (!head) return null;

  let nativeId: string | undefined;
  let cwd: string | undefined;
  let isSubthread = false;
  let isExecSource = false;

  for (const line of head.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (!record || typeof record !== "object") continue;
      const payload = record.payload ?? {};
      if (record.type === "session_meta") {
        if (typeof payload.id === "string" && payload.id.trim()) {
          nativeId = payload.id.trim();
        }
        if (typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        if (isSubthreadSessionMeta(payload)) {
          isSubthread = true;
        }
        if (payload.source === "exec" || payload.thread_source === "exec") {
          isExecSource = true;
        }
      } else if (record.type === "turn_context") {
        if (!cwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
      }
      if (nativeId && cwd) break;
    } catch {
      // Ignore truncated final line in head buffer
    }
  }

  if (!nativeId) return null;
  return { filePath, nativeId, cwd, isSubthread, isExecSource, mtimeMs };
}

/**
 * Snapshots existing Codex rollout JSONL file paths under ~/.codex/sessions (or $CODEX_HOME/sessions).
 */
export function snapshotCodexRolloutFiles(opts?: { home?: string; codexHome?: string }): Set<string> {
  const dir = resolveCodexSessionsDir(opts);
  const files: string[] = [];
  collectJsonlFilesSync(dir, files);
  return new Set(files);
}

/**
 * Diffs newly created Codex rollout JSONL files after `codex exec` finishes and extracts the
 * `session_meta.payload.id` matching `parseCodexSessionText` (`src/sessions/adapters/codex.ts`).
 * - Filters out subthreads (`parent_thread_id`, `forked_from_id`, `source.subagent`, `thread_source.subagent`).
 * - Matches target `cwd` strictly (via cross-platform `normalizeComparablePath`) when provided.
 * - Prefers `source === "exec"` candidates over parallel `vscode`/`cli` sessions.
 * - Returns `undefined` if `cwd` is omitted and multiple top-level candidates remain ambiguous.
 */
export function diffNewCodexSessionId(
  before: Set<string>,
  opts?: CodexSessionScanOptions,
): string | undefined {
  const dir = resolveCodexSessionsDir(opts);
  const currentFiles: string[] = [];
  collectJsonlFilesSync(dir, currentFiles);

  const targetCwdNorm = opts?.cwd?.trim() ? normalizeComparablePath(opts.cwd.trim()) : undefined;
  const candidates: CodexRolloutMeta[] = [];

  for (const filePath of currentFiles) {
    if (before.has(filePath)) continue;
    const meta = readCodexRolloutHeadMeta(filePath);
    if (!meta || meta.isSubthread) continue;
    if (targetCwdNorm) {
      if (!meta.cwd) continue;
      if (normalizeComparablePath(meta.cwd) !== targetCwdNorm) continue;
    }
    candidates.push(meta);
  }

  if (candidates.length === 0) return undefined;

  const execCandidates = candidates.filter((c) => c.isExecSource);
  const pool = execCandidates.length > 0 ? execCandidates : candidates;

  if (!targetCwdNorm && pool.length > 1) {
    return undefined;
  }

  pool.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return pool[0].nativeId;
}
