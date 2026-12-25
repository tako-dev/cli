import type {
  NativeSessionSource,
  ParsedNativeSession,
  ParsedSessionMessage,
  SessionRuntimeHint,
} from "./types";
import type { SessionDatabase } from "./database";
import { parseJsonLines } from "./parser-utils";
import {
  parseVirtualSourcePath,
  readVirtualSourceText,
  statSqliteWithWal,
} from "./sqlite-source";
import { open, readFile, stat } from "node:fs/promises";
import * as zlib from "node:zlib";

const MAX_SOURCE_TEXT = 2_500_000;
export const MAX_WHOLE_JSON_BYTES = 16 * 1024 * 1024;
const SOURCE_HEAD_BYTES = 256_000;
const LARGE_TAIL_WINDOW_STEPS = [1_048_576, 2_621_440, 4_194_304] as const;
const LARGE_TAIL_HEAD_META_BYTES = 64_000;
export const MAX_ZSTD_COMPRESSED_BYTES = 16 * 1024 * 1024;
export const MAX_ZSTD_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

/**
 * Inspects the RFC 8878 Zstandard frame header to extract declared Frame_Content_Size
 * before allocating decompression output buffers. Returns null if unknown or non-standard.
 */
export function peekZstdFrameContentSize(buf: Uint8Array): number | null {
  if (buf.byteLength < 6) return null;
  if (buf[0] !== 0x28 || buf[1] !== 0xb5 || buf[2] !== 0x2f || buf[3] !== 0xfd) return null;
  const fhd = buf[4];
  const fcsFlag = (fhd >> 6) & 0x03;
  const singleSegment = (fhd >> 5) & 0x01;
  const dictIdFlag = fhd & 0x03;
  const dictIdSize = dictIdFlag === 3 ? 4 : dictIdFlag;
  const offset = 5 + (singleSegment === 1 ? 0 : 1) + dictIdSize;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  if (fcsFlag === 0) {
    if (singleSegment !== 1 || buf.byteLength < offset + 1) return null;
    return view.getUint8(offset);
  }
  if (fcsFlag === 1) {
    if (buf.byteLength < offset + 2) return null;
    return view.getUint16(offset, true) + 256;
  }
  if (fcsFlag === 2) {
    if (buf.byteLength < offset + 4) return null;
    return view.getUint32(offset, true);
  }
  if (buf.byteLength < offset + 8) return null;
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 0x1_0000_0000 + lo;
}

export async function readBoundedSessionText(
  path: string,
  size: number,
  opts?: {
    maxZstdCompressedBytes?: number;
    maxZstdDecompressedBytes?: number;
    maxWholeJsonBytes?: number;
  },
): Promise<string> {
  if (path.endsWith(".zstd")) {
    const maxCompressed = opts?.maxZstdCompressedBytes ?? MAX_ZSTD_COMPRESSED_BYTES;
    const maxDecompressed = opts?.maxZstdDecompressedBytes ?? MAX_ZSTD_DECOMPRESSED_BYTES;
    if (size > maxCompressed) {
      throw new Error(`Zstd session file exceeds compressed size limit (${size} > ${maxCompressed} bytes)`);
    }
    const compressed = await readFile(path);
    if (compressed.byteLength > maxCompressed) {
      throw new Error(`Zstd session file exceeds compressed size limit (${compressed.byteLength} > ${maxCompressed} bytes)`);
    }
    const declaredSize = peekZstdFrameContentSize(compressed);
    if (declaredSize !== null && declaredSize > maxDecompressed) {
      throw new Error(`Zstd session file exceeds decompressed size limit (${declaredSize} > ${maxDecompressed} bytes)`);
    }
    const zstdSync = (zlib as unknown as {
      zstdDecompressSync?: (input: Uint8Array, options?: { maxOutputLength?: number }) => Uint8Array;
    }).zstdDecompressSync;
    const decompressed = zstdSync
      ? zstdSync(compressed, { maxOutputLength: maxDecompressed })
      : Bun.zstdDecompressSync(compressed);
    if (decompressed.byteLength > maxDecompressed) {
      throw new Error(`Zstd session file exceeds decompressed size limit (${decompressed.byteLength} > ${maxDecompressed} bytes)`);
    }
    const text = new TextDecoder().decode(decompressed);
    if (text.length <= MAX_SOURCE_TEXT) return text;
    const tailChars = MAX_SOURCE_TEXT - SOURCE_HEAD_BYTES;
    return `${text.slice(0, SOURCE_HEAD_BYTES)}\n${text.slice(-tailChars)}`;
  }

  // Whole-document `.json` files must NEVER be head+tail spliced (which destroys JSON syntax).
  // Always validate against real disk size and read intact up to MAX_WHOLE_JSON_BYTES (16MB).
  const realSize = (await stat(path)).size;
  if (path.toLowerCase().endsWith(".json")) {
    const maxJsonBytes = opts?.maxWholeJsonBytes ?? MAX_WHOLE_JSON_BYTES;
    if (realSize > maxJsonBytes) {
      throw new Error(`JSON session file exceeds size limit (${realSize} > ${maxJsonBytes} bytes)`);
    }
    return readFile(path, "utf8");
  }

  if (realSize <= MAX_SOURCE_TEXT) return Bun.file(path).text();
  const handle = await open(path, "r");
  try {
    const tailBytes = MAX_SOURCE_TEXT - SOURCE_HEAD_BYTES;
    const head = Buffer.allocUnsafe(SOURCE_HEAD_BYTES);
    const tail = Buffer.allocUnsafe(tailBytes);
    const headRead = await handle.read(head, 0, head.length, 0);
    const tailRead = await handle.read(tail, 0, tail.length, Math.max(0, realSize - tailBytes));
    return `${head.subarray(0, headRead.bytesRead).toString("utf8")}\n${tail.subarray(0, tailRead.bytesRead).toString("utf8")}`;
  } finally {
    await handle.close();
  }
}

