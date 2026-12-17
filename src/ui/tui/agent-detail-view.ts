import { paint, split, text, truncate, widthOf, type Frame, type Key, type Rect } from "tui";
import { cancelSession, sendToSession, showSession } from "../../agent/manager";
import {
  listPendingApprovals,
  logPath,
  writeApprovalResponse,
  type ApprovalRequest,
} from "../../agent/storage";
import type { NormalizedFrame, SessionMeta } from "../../agent/types";
import { detectLocale } from "../../i18n";
import type { TerminalCapabilities } from "./capabilities";
import { drawCockpitFooter, drawCockpitHeader, drawTitledCard, type CockpitLogEntry } from "./chrome";
import { DEFAULT_CLIENT_STYLE, getSymbols, HitMap, makeCockpitInks } from "./theme";

const POLL_MS = 300;
const MAX_FRAMES = 200;
const VERSION = process.env.VERSION || "dev";

function frameLine(f: NormalizedFrame): { color?: string; text: string; dim?: boolean } {
  const ts = new Date(f.ts).toISOString().slice(11, 19);
  switch (f.kind) {
    case "session_started":
      return { dim: true, text: `[${ts}] ▶ session_started ${f.backend}` };
    case "turn_started":
      return { color: "cyan", text: `[${ts}] ▶ turn_started` };
    case "text_delta":
      return { text: f.text };
    case "reasoning_delta":
      return { dim: true, text: `[${ts}] 💭 ${f.text.slice(0, 200)}` };
    case "tool_use":
      return { color: "yellow", text: `[${ts}] 🔧 ${f.name} ${JSON.stringify(f.input).slice(0, 160)}` };
    case "tool_result":
      return { color: "green", text: `[${ts}] ✓ result` };
    case "approval_required":
      return { color: "magenta", text: `[${ts}] ⚠ approval(${f.approvalType})` };
    case "turn_completed":
      return { color: "cyan", text: `[${ts}] ◀ turn_completed` };
    case "error":
      return { color: "red", text: `[${ts}] ✗ ${f.message}` };
    case "session_closed":
      return { dim: true, text: `[${ts}] ⏹ closed` };
    default:
      return { text: JSON.stringify(f) };
  }
}

export class AgentDetailController {
  meta: SessionMeta | null = null;
  frames: NormalizedFrame[] = [];
  input = "";
  busy: "idle" | "sending" | "cancelling" = "idle";
  error: string | null = null;
  pending: ApprovalRequest[] = [];

  private pos = 0;
  private stopped = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sid: string;
  private readonly onRedraw: () => void;
  private readonly onBack: () => void;

  constructor(opts: { sid: string; onRedraw: () => void; onBack: () => void }) {
    this.sid = opts.sid;
    this.onRedraw = opts.onRedraw;
    this.onBack = opts.onBack;
  }

  start(): void {
    void this.refreshMeta();
    this.schedulePoll();
  }

