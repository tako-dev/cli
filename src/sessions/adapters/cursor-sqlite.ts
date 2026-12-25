import { existsSync, readdirSync, type Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  readVscodeWorkspaceCwd,
  readVscodeWorkspaceCwdSync,
  resolveCursorUserDirs,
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
  CURSOR_WORKSPACE_CACHE_TTL_MS,
  MAX_CURSOR_COMPOSERS,
  buildNormalizedCursorPayload,
  extractCursorDataCwd,
  getBubbleSortTimestamp,
  hasSqliteTable,
  normalizeCursorTimestamp,
  safeJsonParse,
} from "./cursor-helpers";

interface CursorWorkspaceMeta {
  cwd?: string;
  title?: string;
  updatedAt?: number;
}

interface CursorWorkspaceCacheEntry {
  at: number;
  composerMeta: Map<string, CursorWorkspaceMeta>;
  workspaceDirs: Array<{ dir: string; dbPath: string; cwd?: string }>;
}

const cursorWorkspaceCache = new Map<string, CursorWorkspaceCacheEntry>();

export function clearCursorWorkspaceCache(): void {
  cursorWorkspaceCache.clear();
}

function readWorkspaceComposerMetaFromDb(
  dbPath: string,
  cwd: string | undefined,
  composerMeta: Map<string, CursorWorkspaceMeta>,
): void {
  if (!existsSync(dbPath)) return;
  const db = openSqliteReadonly(dbPath);
  if (!db) return;
  try {
    if (!hasSqliteTable(db, "ItemTable")) return;
    const row = db
      .query("SELECT value FROM ItemTable WHERE key = 'composer.composerData' LIMIT 1")
      .get() as { value?: unknown } | null;
    const parsed = safeJsonParse(decodeSqliteValue(row?.value)) as Record<string, any> | null;
    const allComposers = Array.isArray(parsed?.allComposers) ? parsed.allComposers : [];
    for (const comp of allComposers) {
      const id = typeof comp?.composerId === "string" ? comp.composerId.trim() : "";
      if (!id) continue;
      const updatedAt = normalizeCursorTimestamp(comp.lastUpdatedAt ?? comp.updatedAt ?? comp.createdAt);
      const title = typeof comp.name === "string" && comp.name.trim() ? comp.name.trim() : undefined;
      const prev = composerMeta.get(id);
      if (!prev || (cwd && !prev.cwd) || (updatedAt ?? 0) > (prev.updatedAt ?? 0)) {
        composerMeta.set(id, {
          cwd: cwd ?? prev?.cwd,
          title: title ?? prev?.title,
          updatedAt: updatedAt ?? prev?.updatedAt,
        });
      }
    }
  } catch {
    // Ignore corrupt workspace DBs
  } finally {
    closeSqliteQuietly(db);
  }
}

/**
 * Scans `<userDir>/workspaceStorage/*` (cached for 30s) to correlate Cursor `composerId` -> workspace `cwd` / title.
 */
async function collectCursorWorkspaceComposerMap(
  userDir: string,
): Promise<CursorWorkspaceCacheEntry> {
  const now = Date.now();
  const cached = cursorWorkspaceCache.get(userDir);
  if (cached && now - cached.at < CURSOR_WORKSPACE_CACHE_TTL_MS) {
    return cached;
  }

  const composerMeta = new Map<string, CursorWorkspaceMeta>();
  const workspaceDirs: Array<{ dir: string; dbPath: string; cwd?: string }> = [];
  const wsRoot = join(userDir, "workspaceStorage");
  let entries: Dirent[] = [];
  try {
    entries = await readdir(wsRoot, { withFileTypes: true });
  } catch {
    const empty: CursorWorkspaceCacheEntry = { at: now, composerMeta, workspaceDirs };
    cursorWorkspaceCache.set(userDir, empty);
    return empty;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(wsRoot, entry.name);
    const dbPath = join(dir, "state.vscdb");
    const cwd = await readVscodeWorkspaceCwd(dir);
    workspaceDirs.push({ dir, dbPath, cwd });
    readWorkspaceComposerMetaFromDb(dbPath, cwd, composerMeta);
  }

  const result: CursorWorkspaceCacheEntry = { at: now, composerMeta, workspaceDirs };
  cursorWorkspaceCache.set(userDir, result);
  return result;
}

