import { join } from "node:path";
import { center, drawMeter, paint, split, text, truncate, type Frame, type Key, type Rect } from "tui";
import { identify, reset as resetAnalytics } from "../../analytics";
import { validateAndSaveKey } from "../../auth";
import { hasApiKey, TAKO_DIR } from "../../config";
import { getLocale, setLocale, t, type Locale } from "../../i18n";
import { formatNumber, getUserStats, type UsageStats } from "../../stats";
import type { TerminalCapabilities } from "./capabilities";
import { drawCockpitFooter, drawCockpitHeader, drawTitledCard, type CockpitLogEntry } from "./chrome";
import { DEFAULT_CLIENT_STYLE, getSymbols, HitMap, makeCockpitInks } from "./theme";

const VERSION = process.env.VERSION || "dev";

// ─── Key Setup Guide Dismiss Throttle ───────────────────────────

const DISMISS_FILE = join(TAKO_DIR, ".key-prompt.json");

interface DismissData {
  dismissed?: string;
  never?: boolean;
}

async function readDismiss(): Promise<DismissData> {
  try {
    return await Bun.file(DISMISS_FILE).json();
  } catch {
    return {};
  }
}

async function writeDismiss(data: DismissData): Promise<void> {
  await Bun.write(DISMISS_FILE, JSON.stringify(data));
}

export async function shouldShowKeyGuide(): Promise<boolean> {
  if (await hasApiKey()) return false;
  const data = await readDismiss();
  if (data.never) return false;
  const today = new Date().toISOString().slice(0, 10);
  if (data.dismissed === today) return false;
  return true;
}

export type GuideAction = "configure" | "skip" | "never";

export async function dismissKeyGuide(action: "skip" | "never"): Promise<void> {
  if (action === "never") {
    await writeDismiss({ never: true });
  } else {
    const today = new Date().toISOString().slice(0, 10);
    await writeDismiss({ dismissed: today });
  }
}

// ─── 1. Stats View Controller (with 1/8th-cell Visual Bars!) ────

export class StatsController {
  data: UsageStats | null = null;
  loading = true;
  countdown = 10;

  private disposed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly onRedraw: () => void;
  private readonly onExit: () => void;

  constructor(opts: { onRedraw: () => void; onExit: () => void }) {
    this.onRedraw = opts.onRedraw;
    this.onExit = opts.onExit;
  }

  start(): void {
    void this.fetchStats();
    this.timer = setInterval(() => {
      if (this.disposed) return;
      if (this.countdown <= 1) {
        this.countdown = 10;
        void this.fetchStats();
      } else {
        this.countdown -= 1;
      }
      this.onRedraw();
    }, 1000);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async fetchStats(): Promise<void> {
    this.loading = true;
    this.onRedraw();
    const res = await getUserStats();
    if (this.disposed) return;
    if (res.success && res.data) this.data = res.data;
    this.loading = false;
    this.onRedraw();
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (key.name === "escape" || (key.name === "char" && key.text === "q")) {
      this.onExit();
      return true;
    }
    if (key.name === "char" && key.text === "r") {
      this.countdown = 10;
      void this.fetchStats();
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const inks = makeCockpitInks(frame, caps.colors, DEFAULT_CLIENT_STYLE);
    paint(frame, frame.rect, inks.abyss);

    const headerRows = frame.rect.rows >= 22 ? 2 : 1;
    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [
      headerRows,
      { grow: 1, min: 8 },
      1,
    ]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: t("stats.title"),
      logs,
      clientStyle: DEFAULT_CLIENT_STYLE,
      caps,
      inks,
      zh,
    });

    const inner = drawTitledCard(
      frame,
      bodyRect!,
      `${t("stats.title")}  ·  ${zh ? `${this.countdown}s 后自动刷新` : `Auto-refresh in ${this.countdown}s`}`,
      true,
      caps,
      inks,
      "cyan",
    );

    if (this.loading && !this.data) {
      text(frame, inner.x + 2, inner.y + 1, zh ? "⏳ 正在拉取用量统计..." : "⏳ Fetching usage statistics...", inks.mutedFocus, inner);
    } else if (!this.data) {
      text(frame, inner.x + 2, inner.y + 1, zh ? "✗ 获取失败（请检查 Tako API Key）" : "✗ Failed to load usage stats", inks.red, inner);
    } else {
      let y = inner.y;
      text(frame, inner.x + 2, y, t("stats.totalRequests", { count: formatNumber(this.data.totalRequests) }), inks.boldFocus, inner);
      text(frame, inner.x + 2, y + 1, t("stats.totalCost", { cost: this.data.totalCost }), inks.cyanOnFocus, inner);
      text(frame, inner.x + 2, y + 2, t("stats.todayCost", { cost: this.data.todayCost }), inks.greenOnFocus, inner);
      y += 4;

      if (this.data.modelStats.length > 0 && y < inner.y + inner.rows) {
        text(frame, inner.x + 2, y, zh ? "模型调用与消耗分布（今日）" : "Model Distribution (Today)", inks.mutedFocus, inner);
        y += 1;

        const maxReq = Math.max(1, ...this.data.modelStats.map((s) => s.requests));
        const barWidth = Math.max(8, Math.min(28, inner.columns - 50));

        for (let i = 0; i < this.data.modelStats.length && y < inner.y + inner.rows; i++) {
          const st = this.data.modelStats[i]!;
          const branch = i === this.data.modelStats.length - 1 ? "└─ " : "├─ ";
          let x = inner.x + 2;
          x = text(frame, x, y, branch, inks.faintFocus, inner);
          x = text(frame, x, y, truncate(st.model, 24).padEnd(25), inks.plainFocus, inner);

          if (inner.columns >= 64 && caps.glyphMode === "unicode") {
            drawMeter(
              frame,
              { x, y, columns: barWidth, rows: 1 },
              st.requests / maxReq,
              { style: inks.meterFillCyan, track: inks.meterTrack },
            );
            x += barWidth + 2;
          }
          const metrics = `${String(st.requests).padStart(5)}  ${st.cost}`;
          text(frame, x, y, metrics, inks.boldFocus, inner);
          y += 1;
        }
      }
    }

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "r", label: zh ? "立即刷新" : "refresh", onClick: () => { this.countdown = 10; void this.fetchStats(); } },
        { key: "q/Esc", label: zh ? "返回" : "back", onClick: () => this.onExit() },
      ],
      inks,
      hitMap,
    );
  }
}

