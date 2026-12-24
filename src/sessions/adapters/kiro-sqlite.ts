import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileUriToLocalPath, resolveKiroDataDirs } from "../ide-paths";
import type { SessionIndexCandidate } from "../indexer";
import { timestampMs } from "../parser-utils";
import {
  closeSqliteQuietly,
  computeVirtualEntrySizeFingerprint,
  decodeSqliteValue,
  encodeVirtualSourcePath,
  openSqliteReadonly,
  statSqliteWithWal,
} from "../sqlite-source";

const MAX_KIRO_CONVERSATIONS = 100;

export function safeJsonParse(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function hasSqliteTable(
  db: ReturnType<typeof openSqliteReadonly>,
  tableName: string,
): boolean {
  if (!db) return false;
  try {
    const row = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName);
    return Boolean(row);
  } catch {
    return false;
  }
}

export function normalizeTs(value: unknown): number | undefined {
  const ts = timestampMs(value);
  if (ts === undefined) return undefined;
  if (ts > 0 && ts < 1_000_000_000_000) return ts * 1000;
  return ts;
}

export function cwdFromKiroKey(rawKey: unknown): string | undefined {
  if (typeof rawKey !== "string") return undefined;
  const trimmed = rawKey.trim();
  if (!trimmed) return undefined;
  return fileUriToLocalPath(trimmed);
}

/**
 * Discovers Kiro CLI conversations from `kiro-cli/data.sqlite3` (`conversations_v2` and legacy `conversations`).
 * Isolates each table query in its own `try/catch`, uses WAL-aware stats, and populates
 * per-entry `candidate.text` + deterministic fingerprints in a single read-only connection.
 */
export async function discoverKiroSessions(home = homedir()): Promise<SessionIndexCandidate[]> {
  const dataDirs = resolveKiroDataDirs(home);
  const candidates: SessionIndexCandidate[] = [];
  const seenIds = new Set<string>();

  for (const dataDir of dataDirs) {
    const dbPath = join(dataDir, "data.sqlite3");
    if (!existsSync(dbPath)) continue;

    let walStat;
    try {
      walStat = await statSqliteWithWal(dbPath);
    } catch {
      continue;
    }

    const db = openSqliteReadonly(dbPath);
    if (!db) continue;
    try {
      // Independent try/catch for conversations_v2 so schema issues never block legacy `conversations`
      try {
        if (hasSqliteTable(db, "conversations_v2")) {
          const rows = db
            .query(
              "SELECT key, conversation_id, value, created_at, updated_at FROM conversations_v2 ORDER BY updated_at DESC LIMIT ?",
            )
            .all(MAX_KIRO_CONVERSATIONS) as Array<{
            key?: unknown;
            conversation_id?: unknown;
            value?: unknown;
            created_at?: unknown;
            updated_at?: unknown;
          }>;

          for (const row of rows) {
            const convId =
              typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
            const key = typeof row.key === "string" ? row.key.trim() : "";
            const rawValue = decodeSqliteValue(row.value);
            if (!rawValue || !rawValue.trim()) continue;
            const valueObj = safeJsonParse(rawValue);
            if (!valueObj || typeof valueObj !== "object") continue;

            const entryId = convId ? `v2:${convId}` : key ? `v2key:${key}` : "";
            if (!entryId) continue;
            const dedupeId = convId || key;
            if (seenIds.has(dedupeId)) continue;
            seenIds.add(dedupeId);

            const createdAt = normalizeTs(row.created_at);
            const updatedAt = normalizeTs(row.updated_at);
            const normalizedText = JSON.stringify({
              format: "kiro-conversation-v1",
              conversationId: dedupeId,
              key: key || undefined,
              createdAt,
              updatedAt,
              value: valueObj,
            });

            candidates.push({
              source: "kiro",
              path: encodeVirtualSourcePath(dbPath, entryId),
              text: normalizedText,
              size: computeVirtualEntrySizeFingerprint(normalizedText),
              mtimeMs: updatedAt ?? createdAt ?? walStat.mtimeMs,
              cwd: cwdFromKiroKey(key),
            });
          }
        }
      } catch {
        // Ignore incompatible/corrupt conversations_v2 schema
      }

      // Independent try/catch for legacy `conversations` table
      try {
        if (hasSqliteTable(db, "conversations")) {
          const rows = db
            .query("SELECT key, value FROM conversations LIMIT ?")
            .all(MAX_KIRO_CONVERSATIONS) as Array<{ key?: unknown; value?: unknown }>;

          for (const row of rows) {
            const key = typeof row.key === "string" ? row.key.trim() : "";
            const rawValue = decodeSqliteValue(row.value);
            if (!key || !rawValue || !rawValue.trim()) continue;
            const parsedVal = safeJsonParse(rawValue) as Record<string, any> | null;
            if (!parsedVal || typeof parsedVal !== "object") continue;
            const convId =
              typeof parsedVal.conversation_id === "string" && parsedVal.conversation_id.trim()
                ? parsedVal.conversation_id.trim()
                : key;
            if (seenIds.has(convId) || seenIds.has(key)) continue;
            seenIds.add(convId);
            seenIds.add(key);

            const normalizedText = JSON.stringify({
              format: "kiro-conversation-v1",
              conversationId: convId,
              key,
              value: parsedVal,
            });
            const entryTs = normalizeTs(parsedVal.updated_at ?? parsedVal.updatedAt);

            candidates.push({
              source: "kiro",
              path: encodeVirtualSourcePath(dbPath, `v1:${key}`),
              text: normalizedText,
              size: computeVirtualEntrySizeFingerprint(normalizedText),
              mtimeMs: entryTs ?? walStat.mtimeMs,
              cwd: cwdFromKiroKey(key),
            });
          }
        }
      } catch {
        // Ignore incompatible/corrupt legacy conversations table
      }
    } finally {
      closeSqliteQuietly(db);
    }
  }

  return candidates;
}

