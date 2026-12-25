import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readAgyConversationSummaries } from "../sessions/discovery";
import { normalizeComparablePath } from "./path-normalize";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const AGY_ENVELOPE_KEYS = [
  "conversation_id",
  "session_id",
  "conversationId",
  "sessionId",
  "response",
  "result",
  "error",
  "error_message",
] as const;

export interface ParsedAgyHeadlessOutput {
  conversationId?: string;
  replyText: string;
  errorText?: string;
  isEnvelopeError?: boolean;
}

export interface DiffAgyConversationOptions {
  home?: string;
  cwd?: string;
}

function resolveAgyHomes(home = homedir()): string[] {
  const cliHome =
    home === homedir()
      ? process.env.AGY_HOME?.trim() || join(home, ".gemini", "antigravity-cli")
      : join(home, ".gemini", "antigravity-cli");
  const desktopHome = join(home, ".gemini", "antigravity");
  return desktopHome !== cliHome ? [cliHome, desktopHome] : [cliHome];
}

function extractCwdFromTranscriptHead(transcriptPath: string): string | undefined {
  if (!existsSync(transcriptPath)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, "r");
    const buf = Buffer.allocUnsafe(65_536);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return undefined;
    const head = buf.subarray(0, bytesRead).toString("utf8");

    for (const line of head.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (rec && typeof rec === "object") {
          if (typeof rec.cwd === "string" && rec.cwd.trim()) {
            return rec.cwd.trim();
          }
          const contentStr = typeof rec.content === "string" ? rec.content : "";
          const cmdMatch = contentStr.match(/Command Working Directory:\s*([^\r\n]+)/);
          if (cmdMatch?.[1]?.trim()) return cmdMatch[1].trim();
          const wsMatch = contentStr.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/);
          if (wsMatch?.[1]?.trim()) return wsMatch[1].trim();
        }
      } catch {
        // Ignore truncated final line in head buffer
      }
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return undefined;
}

export function snapshotAgyBrainIds(home = homedir()): Set<string> {
  const ids = new Set<string>();
  for (const agyHome of resolveAgyHomes(home)) {
    const brainDir = join(agyHome, "brain");
    if (!existsSync(brainDir)) continue;
    try {
      for (const entry of readdirSync(brainDir)) {
        if (UUID_RE.test(entry)) ids.add(entry);
      }
    } catch {}
  }
  return ids;
}

/**
 * Finds the newly created top-level Antigravity conversation ID by diffing brain/ directories.
 * Filters out subagent sessions via conversation_summaries.db and strictly matches target cwd when provided.
 * Returns undefined whenever no candidate matches or multiple concurrent candidates are indistinguishable.
 */
export function diffNewAgyConversationId(
  before: Set<string>,
  homeOrOpts?: string | DiffAgyConversationOptions,
): string | undefined {
  const opts: DiffAgyConversationOptions =
    typeof homeOrOpts === "string" ? { home: homeOrOpts } : (homeOrOpts ?? {});
  const home = opts.home ?? homedir();
  const targetCwdNorm = opts.cwd?.trim() ? normalizeComparablePath(opts.cwd.trim()) : undefined;

  const seen = new Set<string>();
  const matchedIds: string[] = [];

  for (const agyHome of resolveAgyHomes(home)) {
    const brainDir = join(agyHome, "brain");
    if (!existsSync(brainDir)) continue;
    const summaries = readAgyConversationSummaries(agyHome);
    let entries: string[] = [];
    try {
      entries = readdirSync(brainDir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!UUID_RE.test(entry) || before.has(entry)) continue;
      const normId = entry.toLowerCase();
      if (seen.has(normId)) continue;
      seen.add(normId);

      const summary = summaries.get(entry) ?? summaries.get(normId);
      if (summary?.isSubagent === true) continue;

      if (targetCwdNorm) {
        const transcriptPath = join(brainDir, entry, ".system_generated", "logs", "transcript.jsonl");
        const candidateCwd = summary?.cwd ?? extractCwdFromTranscriptHead(transcriptPath);
        if (!candidateCwd) continue;
        if (normalizeComparablePath(candidateCwd) !== targetCwdNorm) continue;
      }

      matchedIds.push(entry);
    }
  }

  return matchedIds.length === 1 ? matchedIds[0] : undefined;
}

export function isAgyEnvelopeObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return AGY_ENVELOPE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(obj, key));
}

function tryExtractAgyEnvelope(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed);
    if (isAgyEnvelopeObject(parsed)) return parsed;
    // Whole stdout is valid non-envelope JSON (e.g. model returned {"answer":42,"ok":true}): keep intact.
    return null;
  } catch {}

  const lastBrace = trimmed.lastIndexOf("}");
  if (lastBrace === -1) return null;

  // Scan candidate JSON starts at line boundaries from bottom up to support both single-line
  // and multi-line pretty-printed JSON preceded by warning/banner lines.
  const startPositions: number[] = [];
  for (let i = lastBrace; i >= 0; i--) {
    if (trimmed[i] === "{" && (i === 0 || trimmed[i - 1] === "\n" || trimmed[i - 1] === "\r")) {
      startPositions.push(i);
    }
  }

  for (const start of startPositions) {
    const slice = trimmed.slice(start, lastBrace + 1);
    try {
      const parsed = JSON.parse(slice);
      if (isAgyEnvelopeObject(parsed)) return parsed;
    } catch {}
  }

  return null;
}

function extractSafeConversationId(obj: Record<string, unknown>): string | undefined {
  const candidates = [obj.conversation_id, obj.session_id, obj.conversationId, obj.sessionId];
  let fallback: string | undefined;
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || /[\r\n\s]/.test(trimmed)) continue;
    if (UUID_RE.test(trimmed)) return trimmed;
    if (!fallback && SAFE_CONVERSATION_ID_RE.test(trimmed)) {
      fallback = trimmed;
    }
  }
  return fallback;
}

function extractEnvelopeErrorText(obj: Record<string, unknown>): string | undefined {
  const rawErr = obj.error;
  if (typeof rawErr === "string" && rawErr.trim()) return rawErr.trim();
  if (rawErr && typeof rawErr === "object" && !Array.isArray(rawErr)) {
    const errObj = rawErr as Record<string, unknown>;
    for (const k of ["message", "detail", "reason", "error"]) {
      const v = errObj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  if (typeof obj.error_message === "string" && obj.error_message.trim()) {
    return obj.error_message.trim();
  }
  return undefined;
}

export function parseAgyHeadlessOutput(rawStdout: string): ParsedAgyHeadlessOutput {
  const trimmed = rawStdout.trim();
  const obj = tryExtractAgyEnvelope(trimmed);
  if (!obj) {
    return { replyText: trimmed };
  }

  const conversationId = extractSafeConversationId(obj);
  const rawReply = obj.response ?? obj.result ?? obj.text ?? obj.message ?? obj.output;
  const replyText = typeof rawReply === "string" ? rawReply.trim() : "";
  const errorText = extractEnvelopeErrorText(obj);
  const statusStr = typeof obj.status === "string" ? obj.status.trim() : "";
  const isErrorStatus = /^(error|failed|failure|cancelled|canceled)$/i.test(statusStr);
  const isEnvelopeError = isErrorStatus || Boolean(errorText);

  return {
    ...(conversationId ? { conversationId } : {}),
    replyText,
    ...(errorText ? { errorText } : {}),
    ...(isEnvelopeError ? { isEnvelopeError: true } : {}),
  };
}
