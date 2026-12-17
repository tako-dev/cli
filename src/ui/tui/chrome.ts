import {
  drawBox,
  drawShader,
  paint,
  rgb,
  text,
  truncate,
  widthOf,
  type Frame,
  type Rect,
} from "tui";
import type { Provider } from "../../providers/types";
import type { OfficialQuota } from "../../quota";
import type { LauncherResult } from "../shared/types";
import type { TerminalCapabilities } from "./capabilities";
import {
  drawOptionsPanel,
  drawQuotaInline,
  formatQuotaTelemetry,
  renderOptionsSectionToText,
  renderQuotaLineToText,
  type FormattedQuota,
  type QuotaSlotMeter,
} from "./chrome-options";
import type { LauncherFocus } from "./launcher-keys";
import {
  CLIENT_STYLE,
  DEFAULT_CLIENT_STYLE,
  getSymbols,
  HitMap,
  type ClientVisualStyle,
  type CockpitInks,
} from "./theme";

export {
  drawOptionsPanel,
  drawQuotaInline,
  formatQuotaTelemetry,
  renderOptionsSectionToText,
  renderQuotaLineToText,
  type FormattedQuota,
  type QuotaSlotMeter,
};

export interface CockpitLogEntry {
  id?: number;
  text: string;
  type: "info" | "warn" | "error" | "success" | "spin";
}

export function formatProviderBadge(
  provider: Provider | undefined,
  zh: boolean,
  ascii = false,
): { iconAndLabel: string; colorName: string; emailPart: string } {
  if (!provider) {
    return {
      iconAndLabel: `${ascii ? "!" : "⚠"} ${zh ? "未绑定" : "no provider"}`,
      colorName: "yellow",
      emailPart: "",
    };
  }
  const TYPE_LABELS: Record<string, { zh: string; en: string; color: string; icon: string; ascii: string }> = {
    tako: { zh: "Tako 代理", en: "Tako Proxy", color: "cyan", icon: "🐙", ascii: "T" },
    "claude-subscription": { zh: "Claude 官方", en: "Claude Official", color: "yellow", icon: "✦", ascii: "*" },
    "codex-subscription": { zh: "Codex 官方", en: "Codex Official", color: "blue", icon: "◈", ascii: "#" },
    anthropic: { zh: "Anthropic 直连", en: "Anthropic Direct", color: "yellow", icon: "✦", ascii: "A" },
    deepseek: { zh: "DeepSeek", en: "DeepSeek", color: "magenta", icon: "◇", ascii: "D" },
    xiaomi: { zh: "小米 MiMo", en: "Xiaomi MiMo", color: "yellow", icon: "🟠", ascii: "M" },
    custom: { zh: "自定义", en: "Custom", color: "gray", icon: "▪", ascii: "C" },
  };
  const meta = TYPE_LABELS[provider.type] ?? TYPE_LABELS.custom!;
  let email = provider.email ?? "";
  if (email.length > 0) {
    const [local, domain] = email.split("@");
    if (local && domain) email = local.length > 14 ? `${local.slice(0, 12)}…@${domain}` : email;
  }
  return {
    iconAndLabel: `${ascii ? meta.ascii : meta.icon} ${zh ? meta.zh : meta.en}`,
    colorName: meta.color,
    emailPart: email ? ` · ${email}` : "",
  };
}

