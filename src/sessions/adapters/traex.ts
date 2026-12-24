import { existsSync, readFileSync, type Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  readVscodeWorkspaceCwd,
  readVscodeWorkspaceCwdSync,
  resolveTraeUserDirs,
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
  decodeTraeSqliteEntryId,
  encodeTraeSqliteEntryId,
  extractTraeCwd,
  parseTraeDesktopJsonPayload,
  parseTraexSessionText,
  safeJsonParse,
} from "./traex-parser";

export {
  PARSER_VERSION,
  decodeTraeSqliteEntryId,
  encodeTraeSqliteEntryId,
  parseTraexSessionText,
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

interface TraeExtractedSession {
  subId: string;
  payload: Record<string, any>;
  /** Present when resolved from a companion disk JSON file (Case 2) so discovery uses the physical path directly. */
  diskFilePath?: string;
}

/**
 * Extracts concrete session records (with actual conversation items) from Trae / Trae CN
 * `ItemTable` JSON blobs (`chat.ChatSessionStore.index`, `memento/interactive-session`,
 * `icube.*`, `trae.*`, `composer.composerData`, etc.).
 * Empty shell index entries without real messages are strictly omitted.
 */
function extractTraeSessionsFromItemValue(
  rowKey: string,
  parsed: unknown,
  dbDir: string,
  db: NonNullable<ReturnType<typeof openSqliteReadonly>>,
): TraeExtractedSession[] {
  if (!parsed || typeof parsed !== "object") return [];
  const results: TraeExtractedSession[] = [];

  if (rowKey === "chat.ChatSessionStore.index" && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, any>;
    const entries = obj.entries && typeof obj.entries === "object" ? obj.entries : {};
    for (const [entryKey, rawEntry] of Object.entries(entries as Record<string, any>)) {
      if (!rawEntry || typeof rawEntry !== "object" || rawEntry.isEmpty === true) continue;
      const sessionId = String(rawEntry.sessionId ?? rawEntry.id ?? entryKey).trim();
      if (!sessionId) continue;

      // Case 1: Inline messages/requests/turns embedded directly in index entry
      if (
        Array.isArray(rawEntry.requests) ||
        Array.isArray(rawEntry.messages) ||
        Array.isArray(rawEntry.turns) ||
        Array.isArray(rawEntry.conversation) ||
        Array.isArray(rawEntry.bubbles)
      ) {
        results.push({ subId: sessionId, payload: { id: sessionId, ...rawEntry } });
        continue;
      }

      // Case 2: Companion chatSessions/<sessionId>.json beside state.vscdb — stop here and skip Case 3!
      let matchedDisk = false;
      for (const candidateFile of [
        join(dbDir, "chatSessions", `${sessionId}.json`),
        join(dbDir, "emptyWindowChatSessions", `${sessionId}.json`),
      ]) {
        if (existsSync(candidateFile)) {
          try {
            const diskData = safeJsonParse(readFileSync(candidateFile, "utf8")) as Record<string, any> | null;
            if (diskData && typeof diskData === "object") {
              results.push({
                subId: sessionId,
                diskFilePath: candidateFile,
                payload: {
                  title: rawEntry.title,
                  lastMessageDate: rawEntry.lastMessageDate,
                  ...diskData,
                  id: sessionId,
                },
              });
              matchedDisk = true;
              break;
            }
          } catch {}
        }
      }
      if (matchedDisk) continue;

      // Case 3: Companion detail key inside the same ItemTable (e.g. chat.session.<id>)
      try {
        const detailRow = db
          .query(
            "SELECT value FROM ItemTable WHERE key = ? OR key = ? LIMIT 1",
          )
          .get(`chat.session.${sessionId}`, `chatSession.${sessionId}`) as { value?: unknown } | null;
        const detailObj = safeJsonParse(decodeSqliteValue(detailRow?.value)) as Record<string, any> | null;
        if (detailObj && typeof detailObj === "object") {
          results.push({
            subId: sessionId,
            payload: {
              title: rawEntry.title,
              lastMessageDate: rawEntry.lastMessageDate,
              ...detailObj,
              id: sessionId,
            },
          });
        }
      } catch {}
    }
    return results;
  }

  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, any>;
      const subId = String(obj.sessionId ?? obj.composerId ?? obj.id ?? `${rowKey}-${i}`).trim();
      if (subId) results.push({ subId, payload: obj });
    }
    return results;
  }

  const obj = parsed as Record<string, any>;
  for (const field of ["sessions", "allComposers", "conversations", "history", "tabs"]) {
    const container = obj[field];
    if (Array.isArray(container) && container.length > 0) {
      for (let i = 0; i < container.length; i++) {
        const item = container[i];
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, any>;
        const subId = String(
          rec.sessionId ?? rec.composerId ?? rec.tabId ?? rec.id ?? `${rowKey}-${i}`,
        ).trim();
        if (subId) results.push({ subId, payload: rec });
      }
      if (results.length > 0) return results;
    }
  }

  if (
    Array.isArray(obj.requests) ||
    Array.isArray(obj.messages) ||
    Array.isArray(obj.turns) ||
    Array.isArray(obj.conversation) ||
    Array.isArray(obj.bubbles)
  ) {
    const subId = String(obj.sessionId ?? obj.composerId ?? obj.id ?? rowKey).trim();
    if (subId) results.push({ subId, payload: obj });
  }

  return results;
}