// ─── 2. API Key Input Controller ────────────────────────────────

export class ApiKeyController {
  value = "";
  status: "idle" | "validating" | "success" | "error" = "idle";
  errorMsg = "";

  private disposed = false;
  private doneTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly isReconfigure: boolean;
  private readonly onRedraw: () => void;
  private readonly onDone: (ok?: boolean) => void;

  constructor(opts: { isReconfigure: boolean; onRedraw: () => void; onDone: (ok?: boolean) => void }) {
    this.isReconfigure = opts.isReconfigure;
    this.onRedraw = opts.onRedraw;
    this.onDone = opts.onDone;
  }

  dispose(): void {
    this.disposed = true;
    if (this.doneTimer) clearTimeout(this.doneTimer);
  }

  async submit(): Promise<void> {
    if (!this.value || this.status === "validating") return;
    this.status = "validating";
    this.onRedraw();
    const res = await validateAndSaveKey(this.value);
    if (this.disposed) return;
    if (res.success) {
      this.status = "success";
      resetAnalytics();
      identify();
      this.onRedraw();
      this.doneTimer = setTimeout(() => {
        if (!this.disposed) this.onDone(true);
      }, 350);
    } else {
      this.status = "error";
      this.errorMsg = res.error || "Validation failed";
      this.onRedraw();
    }
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (key.name === "escape") { this.onDone(false); return true; }
    if (key.name === "enter" || key.name === "newline") { void this.submit(); return true; }
    if (key.name === "backspace" || key.name === "delete") {
      this.value = this.value.slice(0, -1);
      this.status = "idle";
      this.onRedraw();
      return true;
    }
    if (key.name === "paste" && key.text) {
      this.value += key.text.replace(/[\r\n\s]+/g, "");
      this.status = "idle";
      this.onRedraw();
      return true;
    }
    if (key.name === "char" && !key.ctrl && !key.alt && key.text) {
      this.value += key.text.replace(/[\r\n]/g, "");
      this.status = "idle";
      this.onRedraw();
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const inks = makeCockpitInks(frame, caps.colors, DEFAULT_CLIENT_STYLE);
    const sym = getSymbols(caps.glyphMode);
    paint(frame, frame.rect, inks.abyss);

    const headerRows = frame.rect.rows >= 20 ? 2 : 1;
    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [
      headerRows,
      { grow: 1, min: 7 },
      1,
    ]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: `🔑 ${this.isReconfigure ? t("prompts.enterApiKey") : "Tako API Key"}`,
      logs,
      clientStyle: DEFAULT_CLIENT_STYLE,
      caps,
      inks,
      zh,
    });

