import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import type { NativeSessionSource } from "./types";
import { readSingleCursorSqliteEntry } from "./adapters/cursor";
import { readSingleKiroSqliteEntry } from "./adapters/kiro";
import { readSingleTraeSqliteEntry } from "./adapters/traex";
import { readSingleWindsurfSqliteEntry } from "./adapters/windsurf";

export const VIRTUAL_SOURCE_MARKER = "#tako-entry=";

export interface ParsedVirtualSourcePath {
  dbPath: string;
  entryId: string;
}

export interface SqliteWalStat {
  size: number;
  mtimeMs: number;
}

export interface ReadVirtualSourceOptions {
  skipWorkspaceLookup?: boolean;
}

/**
 * Encodes a physical SQLite database path and logical entry ID into a virtual source path.
 * Uses a dedicated `#tako-entry=` marker + `encodeURIComponent` so directory/file names
 * containing `#`, spaces, or special characters round-trip losslessly.
 */
export function encodeVirtualSourcePath(dbPath: string, entryId: string): string {
  return `${dbPath}${VIRTUAL_SOURCE_MARKER}${encodeURIComponent(entryId)}`;
}

/**
 * Parses a virtual source path previously created by `encodeVirtualSourcePath`.
 * Returns `null` for ordinary filesystem paths.
 */
export function parseVirtualSourcePath(sourcePath: string): ParsedVirtualSourcePath | null {
  if (!sourcePath) return null;
  const idx = sourcePath.lastIndexOf(VIRTUAL_SOURCE_MARKER);
  if (idx <= 0) return null;
  const dbPath = sourcePath.slice(0, idx);
  const encodedEntry = sourcePath.slice(idx + VIRTUAL_SOURCE_MARKER.length);
  if (!dbPath || !encodedEntry) return null;
  try {
    const entryId = decodeURIComponent(encodedEntry);
    if (!entryId) return null;
    return { dbPath, entryId };
  } catch {
    return null;
  }
}

export function isVirtualSourcePath(sourcePath: string): boolean {
  return parseVirtualSourcePath(sourcePath) !== null;
}

/**
 * Returns the underlying physical file path for either a virtual SQLite shard path
 * or an ordinary filesystem path.
 */
export function resolvePhysicalSourcePath(sourcePath: string): string {
  return parseVirtualSourcePath(sourcePath)?.dbPath ?? sourcePath;
}

/**
 * Computes a deterministic integer cache fingerprint for a single virtual SQLite session
 * entry's normalized text so that updating one session inside a multi-session database
 * only invalidates that single session in `source_files` (instead of all 80 siblings).
 */
export function computeVirtualEntrySizeFingerprint(text: string): number {
  const bytes = Buffer.byteLength(text, "utf8");
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // Combine byte length and 16-bit FNV-1a checksum into a safe positive integer (< 2^53)
  return bytes * 65_536 + (hash & 0xffff);
}

/**
 * Stats a SQLite database together with its `-wal` sidecar (when present).
 * Under WAL mode, active writers append to `<db>-wal` without modifying the main file's
 * size or mtime until checkpointing; combining both guarantees accurate freshness tracking.
 */
export async function statSqliteWithWal(dbPath: string): Promise<SqliteWalStat> {
  const main = await stat(dbPath);
  let size = main.size;
  let mtimeMs = main.mtimeMs;
  try {
    const wal = await stat(`${dbPath}-wal`);
    size += wal.size;
    mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
  } catch {
    // No -wal sidecar present
  }
  return { size, mtimeMs };
}

/**
 * Synchronous variant of `statSqliteWithWal`. Returns `null` when main DB is inaccessible.
 */
