import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  readVscodeWorkspaceCwd,
  readVscodeWorkspaceCwdSync,
  resolveWindsurfUserDirs,
} from "../ide-paths";
import type { SessionIndexCandidate } from "../indexer";
import {
  closeSqliteQuietly,
  computeVirtualEntrySizeFingerprint,
  decodeSqliteValue,
  encodeVirtualSourcePath,
  openSqliteReadonly,
  statSqliteWithWal,
} from "../sqlite-source";
import {
  PARSER_VERSION,
  decodeWindsurfSqliteEntryId,
  encodeWindsurfSqliteEntryId,
  extractWindsurfCwd,
  parseWindsurfSessionText,
  safeJsonParse,
} from "./windsurf-parser";

export {
  PARSER_VERSION,
  decodeWindsurfSqliteEntryId,
  encodeWindsurfSqliteEntryId,
  parseWindsurfSessionText,
};

function hasSqliteTable(db: ReturnType<typeof openSqliteReadonly>, tableName: string): boolean {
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

function isJsonOrJsonlFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pb")) return false;
  return lower.endsWith(".json") || lower.endsWith(".jsonl");
}

function extractCollectionEntries(
  parsed: unknown,
  rowKey: string,
): Array<{ subId: string; payload: Record<string, any> }> {
  if (!parsed || typeof parsed !== "object") return [];
  if (Array.isArray(parsed)) {
    const out: Array<{ subId: string; payload: Record<string, any> }> = [];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, any>;
      const subId = String(
        obj.cascadeId ?? obj.trajectoryId ?? obj.sessionId ?? obj.id ?? `${rowKey}-${i}`,
      ).trim();
      if (subId) out.push({ subId, payload: obj });
    }
    return out;
  }

  const obj = parsed as Record<string, any>;
  for (const field of ["cascades", "conversations", "trajectories", "sessions", "tabs"]) {
    const container = obj[field];
    if (Array.isArray(container) && container.length > 0) {
      return extractCollectionEntries(container, `${rowKey}-${field}`);
    }
    if (container && typeof container === "object" && !Array.isArray(container)) {
      const out: Array<{ subId: string; payload: Record<string, any> }> = [];
      for (const [k, v] of Object.entries(container as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const entry = v as Record<string, any>;
        const subId = String(entry.cascadeId ?? entry.trajectoryId ?? entry.sessionId ?? entry.id ?? k).trim();
        if (subId) out.push({ subId, payload: { id: subId, ...entry } });
      }
      if (out.length > 0) return out;
    }
  }

  // Single-session object
  if (
    Array.isArray(obj.messages) ||
    Array.isArray(obj.steps) ||
    Array.isArray(obj.turns) ||
    Array.isArray(obj.conversation) ||
    Array.isArray(obj.bubbles)
  ) {
    const subId = String(
      obj.cascadeId ?? obj.trajectoryId ?? obj.sessionId ?? obj.id ?? rowKey,
    ).trim();
    return subId ? [{ subId, payload: obj }] : [];
  }

  return [];
}

/**
 * Discovers Windsurf Cascade JSON/JSONL files under `~/.codeium/windsurf/cascade/`
 * (explicitly skipping binary `.pb` files) and workspace SQLite chat/cascade entries.
 */