    const box = center(bodyRect!, Math.min(74, bodyRect!.columns - 4), 8);
    const inner = drawTitledCard(
      frame,
      box,
      `🔑 ${this.isReconfigure ? t("prompts.enterApiKey") : "API Key"}`,
      true,
      caps,
      inks,
      "cyan",
    );

    const masked =
      this.value.length <= 6
        ? this.value
        : `${this.value.slice(0, 3)}${"•".repeat(Math.min(this.value.length - 6, 22))}${this.value.slice(-3)}`;
    let x = inner.x + 1;
    x = text(frame, x, inner.y + 1, `${sym.chevronRight} `, inks.cyanOnFocus, inner);
    x = text(frame, x, inner.y + 1, masked || t("prompts.apiKeyPlaceholder"), this.value ? inks.boldFocus : inks.faintFocus, inner);
    if (this.status === "idle") text(frame, x, inner.y + 1, "█", inks.cyanOnFocus, inner);

    if (this.status === "validating") {
      text(frame, inner.x + 1, inner.y + 3, `⏳ ${t("prompts.validating")}`, inks.amberOnFocus, inner);
    } else if (this.status === "success") {
      text(frame, inner.x + 1, inner.y + 3, `✓ ${t("prompts.keyConfigured")}`, inks.greenOnFocus, inner);
    } else if (this.status === "error") {
      text(frame, inner.x + 1, inner.y + 3, truncate(`✗ ${this.errorMsg}`, Math.max(10, inner.columns - 2)), inks.red, inner);
    }

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "Enter", label: zh ? "提交验证" : "submit", onClick: () => void this.submit() },
        { key: "Esc", label: zh ? "取消" : "cancel", onClick: () => this.onDone(false) },
      ],
      inks,
      hitMap,
    );
  }
}

// ─── 3. Key Setup Guide Controller ──────────────────────────────

const GUIDE_OPTIONS: Array<{
  id: GuideAction;
  label: { en: string; zh: string };
  hint: { en: string; zh: string };
}> = [
  {
    id: "configure",
    label: { en: "Configure now", zh: "现在配置" },
    hint: { en: "Enter your Tako API Key", zh: "输入你的 Tako API Key" },
  },
  {
    id: "skip",
    label: { en: "Not now", zh: "稍后再说" },
    hint: { en: "Remind me tomorrow", zh: "明天再提醒我" },
  },
  {
    id: "never",
    label: { en: "Don't ask again", zh: "不再提示" },
    hint: { en: "Configure anytime via 'c'", zh: "之后可按 c 随时配置" },
  },
];

export class KeyGuideController {
  idx = 0;
  private readonly onRedraw: () => void;
  private readonly onDone: (action: GuideAction) => void;

  constructor(opts: { onRedraw: () => void; onDone: (action: GuideAction) => void }) {
    this.onRedraw = opts.onRedraw;
    this.onDone = opts.onDone;
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (key.name === "up") { this.idx = this.idx > 0 ? this.idx - 1 : GUIDE_OPTIONS.length - 1; this.onRedraw(); return true; }
    if (key.name === "down") { this.idx = this.idx < GUIDE_OPTIONS.length - 1 ? this.idx + 1 : 0; this.onRedraw(); return true; }
    if (key.name === "escape") { this.onDone("skip"); return true; }
    if (key.name === "enter" || key.name === "newline") { this.onDone(GUIDE_OPTIONS[this.idx]!.id); return true; }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const inks = makeCockpitInks(frame, caps.colors, DEFAULT_CLIENT_STYLE);
    const sym = getSymbols(caps.glyphMode);
    paint(frame, frame.rect, inks.abyss);

    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [
      frame.rect.rows >= 20 ? 2 : 1,
      { grow: 1, min: 9 },
      1,
    ]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: `🔑 ${zh ? "欢迎使用 Tako 指挥舱" : "Welcome to Tako Cockpit"}`,
      logs,
      clientStyle: DEFAULT_CLIENT_STYLE,
      caps,
      inks,
      zh,
    });

    const box = center(bodyRect!, Math.min(78, bodyRect!.columns - 4), 10);
    const inner = drawTitledCard(
      frame,
      box,
      `🔑 ${zh ? "配置 Tako API Key" : "Configure Tako API Key"}`,
      true,
      caps,
      inks,
      "cyan",
    );

    text(
      frame,
      inner.x + 1,
      inner.y,
      truncate(
        zh ? "配置 API Key 后即可接入 Tako 代理服务，获得统一配额管理与极速路由。" : "Configure API Key for unified Tako proxy quota and fast routing.",
        Math.max(10, inner.columns - 2),
      ),
      inks.mutedFocus,
      inner,
    );
    text(
      frame,
      inner.x + 1,
      inner.y + 1,
      zh ? "也可跳过此步骤，直接使用本地订阅或其他自定义服务商。" : "Or skip and use subscriptions / other providers.",
      inks.faintFocus,
      inner,
    );

    GUIDE_OPTIONS.forEach((opt, i) => {
      const y = inner.y + 3 + i;
      if (y >= inner.y + inner.rows) return;
      const focused = i === this.idx;
      const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      if (focused) paint(frame, rowRect, inks.rowSelected);
      hitMap.add(rowRect, { onClick: () => this.onDone(opt.id) });
      const line = `${focused ? sym.pointer : " "} ${zh ? opt.label.zh : opt.label.en}   ${zh ? opt.hint.zh : opt.hint.en}`;
      text(frame, inner.x + 1, y, truncate(line, Math.max(10, inner.columns - 2)), focused ? inks.rowSelectedCyan : inks.plainFocus, rowRect);
    });

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "↑↓", label: zh ? "选择" : "select" },
        { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => this.onDone(GUIDE_OPTIONS[this.idx]!.id) },
        { key: "Esc", label: zh ? "跳过" : "skip", onClick: () => this.onDone("skip") },
      ],
      inks,
      hitMap,
    );
  }
}