/**
 * Discovers Trae & Trae CN Desktop IDE sessions from `globalStorage/state.vscdb`,
 * `workspaceStorage/<hash>/state.vscdb`, and companion `chatSessions/<id>.json` files.
 * Automatically skips empty shell entries with no actual conversation content.
 */
export async function discoverTraeDesktopSessions(
  home = homedir(),
): Promise<SessionIndexCandidate[]> {
  const userDirs = resolveTraeUserDirs(home);
  const candidates: SessionIndexCandidate[] = [];
  const seenPaths = new Set<string>();
  const seenSessionIds = new Set<string>();

  const scanStateVscdb = async (dbPath: string, cwd?: string): Promise<void> => {
    if (!existsSync(dbPath)) return;
    let walStat;
    try {
      walStat = await statSqliteWithWal(dbPath);
    } catch {
      return;
    }
    const db = openSqliteReadonly(dbPath);
    if (!db) return;
    try {
      if (!hasSqliteTable(db, "ItemTable")) return;
      const rows = db
        .query(
          `SELECT key, value FROM ItemTable WHERE
             key = 'chat.ChatSessionStore.index'
             OR key = 'composer.composerData'
             OR lower(key) LIKE '%interactive-session%'
             OR lower(key) LIKE '%chatsession%'
             OR lower(key) LIKE '%icube%chat%'
             OR lower(key) LIKE '%trae%chat%'`,
        )
        .all() as Array<{ key?: unknown; value?: unknown }>;

      const dbDir = dirname(dbPath);
      for (const row of rows) {
        const rowKey = typeof row.key === "string" ? row.key.trim() : "";
        if (!rowKey) continue;
        const parsedVal = safeJsonParse(decodeSqliteValue(row.value));
        const extracted = extractTraeSessionsFromItemValue(rowKey, parsedVal, dbDir, db);
        for (const item of extracted) {
          if (seenSessionIds.has(item.subId)) continue;

          // Case 2: Companion disk JSON file -> register directly as a plain file candidate (no virtual wrapper)
          if (item.diskFilePath) {
            if (seenPaths.has(item.diskFilePath)) continue;
            try {
              const fileStat = await stat(item.diskFilePath);
              if (fileStat.size === 0) continue;
              const validated = parseTraeDesktopJsonPayload(
                item.payload,
                item.diskFilePath,
                cwd,
                { mtimeMs: fileStat.mtimeMs },
              );
              if (!validated) continue;
              seenPaths.add(item.diskFilePath);
              seenSessionIds.add(item.subId);
              candidates.push({
                source: "traex",
                path: item.diskFilePath,
                size: fileStat.size,
                mtimeMs: fileStat.mtimeMs,
                cwd: validated.session.cwd ?? cwd,
                title: validated.session.title,
              });
            } catch {}
            continue;
          }

          const virtualPath = encodeVirtualSourcePath(
            dbPath,
            encodeTraeSqliteEntryId(rowKey, item.subId),
          );
          if (seenPaths.has(virtualPath)) continue;
          const normalizedText = JSON.stringify({
            format: "trae-desktop-v1",
            id: item.subId,
            cwd,
            ...item.payload,
          });
          // Validate real conversation content exists and pass `candidate.text` directly (zero re-open)
          const validated = parseTraeDesktopJsonPayload(
            { format: "trae-desktop-v1", id: item.subId, cwd, ...item.payload },
            virtualPath,
            cwd,
            { mtimeMs: walStat.mtimeMs },
          );
          if (!validated) continue;
          seenPaths.add(virtualPath);
          seenSessionIds.add(item.subId);
          candidates.push({
            source: "traex",
            path: virtualPath,
            text: normalizedText,
            size: computeVirtualEntrySizeFingerprint(normalizedText),
            mtimeMs: validated.session.updatedAt || walStat.mtimeMs,
            cwd: validated.session.cwd ?? cwd,
            title: validated.session.title,
          });
        }
      }
    } catch {
      // Ignore corrupt or locked SQLite files
    } finally {
      closeSqliteQuietly(db);
    }
  };

  for (const userDir of userDirs) {
    if (!existsSync(userDir)) continue;

    // 1) workspaceStorage/* (preferred first because workspace.json provides accurate cwd)
    const wsRoot = join(userDir, "workspaceStorage");
    let wsEntries: Dirent[] = [];
    try {
      wsEntries = await readdir(wsRoot, { withFileTypes: true });
    } catch {
      wsEntries = [];
    }

    for (const wsEntry of wsEntries) {
      if (!wsEntry.isDirectory()) continue;
      const wsDir = join(wsRoot, wsEntry.name);
      const cwd = await readVscodeWorkspaceCwd(wsDir);
      await scanStateVscdb(join(wsDir, "state.vscdb"), cwd);

      const chatDir = join(wsDir, "chatSessions");
      try {
        const files = await readdir(chatDir, { withFileTypes: true });
        for (const f of files) {
          if (!f.isFile() || !f.name.endsWith(".json")) continue;
          const filePath = join(chatDir, f.name);
          const sessionId = f.name.slice(0, -5);
          if (seenPaths.has(filePath) || seenSessionIds.has(sessionId)) continue;
          try {
            const info = await stat(filePath);
            if (info.size === 0) continue;
            seenPaths.add(filePath);
            seenSessionIds.add(sessionId);
            candidates.push({
              source: "traex",
              path: filePath,
              size: info.size,
              mtimeMs: info.mtimeMs,
              cwd,
            });
          } catch {}
        }
      } catch {}
    }

    // 2) globalStorage/state.vscdb
    await scanStateVscdb(join(userDir, "globalStorage", "state.vscdb"), undefined);
  }

  return candidates;
}

export function readSingleTraeSqliteEntry(dbPath: string, entryId: string): string | null {
  const decoded = decodeTraeSqliteEntryId(entryId);
  if (!decoded) return null;

  const db = openSqliteReadonly(dbPath);
  if (!db) return null;
  try {
    if (!hasSqliteTable(db, "ItemTable")) return null;
    const row = db
      .query("SELECT value FROM ItemTable WHERE key = ? LIMIT 1")
      .get(decoded.rowKey) as { value?: unknown } | null;
    const parsedVal = safeJsonParse(decodeSqliteValue(row?.value));
    if (!parsedVal) return null;
    const dbDir = dirname(dbPath);
    const extracted = extractTraeSessionsFromItemValue(decoded.rowKey, parsedVal, dbDir, db);
    // Strict subId match — NEVER silently fall back to extracted[0] when subId was deleted/missing
    const matched =
      decoded.subId !== undefined
        ? extracted.find((e) => e.subId === decoded.subId)
        : extracted[0];
    if (!matched) return null;
    const cwd = readVscodeWorkspaceCwdSync(dbDir) ?? extractTraeCwd(matched.payload);
    return JSON.stringify({
      format: "trae-desktop-v1",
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
