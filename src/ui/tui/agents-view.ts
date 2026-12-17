import { center, paint, split, text, truncate, type Frame, type Key, type Rect } from "tui";
import {
  closeSession,
  getAgentDefaults,
  listAllSessions,
  purgeDead,
  startSession,
} from "../../agent/manager";
import type { Backend, SessionMeta } from "../../agent/types";
import { detectLocale } from "../../i18n";
import { AgentDetailController } from "./agent-detail-view";
import type { TerminalCapabilities } from "./capabilities";
import { drawCockpitFooter, drawCockpitHeader, drawTitledCard, type CockpitLogEntry } from "./chrome";
import { DEFAULT_CLIENT_STYLE, getSymbols, HitMap, makeCockpitInks } from "./theme";

const VERSION = process.env.VERSION || "dev";

function fmtAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function statusColor(s: SessionMeta["status"]): string {
  switch (s) {
    case "running": return "yellow";
    case "idle": return "green";
    case "closed": return "gray";
    case "dead": return "red";
    default: return "white";
  }
}

type AgentsMode =
  | { kind: "list" }
  | {
      kind: "new";
      backend: Backend;
      model: string;
      name: string;
      field: "backend" | "model" | "name";
      submitting: boolean;
      error: string | null;
    }
  | { kind: "detail"; ctrl: AgentDetailController };

export class AgentsController {
  sessions: SessionMeta[] | null = null;
  defaults: Record<string, string> = {};
  idx = 0;
  busy: string | null = null;
  mode: AgentsMode = { kind: "list" };

  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onRedraw: () => void;
  private readonly onDone: () => void;

  constructor(opts: { onRedraw: () => void; onDone: () => void }) {
    this.onRedraw = opts.onRedraw;
    this.onDone = opts.onDone;
  }