// ─── 4. Language Select Controller ──────────────────────────────

const LANGUAGES: Array<{ value: Locale; label: string }> = [
  { value: "en", label: "English" },
  { value: "zh", label: "中文 (简体)" },
];

export class LanguageController {
  idx = Math.max(0, LANGUAGES.findIndex((l) => l.value === getLocale()));
  private readonly onRedraw: () => void;
  private readonly onDone: () => void;

  constructor(opts: { onRedraw: () => void; onDone: () => void }) {
    this.onRedraw = opts.onRedraw;
    this.onDone = opts.onDone;
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (key.name === "up") { this.idx = this.idx > 0 ? this.idx - 1 : LANGUAGES.length - 1; this.onRedraw(); return true; }
    if (key.name === "down") { this.idx = this.idx < LANGUAGES.length - 1 ? this.idx + 1 : 0; this.onRedraw(); return true; }
    if (key.name === "escape" || (key.name === "char" && key.text === "q")) { this.onDone(); return true; }
    if (key.name === "enter" || key.name === "newline") {
      setLocale(LANGUAGES[this.idx]!.value);
      this.onDone();
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const inks = makeCockpitInks(frame, caps.colors, DEFAULT_CLIENT_STYLE);
    const sym = getSymbols(caps.glyphMode);
    paint(frame, frame.rect, inks.abyss);

    const [headerRect, bodyRect, footerRect] = split(frame.rect, "rows", [
      frame.rect.rows >= 20 ? 2 : 1,
      { grow: 1, min: 6 },
      1,
    ]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: `🌐 ${t("menu.changeLanguage")}`,
      logs,
      clientStyle: DEFAULT_CLIENT_STYLE,
      caps,
      inks,
      zh,
    });

    const box = center(bodyRect!, Math.min(54, bodyRect!.columns - 4), 7);
    const inner = drawTitledCard(frame, box, `🌐 ${t("menu.changeLanguage")}`, true, caps, inks, "cyan");

    LANGUAGES.forEach((lang, i) => {
      const y = inner.y + 1 + i;
      if (y >= inner.y + inner.rows) return;
      const focused = i === this.idx;
      const current = lang.value === getLocale();
      const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      if (focused) paint(frame, rowRect, inks.rowSelected);
      hitMap.add(rowRect, {
        onClick: () => {
          setLocale(lang.value);
          this.onDone();
        },
      });
      const line = `${focused ? sym.pointer : " "} ${lang.label}${current ? `  ${sym.star}` : ""}`;
      text(frame, inner.x + 1, y, line, focused ? inks.rowSelectedCyan : inks.boldFocus, rowRect);
    });

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "↑↓", label: zh ? "选择" : "select" },
        { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => { setLocale(LANGUAGES[this.idx]!.value); this.onDone(); } },
        { key: "Esc", label: zh ? "返回" : "back", onClick: () => this.onDone() },
      ],
      inks,
      hitMap,
    );
  }
}
