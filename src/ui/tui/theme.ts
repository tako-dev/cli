import { defaultTheme, mergeThemes, type Color, type ColorDepth, type Frame, type Mouse, type Rect, type Theme } from "tui";
import type { ProviderType } from "../../providers/types";
import type { GlyphMode } from "./capabilities";

export interface ClientVisualStyle {
  icon: string;
  asciiIcon: string;
  hex: `#${string}`;
  rgb: number;
  ansi: Color;
  glowRgb: number;
}

export const CLIENT_STYLE: Record<string, ClientVisualStyle> = {
  pi: {
    icon: "π",
    asciiIcon: "P",
    hex: "#c084fc",
    rgb: 0xc084fc,
    ansi: 13,
    glowRgb: 0x3b1764,
  },
  "pi-web": {
    icon: "◎",
    asciiIcon: "O",
    hex: "#e879f9",
    rgb: 0xe879f9,
    ansi: 13,
    glowRgb: 0x4a155b,
  },
  "claude-code": {
    icon: "✦",
    asciiIcon: "*",
    hex: "#fbbf24",
    rgb: 0xfbbf24,
    ansi: 11,
    glowRgb: 0x452809,
  },
  codex: {
    icon: "◈",
    asciiIcon: "#",
    hex: "#38bdf8",
    rgb: 0x38bdf8,
    ansi: 12,
    glowRgb: 0x0c2e4e,
  },
  agy: {
    icon: "▲",
    asciiIcon: "^",
    hex: "#34d399",
    rgb: 0x34d399,
    ansi: 10,
    glowRgb: 0x09382a,
  },
  grok: {
    icon: "✶",
    asciiIcon: "+",
    hex: "#e2e8f0",
    rgb: 0xe2e8f0,
    ansi: 15,
    glowRgb: 0x1e293b,
  },
};

export const DEFAULT_CLIENT_STYLE: ClientVisualStyle = {
  icon: "▪",
  asciiIcon: "-",
  hex: "#38bdf8",
  rgb: 0x38bdf8,
  ansi: 14,
  glowRgb: 0x0f2a42,
};

export const PROV_STYLE: Record<ProviderType, { icon: string; asciiIcon: string; hex: `#${string}`; ansi: Color }> = {
  "claude-subscription": { icon: "✦", asciiIcon: "*", hex: "#fbbf24", ansi: 11 },
  "codex-subscription": { icon: "◈", asciiIcon: "#", hex: "#38bdf8", ansi: 12 },
  tako: { icon: "🐙", asciiIcon: "T", hex: "#22d3ee", ansi: 14 },
  anthropic: { icon: "△", asciiIcon: "A", hex: "#e879f9", ansi: 13 },
  deepseek: { icon: "🔮", asciiIcon: "D", hex: "#60a5fa", ansi: 12 },
  xiaomi: { icon: "🟠", asciiIcon: "M", hex: "#fb923c", ansi: 11 },
  custom: { icon: "⚙", asciiIcon: "C", hex: "#94a3b8", ansi: 7 },
};

export const SOURCE_HEX: Record<string, { hex: `#${string}`; ansi: Color }> = {
  cyan: { hex: "#22d3ee", ansi: 14 },
  yellow: { hex: "#fbbf24", ansi: 11 },
  blue: { hex: "#38bdf8", ansi: 12 },
  green: { hex: "#34d399", ansi: 10 },
  magenta: { hex: "#c084fc", ansi: 13 },
  white: { hex: "#e2e8f0", ansi: 15 },
  red: { hex: "#f87171", ansi: 9 },
  gray: { hex: "#94a3b8", ansi: 8 },
};

export const COCKPIT_THEME: Theme = mergeThemes(defaultTheme, {
  primary: { fg: "#22d3ee", bold: true },
  accent: { fg: "#34d399", bold: true },
  active: { fg: "#f8fafc", bg: "#17263f", bold: true },
  selected: { fg: "#22d3ee", bold: true },
  border: { fg: "#233554" },
  focusBorder: { fg: "#22d3ee", bold: true },
  muted: { fg: "#94a3b8" },
  placeholder: { fg: "#64748b" },
  danger: { fg: "#f87171", bold: true },
  success: { fg: "#34d399", bold: true },
  warning: { fg: "#fbbf24", bold: true },
  surface: { bg: "#0d1626" },
  overlay: { bg: "#0b1322" },
});

export interface CockpitSymbols {
  pointer: string;
  radioOn: string;
  radioOff: string;
  star: string;
  dotOn: string;
  dotOff: string;
  chevronRight: string;
  chevronLeft: string;
  dividerV: string;
  dividerH: string;
  tabLeftActive: string;
  tabRightActive: string;
  tabLeftIdle: string;
  tabRightIdle: string;
  search: string;
}