  start(): void {
    void this.refresh();
    this.timer = setInterval(() => {
      if (!this.disposed && this.mode.kind === "list") void this.refresh();
    }, 5000);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.mode.kind === "detail") {
      this.mode.ctrl.dispose();
    }
  }

  async refresh(): Promise<void> {
    const [list, d] = await Promise.all([listAllSessions(), getAgentDefaults()]);
    if (this.disposed) return;
    this.sessions = list;
    this.defaults = d;
    this.idx = Math.max(0, Math.min(this.idx, Math.max(0, list.length - 1)));
    this.onRedraw();
  }

  private openDetail(sid: string): void {
    if (this.mode.kind === "detail") this.mode.ctrl.dispose();
    const ctrl = new AgentDetailController({
      sid,
      onRedraw: this.onRedraw,
      onBack: () => {
        ctrl.dispose();
        this.mode = { kind: "list" };
        void this.refresh();
        this.onRedraw();
      },
    });
    this.mode = { kind: "detail", ctrl };
    ctrl.start();
    this.onRedraw();
  }

  private openNewForm(): void {
    this.mode = {
      kind: "new",
      backend: "claude",
      model: "",
      name: "",
      field: "backend",
      submitting: false,
      error: null,
    };
    this.onRedraw();
  }

  private async submitNewForm(): Promise<void> {
    if (this.mode.kind !== "new" || this.mode.submitting) return;
    const form = this.mode;
    form.submitting = true;
    form.error = null;
    this.onRedraw();
    try {
      const meta = await startSession({
        backend: form.backend,
        model: form.model.trim() || undefined,
        name: form.name.trim() || undefined,
      });
      if (!this.disposed) this.openDetail(meta.sid);
    } catch (e) {
      form.error = e instanceof Error ? e.message : String(e);
      form.submitting = false;
      if (!this.disposed) this.onRedraw();
    }
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (this.mode.kind === "detail") {
      return this.mode.ctrl.handleKey(key, hitMap);
    }
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (this.busy) return true;

    if (this.mode.kind === "new") {
      const f = this.mode;
      if (f.submitting) return true;
      if (key.name === "escape") {
        this.mode = { kind: "list" };
        this.onRedraw();
        return true;
      }
      if (key.name === "tab" || key.name === "down") {
        f.field = f.field === "backend" ? "model" : f.field === "model" ? "name" : "backend";
        this.onRedraw();
        return true;
      }
      if (key.name === "up") {
        f.field = f.field === "backend" ? "name" : f.field === "model" ? "backend" : "model";
        this.onRedraw();
        return true;
      }
      if (f.field === "backend") {
        if (key.name === "left" || key.name === "right" || (key.name === "char" && key.text === " ")) {
          f.backend = f.backend === "claude" ? "codex" : "claude";
          this.onRedraw();
          return true;
        }
        if (key.name === "enter" || key.name === "newline") {
          void this.submitNewForm();
          return true;
        }
        return true;
      }
      if (f.field === "model") {
        if (key.name === "enter" || key.name === "newline") { f.field = "name"; this.onRedraw(); return true; }
        if (key.name === "backspace" || key.name === "delete") { f.model = f.model.slice(0, -1); this.onRedraw(); return true; }
        if (key.name === "paste" && key.text) { f.model += key.text.replace(/[\r\n]+/g, ""); this.onRedraw(); return true; }
        if (key.name === "char" && !key.ctrl && !key.alt && key.text) { f.model += key.text; this.onRedraw(); return true; }
        return true;
      }
      if (f.field === "name") {
        if (key.name === "enter" || key.name === "newline") { void this.submitNewForm(); return true; }
        if (key.name === "backspace" || key.name === "delete") { f.name = f.name.slice(0, -1); this.onRedraw(); return true; }
        if (key.name === "paste" && key.text) { f.name += key.text.replace(/[\r\n]+/g, ""); this.onRedraw(); return true; }
        if (key.name === "char" && !key.ctrl && !key.alt && key.text) { f.name += key.text; this.onRedraw(); return true; }
        return true;
      }
      return true;
    }

    // List mode
    const zh = detectLocale() === "zh";
    if (key.name === "escape" || (key.name === "char" && key.text === "q")) {
      this.onDone();
      return true;
    }
    if (key.name === "char" && key.text === "n") {
      this.openNewForm();
      return true;
    }
    if (key.name === "char" && key.text === "r") {
      void this.refresh();
      return true;
    }
    if (!this.sessions || this.sessions.length === 0) return true;

    if (key.name === "up" || (key.name === "char" && key.text === "k")) {
      this.idx = Math.max(0, this.idx - 1);
      this.onRedraw();
      return true;
    }
    if (key.name === "down" || (key.name === "char" && key.text === "j")) {
      this.idx = Math.min(this.sessions.length - 1, this.idx + 1);
      this.onRedraw();
      return true;
    }
    if (key.name === "char" && key.text === "p") {
      this.busy = zh ? "清理中..." : "purging...";
      this.onRedraw();
      void purgeDead().then(() => {
        this.busy = null;
        void this.refresh();
      });
      return true;
    }
    const cur = this.sessions[this.idx];
    if (!cur) return true;
    if (key.name === "enter" || key.name === "newline" || (key.name === "char" && key.text === "o")) {
      this.openDetail(cur.sid);
      return true;
    }
    if (key.name === "char" && key.text === "d") {
      this.busy = `closing ${cur.sid.slice(0, 8)}...`;
      this.onRedraw();
      void closeSession(cur.sid, false).then(() => {
        this.busy = null;
        void this.refresh();
      });
      return true;
    }
    if (key.name === "char" && key.text === "x") {
      this.busy = `purging ${cur.sid.slice(0, 8)}...`;
      this.onRedraw();
      void closeSession(cur.sid, true).then(() => {
        this.busy = null;
        void this.refresh();
      });
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    if (this.mode.kind === "detail") {
      this.mode.ctrl.render(frame, caps, hitMap, logs);
      return;
    }

    const zh = detectLocale() === "zh";
    const inks = makeCockpitInks(frame, caps.colors, DEFAULT_CLIENT_STYLE);
    const sym = getSymbols(caps.glyphMode);
    paint(frame, frame.rect, inks.abyss);

    const headerRows = frame.rect.rows >= 22 ? 2 : 1;
    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [
      headerRows,
      { grow: 1, min: 8 },
      1,
    ]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: `🤖 ${zh ? "Agent 托管会话中心 (Agent Sessions)" : "Managed Agent Sessions"}`,
      toast: this.busy ? `⏳ ${this.busy}` : "",
      logs,
      clientStyle: DEFAULT_CLIENT_STYLE,
      caps,
      inks,
      zh,
    });

    if (this.mode.kind === "new") {
      const f = this.mode;
      const box = center(bodyRect!, Math.min(72, bodyRect!.columns - 4), 10);
      const inner = drawTitledCard(frame, box, `➕ ${zh ? "新建 Agent 会话" : "New Agent Session"}`, true, caps, inks, "cyan");

      const bActive = f.field === "backend";
      const mActive = f.field === "model";
      const nActive = f.field === "name";
      const bRadio =
        f.backend === "claude"
          ? `${sym.radioOn} claude   ${sym.radioOff} codex`
          : `${sym.radioOff} claude   ${sym.radioOn} codex`;
      text(frame, inner.x + 1, inner.y, `${bActive ? sym.pointer : " "} ${zh ? "后端" : "Backend"}: ${bRadio}`, bActive ? inks.cyanOnFocus : inks.plainFocus, inner);
      text(
        frame,
        inner.x + 1,
        inner.y + 1,
        `${mActive ? sym.pointer : " "} ${zh ? "模型" : "Model"}: ${f.model || (zh ? "（留空走默认）" : "(default)")}${mActive ? "█" : ""}`,
        mActive ? inks.cyanOnFocus : inks.plainFocus,
        inner,
      );
      text(
        frame,
        inner.x + 1,
        inner.y + 2,
        `${nActive ? sym.pointer : " "} ${zh ? "名称" : "Name"}: ${f.name || (zh ? "（留空自动）" : "(auto)")}${nActive ? "█" : ""}`,
        nActive ? inks.cyanOnFocus : inks.plainFocus,
        inner,
      );
      if (f.error) text(frame, inner.x + 1, inner.y + 4, truncate(`✗ ${f.error}`, inner.columns - 2), inks.red, inner);
      if (f.submitting) text(frame, inner.x + 1, inner.y + 4, zh ? "⏳ 创建中..." : "⏳ Creating...", inks.amberOnFocus, inner);

      drawCockpitFooter(
        frame,
        footerRect!,
        [
          { key: "Tab/↑↓", label: zh ? "切字段" : "switch" },
          { key: "Enter", label: zh ? "创建" : "create", onClick: () => void this.submitNewForm() },
          { key: "Esc", label: zh ? "取消" : "cancel", onClick: () => { this.mode = { kind: "list" }; this.onRedraw(); } },
        ],
        inks,
        hitMap,
      );
      return;
    }

    const inner = drawTitledCard(
      frame,
      bodyRect!,
      zh ? "活跃与历史托管会话" : "Active & Historical Sessions",
      true,
      caps,
      inks,
      "cyan",
    );

    if (!this.sessions) {
      text(frame, inner.x + 1, inner.y, zh ? "⏳ 加载中..." : "⏳ Loading...", inks.mutedFocus, inner);
    } else {
      const defLine =
        `${zh ? "默认 Provider：" : "Defaults: "}` +
        (Object.keys(this.defaults).length === 0
          ? (zh ? "（未设置）" : "(unset)")
          : Object.entries(this.defaults).map(([k, v]) => `${k}=${v.slice(0, 8)}`).join(" │ "));
      text(frame, inner.x + 1, inner.y, truncate(defLine, Math.max(10, inner.columns - 2)), inks.faintFocus, inner);

      if (this.sessions.length === 0) {
        text(
          frame,
          inner.x + 1,
          inner.y + 2,
          zh ? "（暂无托管会话 — 按 n 新建）" : "(no managed sessions — press n to create)",
          inks.mutedFocus,
          inner,
        );
      } else {
        const hdr = `   ${"SID".padEnd(10)}${"BACKEND".padEnd(9)}${"NAME".padEnd(20)}${"MODEL".padEnd(22)}${"STATUS".padEnd(9)}${"TURNS".padEnd(7)}${"AGE".padEnd(6)}LAST`;
        text(frame, inner.x + 1, inner.y + 2, truncate(hdr, Math.max(10, inner.columns - 2)), inks.boldFocus, inner);

        let y = inner.y + 3;
        for (let i = 0; i < this.sessions.length && y < inner.y + inner.rows; i++) {
          const m = this.sessions[i]!;
          const sel = i === this.idx;
          const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
          if (sel) paint(frame, rowRect, inks.rowSelected);
          hitMap.add(rowRect, {
            onClick: () => {
              if (this.idx !== i) { this.idx = i; this.onRedraw(); }
              else this.openDetail(m.sid);
            },
          });

          let x = inner.x + 1;
          x = text(frame, x, y, sel ? `${sym.pointer}  ` : "   ", sel ? inks.rowSelectedCyan : inks.mutedFocus, rowRect);
          x = text(frame, x, y, m.sid.slice(0, 8).padEnd(10), sel ? inks.rowSelectedCyan : inks.cyanOnFocus, rowRect);
          x = text(frame, x, y, m.backend.padEnd(9), sel ? inks.rowSelected : inks.plainFocus, rowRect);
          x = text(frame, x, y, (m.name ?? "").slice(0, 18).padEnd(20), sel ? inks.rowSelected : inks.plainFocus, rowRect);
          x = text(frame, x, y, (m.model ?? "-").slice(0, 20).padEnd(22), sel ? inks.rowSelectedMuted : inks.mutedFocus, rowRect);
          x = text(frame, x, y, m.status.padEnd(9), inks.namedColor(statusColor(m.status), sel ? "active" : "focus", true), rowRect);
          x = text(frame, x, y, String(m.turnCount).padEnd(7), sel ? inks.rowSelected : inks.plainFocus, rowRect);
          x = text(frame, x, y, fmtAge(Date.now() - m.createdAt).padEnd(6), sel ? inks.rowSelectedMuted : inks.faintFocus, rowRect);
          text(frame, x, y, fmtAge(Date.now() - m.lastActiveAt), sel ? inks.rowSelectedMuted : inks.faintFocus, rowRect);
          y += 1;
        }
      }
    }

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "↑↓", label: zh ? "选择" : "select" },
        { key: "Enter", label: zh ? "进入" : "open", onClick: () => this.sessions?.[this.idx] && this.openDetail(this.sessions[this.idx]!.sid) },
        { key: "n", label: zh ? "新建" : "new", onClick: () => this.openNewForm() },
        { key: "d", label: zh ? "关闭" : "close" },
        { key: "x", label: zh ? "删除" : "purge" },
        { key: "r", label: zh ? "刷新" : "refresh", onClick: () => void this.refresh() },
        { key: "q", label: zh ? "返回" : "back", onClick: () => this.onDone() },
      ],
      inks,
      hitMap,
    );
  }
}
