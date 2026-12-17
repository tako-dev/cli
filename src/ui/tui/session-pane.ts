import { paint, text, truncate, widthOf, type Frame, type Key, type Rect } from "tui";
import { isProcessAlive } from "../../mesh/live-probe";
import { openSessionDatabase, refreshSessionIndex } from "../../sessions";
import type { SessionDatabase } from "../../sessions/database";
import { prepareResume } from "../../sessions/resume";
import { searchSessions, type SessionSearchResult } from "../../sessions/search";
import {
  sessionSourceColor,
  sessionSourceLabel,
  type LiveSessionStatus,
  type ParsedSessionMessage,
  type UnifiedSession,
} from "../../sessions/types";
import type { LauncherResult } from "../shared/types";
import type { TerminalCapabilities } from "./capabilities";
import { drawTitledCard } from "./chrome";
import { getSymbols, HitMap, type CockpitInks } from "./theme";

export { sessionSourceColor, sessionSourceLabel };

export function cleanSessionText(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/[`*_#>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function sessionAge(timestamp: number, zh: boolean): string {
  const diff = Math.max(0, Date.now() - timestamp);
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))}${zh ? "分钟前" : "m"}`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}${zh ? "小时前" : "h"}`;
  return `${Math.floor(diff / 86_400_000)}${zh ? "天前" : "d"}`;
}

export function sessionDayGroup(timestamp: number, zh: boolean): string {
  const days = Math.floor(Math.max(0, Date.now() - timestamp) / 86_400_000);
  if (days === 0) return zh ? "今天" : "Today";
  if (days === 1) return zh ? "昨天" : "Yesterday";
  if (days < 7) return zh ? "本周" : "This week";
  return zh ? "更早" : "Earlier";
}

export class SessionSearchController {
  sessionQuery = "";
  debouncedQuery = "";
  sessionIdx = 0;
  indexingSessions = false;
  sessionIndexError = "";
  sessionDetailKey: string | null = null;
  sessionDetail: { session: UnifiedSession; messages: ParsedSessionMessage[] } | null = null;
  sessionPageSize = 6;
  sessionVisibleLimit = 6;
  sessionResults: SessionSearchResult[] = [];
  sessionHasMore = false;
  liveStatusByKey = new Map<string, LiveSessionStatus>();

  private db: SessionDatabase | null = null;
  private disposed = false;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshPromise: Promise<unknown> | null = null;
  private selectedKey: string | null = null;
  private currentCwd?: string;
  private readonly onChange: () => void;
  private readonly onExitSearch: () => void;
  private readonly onResult: (result: LauncherResult) => void;

  constructor(opts: {
    currentCwd?: string;
    onChange: () => void;
    onExitSearch: () => void;
    onResult: (result: LauncherResult) => void;
  }) {
    this.currentCwd = opts.currentCwd;
    this.onChange = opts.onChange;
    this.onExitSearch = opts.onExitSearch;
    this.onResult = opts.onResult;
  }

  start(): void {
    if (this.db || this.disposed) return;
    const db = openSessionDatabase();
    this.db = db;
    this.indexingSessions = true;
    this.sessionIndexError = "";
    this.recomputeResults();

    this.refreshPromise = refreshSessionIndex(db)
      .then(() => {
        if (!this.disposed) {
          this.recomputeResults();
          this.onChange();
        }
      })
      .catch((err) => {
        if (!this.disposed) {
          this.sessionIndexError = err instanceof Error ? err.message : String(err);
          this.onChange();
        }
      })
      .finally(() => {
        if (!this.disposed) {
          this.indexingSessions = false;
          this.onChange();
        }
      });
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const db = this.db;
    this.db = null;
    if (db) {
      if (this.refreshPromise) {
        void this.refreshPromise.finally(() => {
          try {
            db.close();
          } catch {}
        });
      } else {
        try {
          db.close();
        } catch {}
      }
    }
  }

  updateViewport(currentCwd: string | undefined, columns: number, availableRows: number): void {
    const nextPageSize = Math.max(2, Math.min(8, Math.floor((availableRows - 4) / 2)));
    const changed = this.currentCwd !== currentCwd || this.sessionPageSize !== nextPageSize;
    this.currentCwd = currentCwd;
    this.sessionPageSize = nextPageSize;
    if (this.sessionVisibleLimit < nextPageSize) {
      this.sessionVisibleLimit = nextPageSize;
    }
    if (changed && this.db) {
      this.recomputeResults();
    }
    void columns;
  }

  resetForSearchEntry(): void {
    this.sessionIdx = 0;
    this.selectedKey = this.sessionResults[0]?.session.key ?? null;
    this.sessionVisibleLimit = Math.max(this.sessionVisibleLimit, this.sessionPageSize);
    this.clearDetail();
    this.recomputeResults();
  }

  clearDetail(): void {
    this.sessionDetailKey = null;
    this.sessionDetail = null;
  }

  openDetailForIndex(idx: number): void {
    if (!this.db) return;
    const target = this.sessionResults[idx];
    if (!target) return;
    this.sessionIdx = idx;
    this.selectedKey = target.session.key;
    this.sessionDetailKey = target.session.key;
    const session = this.db.getSession(target.session.key);
    const messages = this.db
      .getRecentMessages(target.session.key, 32)
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-8);
    this.sessionDetail = session ? { session, messages } : null;
    this.onChange();
  }

  selectAndResumeIndex(idx: number): void {
    const target = this.sessionResults[idx];
    if (!target) return;
    this.sessionIdx = idx;
    this.selectedKey = target.session.key;
    if (target.session.resumeCapability === "unsupported") {
      this.openDetailForIndex(idx);
      return;
    }
    try {
      const prepared = prepareResume(target.session, this.currentCwd);
      this.onResult({
        type: "launch",
        clientId: prepared.clientId,
        projectPath: prepared.projectPath,
        args: prepared.args,
        envVars: {},
        selectedOptionIds: undefined,
        resume: true,
        resumeModelId: target.session.model,
      });
    } catch (error) {
      this.sessionIndexError = error instanceof Error ? error.message : String(error);
      this.onChange();
    }
  }

  moveSelection(delta: number): void {
    if (this.sessionResults.length === 0) return;
    if (delta > 0) {
      if (this.sessionIdx >= this.sessionResults.length - 1 && this.sessionHasMore) {
        this.sessionVisibleLimit += this.sessionPageSize;
        this.recomputeResults();
      }
      this.sessionIdx = Math.min(this.sessionResults.length - 1, this.sessionIdx + 1);
    } else if (delta < 0) {
      this.sessionIdx = Math.max(0, this.sessionIdx - 1);
    }
    this.selectedKey = this.sessionResults[this.sessionIdx]?.session.key ?? null;
    this.onChange();
  }

  private setQuery(next: string): void {
    this.sessionQuery = next;
    this.sessionIdx = 0;
    this.selectedKey = null;
    this.clearDetail();
    this.sessionVisibleLimit = this.sessionPageSize;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (!next) {
      this.debouncedQuery = "";
      this.recomputeResults();
      this.onChange();
      return;
    }
    this.onChange();
    this.debounceTimer = setTimeout(() => {
      if (this.disposed) return;
      this.debouncedQuery = this.sessionQuery;
      this.recomputeResults();
      this.onChange();
    }, 120);
  }

  private recomputeResults(): void {
    if (!this.db) {
      this.sessionResults = [];
      this.sessionHasMore = false;
      return;
    }
    // Load live session statuses from Mesh registry
    this.liveStatusByKey.clear();
    try {
      const now = Date.now();
      for (const live of this.db.listLiveSessions()) {
        const fresh = now - live.heartbeatAt < 10 * 60_000;
        const alive = live.pid ? isProcessAlive(live.pid) : fresh;
        if (alive && live.status !== "offline") {
          this.liveStatusByKey.set(live.sessionKey, live.status);
        }
      }
    } catch {}

    const candidates = searchSessions(this.db, this.debouncedQuery, {
      currentCwd: this.currentCwd,
      limit: this.sessionVisibleLimit + 1,
    });
    this.sessionHasMore = candidates.length > this.sessionVisibleLimit;
    this.sessionResults = candidates.slice(0, this.sessionVisibleLimit);

    if (this.sessionResults.length === 0) {
      this.sessionIdx = 0;
      this.selectedKey = null;
      return;
    }
    const preserved = this.selectedKey
      ? this.sessionResults.findIndex((r) => r.session.key === this.selectedKey)
      : -1;
    this.sessionIdx = preserved >= 0 ? preserved : Math.min(this.sessionIdx, this.sessionResults.length - 1);
    this.selectedKey = this.sessionResults[this.sessionIdx]?.session.key ?? null;
  }

  handleKey(key: Key): boolean {
    if (this.sessionDetailKey && (key.name === "escape" || key.name === "left")) {
      this.clearDetail();
      this.onChange();
      return true;
    }
    if (key.name === "escape" || key.name === "left") {
      this.setQuery("");
      this.onExitSearch();
      return true;
    }
    if (key.name === "right") {
      this.openDetailForIndex(this.sessionIdx);
      return true;
    }
    if (key.name === "down") {
      this.moveSelection(1);
      return true;
    }
    if (key.name === "up") {
      this.moveSelection(-1);
      return true;
    }
    if (key.name === "backspace" || key.name === "delete") {
      this.setQuery(this.sessionQuery.slice(0, -1));
      return true;
    }
    if (key.name === "enter" || key.name === "newline") {
      this.selectAndResumeIndex(this.sessionIdx);
      return true;
    }
    if (key.name === "paste" && key.text) {
      const cleaned = key.text.replace(/[\r\n\t]+/g, " ");
      if (cleaned) this.setQuery(this.sessionQuery + cleaned);
      return true;
    }
    if (key.name === "char" && !key.ctrl && !key.alt && key.text) {
      this.setQuery(this.sessionQuery + key.text);
      return true;
    }
    return false;
  }
}

export function drawSessionRadarPane(
  frame: Frame,
  rect: Rect,
  opts: {
    ctrl: SessionSearchController;
    active: boolean;
    zh: boolean;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    hitMap: HitMap;
    onFocusSearch: () => void;
  },
): void {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  const { ctrl, active, zh, caps, inks, hitMap } = opts;
  const sym = getSymbols(caps.glyphMode);
  const liveCount = ctrl.liveStatusByKey.size;
  const liveBadge = liveCount > 0 ? ` · ${sym.dotOn} ${liveCount} LIVE` : "";
  const title = `${sym.search} ${zh ? "会话与 Mesh 雷达" : "Session & Mesh Radar"}${liveBadge}`;

  const inner = drawTitledCard(frame, rect, title, active, caps, inks, "cyan");
  if (inner.rows <= 0 || inner.columns <= 0) return;

  hitMap.add(inner, {
    onWheel: (dir) => {
      if (!active) opts.onFocusSearch();
      ctrl.moveSelection(dir === "up" ? -1 : 1);
    },
  });

  let y = inner.y;
  // Search input bar
  const searchRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
  hitMap.add(searchRect, { onClick: () => opts.onFocusSearch() });
  let sx = inner.x + 1;
  sx = text(frame, sx, y, `${sym.chevronRight} `, active ? inks.cyanOnFocus : inks.muted, searchRect);
  const placeholder = active
    ? (zh ? "输入关键词搜索，留空浏览最近会话" : "Type keywords, or browse recent sessions")
    : (zh ? "按 / 搜索跨端会话，点击直达续接" : "Press / to search sessions, click to resume");
  const qStyle = ctrl.sessionQuery
    ? (active ? inks.boldFocus : inks.bold)
    : (active ? inks.faintFocus : inks.faint);
  sx = text(frame, sx, y, truncate(ctrl.sessionQuery || placeholder, Math.max(8, inner.columns - 16)), qStyle, searchRect);
  if (active) {
    text(frame, sx, y, "█", inks.cyanOnFocus, searchRect);
  }

  // Indexing / error indicator at right of search line
  if (ctrl.indexingSessions) {
    const idxTag = zh ? "索引中…" : "indexing…";
    text(frame, inner.x + inner.columns - widthOf(idxTag) - 1, y, idxTag, inks.faint, searchRect);
  } else if (ctrl.sessionIndexError) {
    const errTag = truncate(`⚠ ${ctrl.sessionIndexError}`, Math.max(8, Math.floor(inner.columns / 3)));
    text(frame, inner.x + inner.columns - widthOf(errTag) - 1, y, errTag, inks.red, searchRect);
  }
  y += 1;

  if (y < inner.y + inner.rows) {
    text(
      frame,
      inner.x,
      y,
      sym.dividerH.repeat(inner.columns),
      active ? inks.borderCyan : inks.borderIdle,
      inner,
    );
    y += 1;
  }

  // Detail Transcript View
  if (ctrl.sessionDetailKey && ctrl.sessionDetail) {
    const { session, messages } = ctrl.sessionDetail;
    if (y < inner.y + inner.rows) {
      const backBtn = `[← ${zh ? "返回列表" : "Back"}] `;
      const bw = widthOf(backBtn);
      text(frame, inner.x + 1, y, backBtn, inks.chipCyan, inner);
      hitMap.add({ x: inner.x + 1, y, columns: bw, rows: 1 }, {
        onClick: () => {
          ctrl.clearDetail();
          opts.onFocusSearch();
        },
      });
      text(
        frame,
        inner.x + 1 + bw,
        y,
        truncate(session.title ?? ctrl.sessionDetailKey, Math.max(8, inner.columns - bw - 2)),
        active ? inks.boldFocus : inks.bold,
        inner,
      );
      y += 1;
    }
    if (y < inner.y + inner.rows && session.cwd) {
      text(frame, inner.x + 1, y, truncate(session.cwd, Math.max(8, inner.columns - 2)), inks.faint, inner);
      y += 1;
    }
    if (y < inner.y + inner.rows && session.resumeCapability === "unsupported") {
      const warn = zh ? "⚠ 此来源暂不支持直接续接，仅可搜索与查看。" : "⚠ View-only source; direct resume unsupported.";
      text(frame, inner.x + 1, y, truncate(warn, Math.max(8, inner.columns - 2)), inks.amber, inner);
      y += 1;
    }
    for (const msg of messages) {
      if (y >= inner.y + inner.rows) break;
      const rolePrefix = msg.role === "user" ? "You: " : "AI:  ";
      const roleColor = msg.role === "user" ? "yellow" : "green";
      const pw = widthOf(rolePrefix);
      text(frame, inner.x + 1, y, rolePrefix, inks.namedColor(roleColor, active ? "focus" : "panel", true), inner);
      const body = msg.text.replace(/\s+/g, " ").trim();
      text(
        frame,
        inner.x + 1 + pw,
        y,
        truncate(body, Math.max(8, inner.columns - pw - 2)),
        active ? inks.plainFocus : inks.plain,
        inner,
      );
      y += 1;
    }
    return;
  }

  // Session List Window
  const availRows = Math.max(1, inner.y + inner.rows - 1 - y);
  const pageSize = Math.max(1, Math.floor(availRows / 2));
  const winStart = Math.max(
    0,
    Math.min(ctrl.sessionIdx - pageSize + 1, Math.max(0, ctrl.sessionResults.length - pageSize)),
  );
  const win = ctrl.sessionResults.slice(winStart, winStart + pageSize);

  for (let localIdx = 0; localIdx < win.length && y < inner.y + inner.rows - 1; localIdx++) {
    const result = win[localIdx]!;
    const absIdx = winStart + localIdx;
    const focused = active && absIdx === ctrl.sessionIdx;
    const cardRows = Math.min(2, inner.y + inner.rows - 1 - y);
    const cardRect: Rect = { x: inner.x, y, columns: inner.columns, rows: cardRows };
    if (focused) paint(frame, cardRect, inks.rowSelected);

    hitMap.add(cardRect, {
      onClick: () => {
        if (!active || ctrl.sessionIdx !== absIdx) {
          opts.onFocusSearch();
          ctrl.sessionIdx = absIdx;
        } else {
          ctrl.selectAndResumeIndex(absIdx);
        }
      },
    });

    const onBg = focused ? "active" : active ? "focus" : "panel";
    let x = inner.x + 1;
    x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.rowSelectedCyan : inks.muted, cardRect);

    const liveStatus = ctrl.liveStatusByKey.get(result.session.key);
    if (liveStatus) {
      x = text(frame, x, y, `${sym.dotOn} LIVE`, inks.namedColor("green", onBg, true), cardRect);
    } else {
      x = text(frame, x, y, sessionDayGroup(result.session.updatedAt, zh), inks.namedColor("cyan", onBg, false), cardRect);
    }
    x = text(frame, x, y, " · ", focused ? inks.rowSelectedMuted : inks.faint, cardRect);

    const srcColor = sessionSourceColor(result.session.source);
    x = text(frame, x, y, sessionSourceLabel(result.session.source), inks.namedColor(srcColor, onBg, true), cardRect);

    const meta = ` · ${result.session.projectName ?? (zh ? "未知项目" : "unknown")} · ${sessionAge(result.session.updatedAt, zh)}  `;
    x = text(frame, x, y, truncate(meta, Math.max(4, Math.floor(inner.columns * 0.42))), focused ? inks.rowSelectedMuted : inks.muted, cardRect);

    const titleText = cleanSessionText(result.session.title ?? result.session.nativeId.slice(0, 8));
    const remTitleCols = Math.max(6, inner.x + inner.columns - x - 1);
    text(frame, x, y, truncate(titleText, remTitleCols), focused ? inks.rowSelected : (active ? inks.boldFocus : inks.plain), cardRect);

    if (cardRows >= 2) {
      const snip = cleanSessionText(result.snippet);
      text(
        frame,
        inner.x + 3,
        y + 1,
        truncate(snip, Math.max(8, inner.columns - 4)),
        focused ? inks.rowSelectedMuted : (active ? inks.faintFocus : inks.faint),
        cardRect,
      );
    }
    y += cardRows;
  }

  // Bottom counter row inside card
  const footerY = inner.y + inner.rows - 1;
  if (footerY >= y) {
    const countText =
      ctrl.sessionResults.length === 0
        ? (zh ? "暂无会话" : "No sessions")
        : `${winStart + 1}-${Math.min(winStart + pageSize, ctrl.sessionResults.length)} / ${ctrl.sessionResults.length}${ctrl.sessionHasMore ? "+" : ""}${ctrl.sessionHasMore ? `  ·  ↓ ${zh ? "继续浏览" : "more"}` : ""}`;
    text(frame, inner.x + 1, footerY, countText, active ? inks.faintFocus : inks.faint, inner);

    if (ctrl.sessionResults.length > 0) {
      const detailHint = `[→ ${zh ? "对话预览" : "Preview"}]`;
      const dw = widthOf(detailHint);
      if (inner.columns - dw - 2 > widthOf(countText) + 2) {
        const dx = inner.x + inner.columns - dw - 1;
        text(frame, dx, footerY, detailHint, inks.chip, inner);
        hitMap.add({ x: dx, y: footerY, columns: dw, rows: 1 }, {
          onClick: () => {
            opts.onFocusSearch();
            ctrl.openDetailForIndex(ctrl.sessionIdx);
          },
        });
      }
    }
  }
}