export function getSymbols(mode: GlyphMode): CockpitSymbols {
  if (mode === "ascii") {
    return {
      pointer: ">",
      radioOn: "(*)",
      radioOff: "( )",
      star: "*",
      dotOn: "*",
      dotOff: "o",
      chevronRight: ">",
      chevronLeft: "<",
      dividerV: "|",
      dividerH: "-",
      tabLeftActive: "|",
      tabRightActive: "|",
      tabLeftIdle: ":",
      tabRightIdle: ":",
      search: "/",
    };
  }
  return {
    pointer: "▸",
    radioOn: "◉",
    radioOff: "○",
    star: "★",
    dotOn: "●",
    dotOff: "○",
    chevronRight: "›",
    chevronLeft: "‹",
    dividerV: "│",
    dividerH: "─",
    tabLeftActive: "┃",
    tabRightActive: "┃",
    tabLeftIdle: "│",
    tabRightIdle: "│",
    search: "⌕",
  };
}

export function makeCockpitInks(frame: Frame, colors: ColorDepth, clientStyle: ClientVisualStyle) {
  const tc = colors === "truecolor";
  const bgAbyss: Color = tc ? "#060b14" : "default";
  const bgPanel: Color = tc ? "#0a1220" : "default";
  const bgPanelFocus: Color = tc ? "#0d182b" : "default";
  const bgRowActive: Color = tc ? "#162642" : "default";
  const bgModal: Color = tc ? "#0c1628" : "default";
  const bgModalRow: Color = tc ? "#1a2d4d" : "default";
  const bgChip: Color = tc ? "#132138" : "default";
  const bgKeycap: Color = tc ? "#172740" : "default";
  const bgScrim: Color = tc ? "#04070d" : "default";
  const accentFg: Color = tc ? clientStyle.hex : clientStyle.ansi;
  const cyanFg: Color = tc ? "#22d3ee" : 14;
  const emeraldFg: Color = tc ? "#34d399" : 10;
  const amberFg: Color = tc ? "#fbbf24" : 11;
  const redFg: Color = tc ? "#f87171" : 9;
  const textFg: Color = tc ? "#e2e8f0" : "default";
  const brightFg: Color = tc ? "#f8fafc" : 15;
  const mutedFg: Color = tc ? "#94a3b8" : 7;
  const faintFg: Color = tc ? "#64748b" : 8;
  const borderIdleFg: Color = tc ? "#1e2f4a" : 8;

  const s = frame.styles.style;
  return {
    tc,
    bgPanel,
    bgPanelFocus,
    bgModal,
    accentFg,
    cyanFg,
    emeraldFg,
    amberFg,
    redFg,
    abyss: s({ fg: textFg, bg: bgAbyss }),
    scrim: s({ fg: faintFg, bg: bgScrim, dim: true }),
    panel: s({ fg: textFg, bg: bgPanel }),
    panelFocus: s({ fg: textFg, bg: bgPanelFocus }),
    modal: s({ fg: textFg, bg: bgModal }),
    borderIdle: s({ fg: borderIdleFg, bg: bgPanel }),
    borderAccent: s({ fg: accentFg, bg: bgPanelFocus, bold: true }),
    borderCyan: s({ fg: cyanFg, bg: bgPanelFocus, bold: true }),
    borderModal: s({ fg: accentFg, bg: bgModal, bold: true }),
    borderModalCyan: s({ fg: cyanFg, bg: bgModal, bold: true }),
    titleAccent: s({ fg: accentFg, bg: bgPanelFocus, bold: true }),
    titleIdle: s({ fg: mutedFg, bg: bgPanel, bold: true }),
    titleCyan: s({ fg: cyanFg, bg: bgPanelFocus, bold: true }),
    titleModal: s({ fg: accentFg, bg: bgModal, bold: true }),
    titleModalCyan: s({ fg: cyanFg, bg: bgModal, bold: true }),
    plain: s({ fg: textFg, bg: bgPanel }),
    plainFocus: s({ fg: textFg, bg: bgPanelFocus }),
    bold: s({ fg: brightFg, bg: bgPanel, bold: true }),
    boldFocus: s({ fg: brightFg, bg: bgPanelFocus, bold: true }),
    muted: s({ fg: mutedFg, bg: bgPanel }),
    mutedFocus: s({ fg: mutedFg, bg: bgPanelFocus }),
    faint: s({ fg: faintFg, bg: bgPanel, dim: !tc }),
    faintFocus: s({ fg: faintFg, bg: bgPanelFocus, dim: !tc }),
    rowSelected: s({ fg: brightFg, bg: bgRowActive, bold: true, inverse: !tc }),
    rowSelectedAccent: s({ fg: accentFg, bg: bgRowActive, bold: true, inverse: !tc }),
    rowSelectedCyan: s({ fg: cyanFg, bg: bgRowActive, bold: true, inverse: !tc }),
    rowSelectedMuted: s({ fg: mutedFg, bg: bgRowActive, inverse: !tc }),
    modalText: s({ fg: textFg, bg: bgModal }),
    modalBold: s({ fg: brightFg, bg: bgModal, bold: true }),
    modalMuted: s({ fg: mutedFg, bg: bgModal }),
    modalFaint: s({ fg: faintFg, bg: bgModal, dim: !tc }),
    modalRowActive: s({ fg: brightFg, bg: bgModalRow, bold: true, inverse: !tc }),
    modalRowAccent: s({ fg: accentFg, bg: bgModalRow, bold: true, inverse: !tc }),
    accent: s({ fg: accentFg, bg: bgPanel, bold: true }),
    accentOnFocus: s({ fg: accentFg, bg: bgPanelFocus, bold: true }),
    cyan: s({ fg: cyanFg, bg: bgPanel, bold: true }),
    cyanOnFocus: s({ fg: cyanFg, bg: bgPanelFocus, bold: true }),
    green: s({ fg: emeraldFg, bg: bgPanel, bold: true }),
    greenOnFocus: s({ fg: emeraldFg, bg: bgPanelFocus, bold: true }),
    amber: s({ fg: amberFg, bg: bgPanel, bold: true }),
    amberOnFocus: s({ fg: amberFg, bg: bgPanelFocus, bold: true }),
    red: s({ fg: redFg, bg: bgPanel, bold: true }),
    chip: s({ fg: textFg, bg: bgChip }),
    chipCyan: s({ fg: cyanFg, bg: bgChip, bold: true }),
    chipAccent: s({ fg: accentFg, bg: bgChip, bold: true }),
    keycap: s({ fg: brightFg, bg: bgKeycap, bold: true }),
    keylabel: s({ fg: mutedFg, bg: bgAbyss }),
    meterFillGreen: s({ fg: emeraldFg, bg: bgChip }),
    meterFillAmber: s({ fg: amberFg, bg: bgChip }),
    meterFillRed: s({ fg: redFg, bg: bgChip }),
    meterFillCyan: s({ fg: cyanFg, bg: bgPanel }),
    meterTrack: s({ fg: borderIdleFg, bg: bgPanel }),
    namedColor: (name: string, onBg: "panel" | "focus" | "active" | "modal" | "abyss" = "panel", bold = false) => {
      const entry = SOURCE_HEX[name] ?? SOURCE_HEX.white;
      const fg = tc ? entry.hex : entry.ansi;
      const bg =
        onBg === "focus" ? bgPanelFocus
          : onBg === "active" ? bgRowActive
            : onBg === "modal" ? bgModal
              : onBg === "abyss" ? bgAbyss
                : bgPanel;
      return s({ fg, bg, bold });
    },
  };
}

