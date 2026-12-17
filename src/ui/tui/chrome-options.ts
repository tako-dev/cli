import { createTestApp, drawMeter, paint, text, truncate, widthOf, type Frame, type Rect } from "tui";
import { apiErrorText } from "../../api-error";
import type { LaunchOption } from "../../clients";
import type { Provider } from "../../providers/types";
import type { OfficialQuota } from "../../quota";
import { getGroupSelection } from "../shared/launch-options";
import type { OptionRow } from "../shared/types";
import { detectTerminalCapabilities, type TerminalCapabilities } from "./capabilities";
import {
  CLIENT_STYLE,
  COCKPIT_THEME,
  DEFAULT_CLIENT_STYLE,
  getSymbols,
  HitMap,
  makeCockpitInks,
  type CockpitInks,
} from "./theme";

export interface QuotaSlotMeter {
  label: string;
  remainPct: number;
  level: "green" | "yellow" | "red";
}

export type FormattedQuota =
  | { kind: "none" }
  | { kind: "error"; text: string }
  | { kind: "balance"; label: string; amount: string; level: "green" | "yellow" | "red" }
  | { kind: "today"; label: string; amount: string }
  | { kind: "slots"; slots: QuotaSlotMeter[] };

export function formatQuotaTelemetry(quota: OfficialQuota | null | undefined, zh: boolean): FormattedQuota {
  if (!quota || quota.status === "unsupported") return { kind: "none" };
  if (quota.status === "error") {
    return {
      kind: "error",
      text: `💰 ${apiErrorText(quota.hint, zh ? "用量获取失败" : "quota unavailable")}`,
    };
  }

  if (quota.provider === "tako") {
    const hasLimits = Boolean(quota.primary?.costLimit || quota.secondary?.costLimit || quota.daily?.costLimit);
    if (!hasLimits) {
      if (typeof quota.balanceUsd === "number" && Number.isFinite(quota.balanceUsd)) {
        const safe = Math.max(0, quota.balanceUsd);
        const level = safe > 5 ? "green" : safe > 1 ? "yellow" : "red";
        return {
          kind: "balance",
          label: `💰 ${zh ? "余额" : "Balance"}: `,
          amount: `$${safe.toFixed(2)}`,
          level,
        };
      }
      const slot = quota.daily ?? quota.primary ?? quota.secondary;
      if (!slot) return { kind: "none" };
      const used = slot.costUsed ?? 0;
      return {
        kind: "today",
        label: `💰 ${zh ? "今日" : "Today"}: `,
        amount: `$${used.toFixed(2)}`,
      };
    }
  }

  const labelOf = (mins: number | undefined, fallbackH: number, fallbackD?: number): string => {
    if (mins && mins >= 1440) return `${Math.round(mins / 1440)}d`;
    if (mins) return `${Math.round(mins / 60)}h`;
    return fallbackD ? `${fallbackD}d` : `${fallbackH}h`;
  };
  const remainOf = (usedPct: number) => Math.max(0, Math.min(100, 100 - Math.round(usedPct)));

  const slots: QuotaSlotMeter[] = [];
  const pushSlot = (label: string, usedPct: number) => {
    const remainPct = remainOf(usedPct);
    const level = remainPct > 30 ? "green" : remainPct > 10 ? "yellow" : "red";
    slots.push({ label, remainPct, level });
  };

  if (quota.primary) pushSlot(labelOf(quota.primary.windowMinutes, 5), quota.primary.usedPct);
  if (quota.secondary) pushSlot(labelOf(quota.secondary.windowMinutes, 24, 7), quota.secondary.usedPct);
  if (quota.modelLimits?.opus) pushSlot("opus", quota.modelLimits.opus.usedPct);

  return slots.length > 0 ? { kind: "slots", slots } : { kind: "none" };
}

