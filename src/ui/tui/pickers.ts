import { center, createTestApp, paint, text, truncate, widthOf, type Frame, type Rect } from "tui";
import type { LaunchOption } from "../../clients";
import type { Provider } from "../../providers/types";
import {
  MODEL_PAGE_SIZE,
  modelPickerWindow,
  resolveModelPickerEntries,
} from "../shared/model-picker";
import { detectTerminalCapabilities, type TerminalCapabilities } from "./capabilities";
import { drawCockpitFooter, drawTitledCard } from "./chrome";
import {
  CLIENT_STYLE,
  COCKPIT_THEME,
  getSymbols,
  HitMap,
  makeCockpitInks,
  type CockpitInks,
} from "./theme";

export function drawProviderPickerModal(
  frame: Frame,
  screenRect: Rect,
  opts: {
    provs: Provider[];
    provIdx: number;
    pickerIdx: number;
    zh: boolean;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    hitMap?: HitMap;
    onSelectRow?: (idx: number) => void;
    onEditKey?: () => void;
    onManage?: () => void;
    onCancel?: () => void;
    onWheel?: (dir: "up" | "down") => void;
  },
): void {
  const { provs, provIdx, pickerIdx, zh, caps, inks } = opts;
  const sym = getSymbols(caps.glyphMode);
  const modalCols = Math.min(Math.max(44, screenRect.columns - 12), 76);
  const modalRows = Math.min(Math.max(10, provs.length + 7), screenRect.rows - 2);
  const modalRect = center(screenRect, modalCols, modalRows);

  if (opts.hitMap) {
    opts.hitMap.lockModalBackdrop(screenRect, opts.onCancel);
  }

  const inner = drawTitledCard(
    frame,
    modalRect,
    `▣ ${zh ? "选择服务商" : "Pick Provider"}`,
    true,
    caps,
    inks,
    "modal",
  );
  if (inner.rows <= 0 || inner.columns <= 0) return;
  if (opts.hitMap) {
    // Absorb clicks inside modal frame so they don't trigger backdrop dismiss
    opts.hitMap.add(modalRect, { onClick: () => {}, onWheel: opts.onWheel });
  }

  let y = inner.y;
  const maxListBottom = inner.y + inner.rows - 2;

  if (provs.length === 0 && y < maxListBottom) {
    text(
      frame,
      inner.x + 1,
      y,
      zh ? "暂无兼容此工具的服务商" : "No compatible providers",
      inks.modalMuted,
      inner,
    );
    y += 1;
  }

  for (let i = 0; i < provs.length && y < maxListBottom; i++) {
    const p = provs[i]!;
    const focused = pickerIdx === i;
    const isCur = i === provIdx;
    const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
    if (focused) paint(frame, rowRect, inks.modalRowActive);
    if (opts.hitMap && opts.onSelectRow) {
      const idx = i;
      opts.hitMap.add(rowRect, { onClick: () => opts.onSelectRow!(idx) });
    }

    let x = inner.x + 1;
    x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.modalRowAccent : inks.modalText, rowRect);
    x = text(frame, x, y, p.name, focused ? inks.modalRowActive : inks.modalBold, rowRect);
    if (p.email) {
      const em = `  (${p.email})`;
      x = text(frame, x, y, truncate(em, Math.max(0, inner.x + inner.columns - x - 4)), inks.modalMuted, rowRect);
    }
    if (isCur) {
      text(frame, x + 1, y, sym.star, inks.green, rowRect);
    }
    y += 1;
  }

  if (y < maxListBottom) y += 1;
  if (y <= maxListBottom) {
    const manageFocused = pickerIdx === provs.length;
    const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
    if (manageFocused) paint(frame, rowRect, inks.modalRowActive);
    if (opts.hitMap && opts.onSelectRow) {
      opts.hitMap.add(rowRect, { onClick: () => opts.onSelectRow!(provs.length) });
    }
    const label = `${manageFocused ? sym.pointer : " "} ⚙  ${zh ? "管理服务商…" : "Manage providers…"}`;
    text(frame, inner.x + 1, y, label, manageFocused ? inks.modalRowAccent : inks.modalText, rowRect);
  }

  const footerRect: Rect = { x: inner.x, y: inner.y + inner.rows - 1, columns: inner.columns, rows: 1 };
  drawCockpitFooter(
    frame,
    footerRect,
    [
      { key: "↑↓", label: zh ? "选择" : "select" },
      { key: "Enter", label: zh ? "切换" : "switch", onClick: () => opts.onSelectRow?.(pickerIdx) },
      { key: "k", label: zh ? "改Key" : "edit key", onClick: opts.onEditKey },
      { key: "m", label: zh ? "管理" : "manage", onClick: opts.onManage },
      { key: "Esc", label: zh ? "取消" : "cancel", onClick: opts.onCancel },
    ],
    inks,
    opts.hitMap,
  );
}

