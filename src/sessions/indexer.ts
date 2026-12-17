import type { NativeSessionSource, ParsedNativeSession, ParsedSessionMessage } from "./types";
import type { SessionDatabase } from "./database";
import { open, readFile, stat } from "node:fs/promises";
import * as zlib from "node:zlib";

const MAX_SOURCE_TEXT = 2_500_000;
const SOURCE_HEAD_BYTES = 256_000;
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
  opts?: { maxZstdCompressedBytes?: number; maxZstdDecompressedBytes?: number },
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
  if (size <= MAX_SOURCE_TEXT) return Bun.file(path).text();
  const handle = await open(path, "r");
  try {
    const tailBytes = MAX_SOURCE_TEXT - SOURCE_HEAD_BYTES;
    const head = Buffer.allocUnsafe(SOURCE_HEAD_BYTES);
    const tail = Buffer.allocUnsafe(tailBytes);
    const headRead = await handle.read(head, 0, head.length, 0);
    const tailRead = await handle.read(tail, 0, tail.length, Math.max(0, size - tailBytes));
    return `${head.subarray(0, headRead.bytesRead).toString("utf8")}\n${tail.subarray(0, tailRead.bytesRead).toString("utf8")}`;
  } finally {
    await handle.close();
  }
}

export async function tailIncrementalSessionMessages(
  source: NativeSessionSource,
  path: string,
  parser: VersionedParser,
  sinceOrdinal = 0,
): Promise<{ messages: ParsedSessionMessage[]; nextOrdinal: number; byteSize: number }> {
  const info = await stat(path);
  const text = await readBoundedSessionText(path, info.size);
  const parsed = parser(text, path);
  if (!parsed) return { messages: [], nextOrdinal: sinceOrdinal, byteSize: info.size };
  const newer = parsed.messages.filter((m) => m.ordinal >= sinceOrdinal);
  const nextOrdinal = parsed.messages.length;
  return { messages: newer, nextOrdinal, byteSize: info.size };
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
  meta?: { title?: string },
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
      const text = candidate.text ?? await readBoundedSessionText(candidate.path, candidate.size);
      const meta = candidate.title !== undefined ? { title: candidate.title } : undefined;
      const parsed = meta !== undefined
        ? parser(text, candidate.path, candidate.cwd, meta)
        : parser(text, candidate.path, candidate.cwd);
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
