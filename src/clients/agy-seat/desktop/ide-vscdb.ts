import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { PLACEHOLDER_ACCESS_PREFIX, PLACEHOLDER_REFRESH_TOKEN } from "../constants";
import { isMacPlatform, isWindowsPlatform, pathModuleForPlatform } from "../platform";
import {
  cleanupSessionBackupFile,
  loadOrInitManifest,
  readVerifiedBackup,
  resolveSafeBackupPath,
  writeIsolatedBackup,
  writeManifest,
  type ManagedFileEntry,
  type RestoreResult,
} from "../storage";

export const IDE_VSCDB_AUTH_KEYS = [
  "antigravityUnifiedStateSync.oauthToken",
  "antigravityUnifiedStateSync.userStatus",
  "antigravityUnifiedStateSync.modelCredits",
] as const;

export type IdeVscdbAuthKey = (typeof IDE_VSCDB_AUTH_KEYS)[number];

const MANAGED_REFRESH_TOKEN_ALIAS = "tako-seat-managed-refresh-token";
const SEAT_INTERNAL_EMAIL_SUFFIX = "@seat.tako.internal";

export interface IdeVscdbRowSnapshot {
  present: boolean;
  value?: string;
  encoding?: "utf8" | "base64";
}

export interface IdeVscdbBackupDbEntry {
  dbPath: string;
  rows: Record<string, IdeVscdbRowSnapshot>;
}

export interface IdeVscdbBackupPayload {
  version: 1;
  dbs: IdeVscdbBackupDbEntry[];
}

export interface ItemTableAdapter {
  hasItemTable(): boolean;
  get(key: string): { present: boolean; value?: string | Uint8Array };
  set(key: string, value: string | Uint8Array): void;
  delete(key: string): boolean;
  close(): void;
}

interface GenericSqliteStatement {
  get(...params: unknown[]): Record<string, unknown> | null | undefined;
  run(...params: unknown[]): { changes?: number } | unknown;
}

interface GenericSqliteDb {
  exec?(sql: string): unknown;
  prepare(sql: string): GenericSqliteStatement;
  close(): void;
}

type SqliteCtor = new (path: string) => GenericSqliteDb;

const SQLITE_BUSY_TIMEOUT_MS = 8000;
const SQLITE3_CLI_TIMEOUT_MS = 12000;

let cachedSqliteCtor: SqliteCtor | null | undefined;
let cachedSqlite3CliAvailable: boolean | undefined;