async function countNewlinesInRange(
  handle: Awaited<ReturnType<typeof open>>,
  byteEnd: number,
): Promise<number> {
  if (byteEnd <= 0) return 0;
  const chunkSize = 262_144;
  const buf = Buffer.allocUnsafe(Math.min(chunkSize, byteEnd));
  let offset = 0;
  let count = 0;
  while (offset < byteEnd) {
    const toRead = Math.min(buf.length, byteEnd - offset);
    const { bytesRead } = await handle.read(buf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    let pos = 0;
    while (pos < bytesRead) {
      const idx = buf.indexOf(0x0a, pos);
      if (idx === -1 || idx >= bytesRead) break;
      count++;
      pos = idx + 1;
    }
    offset += bytesRead;
  }
  return count;
}

function extractAgyHeadCwd(headText: string): string | undefined {
  const cmdMatch = headText.match(/Command Working Directory:\s*([^\r\n]+)/);
  if (cmdMatch?.[1]?.trim()) return cmdMatch[1].trim();
  const wsMatch = headText.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/);
  if (wsMatch?.[1]?.trim()) return wsMatch[1].trim();
  return undefined;
}

const STABLE_TAIL_SOURCES = new Set<NativeSessionSource>(["agy", "claude", "workbuddy", "codex"]);