function getCursorWorkspaceCwdCachedSync(userDir: string, composerId: string): string | undefined {
  const now = Date.now();
  let entry = cursorWorkspaceCache.get(userDir);
  if (!entry || now - entry.at >= CURSOR_WORKSPACE_CACHE_TTL_MS) {
    const composerMeta = new Map<string, CursorWorkspaceMeta>();
    const workspaceDirs: Array<{ dir: string; dbPath: string; cwd?: string }> = [];
    const wsRoot = join(userDir, "workspaceStorage");
    if (existsSync(wsRoot)) {
      let dirEntries: Dirent[] = [];
      try {
        dirEntries = readdirSync(wsRoot, { withFileTypes: true });
      } catch {}
      for (const d of dirEntries) {
        if (!d.isDirectory()) continue;
        const dir = join(wsRoot, d.name);
        const dbPath = join(dir, "state.vscdb");
        const cwd = readVscodeWorkspaceCwdSync(dir);
        workspaceDirs.push({ dir, dbPath, cwd });
        readWorkspaceComposerMetaFromDb(dbPath, cwd, composerMeta);
      }
    }
    entry = { at: now, composerMeta, workspaceDirs };
    cursorWorkspaceCache.set(userDir, entry);
  }
  return entry.composerMeta.get(composerId)?.cwd;
}

function loadGlobalComposerBubbles(
  db: NonNullable<ReturnType<typeof openSqliteReadonly>>,
  composerId: string,
  composerData: Record<string, any>,
): Record<string, any>[] {
  if (Array.isArray(composerData.conversation) && composerData.conversation.length > 0) {
    return composerData.conversation.filter((b: unknown) => Boolean(b && typeof b === "object"));
  }
  const bubbles: Record<string, any>[] = [];
  const headers = Array.isArray(composerData.fullConversationHeadersOnly)
    ? composerData.fullConversationHeadersOnly
    : [];
  if (headers.length > 0) {
    const stmt = db.query("SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1");
    for (const hdr of headers) {
      const bubbleId = typeof hdr?.bubbleId === "string" ? hdr.bubbleId.trim() : "";
      if (!bubbleId) continue;
      const row = stmt.get(`bubbleId:${composerId}:${bubbleId}`) as { value?: unknown } | null;
      const parsed = safeJsonParse(decodeSqliteValue(row?.value));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, any>;
        if (obj.type === undefined && hdr.type !== undefined) {
          obj.type = hdr.type;
        }
        bubbles.push(obj);
      }
    }
    if (bubbles.length > 0) return bubbles;
  }

  // Fallback: B-Tree index range scan (`:` -> `;`) without ORDER BY rowid;
  // sort stably by bubble timestamp (with key tiebreaker) to support WITHOUT ROWID & in-place updates.
  try {
    const prefixStart = `bubbleId:${composerId}:`;
    const prefixEnd = `bubbleId:${composerId};`;
    const rows = db
      .query("SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?")
      .all(prefixStart, prefixEnd) as Array<{ key?: unknown; value?: unknown }>;
    const keyed: Array<{ key: string; ts: number | undefined; idx: number; bubble: Record<string, any> }> = [];
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx];
      const key = typeof row.key === "string" ? row.key : "";
      const parsed = safeJsonParse(decodeSqliteValue(row.value));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const bubble = parsed as Record<string, any>;
        keyed.push({ key, ts: getBubbleSortTimestamp(bubble), idx, bubble });
      }
    }
    keyed.sort((a, b) => {
      if (a.ts !== undefined && b.ts !== undefined && a.ts !== b.ts) {
        return a.ts - b.ts;
      }
      if (a.ts !== undefined && b.ts === undefined) return -1;
      if (a.ts === undefined && b.ts !== undefined) return 1;
      if (a.key !== b.key) return a.key < b.key ? -1 : 1;
      return a.idx - b.idx;
    });
    for (const item of keyed) {
      bubbles.push(item.bubble);
    }
  } catch {}
  return bubbles;
}

/**
 * Discovers Cursor sessions across macOS/Windows/Linux Cursor `User/` directories.
 * Uses indexed B-Tree prefix range scans (`>= 'composerData:' AND < 'composerData;'`),
 * WAL-aware stats, per-entry content fingerprints, and single-open `candidate.text`
 * hydration so unchanged siblings never re-index or trigger repeated SQLite opens.
 */
