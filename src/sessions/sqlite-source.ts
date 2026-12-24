import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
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

function isSqliteCantOpenError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (obj.code === "SQLITE_CANTOPEN" || obj.errno === 14) return true;
  const msg = typeof obj.message === "string" ? obj.message : String(err);
  return /SQLITE_CANTOPEN|unable to open database file/i.test(msg);
}

/**
 * Opens an existing SQLite database strictly in read-only mode (`PRAGMA query_only = ON`).
 * Immediately probes `sqlite_master`: if a cleanly closed WAL-mode database lacks its
 * `-shm` file in a read-only context and raises `SQLITE_CANTOPEN` while NO `-wal` file
 * exists, safely retries using `file://...?mode=ro&immutable=1`.
 * Never uses `immutable=1` when a `-wal` file is present (which would miss uncommitted WAL frames).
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

    // Fallback to immutable=1 ONLY on SQLITE_CANTOPEN when no -wal sidecar exists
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
        return null;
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