export async function tailIncrementalSessionMessages(
  source: NativeSessionSource,
  path: string,
  parser: VersionedParser,
  sinceOrdinal = 0,
): Promise<{
  messages: ParsedSessionMessage[];
  allTailMessages: ParsedSessionMessage[];
  firstParsedOrdinal: number;
  nextOrdinal: number;
  byteSize: number;
  mtimeMs: number;
  runtimeHint?: SessionRuntimeHint;
  model?: string;
  truncatedHead?: boolean;
}> {
  const virtual = parseVirtualSourcePath(path);
  if (virtual) {
    const info = await statSqliteWithWal(virtual.dbPath);
    const text = readVirtualSourceText(source, path, { skipWorkspaceLookup: true });
    const parsed = text !== null ? parser(text, path, undefined, { mtimeMs: info.mtimeMs }) : null;
    if (!parsed) {
      return {
        messages: [],
        allTailMessages: [],
        firstParsedOrdinal: 0,
        nextOrdinal: sinceOrdinal,
        byteSize: info.size,
        mtimeMs: info.mtimeMs,
      };
    }
    const allTailMessages = parsed.messages;
    const firstParsedOrdinal = allTailMessages.length > 0 ? allTailMessages[0].ordinal : 0;
    const newer = allTailMessages.filter((m) => m.ordinal >= sinceOrdinal);
    const lastOrdinalNext =
      allTailMessages.length > 0 ? allTailMessages[allTailMessages.length - 1].ordinal + 1 : 0;
    const nextOrdinal = Math.max(allTailMessages.length, lastOrdinalNext);
    return {
      messages: newer,
      allTailMessages,
      firstParsedOrdinal,
      nextOrdinal,
      byteSize: info.size,
      mtimeMs: parsed.session.updatedAt || info.mtimeMs,
      runtimeHint: parsed.runtimeHint,
      model: parsed.session.model,
    };
  }

  const info = await stat(path);
  let parsed: ParsedNativeSession | null = null;
  let truncatedHead = false;
  let attemptedLargeTail = false;

  // For oversized append-only JSONL transcripts (>2.5MB), parse ONLY a clean tail slice with
  // physical line-offset ordinals so ordinals NEVER shift leftward as the file grows
  // and ancient head turns NEVER pollute the live message stream.
  if (!path.endsWith(".zstd") && info.size > MAX_SOURCE_TEXT && STABLE_TAIL_SOURCES.has(source)) {
    attemptedLargeTail = true;
    const handle = await open(path, "r");
    try {
      const headLen = Math.min(LARGE_TAIL_HEAD_META_BYTES, info.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const headRead = await handle.read(headBuf, 0, headLen, 0);
      const headText = headBuf.subarray(0, headRead.bytesRead).toString("utf8");
      const headMeta = extractHeadFallbackMeta(headText);
      const fallbackCwd = headMeta.cwd ?? (source === "agy" ? extractAgyHeadCwd(headText) : undefined);

      // Step up tail window (1MB -> 2.5MB -> 4MB) when a single trailing JSONL line (e.g. base64 image) exceeds 1MB
      for (const stepBytes of LARGE_TAIL_WINDOW_STEPS) {
        const tailLen = Math.min(stepBytes, info.size);
        const rawTailStart = Math.max(0, info.size - tailLen);
        const tailBuf = Buffer.allocUnsafe(tailLen);
        const tailRead = await handle.read(tailBuf, 0, tailLen, rawTailStart);
        const validTail = tailBuf.subarray(0, tailRead.bytesRead);

        const firstNlByte = rawTailStart > 0 ? validTail.indexOf(0x0a) : -1;
        if (rawTailStart > 0 && firstNlByte < 0) {
          continue;
        }
        const sliceStart = rawTailStart > 0 ? firstNlByte + 1 : 0;
        const cleanTailByteStart = rawTailStart + sliceStart;
        const cleanTail = validTail.subarray(sliceStart).toString("utf8");
        const skippedNewlines = await countNewlinesInRange(handle, cleanTailByteStart);

        const candidate = parser(cleanTail, path, fallbackCwd, {
          mtimeMs: info.mtimeMs,
          tailOnly: true,
          fallbackNativeId: headMeta.nativeId,
          lineNumberOffset: skippedNewlines,
        });
        if (candidate && candidate.messages.length > 0) {
          parsed = candidate;
          if (skippedNewlines > 0) truncatedHead = true;
          break;
        }
        if (rawTailStart === 0) {
          parsed = candidate;
          break;
        }
      }
    } finally {
      await handle.close();
    }
  }

  // Never silently fall back to head+tail spliced readBoundedSessionText for oversized stable-tail JSONL files
  if (!parsed && !attemptedLargeTail) {
    const text = await readBoundedSessionText(path, info.size);
    parsed = parser(text, path, undefined, { mtimeMs: info.mtimeMs });
  }

  if (!parsed) {
    return {
      messages: [],
      allTailMessages: [],
      firstParsedOrdinal: 0,
      nextOrdinal: sinceOrdinal,
      byteSize: info.size,
      mtimeMs: info.mtimeMs,
      ...(truncatedHead ? { truncatedHead: true } : {}),
    };
  }
  const allTailMessages = parsed.messages;
  const firstParsedOrdinal = allTailMessages.length > 0 ? allTailMessages[0].ordinal : 0;
  const newer = allTailMessages.filter((m) => m.ordinal >= sinceOrdinal);
  const lastOrdinalNext =
    allTailMessages.length > 0 ? allTailMessages[allTailMessages.length - 1].ordinal + 1 : 0;
  const nextOrdinal = Math.max(allTailMessages.length, lastOrdinalNext);
  return {
    messages: newer,
    allTailMessages,
    firstParsedOrdinal,
    nextOrdinal,
    byteSize: info.size,
    mtimeMs: info.mtimeMs,
    runtimeHint: parsed.runtimeHint,
    model: parsed.session.model,
    ...(truncatedHead ? { truncatedHead: true } : {}),
  };
}

const FAST_HINT_MAX_FULL_BYTES = 512_000;
const FAST_HINT_HEAD_BYTES = 64_000;
const FAST_HINT_TAIL_BYTES = 256_000;

function stripIncompleteHeadLine(chunk: string): string {
  const lastNl = chunk.lastIndexOf("\n");
  return lastNl >= 0 ? chunk.slice(0, lastNl) : chunk;
}

function stripIncompleteTailLine(chunk: string): string {
  const firstNl = chunk.indexOf("\n");
  return firstNl >= 0 ? chunk.slice(firstNl + 1) : "";
}

function extractHeadFallbackMeta(headText: string): { nativeId?: string; cwd?: string } {
  const records = parseJsonLines(stripIncompleteHeadLine(headText)) as Record<string, any>[];
  let nativeId: string | undefined;
  let cwd: string | undefined;
  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    if (!nativeId && typeof r.sessionId === "string" && r.sessionId.trim()) nativeId = r.sessionId.trim();
    if (!nativeId && typeof r.conversation_id === "string" && r.conversation_id.trim()) nativeId = r.conversation_id.trim();
    if (!nativeId && r.type === "session_meta" && typeof r.payload?.id === "string" && r.payload.id.trim()) {
      nativeId = r.payload.id.trim();
    }
    if (!cwd && typeof r.cwd === "string" && r.cwd.trim()) cwd = r.cwd.trim();
    if (!cwd && r.type === "session_meta" && typeof r.payload?.cwd === "string" && r.payload.cwd.trim()) {
      cwd = r.payload.cwd.trim();
    }
    if (nativeId && cwd) break;
  }
  // Regex fallback when line 0 exceeds 64KB and contains no newline inside headText
  if (!nativeId) {
    const idMatch =
      headText.match(/"(?:sessionId|conversation_id)"\s*:\s*"([^"]+)"/) ??
      (headText.includes('"session_meta"') ? headText.match(/"id"\s*:\s*"([^"]+)"/) : null);
    if (idMatch?.[1]?.trim()) nativeId = idMatch[1].trim();
  }
  if (!cwd) {
    const cwdMatch = headText.match(/"cwd"\s*:\s*"((?:\\.|[^"\\])+)"/);
    if (cwdMatch?.[1]) {
      try {
        cwd = JSON.parse(`"${cwdMatch[1]}"`);
      } catch {
        cwd = cwdMatch[1];
      }
    }
  }
  return { nativeId, cwd };
}