export function drawCockpitHeader(
  frame: Frame,
  rect: Rect,
  opts: {
    version: string;
    provider?: Provider;
    quota?: OfficialQuota | null;
    toast?: string;
    logs?: CockpitLogEntry[];
    subtitle?: string;
    clientStyle: ClientVisualStyle;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    zh: boolean;
  },
): void {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  const { caps, clientStyle, inks, zh } = opts;
  const ascii = caps.glyphMode === "ascii";
  const sym = getSymbols(caps.glyphMode);

  if (caps.isTruecolor) {
    const gr = ((clientStyle.glowRgb >> 16) & 255) / 255;
    const gg = ((clientStyle.glowRgb >> 8) & 255) / 255;
    const gb = (clientStyle.glowRgb & 255) / 255;
    const cols = Math.max(1, rect.columns);
    drawShader(frame, rect, (x, y, t) => {
      const nx = x / cols;
      const wave = 0.5 + 0.5 * Math.sin(nx * 5.2 - t * 1.1 + y * 0.45);
      const crest = Math.max(0, 1 - Math.abs(nx - (0.28 + 0.14 * Math.sin(t * 0.45))) * 2.4);
      const blend = 0.22 * wave + 0.38 * crest;
      const r = 0.026 + gr * blend;
      const g = 0.048 + gg * blend + 0.022 * wave;
      const b = 0.092 + gb * blend + 0.035 * wave;
      return rgb(Math.min(0.24, r), Math.min(0.26, g), Math.min(0.32, b));
    });
  } else {
    paint(frame, rect, inks.panelFocus);
  }

  const headerBgHex = caps.isTruecolor ? "#0a1526" : "default";
  const s = frame.styles.style;
  const hBrand = s({ fg: caps.isTruecolor ? "#f8fafc" : 15, bg: headerBgHex, bold: true });
  const hVer = s({ fg: caps.isTruecolor ? "#64748b" : 8, bg: headerBgHex });
  const hMuted = s({ fg: caps.isTruecolor ? "#94a3b8" : 7, bg: headerBgHex });

  const row0 = rect.y;
  let cx = rect.x + 1;
  const crest = ascii ? " [TAKO] " : " 🐙 Tako ";
  cx = text(frame, cx, row0, crest, hBrand, rect);
  cx = text(frame, cx, row0, `v${opts.version} ${sym.dividerV} `, hVer, rect);

  if (opts.subtitle) {
    cx = text(frame, cx, row0, `${opts.subtitle} `, s({ fg: inks.cyanFg, bg: headerBgHex, bold: true }), rect);
  } else {
    const badge = formatProviderBadge(opts.provider, zh, ascii);
    const badgeFg =
      badge.colorName === "cyan" ? inks.cyanFg
        : badge.colorName === "yellow" ? inks.amberFg
          : badge.colorName === "green" ? inks.emeraldFg
            : badge.colorName === "blue" ? (caps.isTruecolor ? "#38bdf8" : 12)
              : badge.colorName === "magenta" ? (caps.isTruecolor ? "#c084fc" : 13)
                : (caps.isTruecolor ? "#94a3b8" : 7);
    cx = text(frame, cx, row0, `${badge.iconAndLabel}${badge.emailPart ? "" : " "}`, s({ fg: badgeFg, bg: headerBgHex, bold: true }), rect);
    if (badge.emailPart && cx + widthOf(badge.emailPart) < rect.x + rect.columns - 28) {
      cx = text(frame, cx, row0, `${badge.emailPart} `, hMuted, rect);
    } else {
      cx = text(frame, cx, row0, " ", hMuted, rect);
    }
  }

  const rightEdge = rect.x + rect.columns - 1;
  if (opts.toast) {
    const warn = opts.toast.startsWith("✗") || opts.toast.startsWith("⚠");
    const toastStyle = s({ fg: warn ? inks.amberFg : inks.emeraldFg, bg: headerBgHex, bold: true });
    const shown = ` ${truncate(opts.toast, Math.max(12, rightEdge - cx - 4))} `;
    text(frame, Math.max(cx + 1, rightEdge - widthOf(shown)), row0, shown, toastStyle, rect);
  } else {
    drawQuotaInline(frame, rect, row0, cx + 2, rightEdge - 1, opts.quota, zh, headerBgHex, caps, inks);
  }

  if (rect.rows >= 2) {
    const row1 = rect.y + 1;
    const latestLog = opts.logs && opts.logs.length > 0 ? opts.logs[opts.logs.length - 1] : undefined;
    if (latestLog) {
      const iconMap: Record<CockpitLogEntry["type"], string> = ascii
        ? { info: "i", warn: "!", error: "x", success: "+", spin: "~" }
        : { info: "ℹ", warn: "⚠", error: "✗", success: "✓", spin: "⏳" };
      const fgMap = {
        info: inks.cyanFg,
        warn: inks.amberFg,
        error: inks.redFg,
        success: inks.emeraldFg,
        spin: inks.amberFg,
      };
      const line = ` ${iconMap[latestLog.type]} ${latestLog.text} `;
      text(
        frame,
        rect.x + 1,
        row1,
        truncate(line, Math.max(10, rect.columns - 2)),
        s({ fg: fgMap[latestLog.type], bg: headerBgHex, bold: latestLog.type !== "info" }),
        rect,
      );
    } else {
      const tagline = zh
        ? " ⚡ 统一 AI 编码指挥舱  ·  跨端会话网格雷达  ·  键盘与鼠标双模直达 "
        : " ⚡ Unified AI Coding Cockpit  ·  Cross-Client Session Mesh Radar  ·  Keyboard + Mouse ";
      text(frame, rect.x + 1, row1, truncate(tagline, Math.max(10, rect.columns - 2)), hVer, rect);
    }
  }
}