  dispose(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async refreshMeta(): Promise<void> {
    const data = await showSession(this.sid, MAX_FRAMES);
    if (!data || this.stopped) return;
    this.meta = data.meta;
    this.frames = data.log;
    try {
      const fs = await import("node:fs/promises");
      const s = await fs.stat(logPath(this.sid));
      this.pos = s.size;
    } catch {
      this.pos = 0;
    }
    this.onRedraw();
  }

  private schedulePoll(): void {
    if (this.stopped) return;
    this.pollTimer = setTimeout(async () => {
      if (this.stopped) return;
      let changed = false;
      try {
        const fs = await import("node:fs/promises");
        const s = await fs.stat(logPath(this.sid));
        if (s.size > this.pos) {
          const fd = await fs.open(logPath(this.sid), "r");
          const buf = Buffer.alloc(s.size - this.pos);
          await fd.read(buf, 0, buf.length, this.pos);
          await fd.close();
          this.pos = s.size;
          const newFrames: NormalizedFrame[] = [];
          for (const line of buf.toString("utf-8").split("\n")) {
            if (!line.trim()) continue;
            try {
              newFrames.push(JSON.parse(line));
            } catch {}
          }
          if (newFrames.length) {
            this.frames = [...this.frames, ...newFrames].slice(-MAX_FRAMES);
            changed = true;
          }
        }
        if (Math.random() < 0.1) {
          const data = await showSession(this.sid, 0);
          if (data) {
            this.meta = data.meta;
            changed = true;
          }
        }
        const approvals = await listPendingApprovals(this.sid);
        if (approvals.length !== this.pending.length) {
          this.pending = approvals;
          changed = true;
        }
      } catch {}
      if (changed && !this.stopped) this.onRedraw();
      this.schedulePoll();
    }, POLL_MS);
  }

  async submit(): Promise<void> {
    if (this.busy !== "idle" || !this.input.trim()) return;
    const prompt = this.input;
    this.input = "";
    this.error = null;
    this.busy = "sending";
    this.onRedraw();
    try {
      await sendToSession(this.sid, prompt);
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.busy = "idle";
      const data = await showSession(this.sid, 0);
      if (data) this.meta = data.meta;
      if (!this.stopped) this.onRedraw();
    }
  }

  async doCancel(): Promise<void> {
    if (this.busy !== "sending") {
      this.onBack();
      return;
    }
    this.busy = "cancelling";
    this.onRedraw();
    await cancelSession(this.sid).catch(() => {});
  }

  async approveTopmost(allow: boolean): Promise<void> {
    const top = this.pending[0];
    if (!top) return;
    await writeApprovalResponse(this.sid, top.approvalId, {
      decision: allow ? "allow" : "deny",
      by: "tui",
      decidedAt: Date.now(),
    });
    this.pending = this.pending.filter((x) => x.approvalId !== top.approvalId);
    this.onRedraw();
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (key.ctrl && key.base === "y") { void this.approveTopmost(true); return true; }
    if (key.ctrl && key.base === "n") { void this.approveTopmost(false); return true; }
    if (key.name === "escape" || (key.ctrl && key.base === "c")) { void this.doCancel(); return true; }
    if (key.ctrl && key.base === "d") { this.onBack(); return true; }
    if (key.name === "enter" || key.name === "newline") { void this.submit(); return true; }
    if (key.name === "backspace" || key.name === "delete") {
      this.input = this.input.slice(0, -1);
      this.onRedraw();
      return true;
    }
    if (key.name === "paste" && key.text) {
      this.input += key.text.replace(/[\r\n]+/g, " ");
      this.onRedraw();
      return true;
    }
    if (this.input.length === 0 && key.name === "char" && key.text === "q") {
      this.onBack();
      return true;
    }
    if (key.name === "char" && !key.ctrl && !key.alt && key.text) {
      this.input += key.text;
      this.onRedraw();
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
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

    const sub = this.meta
      ? `🤖 Session ${this.meta.sid.slice(0, 8)} · ${this.meta.backend} · ${this.meta.status} (turns=${this.meta.turnCount})`
      : `🤖 Session ${this.sid.slice(0, 8)}`;

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: sub,
      toast: this.error ? `✗ ${this.error}` : "",
      logs,
      clientStyle: DEFAULT_CLIENT_STYLE,
      caps,
      inks,
      zh,
    });

    if (!this.meta) {
      text(frame, bodyRect!.x + 2, bodyRect!.y + 1, zh ? "⏳ 加载中..." : "⏳ Loading...", inks.muted);
      return;
    }

    const approvalRows = this.pending.length > 0 ? Math.min(4, this.pending.length + 1) : 0;
    const parts = approvalRows > 0
      ? split(bodyRect!, "rows", [approvalRows, { grow: 1, min: 4 }, 3])
      : [undefined, ...split(bodyRect!, "rows", [{ grow: 1, min: 4 }, 3])];
    const [approvalRect, streamRect, promptRect] = parts;

    if (approvalRect && this.pending.length > 0) {
      paint(frame, approvalRect, inks.panelFocus);
      const alertText = ` ⚠ ${this.pending.length} ${zh ? "个待审批工具请求" : "pending approvals"} — `;
      let ax = approvalRect.x + 1;
      ax = text(frame, ax, approvalRect.y, alertText, inks.namedColor("magenta", "focus", true), approvalRect);
      const allowBtn = ` [✓ Ctrl+Y ${zh ? "批准" : "Allow"}] `;
      const denyBtn = ` [✗ Ctrl+N ${zh ? "拒绝" : "Deny"}] `;
      text(frame, ax, approvalRect.y, allowBtn, inks.greenOnFocus, approvalRect);
      hitMap.add({ x: ax, y: approvalRect.y, columns: widthOf(allowBtn), rows: 1 }, { onClick: () => void this.approveTopmost(true) });
      ax += widthOf(allowBtn) + 1;
      text(frame, ax, approvalRect.y, denyBtn, inks.red, approvalRect);
      hitMap.add({ x: ax, y: approvalRect.y, columns: widthOf(denyBtn), rows: 1 }, { onClick: () => void this.approveTopmost(false) });

      this.pending.slice(0, Math.max(0, approvalRect.rows - 1)).forEach((req, idx) => {
        const line = `   ${idx === 0 ? sym.pointer : " "} [${req.approvalType}] ${req.approvalId.slice(0, 14)}`;
        text(frame, approvalRect.x + 1, approvalRect.y + 1 + idx, line, inks.mutedFocus, approvalRect);
      });
    }

    const logInner = drawTitledCard(
      frame,
      streamRect!,
      `${this.meta.name || this.meta.sid.slice(0, 8)} · ${this.meta.workdir}`,
      true,
      caps,
      inks,
      "cyan",
    );
    if (this.frames.length === 0) {
      text(frame, logInner.x + 1, logInner.y, zh ? "（暂无实时日志）" : "(no log frames yet)", inks.faintFocus, logInner);
    } else {
      const visible = this.frames.slice(-Math.max(1, logInner.rows));
      visible.forEach((f, idx) => {
        const fl = frameLine(f);
        const st = fl.dim
          ? inks.faintFocus
          : fl.color
            ? inks.namedColor(fl.color, "focus", false)
            : inks.plainFocus;
        const clean = (fl.text || " ").replace(/[\r\n]+/g, " ");
        text(frame, logInner.x + 1, logInner.y + idx, truncate(clean, Math.max(8, logInner.columns - 2)), st, logInner);
      });
    }

    const promptInner = drawTitledCard(frame, promptRect!, zh ? "发送指令" : "Prompt", true, caps, inks, "accent");
    if (promptInner.rows > 0) {
      const prefix = this.busy === "sending" ? "⏳ " : this.busy === "cancelling" ? "✋ " : `${sym.pointer} `;
      let px = promptInner.x + 1;
      px = text(frame, px, promptInner.y, prefix, inks.cyanOnFocus, promptInner);
      px = text(frame, px, promptInner.y, truncate(this.input, Math.max(8, promptInner.columns - 20)), inks.boldFocus, promptInner);
      if (this.busy === "idle") text(frame, px, promptInner.y, "█", inks.cyanOnFocus, promptInner);
      else text(frame, px + 1, promptInner.y, zh ? "(发送中… Esc 取消)" : "(sending… Esc cancel)", inks.mutedFocus, promptInner);
    }

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "Enter", label: zh ? "发送" : "send", onClick: () => void this.submit() },
        { key: "^Y/^N", label: zh ? "批/拒" : "allow/deny" },
        { key: "Esc", label: zh ? "返回" : "back", onClick: () => void this.doCancel() },
      ],
      inks,
      hitMap,
    );
  }
}