export async function discoverCursorSessions(home = homedir()): Promise<SessionIndexCandidate[]> {
  const userDirs = resolveCursorUserDirs(home);
  const candidates: SessionIndexCandidate[] = [];
  const seenComposerIds = new Set<string>();

  for (const userDir of userDirs) {
    if (!existsSync(userDir)) continue;
    const { composerMeta, workspaceDirs } = await collectCursorWorkspaceComposerMap(userDir);
    const globalDbPath = join(userDir, "globalStorage", "state.vscdb");
    let foundInGlobal = false;

    if (existsSync(globalDbPath)) {
      let walStat;
      try {
        walStat = await statSqliteWithWal(globalDbPath);
      } catch {
        walStat = null;
      }
      const db = walStat ? openSqliteReadonly(globalDbPath) : null;
      if (db && walStat) {
        try {
          if (hasSqliteTable(db, "cursorDiskKV")) {
            const rows = db
              .query(
                "SELECT key, value FROM cursorDiskKV WHERE key >= 'composerData:' AND key < 'composerData;'",
              )
              .all() as Array<{ key?: unknown; value?: unknown }>;
            const checkBubbleStmt = db.query(
              "SELECT 1 FROM cursorDiskKV WHERE key >= ? AND key < ? LIMIT 1",
            );
            const entries: Array<{
              composerId: string;
              data: Record<string, any>;
              createdAt?: number;
              updatedAt: number;
              cwd?: string;
              title?: string;
            }> = [];

            for (const row of rows) {
              const key = typeof row.key === "string" ? row.key : "";
              const composerId = key.replace(/^composerData:/, "").trim();
              if (!composerId) continue;
              const data = safeJsonParse(decodeSqliteValue(row.value)) as Record<string, any> | null;
              if (!data || typeof data !== "object") continue;

              const hasInline = Array.isArray(data.conversation) && data.conversation.length > 0;
              const hasHeaders =
                Array.isArray(data.fullConversationHeadersOnly) &&
                data.fullConversationHeadersOnly.length > 0;
              const hasAnyBubble =
                hasInline ||
                hasHeaders ||
                Boolean(
                  checkBubbleStmt.get(`bubbleId:${composerId}:`, `bubbleId:${composerId};`),
                );
              if (!hasAnyBubble) continue;

              const wsMeta = composerMeta.get(composerId);
              const createdAt = normalizeCursorTimestamp(data.createdAt);
              const updatedAt =
                normalizeCursorTimestamp(data.lastUpdatedAt ?? data.updatedAt ?? data.createdAt) ??
                wsMeta?.updatedAt ??
                walStat.mtimeMs;
              const title =
                (typeof data.name === "string" && data.name.trim() ? data.name.trim() : undefined) ??
                wsMeta?.title;
              const cwd = wsMeta?.cwd ?? extractCursorDataCwd(data);
              entries.push({ composerId, data, createdAt, updatedAt, cwd, title });
            }

            entries.sort((a, b) => b.updatedAt - a.updatedAt);
            for (const item of entries.slice(0, MAX_CURSOR_COMPOSERS)) {
              if (seenComposerIds.has(item.composerId)) continue;
              const bubbles = loadGlobalComposerBubbles(db, item.composerId, item.data);
              if (bubbles.length === 0) continue;

              seenComposerIds.add(item.composerId);
              foundInGlobal = true;
              const normalizedText = buildNormalizedCursorPayload({
                id: item.composerId,
                title: item.title,
                cwd: item.cwd,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
                model: item.data.modelConfig?.modelName ?? item.data.model,
                bubbles,
              });
              candidates.push({
                source: "cursor",
                path: encodeVirtualSourcePath(globalDbPath, `kv:${item.composerId}`),
                text: normalizedText,
                size: computeVirtualEntrySizeFingerprint(normalizedText),
                mtimeMs: item.updatedAt,
                cwd: item.cwd,
                title: item.title,
              });
            }
          }
        } catch {
          // Tolerate busy/corrupt global DB and fall back to workspace DBs
        } finally {
          closeSqliteQuietly(db);
        }
      }
    }

    // Legacy Cursor fallback: workspaceStorage/<hash>/state.vscdb ItemTable
    if (!foundInGlobal) {
      for (const ws of workspaceDirs) {
        if (!existsSync(ws.dbPath)) continue;
        let walStat;
        try {
          walStat = await statSqliteWithWal(ws.dbPath);
        } catch {
          continue;
        }
        const db = openSqliteReadonly(ws.dbPath);
        if (!db) continue;
        try {
          if (!hasSqliteTable(db, "ItemTable")) continue;

          // 1) composer.composerData
          const compRow = db
            .query("SELECT value FROM ItemTable WHERE key = 'composer.composerData' LIMIT 1")
            .get() as { value?: unknown } | null;
          const compParsed = safeJsonParse(decodeSqliteValue(compRow?.value)) as Record<string, any> | null;
          const allComposers = Array.isArray(compParsed?.allComposers) ? compParsed.allComposers : [];
          for (const comp of allComposers) {
            const composerId = typeof comp?.composerId === "string" ? comp.composerId.trim() : "";
            const conv = Array.isArray(comp?.conversation) ? comp.conversation : [];
            if (!composerId || conv.length === 0 || seenComposerIds.has(composerId)) continue;
            seenComposerIds.add(composerId);
            const title = typeof comp.name === "string" && comp.name.trim() ? comp.name.trim() : undefined;
            const cwd = ws.cwd ?? extractCursorDataCwd(comp);
            const createdAt = normalizeCursorTimestamp(comp.createdAt);
            const updatedAt =
              normalizeCursorTimestamp(comp.lastUpdatedAt ?? comp.updatedAt ?? comp.createdAt) ??
              walStat.mtimeMs;
            const normalizedText = buildNormalizedCursorPayload({
              id: composerId,
              title,
              cwd,
              createdAt,
              updatedAt,
              model: comp.modelConfig?.modelName ?? comp.model,
              bubbles: conv,
            });
            candidates.push({
              source: "cursor",
              path: encodeVirtualSourcePath(ws.dbPath, `ws-composer:${composerId}`),
              text: normalizedText,
              size: computeVirtualEntrySizeFingerprint(normalizedText),
              mtimeMs: updatedAt,
              cwd,
              title,
            });
          }

          // 2) workbench.panel.aichat.view.aichat.chatdata
          const chatRow = db
            .query(
              "SELECT value FROM ItemTable WHERE key = 'workbench.panel.aichat.view.aichat.chatdata' LIMIT 1",
            )
            .get() as { value?: unknown } | null;
          const chatParsed = safeJsonParse(decodeSqliteValue(chatRow?.value)) as Record<string, any> | null;
          const tabs = Array.isArray(chatParsed?.tabs) ? chatParsed.tabs : [];
          for (const tab of tabs) {
            const tabId = typeof tab?.tabId === "string" ? tab.tabId.trim() : "";
            const bubbles = Array.isArray(tab?.bubbles) ? tab.bubbles : [];
            if (!tabId || bubbles.length === 0 || seenComposerIds.has(tabId)) continue;
            seenComposerIds.add(tabId);
            const title =
              typeof tab.chatTitle === "string" && tab.chatTitle.trim() ? tab.chatTitle.trim() : undefined;
            const createdAt = normalizeCursorTimestamp(tab.createdAt ?? tab.lastSendTime);
            const updatedAt =
              normalizeCursorTimestamp(tab.lastSendTime ?? tab.updatedAt) ?? walStat.mtimeMs;
            const normalizedText = buildNormalizedCursorPayload({
              id: tabId,
              title,
              cwd: ws.cwd,
              createdAt,
              updatedAt,
              bubbles,
            });
            candidates.push({
              source: "cursor",
              path: encodeVirtualSourcePath(ws.dbPath, `ws-aichat:${tabId}`),
              text: normalizedText,
              size: computeVirtualEntrySizeFingerprint(normalizedText),
              mtimeMs: updatedAt,
              cwd: ws.cwd,
              title,
            });
          }
        } catch {
          // Ignore corrupt workspace DB
        } finally {
          closeSqliteQuietly(db);
        }
      }
    }
  }

  return candidates;
}

