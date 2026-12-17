import type { NativeSessionSource, ParsedNativeSession, ParsedSessionMessage } from "./types";
import type { SessionDatabase } from "./database";
import { open, readFile, stat } from "node:fs/promises";

const MAX_SOURCE_TEXT = 2_500_000;
const SOURCE_HEAD_BYTES = 256_000;

export async function readBoundedSessionText(path: string, size: number): Promise<string> {
  if (path.endsWith(".zstd")) {
    const compressed = await readFile(path);
    const decompressed = Bun.zstdDecompressSync(compressed);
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
  }
  return changed;
}