export async function discoverWindsurfSessions(home = homedir()): Promise<SessionIndexCandidate[]> {
  const candidates: SessionIndexCandidate[] = [];
  const seenPaths = new Set<string>();

  // 1) ~/.codeium/windsurf/cascade/*.json / *.jsonl (skip .pb binaries)
  const cascadeDir = join(home, ".codeium", "windsurf", "cascade");
  if (existsSync(cascadeDir)) {
    try {
      const entries = await readdir(cascadeDir, { withFileTypes: true });
      await Promise.all(
        entries.map(async (entry) => {
          if (!entry.isFile() || !isJsonOrJsonlFile(entry.name)) return;
          const filePath = join(cascadeDir, entry.name);
          if (seenPaths.has(filePath)) return;
          seenPaths.add(filePath);
          try {
            const info = await stat(filePath);
            if (info.size === 0) return;
            candidates.push({
              source: "windsurf",
              path: filePath,
              size: info.size,
              mtimeMs: info.mtimeMs,
            });
          } catch {}
        }),
      );
    } catch {}
  }

  // 2) Windsurf/User/workspaceStorage/<hash>/state.vscdb ItemTable entries
  const userDirs = resolveWindsurfUserDirs(home);
  for (const userDir of userDirs) {
    const wsRoot = join(userDir, "workspaceStorage");
    let wsEntries;
    try {
      wsEntries = await readdir(wsRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const wsEntry of wsEntries) {
      if (!wsEntry.isDirectory()) continue;
      const wsDir = join(wsRoot, wsEntry.name);
      const dbPath = join(wsDir, "state.vscdb");
      if (!existsSync(dbPath)) continue;
      const cwd = await readVscodeWorkspaceCwd(wsDir);

      let walStat;
      try {
        walStat = await statSqliteWithWal(dbPath);
      } catch {
        continue;
      }

      const db = openSqliteReadonly(dbPath);
      if (!db) continue;
      try {
        if (!hasSqliteTable(db, "ItemTable")) continue;
        const rows = db
          .query(
            "SELECT key, value FROM ItemTable WHERE lower(key) LIKE '%cascade%' OR lower(key) LIKE '%chat%' OR lower(key) LIKE '%codeium%'",
          )
          .all() as Array<{ key?: unknown; value?: unknown }>;

        for (const row of rows) {
          const rowKey = typeof row.key === "string" ? row.key.trim() : "";
          if (!rowKey) continue;
          const parsed = safeJsonParse(decodeSqliteValue(row.value));
          const items = extractCollectionEntries(parsed, rowKey);
          for (const item of items) {
            const virtualPath = encodeVirtualSourcePath(
              dbPath,
              encodeWindsurfSqliteEntryId(rowKey, item.subId),
            );
            if (seenPaths.has(virtualPath)) continue;
            const normalizedText = JSON.stringify({
              format: "windsurf-cascade-v1",
              id: item.subId,
              cwd,
              ...item.payload,
            });
            // Verify real conversation messages exist and reuse normalizedText directly (zero re-open)
            const previewParsed = parseWindsurfSessionText(normalizedText, virtualPath, cwd, {
              mtimeMs: walStat.mtimeMs,
            });
            if (!previewParsed) continue;
            seenPaths.add(virtualPath);
            candidates.push({
              source: "windsurf",
              path: virtualPath,
              text: normalizedText,
              size: computeVirtualEntrySizeFingerprint(normalizedText),
              mtimeMs: previewParsed.session.updatedAt || walStat.mtimeMs,
              cwd: previewParsed.session.cwd ?? cwd,
              title: previewParsed.session.title,
            });
          }
        }
      } catch {
        // Ignore corrupt workspace DBs
      } finally {
        closeSqliteQuietly(db);
      }
    }
  }

  return candidates;
}

export function readSingleWindsurfSqliteEntry(dbPath: string, entryId: string): string | null {
  const decoded = decodeWindsurfSqliteEntryId(entryId);
  if (!decoded) return null;

  const db = openSqliteReadonly(dbPath);
  if (!db) return null;
  try {
    if (!hasSqliteTable(db, "ItemTable")) return null;
    const row = db
      .query("SELECT value FROM ItemTable WHERE key = ? LIMIT 1")
      .get(decoded.rowKey) as { value?: unknown } | null;
    const parsed = safeJsonParse(decodeSqliteValue(row?.value));
    if (!parsed) return null;
    const entries = extractCollectionEntries(parsed, decoded.rowKey);
    // Strict subId lookup — NEVER silently fall back to entries[0] when subId was deleted/missing
    const matched =
      decoded.subId !== undefined
        ? entries.find((e) => e.subId === decoded.subId)
        : entries[0];
    if (!matched) return null;
    const cwd = readVscodeWorkspaceCwdSync(dirname(dbPath)) ?? extractWindsurfCwd(matched.payload);
    return JSON.stringify({
      format: "windsurf-cascade-v1",
      id: matched.subId,
      cwd,
      ...matched.payload,
    });
  } catch {
    return null;
  } finally {
    closeSqliteQuietly(db);
  }
}