export type CockpitInks = ReturnType<typeof makeCockpitInks>;

export interface HitZone {
  rect: Rect;
  onClick?: () => void;
  onWheel?: (dir: "up" | "down") => void;
}

/**
 * Lightweight immediate-mode mouse hit-box registry rebuilt each frame.
 * Last registered zone wins (so modal overlays automatically block background clicks).
 */
export class HitMap {
  private zones: HitZone[] = [];
  private modalLock = false;

  clear(): void {
    this.zones.length = 0;
    this.modalLock = false;
  }

  /** Marks a modal backdrop so clicks/wheels outside modal zones don't leak to underlying panels. */
  lockModalBackdrop(rect: Rect, onOutsideClick?: () => void): void {
    this.modalLock = true;
    this.zones.push({
      rect,
      onClick: onOutsideClick ?? (() => {}),
      onWheel: () => {},
    });
  }

  add(rect: Rect, handlers: { onClick?: () => void; onWheel?: (dir: "up" | "down") => void }): void {
    if (rect.columns <= 0 || rect.rows <= 0) return;
    this.zones.push({ rect, ...handlers });
  }

  isModalLocked(): boolean {
    return this.modalLock;
  }

  dispatch(mouse: Mouse | undefined): boolean {
    if (!mouse) return false;
    const { x, y, action, button } = mouse;
    if (action === "press" && button === "left") {
      for (let i = this.zones.length - 1; i >= 0; i--) {
        const z = this.zones[i]!;
        if (containsPoint(z.rect, x, y) && z.onClick) {
          z.onClick();
          return true;
        }
      }
      return false;
    }
    if (action === "scroll-up" || action === "scroll-down") {
      const dir = action === "scroll-up" ? "up" : "down";
      for (let i = this.zones.length - 1; i >= 0; i--) {
        const z = this.zones[i]!;
        if (containsPoint(z.rect, x, y) && z.onWheel) {
          z.onWheel(dir);
          return true;
        }
      }
    }
    return false;
  }
}

function containsPoint(rect: Rect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.columns && y >= rect.y && y < rect.y + rect.rows;
}