function isSqlite3CliAvailable(sqliteBin = "sqlite3"): boolean {
  if (sqliteBin === "sqlite3" && cachedSqlite3CliAvailable !== undefined) {
    return cachedSqlite3CliAvailable;
  }
  let ok = false;
  try {
    execFileSync(sqliteBin, ["-version"], {
      timeout: 2000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    ok = true;
  } catch {
    ok = false;
  }
  if (sqliteBin === "sqlite3") {
    cachedSqlite3CliAvailable = ok;
  }
  return ok;
}

/**
 * Binary-safe POSIX `sqlite3` CLI fallback adapter when neither `node:sqlite` nor `bun:sqlite`
 * is available (e.g., manual Node 20 CLI user on macOS/Linux).
 * Passes SQL exclusively over `stdin` with `shell: false`, using `CAST(X'<hex>' AS TEXT)` and
 * `X'<hex>'` literals so keys and values are 100% binary-safe with zero escaping ambiguity.
 */
export function openSqlite3CliItemTableAdapter(
  dbPath: string,
  sqliteBin = "sqlite3",
  _platform: NodeJS.Platform = process.platform,
): ItemTableAdapter | null {
  if (!existsSync(dbPath)) return null;
  if (!isSqlite3CliAvailable(sqliteBin)) return null;

  const absDbPath = resolve(dbPath);
  const runSql = (sql: string): string =>
    execFileSync(
      sqliteBin,
      ["-batch", "-noheader", "-cmd", `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`, absDbPath],
      {
        input: sql,
        encoding: "utf8",
        timeout: SQLITE3_CLI_TIMEOUT_MS,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

  return {
    hasItemTable(): boolean {
      const out = runSql("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ItemTable';\n");
      return out.trim() === "ItemTable";
    },
    get(key: string): { present: boolean; value?: string | Uint8Array } {
      const keyHex = Buffer.from(key, "utf8").toString("hex");
      const out = runSql(
        `SELECT typeof(value) || '|' || COALESCE(hex(CAST(value AS BLOB)), '') FROM ItemTable WHERE key = CAST(X'${keyHex}' AS TEXT) LIMIT 1;\n`,
      );
      const line = out.split(/\r?\n/, 1)[0] ?? "";
      if (!line) return { present: false };
      const sep = line.indexOf("|");
      if (sep < 0) return { present: false };
      const valType = line.slice(0, sep);
      const valHex = line.slice(sep + 1).trim();
      if (valType === "null") {
        return { present: true, value: "" };
      }
      const bytes = valHex ? Buffer.from(valHex, "hex") : Buffer.alloc(0);
      if (valType === "blob") {
        return { present: true, value: new Uint8Array(bytes) };
      }
      return { present: true, value: bytes.toString("utf8") };
    },
    set(key: string, value: string | Uint8Array): void {
      const keyHex = Buffer.from(key, "utf8").toString("hex");
      const valExpr =
        typeof value === "string"
          ? `CAST(X'${Buffer.from(value, "utf8").toString("hex")}' AS TEXT)`
          : `X'${Buffer.from(value).toString("hex")}'`;
      runSql(`INSERT OR REPLACE INTO ItemTable (key, value) VALUES (CAST(X'${keyHex}' AS TEXT), ${valExpr});\n`);
    },
    delete(key: string): boolean {
      const keyHex = Buffer.from(key, "utf8").toString("hex");
      const out = runSql(`DELETE FROM ItemTable WHERE key = CAST(X'${keyHex}' AS TEXT); SELECT changes();\n`);
      const parsed = Number(out.trim());
      return Number.isFinite(parsed) ? parsed > 0 : true;
    },
    close(): void {
      // Stateless per-command sqlite3 CLI invocation; nothing to close.
    },
  };
}

function loadSqliteCtor(): SqliteCtor | null {
  if (cachedSqliteCtor !== undefined) return cachedSqliteCtor;
  let req: NodeRequire;
  try {
    req = createRequire(import.meta.url);
  } catch {
    cachedSqliteCtor = null;
    return null;
  }

  // Dynamic specifier assembly keeps `bun build --target=node` from statically resolving `bun:sqlite` or choking on `node:sqlite`.
  const nodeSqliteSpec = ["node", "sqlite"].join(":");
  try {
    const mod = req(nodeSqliteSpec) as { DatabaseSync?: SqliteCtor };
    if (typeof mod?.DatabaseSync === "function") {
      cachedSqliteCtor = mod.DatabaseSync;
      return cachedSqliteCtor;
    }
  } catch {
    // Node < 22 or Bun without node:sqlite shim — fall back to bun:sqlite below.
  }

  const bunSqliteSpec = ["bun", "sqlite"].join(":");
  try {
    const mod = req(bunSqliteSpec) as { Database?: SqliteCtor };
    if (typeof mod?.Database === "function") {
      cachedSqliteCtor = mod.Database;
      return cachedSqliteCtor;
    }
  } catch {
    // Neither node:sqlite nor bun:sqlite available in this runtime.
  }

  cachedSqliteCtor = null;
  return null;
}

export function openItemTableAdapter(dbPath: string): ItemTableAdapter | null {
  const Ctor = loadSqliteCtor();
  if (!Ctor) {
    return openSqlite3CliItemTableAdapter(dbPath);
  }
  let db: GenericSqliteDb;
  try {
    db = new Ctor(dbPath);
    try {
      db.exec?.(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    } catch {
      // ignore pragma failure
    }
  } catch {
    return null;
  }

  return {
    hasItemTable(): boolean {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ItemTable'")
        .get();
      return Boolean(row && row.name === "ItemTable");
    },
    get(key: string): { present: boolean; value?: string | Uint8Array } {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key);
      if (!row || !Object.prototype.hasOwnProperty.call(row, "value")) {
        return { present: false };
      }
      const val = row.value;
      if (typeof val === "string" || val instanceof Uint8Array) {
        return { present: true, value: val };
      }
      return { present: true, value: val == null ? "" : String(val) };
    },
    set(key: string, value: string | Uint8Array): void {
      db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(key, value);
    },
    delete(key: string): boolean {
      const res = db.prepare("DELETE FROM ItemTable WHERE key = ?").run(key) as
        | { changes?: number }
        | undefined;
      return typeof res?.changes === "number" ? res.changes > 0 : true;
    },
    close(): void {
      try {
        db.close();
      } catch {
        // ignore close error
      }
    },
  };
}

export function resolveIdeVscdbCandidatePaths(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const pathImpl = pathModuleForPlatform(platform);
  if (isMacPlatform(platform)) {
    return [
      pathImpl.join(homeDir, "Library", "Application Support", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
      pathImpl.join(homeDir, "Library", "Application Support", "Antigravity", "User", "globalStorage", "state.vscdb"),
    ];
  }
  if (isWindowsPlatform(platform)) {
    const appData = env.APPDATA?.trim() || pathImpl.join(homeDir, "AppData", "Roaming");
    return [
      pathImpl.join(appData, "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
      pathImpl.join(appData, "Antigravity", "User", "globalStorage", "state.vscdb"),
    ];
  }
  return [
    pathImpl.join(homeDir, ".config", "Antigravity IDE", "User", "globalStorage", "state.vscdb"),
    pathImpl.join(homeDir, ".config", "Antigravity", "User", "globalStorage", "state.vscdb"),
  ];
}

function containsSeatTokenMarker(text: string): boolean {
  return (
    text.includes(PLACEHOLDER_ACCESS_PREFIX) ||
    text.includes(PLACEHOLDER_REFRESH_TOKEN) ||
    text.includes(MANAGED_REFRESH_TOKEN_ALIAS) ||
    text.includes(SEAT_INTERNAL_EMAIL_SUFFIX)
  );
}

function decodeBase64Latin1(candidate: string): string | null {
  const normalized = candidate.replace(/-/g, "+").replace(/_/g, "/");
  const mod = normalized.length % 4;
  if (mod === 1) return null;
  const padded = mod === 0 ? normalized : normalized + "=".repeat(4 - mod);
  try {
    return Buffer.from(padded, "base64").toString("latin1");
  } catch {
    return null;
  }
}

function extractBase64Candidates(input: string): string[] {
  const matches = input.match(/[A-Za-z0-9+/_-]{16,}={0,2}/g);
  return matches ?? [];
}

/**
 * Detects seat-managed OAuth state inside `antigravityUnifiedStateSync.oauthToken`.
 * Antigravity IDE stores this row as a base64-encoded protobuf `Topic` whose nested `value` field
 * is itself a base64-encoded protobuf `OAuthTokenInfo` containing the raw `ya29.tako-seat...` ASCII
 * string. Scanning raw + 1-level and 2-level base64 substrings (including 0..3 byte alignment shifts
 * for adjacent protobuf length bytes) detects both flat and doubly-nested seat tokens reliably.
 */
export function isSeatIdeVscdbOAuthValue(raw: string | Uint8Array | null | undefined): boolean {
  if (raw == null) return false;
  const str = typeof raw === "string" ? raw : Buffer.from(raw).toString("latin1");
  if (!str) return false;
  if (containsSeatTokenMarker(str)) return true;

  const level1Decoded: string[] = [];
  const trimmed = str.trim();
  if (trimmed.length >= 16) {
    const full = decodeBase64Latin1(trimmed);
    if (full) {
      if (containsSeatTokenMarker(full)) return true;
      level1Decoded.push(full);
    }
  }
  for (const cand of extractBase64Candidates(str)) {
    const dec = decodeBase64Latin1(cand);
    if (!dec) continue;
    if (containsSeatTokenMarker(dec)) return true;
    level1Decoded.push(dec);
  }

  for (const bufStr of level1Decoded) {
    for (const nested of extractBase64Candidates(bufStr)) {
      const maxOffset = Math.min(3, Math.max(0, nested.length - 16));
      for (let offset = 0; offset <= maxOffset; offset++) {
        const dec2 = decodeBase64Latin1(offset === 0 ? nested : nested.slice(offset));
        if (dec2 && containsSeatTokenMarker(dec2)) return true;
      }
    }
  }

  return false;
}

function serializeRowValue(row: { present: boolean; value?: string | Uint8Array }): IdeVscdbRowSnapshot {
  if (!row.present) return { present: false };
  if (typeof row.value === "string") {
    return { present: true, value: row.value };
  }
  if (row.value instanceof Uint8Array) {
    return {
      present: true,
      value: Buffer.from(row.value).toString("base64"),
      encoding: "base64",
    };
  }
  return { present: true, value: "" };
}

function parseBackupPayload(raw: string): IdeVscdbBackupPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<IdeVscdbBackupPayload>;
    if (parsed && Array.isArray(parsed.dbs)) {
      return {
        version: 1,
        dbs: parsed.dbs.filter(
          (d): d is IdeVscdbBackupDbEntry =>
            Boolean(d && typeof d.dbPath === "string" && d.rows && typeof d.rows === "object"),
        ),
      };
    }
  } catch {
    // ignore corrupt backup
  }
  return null;
}

export function prepareDesktopIdeVscdb(
  homeDir: string,
  stateDir: string,
  platform?: NodeJS.Platform,
  env: Record<string, string | undefined> = process.env,
): void {
  const candidates = resolveIdeVscdbCandidatePaths(homeDir, platform, env).filter((p) => existsSync(p));
  if (candidates.length === 0) return;

  const manifest = loadOrInitManifest(stateDir);
  const prev = manifest.files.ide_vscdb;
  const existingBak = readVerifiedBackup(stateDir, prev);
  const existingPayload = existingBak ? parseBackupPayload(existingBak.raw) : null;
  const byPath = new Map<string, IdeVscdbBackupDbEntry>();
  if (existingPayload) {
    for (const item of existingPayload.dbs) {
      byPath.set(item.dbPath, item);
    }
  }

  let backupChanged = false;
  const pendingDeletes: Array<{ dbPath: string; keys: IdeVscdbAuthKey[] }> = [];

  // Phase 1 (READ-ONLY): Snapshot all candidate state.vscdb rows BEFORE deleting any live row.
  for (const dbPath of candidates) {
    const adapter = openItemTableAdapter(dbPath);
    if (!adapter) continue;
    try {
      if (!adapter.hasItemTable()) continue;

      const currentRows: Record<string, { present: boolean; value?: string | Uint8Array }> = {};
      for (const key of IDE_VSCDB_AUTH_KEYS) {
        currentRows[key] = adapter.get(key);
      }

      const oauthRow = currentRows["antigravityUnifiedStateSync.oauthToken"]!;
      const oauthIsSeat = oauthRow.present && isSeatIdeVscdbOAuthValue(oauthRow.value);
      const hasPersonalOAuth = oauthRow.present && !oauthIsSeat;
      const alreadyBackedUp = byPath.has(dbPath);

      if (!alreadyBackedUp || hasPersonalOAuth) {
        const snapshotRows: Record<string, IdeVscdbRowSnapshot> = {};
        for (const key of IDE_VSCDB_AUTH_KEYS) {
          snapshotRows[key] = serializeRowValue(currentRows[key]!);
        }
        byPath.set(dbPath, { dbPath, rows: snapshotRows });
        backupChanged = true;
      }

      // Queue live auth row clears to run ONLY AFTER the backup and manifest are persisted on disk.
      const keysToDelete: IdeVscdbAuthKey[] = [];
      if (oauthRow.present) {
        keysToDelete.push("antigravityUnifiedStateSync.oauthToken");
      }
      if (!oauthIsSeat) {
        if (currentRows["antigravityUnifiedStateSync.userStatus"]?.present) {
          keysToDelete.push("antigravityUnifiedStateSync.userStatus");
        }
        if (currentRows["antigravityUnifiedStateSync.modelCredits"]?.present) {
          keysToDelete.push("antigravityUnifiedStateSync.modelCredits");
        }
      }
      if (keysToDelete.length > 0) {
        pendingDeletes.push({ dbPath, keys: keysToDelete });
      }
    } catch {
      // Degrade gracefully on locked/corrupt DB without blocking desktop launch.
    } finally {
      adapter.close();
    }
  }

  if (byPath.size === 0) return;

  // Phase 2 (WRITE BACKUP + MANIFEST FIRST): Guarantee personal state is durably persisted before any delete.
  if (backupChanged || !existingBak) {
    const payload: IdeVscdbBackupPayload = { version: 1, dbs: [...byPath.values()] };
    const serialized = JSON.stringify(payload, null, 2) + "\n";
    const snap = writeIsolatedBackup(stateDir, "ide_vscdb_auth.json.bak", serialized);
    const supersededBackup = resolveSafeBackupPath(stateDir, prev?.backupRelPath);
    manifest.files.ide_vscdb = {
      existedBefore: true,
      backedUp: true,
      backupRelPath: snap.relPath,
      backupHash: snap.hash,
    };
    writeManifest(stateDir, manifest);
    if (supersededBackup) {
      cleanupSessionBackupFile(stateDir, supersededBackup);
    }
  }

  // Phase 3 (DELETE): Clear live auth rows so --refresh-token cleanly exchanges into seat auth.
  for (const item of pendingDeletes) {
    const adapter = openItemTableAdapter(item.dbPath);
    if (!adapter) continue;
    try {
      for (const key of item.keys) {
        adapter.delete(key);
      }
    } catch {
      // Degrade gracefully on locked/corrupt DB without blocking desktop launch.
    } finally {
      adapter.close();
    }
  }
}

export interface RestoreIdeVscdbOptions {
  openAdapter?: (dbPath: string) => ItemTableAdapter | null;
}

export function restoreIdeVscdbEntry(
  _homeDir: string,
  stateDir: string,
  vscdbEntry: ManagedFileEntry,
  _platform: NodeJS.Platform | undefined,
  _env: Record<string, string | undefined>,
  backupsToRemove: string[],
  res: RestoreResult,
  opts?: RestoreIdeVscdbOptions,
): void {
  const verifiedBak = readVerifiedBackup(stateDir, vscdbEntry);
  if (!verifiedBak) return;

  const payload = parseBackupPayload(verifiedBak.raw);
  if (!payload) {
    backupsToRemove.push(verifiedBak.path);
    return;
  }

  const openAdapter = opts?.openAdapter ?? openItemTableAdapter;
  let restoredAny = false;
  let clearedAny = false;
  let pendingRetry = false;

  for (const dbEntry of payload.dbs) {
    if (!existsSync(dbEntry.dbPath)) continue;
    const adapter = openAdapter(dbEntry.dbPath);
    if (!adapter) {
      pendingRetry = true;
      continue;
    }
    try {
      if (!adapter.hasItemTable()) continue;
      for (const [key, snap] of Object.entries(dbEntry.rows)) {
        if (snap.present) {
          const val: string | Uint8Array =
            snap.encoding === "base64" && typeof snap.value === "string"
              ? Buffer.from(snap.value, "base64")
              : (snap.value ?? "");
          adapter.set(key, val);
          restoredAny = true;
        } else {
          if (adapter.delete(key)) {
            clearedAny = true;
          }
        }
      }
    } catch {
      // Keep the backup intact when SQLite is busy/locked/read-only so a subsequent restore retries cleanly.
      pendingRetry = true;
    } finally {
      adapter.close();
    }
  }

  if (restoredAny) res.restoredIdeVscdb = true;
  if (clearedAny) res.clearedIdeVscdb = true;
  res.ideVscdbBackupRetained = pendingRetry;
  if (!pendingRetry) {
    backupsToRemove.push(verifiedBak.path);
  }
}