/**
 * Lightweight bounded tail reader for listSessions() to derive runtimeHint
 * only on recently active / live sessions without parsing multi-megabyte transcripts.
 * For large files (>512KB), parses ONLY the clean tail slice so historical head state
 * (e.g. an old AskUserQuestion whose tool_result fell in the skipped middle) never leaks.
 */
export async function readSessionRuntimeHintFast(
  source: NativeSessionSource,
  path: string,
  parser: VersionedParser,
): Promise<{ runtimeHint?: SessionRuntimeHint; mtimeMs: number } | null> {
  try {
    const virtual = parseVirtualSourcePath(path);
    if (virtual) {
      const info = await statSqliteWithWal(virtual.dbPath);
      const text = readVirtualSourceText(source, path, { skipWorkspaceLookup: true });
      if (text === null) return { mtimeMs: info.mtimeMs };
      const parsed = parser(text, path, undefined, { mtimeMs: info.mtimeMs });
      return parsed
        ? { runtimeHint: parsed.runtimeHint, mtimeMs: parsed.session.updatedAt || info.mtimeMs }
        : { mtimeMs: info.mtimeMs };
    }

    const info = await stat(path);
    const isWholeJsonFile = path.toLowerCase().endsWith(".json");
    if (
      path.endsWith(".zstd") ||
      info.size <= FAST_HINT_MAX_FULL_BYTES ||
      (isWholeJsonFile && info.size <= MAX_WHOLE_JSON_BYTES)
    ) {
      const text = await readBoundedSessionText(path, info.size);
      const parsed = parser(text, path, undefined, { mtimeMs: info.mtimeMs });
      return parsed ? { runtimeHint: parsed.runtimeHint, mtimeMs: info.mtimeMs } : { mtimeMs: info.mtimeMs };
    }
    if (isWholeJsonFile) {
      return { mtimeMs: info.mtimeMs };
    }

    const handle = await open(path, "r");
    let cleanTail = "";
    let headRaw = "";
    try {
      const tailLen = Math.min(FAST_HINT_TAIL_BYTES, info.size);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = await handle.read(tailBuf, 0, tailLen, Math.max(0, info.size - tailLen));
      cleanTail = stripIncompleteTailLine(tailBuf.subarray(0, tailRead.bytesRead).toString("utf8"));

      // Bail immediately if the tail slice has no complete parseable JSON records.
      if (parseJsonLines(cleanTail).length === 0) {
        return { mtimeMs: info.mtimeMs };
      }

      if (source === "claude") {
        const headLen = Math.min(FAST_HINT_HEAD_BYTES, info.size);
        const headBuf = Buffer.allocUnsafe(headLen);
        const headRead = await handle.read(headBuf, 0, headLen, 0);
        headRaw = headBuf.subarray(0, headRead.bytesRead).toString("utf8");
      }
    } finally {
      await handle.close();
    }

    let parsed: ParsedNativeSession | null;
    if (source === "workbuddy") {
      parsed = parser(cleanTail, path, undefined, { mtimeMs: info.mtimeMs, tailOnly: true });
    } else if (source === "agy") {
      parsed = parser(cleanTail, path, undefined, { mtimeMs: info.mtimeMs, tailOnly: true });
    } else if (source === "claude") {
      const fallback = headRaw ? extractHeadFallbackMeta(headRaw) : {};
      parsed = parser(cleanTail, path, fallback.cwd, {
        mtimeMs: info.mtimeMs,
        tailOnly: true,
        fallbackNativeId: fallback.nativeId,
      });
    } else {
      parsed = parser(cleanTail, path, undefined, { mtimeMs: info.mtimeMs });
    }

    if (!parsed) return { mtimeMs: info.mtimeMs };
    return { runtimeHint: parsed.runtimeHint, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

export interface SessionIndexCandidate {
  source: NativeSessionSource;
  path: string;
  text?: string;
  size: number;
  mtimeMs: number;
  cwd?: string;
  title?: string;
}
export type VersionedParser = ((
  text: string,
  path: string,
  cwd?: string,
  meta?: {
    title?: string;
    mtimeMs?: number;
    nowMs?: number;
    tailOnly?: boolean;
    fallbackNativeId?: string;
    lineNumberOffset?: number;
  },
) => ParsedNativeSession | null) & { parserVersion?: number };
export type ParserMap = Partial<Record<NativeSessionSource, VersionedParser>>;

export async function indexSessionCandidates(db: SessionDatabase, candidates: SessionIndexCandidate[], parsers: ParserMap): Promise<number> {
  let changed = 0;
  for (const candidate of candidates) {
    const parser = parsers[candidate.source];
    if (!parser) continue;
    try {
      const previous = db.getSourceFile(candidate.path);
      const parserVersion = parser.parserVersion ?? 1;
      if (previous && previous.size === candidate.size && previous.mtimeMs === candidate.mtimeMs && previous.parserVersion === parserVersion && previous.sessionKey) continue;
      let text = candidate.text;
      if (text === undefined) {
        if (parseVirtualSourcePath(candidate.path)) {
          const virtualText = readVirtualSourceText(candidate.source, candidate.path, {
            skipWorkspaceLookup: Boolean(candidate.cwd),
          });
          if (virtualText === null) continue;
          text = virtualText;
        } else {
          text = await readBoundedSessionText(candidate.path, candidate.size);
        }
      }
      const meta = {
        mtimeMs: candidate.mtimeMs,
        ...(candidate.title !== undefined ? { title: candidate.title } : {}),
      };
      const parsed = parser(text, candidate.path, candidate.cwd, meta);
      if (!parsed) continue;
      db.replaceSession({ ...parsed, parserVersion }, candidate);
      changed++;
    } catch {
      // Skip corrupt, truncated, oversized, or mid-write session files without aborting the global index pass.
      continue;
    }
  }
  return changed;
}