export function drawQuotaInline(
  frame: Frame,
  clip: Rect,
  row: number,
  minX: number,
  rightEdge: number,
  quota: OfficialQuota | null | undefined,
  zh: boolean,
  bgColor: `#${string}` | "default",
  caps: TerminalCapabilities,
  inks: CockpitInks,
): void {
  const fq = formatQuotaTelemetry(quota, zh);
  if (fq.kind === "none" || rightEdge <= minX + 8) return;
  const s = frame.styles.style;
  const muted = s({ fg: caps.isTruecolor ? "#94a3b8" : 7, bg: bgColor });
  const colorFor = (lvl: "green" | "yellow" | "red") =>
    s({
      fg: lvl === "green" ? inks.emeraldFg : lvl === "yellow" ? inks.amberFg : inks.redFg,
      bg: bgColor,
      bold: true,
    });

  if (fq.kind === "error") {
    const shown = truncate(fq.text, Math.max(8, rightEdge - minX));
    text(frame, rightEdge - widthOf(shown), row, shown, muted, clip);
    return;
  }
  if (fq.kind === "balance") {
    const totalW = widthOf(fq.label) + widthOf(fq.amount);
    if (rightEdge - totalW < minX) return;
    const startX = rightEdge - totalW;
    text(frame, startX, row, fq.label, muted, clip);
    text(frame, startX + widthOf(fq.label), row, fq.amount, colorFor(fq.level), clip);
    return;
  }
  if (fq.kind === "today") {
    const totalW = widthOf(fq.label) + widthOf(fq.amount);
    if (rightEdge - totalW < minX) return;
    const startX = rightEdge - totalW;
    text(frame, startX, row, fq.label, muted, clip);
    text(frame, startX + widthOf(fq.label), row, fq.amount, colorFor("green"), clip);
    return;
  }

  const showMeters = rightEdge - minX >= 42 && caps.glyphMode === "unicode";
  const barCols = showMeters ? 5 : 0;
  const chunks = fq.slots.map((slot) => ({
    prefix: `${slot.label} ${zh ? "剩" : ""} `.replace(/\s+/g, " "),
    pct: `${slot.remainPct}%`,
    slot,
  }));

  let needed = widthOf("💰 ");
  chunks.forEach((c, idx) => {
    if (idx > 0) needed += widthOf(" · ");
    needed += widthOf(c.prefix) + widthOf(c.pct) + (barCols > 0 ? barCols + 1 : 0);
  });
  if (rightEdge - needed < minX) return;

  let x = rightEdge - needed;
  x = text(frame, x, row, "💰 ", muted, clip);
  chunks.forEach((c, idx) => {
    if (idx > 0) x = text(frame, x, row, " · ", muted, clip);
    x = text(frame, x, row, c.prefix, muted, clip);
    x = text(frame, x, row, c.pct, colorFor(c.slot.level), clip);
    if (barCols > 0) {
      x += 1;
      const fillStyle =
        c.slot.level === "green"
          ? inks.meterFillGreen
          : c.slot.level === "yellow"
            ? inks.meterFillAmber
            : inks.meterFillRed;
      drawMeter(
        frame,
        { x, y: row, columns: barCols, rows: 1 },
        c.slot.remainPct / 100,
        { style: fillStyle, track: inks.meterTrack },
      );
      x += barCols;
    }
  });
}