export function readSingleKiroSqliteEntry(dbPath: string, entryId: string): string | null {
  const db = openSqliteReadonly(dbPath);
  if (!db) return null;
  try {
    if (entryId.startsWith("v2:")) {
      const convId = entryId.slice("v2:".length);
      if (!hasSqliteTable(db, "conversations_v2")) return null;
      const row = db
        .query(
          "SELECT key, conversation_id, value, created_at, updated_at FROM conversations_v2 WHERE conversation_id = ? LIMIT 1",
        )
        .get(convId) as Record<string, unknown> | null;
      if (!row) return null;
      const valueObj = safeJsonParse(decodeSqliteValue(row.value));
      if (!valueObj) return null;
      return JSON.stringify({
        format: "kiro-conversation-v1",
        conversationId: convId,
        key: typeof row.key === "string" ? row.key : undefined,
        createdAt: normalizeTs(row.created_at),
        updatedAt: normalizeTs(row.updated_at),
        value: valueObj,
      });
    }

    if (entryId.startsWith("v2key:")) {
      const key = entryId.slice("v2key:".length);
      if (!hasSqliteTable(db, "conversations_v2")) return null;
      const row = db
        .query(
          "SELECT key, conversation_id, value, created_at, updated_at FROM conversations_v2 WHERE key = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(key) as Record<string, unknown> | null;
      if (!row) return null;
      const valueObj = safeJsonParse(decodeSqliteValue(row.value));
      if (!valueObj) return null;
      return JSON.stringify({
        format: "kiro-conversation-v1",
        conversationId: typeof row.conversation_id === "string" ? row.conversation_id : key,
        key,
        createdAt: normalizeTs(row.created_at),
        updatedAt: normalizeTs(row.updated_at),
        value: valueObj,
      });
    }

    if (entryId.startsWith("v1:")) {
      const key = entryId.slice("v1:".length);
      if (!hasSqliteTable(db, "conversations")) return null;
      const row = db
        .query("SELECT key, value FROM conversations WHERE key = ? LIMIT 1")
        .get(key) as { key?: unknown; value?: unknown } | null;
      if (!row) return null;
      const valueObj = safeJsonParse(decodeSqliteValue(row.value));
      if (!valueObj) return null;
      return JSON.stringify({
        format: "kiro-conversation-v1",
        conversationId:
          typeof (valueObj as Record<string, any>).conversation_id === "string"
            ? (valueObj as Record<string, any>).conversation_id
            : key,
        key,
        value: valueObj,
      });
    }

    return null;
  } catch {
    return null;
  } finally {
    closeSqliteQuietly(db);
  }
}