export function statSqliteWithWalSync(dbPath: string): SqliteWalStat | null {
  try {
    const main = statSync(dbPath);
    let size = main.size;
    let mtimeMs = main.mtimeMs;
    try {
      const wal = statSync(`${dbPath}-wal`);
      size += wal.size;
      mtimeMs = Math.max(mtimeMs, wal.mtimeMs);
    } catch {}
    return { size, mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Builds an RFC-compliant SQLite URI with `mode=ro&immutable=1`, properly escaping
 * `%`, `?`, `#`, and Windows drive-letter paths.
 */
export function buildSqliteImmutableReadonlyUri(dbPath: string): string {
  const forward = dbPath.replace(/\\/g, "/");
  const escaped = forward
    .replace(/%/g, "%25")
    .replace(/\?/g, "%3F")
    .replace(/#/g, "%23");
  const prefixed = /^[A-Za-z]:\//.test(escaped)
    ? `/${escaped}`
    : escaped.startsWith("/")
      ? escaped
      : `/${escaped}`;
  return `file://${prefixed}?mode=ro&immutable=1`;
}

const MAX_IN_MEMORY_FALLBACK_BYTES = 64 * 1024 * 1024;

function isSqliteCantOpenError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { code?: unknown; errno?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const errno = typeof obj.errno === "number" ? obj.errno : -1;
  const baseErrno = errno >= 0 ? errno & 0xff : -1;
  if (
    code === "SQLITE_CANTOPEN" ||
    code.startsWith("SQLITE_CANTOPEN_") ||
    code === "SQLITE_READONLY" ||
    code.startsWith("SQLITE_READONLY_") ||
    code === "SQLITE_IOERR_SHMOPEN" ||
    baseErrno === 14 ||
    baseErrno === 8
  ) {
    return true;
  }
  const msg = typeof obj.message === "string" ? obj.message : String(err);
  return /SQLITE_CANTOPEN|SQLITE_READONLY|unable to open database file|readonly database/i.test(msg);
}

function openCleanWalInMemoryReadonly(dbPath: string): Database | null {
  let memDb: Database | null = null;
  try {
    const info = statSync(dbPath);
    if (info.size <= 0 || info.size > MAX_IN_MEMORY_FALLBACK_BYTES) return null;
    const bytes = new Uint8Array(readFileSync(dbPath));
    // Clear WAL format version bytes (2,2 -> 1,1) ONLY on the in-memory copy so SQLite
    // can query a cleanly-closed WAL database without needing a -shm file on disk.
    if (bytes.length >= 100 && bytes[18] === 2 && bytes[19] === 2) {
      bytes[18] = 1;
      bytes[19] = 1;
    }
    memDb = Database.deserialize(bytes, { readonly: true });
    try {
      memDb.exec("PRAGMA query_only = ON;");
    } catch {}
    memDb.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return memDb;
  } catch {
    closeSqliteQuietly(memDb);
    return null;
  }
}

/**
 * Opens an existing SQLite database strictly in read-only mode (`PRAGMA query_only = ON`).
 * Immediately probes `sqlite_master`: if a cleanly closed WAL-mode database lacks its
 * `-shm` file in a read-only context and raises `SQLITE_CANTOPEN`/`SQLITE_READONLY`
 * while NO `-wal` file exists, safely retries using `file://...?mode=ro&immutable=1`
 * and falls back to strictly read-only in-memory deserialization if URI mode is unavailable.
 * Never uses fallback when a `-wal` file is present (which would miss uncommitted WAL frames).
 */
export function openSqliteReadonly(dbPath: string): Database | null {
  if (!dbPath || !existsSync(dbPath)) return null;

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 1000;");
    } catch {}
    try {
      db.exec("PRAGMA query_only = ON;");
    } catch {}
    db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (err) {
    closeSqliteQuietly(db);
    db = null;

    // Fallback to immutable=1 (or read-only in-memory copy if SQLITE_USE_URI is disabled)
    // ONLY on readonly/cantopen error when no -wal sidecar exists.
    if (isSqliteCantOpenError(err) && !existsSync(`${dbPath}-wal`)) {
      let immutableDb: Database | null = null;
      try {
        const uri = buildSqliteImmutableReadonlyUri(dbPath);
        immutableDb = new Database(uri, { readonly: true });
        try {
          immutableDb.exec("PRAGMA query_only = ON;");
        } catch {}
        immutableDb.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
        return immutableDb;
      } catch {
        closeSqliteQuietly(immutableDb);
        return openCleanWalInMemoryReadonly(dbPath);
      }
    }
    return null;
  }
}

/**
 * Safely closes a read-only SQLite handle without throwing.
 */
export function closeSqliteQuietly(db: Database | null | undefined): void {
  if (!db) return;
  try {
    db.close();
  } catch {}
}

/**
 * Decodes SQLite TEXT or BLOB column values to UTF-8 strings.
 */
export function decodeSqliteValue(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) {
    try {
      return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8");
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Reads a single virtual session entry as normalized JSON text from a multi-session SQLite file.
 * Strictly read-only and fault-tolerant against busy or corrupt databases.
 */
export function readVirtualSourceText(
  source: NativeSessionSource,
  virtualPath: string,
  opts?: ReadVirtualSourceOptions,
): string | null {
  const parsed = parseVirtualSourcePath(virtualPath);
  if (!parsed) return null;
  try {
    switch (source) {
      case "cursor":
        return readSingleCursorSqliteEntry(parsed.dbPath, parsed.entryId, {
          skipWorkspaceLookup: opts?.skipWorkspaceLookup,
        });
      case "windsurf":
        return readSingleWindsurfSqliteEntry(parsed.dbPath, parsed.entryId);
      case "kiro":
        return readSingleKiroSqliteEntry(parsed.dbPath, parsed.entryId);
      case "traex":
        return readSingleTraeSqliteEntry(parsed.dbPath, parsed.entryId);
      default:
        return null;
    }
  } catch {
    return null;
  }
}