export function drawGroupPickerModal(
  frame: Frame,
  screenRect: Rect,
  opts: {
    group: string;
    options: LaunchOption[];
    enabled: Set<string>;
    pickerIdx: number;
    zh: boolean;
    pickCounts?: Record<string, number>;
    query?: string;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    hitMap?: HitMap;
    onSelectRow?: (idx: number) => void;
    onCancel?: () => void;
    onWheel?: (dir: "up" | "down") => void;
  },
): void {
  const { group, options, enabled, pickerIdx, zh, caps, inks } = opts;
  const pickCounts = opts.pickCounts ?? {};
  const query = opts.query ?? "";
  const sym = getSymbols(caps.glyphMode);
  const groupOpts = options.filter((o) => o.group === group);
  const isModelGroup = group === "model";
  const modelEntries = isModelGroup
    ? resolveModelPickerEntries(groupOpts, pickCounts, query, zh)
    : [];
  const win = isModelGroup
    ? modelPickerWindow(pickerIdx, modelEntries.length)
    : { start: 0, end: groupOpts.length };

  const title = isModelGroup
    ? (zh ? "选择模型" : "Pick Model")
    : group === "subagent-model"
      ? (zh ? "子代理模型" : "Subagent Model")
      : group;
  const isDefaultCur = !groupOpts.some((o) => enabled.has(o.id));

  const modalCols = Math.min(Math.max(52, screenRect.columns - 10), 86);
  const modalRows = Math.min(Math.max(14, MODEL_PAGE_SIZE + 8), screenRect.rows - 2);
  const modalRect = center(screenRect, modalCols, modalRows);

  if (opts.hitMap) {
    opts.hitMap.lockModalBackdrop(screenRect, opts.onCancel);
  }

  const inner = drawTitledCard(frame, modalRect, `▣ ${title}`, true, caps, inks, "modal");
  if (inner.rows <= 0 || inner.columns <= 0) return;
  if (opts.hitMap) {
    opts.hitMap.add(modalRect, { onClick: () => {}, onWheel: opts.onWheel });
  }

  let y = inner.y;
  const maxListBottom = inner.y + inner.rows - 2;

  if (isModelGroup && y < maxListBottom) {
    let sx = inner.x + 1;
    sx = text(frame, sx, y, `${sym.chevronRight} `, inks.titleModal, inner);
    const placeholder = zh ? "输入字母筛选" : "Type to filter";
    sx = text(frame, sx, y, query || placeholder, query ? inks.modalBold : inks.modalFaint, inner);
    text(frame, sx, y, "█", inks.titleModal, inner);

    if (modelEntries.length > MODEL_PAGE_SIZE) {
      const counter = `${pickerIdx + 1}/${modelEntries.length}`;
      text(frame, inner.x + inner.columns - widthOf(counter) - 1, y, counter, inks.modalFaint, inner);
    }
    y += 1;
  }

  if (isModelGroup) {
    const slice = modelEntries.slice(win.start, win.end);
    for (let i = 0; i < slice.length && y < maxListBottom; i++) {
      const entry = slice[i]!;
      const idx = win.start + i;
      const focused = pickerIdx === idx;
      const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      if (focused) paint(frame, rowRect, inks.modalRowActive);
      if (opts.hitMap && opts.onSelectRow) {
        opts.hitMap.add(rowRect, { onClick: () => opts.onSelectRow!(idx) });
      }

      let x = inner.x + 1;
      x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.modalRowAccent : inks.modalText, rowRect);

      if (entry.kind === "default" || !entry.option) {
        const defText = zh
          ? "默认（跟随客户端，不传 --model）"
          : "Default (client built-in, no --model)";
        x = text(frame, x, y, defText, focused ? inks.modalRowActive : inks.modalText, rowRect);
        if (isDefaultCur) {
          text(frame, x + 1, y, sym.star, inks.green, rowRect);
        }
        y += 1;
        continue;
      }

      const opt = entry.option;
      const isCur = enabled.has(opt.id);
      const label = opt.label[zh ? "zh" : "en"] || opt.label.en;
      x = text(frame, x, y, label, focused ? inks.modalRowActive : inks.modalBold, rowRect);
      if (isCur) {
        x = text(frame, x + 1, y, sym.star, inks.green, rowRect);
      }
      const flag = `  ${opt.flag}`;
      text(frame, x, y, truncate(flag, Math.max(0, inner.x + inner.columns - x - 1)), inks.modalFaint, rowRect);
      y += 1;

      if (focused && y < maxListBottom) {
        const desc = opt.description[zh ? "zh" : "en"] || opt.description.en;
        if (desc) {
          text(frame, inner.x + 4, y, truncate(desc, Math.max(10, inner.columns - 5)), inks.modalMuted, inner);
          y += 1;
        }
      }
    }

    if (modelEntries.length === 0 && y < maxListBottom) {
      text(frame, inner.x + 1, y, zh ? "无匹配模型" : "No matching models", inks.modalMuted, inner);
    }
  } else {
    // Non-model group picker (e.g. subagent-model)
    if (y < maxListBottom) {
      const focused = pickerIdx === 0;
      const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      if (focused) paint(frame, rowRect, inks.modalRowActive);
      if (opts.hitMap && opts.onSelectRow) {
        opts.hitMap.add(rowRect, { onClick: () => opts.onSelectRow!(0) });
      }
      let x = inner.x + 1;
      x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.modalRowAccent : inks.modalText, rowRect);
      x = text(frame, x, y, zh ? "默认（不指定）" : "Default (none)", focused ? inks.modalRowActive : inks.modalText, rowRect);
      if (isDefaultCur) text(frame, x + 1, y, sym.star, inks.green, rowRect);
      y += 1;
    }

    for (let idx = 0; idx < groupOpts.length && y < maxListBottom; idx++) {
      const opt = groupOpts[idx]!;
      const focused = pickerIdx === idx + 1;
      const isCur = enabled.has(opt.id);
      const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      if (focused) paint(frame, rowRect, inks.modalRowActive);
      if (opts.hitMap && opts.onSelectRow) {
        const target = idx + 1;
        opts.hitMap.add(rowRect, { onClick: () => opts.onSelectRow!(target) });
      }
      let x = inner.x + 1;
      x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.modalRowAccent : inks.modalText, rowRect);
      const label = opt.label[zh ? "zh" : "en"] || opt.label.en;
      x = text(frame, x, y, label, focused ? inks.modalRowActive : inks.modalBold, rowRect);
      if (isCur) x = text(frame, x + 1, y, sym.star, inks.green, rowRect);
      text(frame, x, y, truncate(`  ${opt.flag}`, Math.max(0, inner.x + inner.columns - x - 1)), inks.modalFaint, rowRect);
      y += 1;

      if (focused && y < maxListBottom) {
        const desc = opt.description[zh ? "zh" : "en"] || opt.description.en;
        if (desc) {
          text(frame, inner.x + 4, y, truncate(desc, Math.max(10, inner.columns - 5)), inks.modalMuted, inner);
          y += 1;
        }
      }
    }
  }

  const footerRect: Rect = { x: inner.x, y: inner.y + inner.rows - 1, columns: inner.columns, rows: 1 };
  drawCockpitFooter(
    frame,
    footerRect,
    [
      { key: "↑↓", label: zh ? "选择" : "select" },
      { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => opts.onSelectRow?.(pickerIdx) },
      { key: "Esc", label: zh ? "取消" : "cancel", onClick: opts.onCancel },
    ],
    inks,
    opts.hitMap,
  );
}