export function drawOptionsPanel(
  frame: Frame,
  rect: Rect,
  opts: {
    optionRows: OptionRow[];
    options: LaunchOption[];
    enabled: Set<string>;
    focusedArea: boolean;
    optionIdx: number;
    currentProv: Provider | undefined;
    provName: string;
    zh: boolean;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    hitMap?: HitMap;
    onClickRow?: (idx: number) => void;
    onWheel?: (dir: "up" | "down") => void;
  },
): void {
  if (rect.rows <= 0 || rect.columns <= 0) return;
  const { inks, caps, zh } = opts;
  const sym = getSymbols(caps.glyphMode);
  const bgStyle = opts.focusedArea ? inks.panelFocus : inks.panel;
  paint(frame, rect, bgStyle);
  if (opts.hitMap && opts.onWheel) {
    opts.hitMap.add(rect, { onWheel: opts.onWheel });
  }

  let y = rect.y;
  for (let idx = 0; idx < opts.optionRows.length; idx++) {
    if (y >= rect.y + rect.rows) break;
    const row = opts.optionRows[idx]!;
    const focused = opts.focusedArea && idx === opts.optionIdx;
    const rowRect: Rect = { x: rect.x, y, columns: rect.columns, rows: 1 };
    if (focused) paint(frame, rowRect, inks.rowSelected);
    if (opts.hitMap && opts.onClickRow) {
      const targetIdx = idx;
      opts.hitMap.add(rowRect, { onClick: () => opts.onClickRow!(targetIdx) });
    }

    let x = rect.x + 1;
    const ptr = focused ? `${sym.pointer} ` : "  ";
    x = text(frame, x, y, ptr, focused ? inks.rowSelectedAccent : bgStyle, rowRect);

    if (row.kind === "flag") {
      const opt = row.opt;
      const on = opts.enabled.has(opt.id);
      const radio = on ? sym.radioOn : sym.radioOff;
      const radioStyle = focused
        ? inks.rowSelectedAccent
        : on
          ? (opts.focusedArea ? inks.accentOnFocus : inks.accent)
          : (opts.focusedArea ? inks.mutedFocus : inks.muted);
      x = text(frame, x, y, `${radio} `, radioStyle, rowRect);

      const label = opt.label[zh ? "zh" : "en"] || opt.label.en;
      const labelStyle = focused ? inks.rowSelected : (opts.focusedArea ? inks.plainFocus : inks.plain);
      x = text(frame, x, y, label, labelStyle, rowRect);

      if (on || focused) {
        const flagStr = `  ${opt.flag}`;
        const flagStyle = focused ? inks.rowSelectedMuted : (opts.focusedArea ? inks.faintFocus : inks.faint);
        x = text(frame, x, y, truncate(flagStr, Math.max(0, rect.x + rect.columns - x - 1)), flagStyle, rowRect);
      }

      y += 1;
      if (focused && y < rect.y + rect.rows) {
        const desc = opt.description[zh ? "zh" : "en"] || opt.description.en;
        if (desc) {
          text(
            frame,
            rect.x + 5,
            y,
            truncate(desc, Math.max(8, rect.columns - 6)),
            opts.focusedArea ? inks.faintFocus : inks.faint,
            rect,
          );
          y += 1;
        }
      }
      continue;
    }

    if (row.kind === "group") {
      const cur = getGroupSelection(opts.options, opts.enabled, row.group);
      const curLabel = cur ? cur.shortLabel : (zh ? "默认" : "Default");
      const titleStyle = focused ? inks.rowSelected : (opts.focusedArea ? inks.plainFocus : inks.plain);
      const valStyle = focused
        ? inks.rowSelectedAccent
        : cur
          ? (opts.focusedArea ? inks.accentOnFocus : inks.accent)
          : (opts.focusedArea ? inks.mutedFocus : inks.muted);
      x = text(frame, x, y, `${row.title}: `, titleStyle, rowRect);
      x = text(frame, x, y, curLabel, valStyle, rowRect);
      x = text(frame, x, y, ` ${sym.chevronRight}`, focused ? inks.rowSelectedMuted : inks.faint, rowRect);

      if (focused) {
        const hint = zh ? "Enter 选择" : "Enter to pick";
        const hx = rect.x + rect.columns - widthOf(hint) - 1;
        if (hx > x + 2) text(frame, hx, y, hint, inks.rowSelectedMuted, rowRect);
      }
      y += 1;
      continue;
    }

    const titleStyle = focused ? inks.rowSelected : (opts.focusedArea ? inks.plainFocus : inks.plain);
    const provText = opts.currentProv ? opts.provName : (zh ? "未配置" : "Not set");
    const provStyle = focused
      ? inks.rowSelectedAccent
      : opts.currentProv
        ? (opts.focusedArea ? inks.accentOnFocus : inks.accent)
        : (opts.focusedArea ? inks.amberOnFocus : inks.amber);
    x = text(frame, x, y, `${row.title}: `, titleStyle, rowRect);
    x = text(frame, x, y, provText, provStyle, rowRect);
    x = text(frame, x, y, ` ${sym.star} ${sym.chevronRight}`, focused ? inks.rowSelectedAccent : inks.amber, rowRect);

    if (focused) {
      const hint = zh ? "Enter 切换/管理" : "Enter switch/manage";
      const hx = rect.x + rect.columns - widthOf(hint) - 1;
      if (hx > x + 2) text(frame, hx, y, hint, inks.rowSelectedMuted, rowRect);
    }
    y += 1;
  }
}

export function renderQuotaLineToText(quota: OfficialQuota, zh: boolean, columns = 120): string {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const app = createTestApp({
    columns,
    rows: 2,
    colors: "truecolor",
    theme: COCKPIT_THEME,
    surfaces: false,
    view(frame) {
      const inks = makeCockpitInks(frame, "truecolor", DEFAULT_CLIENT_STYLE);
      drawQuotaInline(frame, frame.rect, 0, 0, columns - 1, quota, zh, "#0a1526", caps, inks);
    },
  });
  return app.screen().join("\n");
}

export function renderOptionsSectionToText(opts: {
  optionRows: OptionRow[];
  options: LaunchOption[];
  enabled: Set<string>;
  focusedArea: boolean;
  optionIdx: number;
  currentProv: Provider | undefined;
  provName: string;
  zh: boolean;
  columns?: number;
  rows?: number;
}): string {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const app = createTestApp({
    columns: opts.columns ?? 120,
    rows: opts.rows ?? 16,
    colors: "truecolor",
    theme: COCKPIT_THEME,
    surfaces: false,
    view(frame) {
      const inks = makeCockpitInks(frame, "truecolor", CLIENT_STYLE.agy!);
      drawOptionsPanel(frame, frame.rect, { ...opts, caps, inks });
    },
  });
  return app.screen().join("\n");
}