export function drawClientAndModuleRail(
  frame: Frame,
  rect: Rect,
  opts: {
    clients: Array<{ id: string; name: string; installed?: boolean }>;
    activeIdx: number;
    onSelectClient: (idx: number) => void;
    onQuickAction?: (result: LauncherResult) => void;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    hitMap: HitMap;
    zh: boolean;
  },
): void {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  paint(frame, rect, opts.inks.panel);
  const sym = getSymbols(opts.caps.glyphMode);
  const ascii = opts.caps.glyphMode === "ascii";
  const y = rect.y;
  let x = rect.x + 1;

  x = text(frame, x, y, `${sym.chevronLeft} `, opts.inks.faint, rect);
  opts.clients.forEach((client, idx) => {
    const cs = CLIENT_STYLE[client.id] ?? DEFAULT_CLIENT_STYLE;
    const icon = ascii ? cs.asciiIcon : cs.icon;
    const active = idx === opts.activeIdx;
    const missingMark = client.installed === false ? ` ${sym.dotOff}` : "";
    const label = active
      ? `${sym.tabLeftActive} ${icon} ${client.name}${missingMark} ${sym.tabRightActive}`
      : `${sym.tabLeftIdle} ${icon} ${client.name}${missingMark} ${sym.tabRightIdle}`;
    const w = widthOf(label);
    if (x + w > rect.x + rect.columns - 2) return;

    const style = active
      ? frame.styles.style({
          fg: opts.caps.isTruecolor ? cs.hex : cs.ansi,
          bg: opts.caps.isTruecolor ? "#162642" : "default",
          bold: true,
          inverse: !opts.caps.isTruecolor,
        })
      : opts.inks.muted;

    text(frame, x, y, label, style, rect);
    opts.hitMap.add({ x, y, columns: w, rows: 1 }, { onClick: () => opts.onSelectClient(idx) });
    x += w + 1;
  });
  x = text(frame, x, y, sym.chevronRight, opts.inks.faint, rect);

  if (opts.onQuickAction) {
    const pills: Array<{ key: string; label: string; action: LauncherResult }> = [
      { key: "a", label: "Agent", action: { type: "agent" } },
      { key: "s", label: opts.zh ? "统计" : "Stats", action: { type: "stats" } },
      {
        key: "v",
        label: opts.zh ? "版本" : "Ver",
        action: { type: "client-versions", clientId: opts.clients[opts.activeIdx]?.id },
      },
      { key: "c", label: "Key", action: { type: "config" } },
      { key: "l", label: opts.zh ? "中/EN" : "EN/中", action: { type: "language" } },
    ];

    let rx = rect.x + rect.columns - 1;
    for (let i = pills.length - 1; i >= 0; i--) {
      const p = pills[i]!;
      const pillText = ` ${p.key}:${p.label} `;
      const pw = widthOf(pillText);
      if (rx - pw <= x + 2) break;
      rx -= pw;
      text(frame, rx, y, pillText, opts.inks.chip, rect);
      text(frame, rx + 1, y, p.key, opts.inks.chipCyan, rect);
      opts.hitMap.add({ x, rx, y, columns: pw, rows: 1 }, { onClick: () => opts.onQuickAction!(p.action) });
      rx -= 1;
    }
  }
}

export interface FooterItem {
  key: string;
  label: string;
  onClick?: () => void;
}

export function drawCockpitFooter(
  frame: Frame,
  rect: Rect,
  items: FooterItem[],
  inks: CockpitInks,
  hitMap?: HitMap,
): void {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  paint(frame, rect, inks.abyss);

  let totalW = 0;
  items.forEach((it, i) => {
    if (i > 0) totalW += 2;
    totalW += widthOf(` ${it.key} `) + 1 + widthOf(it.label);
  });

  let x = Math.max(rect.x + 1, rect.x + Math.floor((rect.columns - totalW) / 2));
  const y = rect.y;

  for (const it of items) {
    const cap = ` ${it.key} `;
    const capW = widthOf(cap);
    const lblW = widthOf(it.label);
    const fullW = capW + 1 + lblW;
    if (x + fullW > rect.x + rect.columns) break;

    text(frame, x, y, cap, inks.keycap, rect);
    text(frame, x + capW + 1, y, it.label, inks.keylabel, rect);
    if (hitMap && it.onClick) {
      hitMap.add({ x, y, columns: fullW, rows: 1 }, { onClick: it.onClick });
    }
    x += fullW + 2;
  }
}