/**
 * Pure single-frame test renderers for GroupPicker & ProviderPicker unit assertions.
 */
export function renderGroupPickerToText(opts: {
  group: string;
  options: LaunchOption[];
  enabled: Set<string>;
  pickerIdx: number;
  zh: boolean;
  pickCounts?: Record<string, number>;
  query?: string;
}): string {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const app = createTestApp({
    columns: 120,
    rows: 28,
    colors: "truecolor",
    theme: COCKPIT_THEME,
    surfaces: false,
    view(frame) {
      const inks = makeCockpitInks(frame, "truecolor", CLIENT_STYLE.agy!);
      drawGroupPickerModal(frame, frame.rect, { ...opts, caps, inks });
    },
  });
  return app.screen().join("\n");
}

export function renderProviderPickerToText(opts: {
  provs: Provider[];
  provIdx: number;
  pickerIdx: number;
  zh: boolean;
}): string {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const app = createTestApp({
    columns: 120,
    rows: 22,
    colors: "truecolor",
    theme: COCKPIT_THEME,
    surfaces: false,
    view(frame) {
      const inks = makeCockpitInks(frame, "truecolor", CLIENT_STYLE.agy!);
      drawProviderPickerModal(frame, frame.rect, { ...opts, caps, inks });
    },
  });
  return app.screen().join("\n");
}