/**
 * Reads a single Cursor composer/aichat entry from `state.vscdb` in strict read-only mode
 * and returns a normalized JSON payload consumable by `parseCursorSessionText`.
 */
export function readSingleCursorSqliteEntry(
  dbPath: string,
  entryId: string,
  opts?: { skipWorkspaceLookup?: boolean },
): string | null {
  const db = openSqliteReadonly(dbPath);
  if (!db) return null;
  try {
    if (entryId.startsWith("ws-composer:")) {
      const composerId = entryId.slice("ws-composer:".length);
      if (!hasSqliteTable(db, "ItemTable")) return null;
      const row = db
        .query("SELECT value FROM ItemTable WHERE key = 'composer.composerData' LIMIT 1")
        .get() as { value?: unknown } | null;
      const parsed = safeJsonParse(decodeSqliteValue(row?.value)) as Record<string, any> | null;
      const allComposers = Array.isArray(parsed?.allComposers) ? parsed.allComposers : [];
      const found = allComposers.find((c: any) => c?.composerId === composerId);
      if (!found) return null;
      const cwd = opts?.skipWorkspaceLookup
        ? extractCursorDataCwd(found)
        : readVscodeWorkspaceCwdSync(dirname(dbPath)) ?? extractCursorDataCwd(found);
      return buildNormalizedCursorPayload({
        id: composerId,
        title: typeof found.name === "string" ? found.name : undefined,
        cwd,
        createdAt: normalizeCursorTimestamp(found.createdAt),
        updatedAt: normalizeCursorTimestamp(found.lastUpdatedAt ?? found.updatedAt ?? found.createdAt),
        model: found.modelConfig?.modelName ?? found.model,
        bubbles: Array.isArray(found.conversation) ? found.conversation : [],
      });
    }

    if (entryId.startsWith("ws-aichat:")) {
      const tabId = entryId.slice("ws-aichat:".length);
      if (!hasSqliteTable(db, "ItemTable")) return null;
      const row = db
        .query(
          "SELECT value FROM ItemTable WHERE key = 'workbench.panel.aichat.view.aichat.chatdata' LIMIT 1",
        )
        .get() as { value?: unknown } | null;
      const parsed = safeJsonParse(decodeSqliteValue(row?.value)) as Record<string, any> | null;
      const tabs = Array.isArray(parsed?.tabs) ? parsed.tabs : [];
      const found = tabs.find((t: any) => t?.tabId === tabId);
      if (!found) return null;
      const cwd = opts?.skipWorkspaceLookup ? undefined : readVscodeWorkspaceCwdSync(dirname(dbPath));
      return buildNormalizedCursorPayload({
        id: tabId,
        title: typeof found.chatTitle === "string" ? found.chatTitle : undefined,
        cwd,
        createdAt: normalizeCursorTimestamp(found.createdAt ?? found.lastSendTime),
        updatedAt: normalizeCursorTimestamp(found.lastSendTime ?? found.updatedAt),
        bubbles: Array.isArray(found.bubbles) ? found.bubbles : [],
      });
    }

    const composerId = entryId.startsWith("kv:") ? entryId.slice("kv:".length) : entryId;
    if (!hasSqliteTable(db, "cursorDiskKV")) return null;
    const row = db
      .query("SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1")
      .get(`composerData:${composerId}`) as { value?: unknown } | null;
    const composerData = safeJsonParse(decodeSqliteValue(row?.value)) as Record<string, any> | null;
    if (!composerData || typeof composerData !== "object") return null;

    const bubbles = loadGlobalComposerBubbles(db, composerId, composerData);
    const userDir = dirname(dirname(dbPath));
    const cwd =
      extractCursorDataCwd(composerData) ??
      (opts?.skipWorkspaceLookup ? undefined : getCursorWorkspaceCwdCachedSync(userDir, composerId));
    return buildNormalizedCursorPayload({
      id: composerId,
      title: typeof composerData.name === "string" ? composerData.name : undefined,
      cwd,
      createdAt: normalizeCursorTimestamp(composerData.createdAt),
      updatedAt: normalizeCursorTimestamp(
        composerData.lastUpdatedAt ?? composerData.updatedAt ?? composerData.createdAt,
      ),
      model: composerData.modelConfig?.modelName ?? composerData.model,
      bubbles,
    });
  } catch {
    return null;
  } finally {
    closeSqliteQuietly(db);
  }
}