export function buildLauncherFooterItems(
  focus: LauncherFocus,
  resumeUnsupported: boolean,
  zh: boolean,
  actions?: {
    onEnter?: () => void;
    onToggleFocus?: () => void;
    onSearch?: () => void;
    onModel?: () => void;
    onProvider?: () => void;
    onVersion?: () => void;
    onAgent?: () => void;
    onStats?: () => void;
    onQuit?: () => void;
  },
): FooterItem[] {
  if (focus === "search") {
    return [
      { key: "↑↓", label: zh ? "选择" : "select" },
      { key: "Enter", label: resumeUnsupported ? (zh ? "查看" : "open") : (zh ? "续接" : "resume"), onClick: actions?.onEnter },
      { key: "→", label: zh ? "详情" : "details" },
      { key: "Tab", label: zh ? "切区" : "zone", onClick: actions?.onToggleFocus },
      { key: "Esc", label: zh ? "返回" : "back", onClick: actions?.onToggleFocus },
    ];
  }
  if (focus === "options") {
    return [
      { key: "Space", label: zh ? "开关" : "toggle" },
      { key: "Enter", label: zh ? "启动" : "launch", onClick: actions?.onEnter },
      { key: "Tab", label: zh ? "切区" : "zone", onClick: actions?.onToggleFocus },
      { key: "/", label: zh ? "搜会话" : "sessions", onClick: actions?.onSearch },
      { key: "m", label: zh ? "模型" : "model", onClick: actions?.onModel },
      { key: "p", label: zh ? "服务商" : "provider", onClick: actions?.onProvider },
      { key: "v", label: zh ? "版本" : "version", onClick: actions?.onVersion },
      { key: "q", label: zh ? "退出" : "quit", onClick: actions?.onQuit },
    ];
  }
  return [
    { key: "Enter", label: zh ? "启动" : "launch", onClick: actions?.onEnter },
    { key: "Tab", label: zh ? "切区" : "zone", onClick: actions?.onToggleFocus },
    { key: "/", label: zh ? "搜会话" : "sessions", onClick: actions?.onSearch },
    { key: "←→", label: zh ? "工具" : "tool" },
    { key: "m", label: zh ? "模型" : "model", onClick: actions?.onModel },
    { key: "p", label: zh ? "服务商" : "provider", onClick: actions?.onProvider },
    { key: "v", label: zh ? "版本" : "version", onClick: actions?.onVersion },
    { key: "a", label: "agent", onClick: actions?.onAgent },
    { key: "s", label: zh ? "统计" : "stats", onClick: actions?.onStats },
    { key: "q", label: zh ? "退出" : "quit", onClick: actions?.onQuit },
  ];
}

export function drawTitledCard(
  frame: Frame,
  rect: Rect,
  title: string,
  focused: boolean,
  caps: TerminalCapabilities,
  inks: CockpitInks,
  variant: "accent" | "cyan" | "modal" | "modalCyan" = "accent",
): Rect {
  const bg =
    variant === "modal" || variant === "modalCyan"
      ? inks.modal
      : focused
        ? inks.panelFocus
        : inks.panel;
  paint(frame, rect, bg);

  const borderStyle =
    variant === "modal" ? inks.borderModal
      : variant === "modalCyan" ? inks.borderModalCyan
        : !focused ? inks.borderIdle
          : variant === "cyan" ? inks.borderCyan : inks.borderAccent;
  const titleStyle =
    variant === "modal" ? inks.titleModal
      : variant === "modalCyan" ? inks.titleModalCyan
        : !focused ? inks.titleIdle
          : variant === "cyan" ? inks.titleCyan : inks.titleAccent;

  return drawBox(frame.cells, rect, {
    border: focused ? caps.activeBoxBorder : caps.boxBorder,
    style: borderStyle,
    title: ` ${title} `,
    titleStyle,
  });
}
