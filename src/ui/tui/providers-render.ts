import { center, paint, split, text, truncate, widthOf, type Frame, type Rect } from "tui";
import type { ClientConfig } from "../../clients";
import { PROVIDER_TYPE_NAMES, type Provider, type ProviderType } from "../../providers/types";
import type { TerminalCapabilities } from "./capabilities";
import {
  drawClientAndModuleRail,
  drawCockpitFooter,
  drawCockpitHeader,
  drawTitledCard,
  type CockpitLogEntry,
} from "./chrome";
import {
  ADD_TYPES,
  drawAddTypeBody,
  drawDetailBody,
  drawInputBody,
  drawSubmodelBody,
} from "./providers-wizards";
import {
  CLIENT_STYLE,
  DEFAULT_CLIENT_STYLE,
  getSymbols,
  HitMap,
  makeCockpitInks,
  PROV_STYLE,
} from "./theme";

export { ADD_TYPES };

export type ProviderScreen =
  | "list"
  | "detail"
  | "add-type"
  | "add-key"
  | "add-url"
  | "add-model"
  | "add-ctx"
  | "submodel"
  | "submodel-custom"
  | "scanning"
  | "logging-in";

const VERSION = process.env.VERSION || "dev";

export interface ProviderRenderState {
  screen: ProviderScreen;
  clients: ClientConfig[];
  tabIdx: number;
  compatible: Provider[];
  defaultId?: string;
  boundId?: string;
  rowIdx: number;
  detailIdx: number;
  detailActions: string[];
  selectedProv?: Provider;
  isRekeyExisting: boolean;
  message: string;
  addType: ProviderType;
  addKey: string;
  addUrl: string;
  addModel: string;
  addCtx: string;
  subModelInput: string;
  loginTool: "claude" | "codex";
  zh: boolean;
}

export interface ProviderRenderCallbacks {
  onSelectTab: (idx: number) => void;
  onClickListRow: (idx: number) => void;
  onClickDetailAction: (idx: number) => void;
  onClickAddType: (idx: number) => void;
  onClickModelChoice: (idx: number) => void;
  onClickSubmodel: (idx: number) => void;
  onWheelList: (dir: "up" | "down") => void;
  onBack: () => void;
}

export function renderProvidersScreen(
  frame: Frame,
  state: ProviderRenderState,
  cb: ProviderRenderCallbacks,
  caps: TerminalCapabilities,
  hitMap: HitMap,
  logs: CockpitLogEntry[] = [],
): void {
  const curClient = state.clients[state.tabIdx];
  const cs = curClient ? (CLIENT_STYLE[curClient.id] ?? DEFAULT_CLIENT_STYLE) : DEFAULT_CLIENT_STYLE;
  const inks = makeCockpitInks(frame, caps.colors, cs);
  const sym = getSymbols(caps.glyphMode);
  const ascii = caps.glyphMode === "ascii";
  const { zh } = state;
  paint(frame, frame.rect, inks.abyss);

  const headerRows = frame.rect.rows >= 22 ? 2 : 1;
  const [headerRect, railRect, bodyRect, footerRect] = split(frame.rect, "rows", [
    headerRows,
    1,
    { grow: 1, min: 6 },
    1,
  ]);

  const headerTitle =
    state.screen === "add-key" && state.isRekeyExisting
      ? `🔑 ${zh ? "更新服务商 API Key" : "Update Provider API Key"}`
      : `⚡ ${zh ? "服务商管理中心 (Providers)" : "Provider Management"}`;

  drawCockpitHeader(frame, headerRect!, {
    version: VERSION,
    subtitle: headerTitle,
    toast: state.message ? `✓ ${state.message}` : "",
    logs,
    clientStyle: cs,
    caps,
    inks,
    zh,
  });

  if (state.screen === "list") {
    drawClientAndModuleRail(frame, railRect!, {
      clients: state.clients.map((c) => ({ id: c.id, name: c.name })),
      activeIdx: state.tabIdx,
      onSelectClient: cb.onSelectTab,
      caps,
      inks,
      hitMap,
      zh,
    });
  } else {
    paint(frame, railRect!, inks.panel);
    const crumb = ` [← Esc]  ${curClient?.name ?? "Tako"}  ${sym.chevronRight}  ${state.screen}`;
    text(frame, railRect!.x + 1, railRect!.y, crumb, inks.muted, railRect!);
    hitMap.add({ x: railRect!.x + 1, y: railRect!.y, columns: 9, rows: 1 }, { onClick: cb.onBack });
  }

  if (state.screen === "scanning" || state.screen === "logging-in") {
    const box = center(bodyRect!, Math.min(64, bodyRect!.columns - 4), 7);
    const inner = drawTitledCard(
      frame,
      box,
      state.screen === "scanning" ? (zh ? "⏳ 扫描订阅" : "⏳ Scanning") : (zh ? "🔐 浏览器授权" : "🔐 Browser Auth"),
      true,
      caps,
      inks,
      "cyan",
    );
    const msg =
      state.screen === "scanning"
        ? (zh ? "正在扫描本地 Claude / Codex 订阅凭据..." : "Scanning local Claude / Codex subscriptions...")
        : (zh ? `正在调起 ${state.loginTool} 登录，请在浏览器中完成授权...` : `Authorizing ${state.loginTool} in browser...`);
    text(frame, inner.x + 2, inner.y + 1, truncate(msg, Math.max(10, inner.columns - 4)), inks.cyanOnFocus, inner);
    if (state.screen === "logging-in") {
      text(frame, inner.x + 2, inner.y + 2, zh ? "完成后将自动返回" : "Will return automatically when done", inks.mutedFocus, inner);
    }
    return;
  }

  if (state.screen === "add-type") {
    drawAddTypeBody(frame, bodyRect!, footerRect!, state, cb, caps, inks, hitMap);
    return;
  }
  if (state.screen === "add-key" || state.screen === "add-url" || state.screen === "add-model" || state.screen === "add-ctx") {
    drawInputBody(frame, bodyRect!, footerRect!, state, cb, caps, inks, hitMap);
    return;
  }
  if ((state.screen === "submodel" || state.screen === "submodel-custom") && state.selectedProv) {
    drawSubmodelBody(frame, bodyRect!, footerRect!, state, cb, caps, inks, hitMap);
    return;
  }
  if (state.screen === "detail" && state.selectedProv) {
    drawDetailBody(frame, bodyRect!, footerRect!, state, cb, caps, inks, hitMap);
    return;
  }

  const [cardsRect, actionsRect] = split(bodyRect!, "rows", [{ grow: 1, min: 4 }, 3]);
  const inner = drawTitledCard(
    frame,
    cardsRect!,
    `${zh ? "兼容服务商" : "Compatible Providers"} · ${curClient?.name ?? ""}`,
    true,
    caps,
    inks,
    "accent",
  );
  hitMap.add(inner, { onWheel: cb.onWheelList });

  let y = inner.y;
  if (state.compatible.length === 0 && y < inner.y + inner.rows) {
    text(
      frame,
      inner.x + 2,
      y + 1,
      zh ? "暂无兼容的服务商，点击下方「添加服务商」或「扫描订阅」" : "No compatible providers yet — add or scan below",
      inks.mutedFocus,
      inner,
    );
  }

  const maxVisible = Math.max(1, Math.floor(inner.rows / 2));
  const activeProvRow = Math.min(state.rowIdx, Math.max(0, state.compatible.length - 1));
  const winStart = Math.max(
    0,
    Math.min(activeProvRow - maxVisible + 1, Math.max(0, state.compatible.length - maxVisible)),
  );
  const visibleProvs = state.compatible.slice(winStart, winStart + maxVisible);

  for (let local = 0; local < visibleProvs.length && y + 1 <= inner.y + inner.rows; local++) {
    const p = visibleProvs[local]!;
    const idx = winStart + local;
    const focused = state.rowIdx === idx;
    const bound = p.id === state.boundId;
    const isDefault = p.id === state.defaultId;
    const ps = PROV_STYLE[p.type] ?? PROV_STYLE.custom;
    const icon = ascii ? ps.asciiIcon : ps.icon;
    const rows = Math.min(2, inner.y + inner.rows - y);
    const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows };
    if (focused) paint(frame, rowRect, inks.rowSelected);
    hitMap.add(rowRect, { onClick: () => cb.onClickListRow(idx) });

    let x = inner.x + 1;
    x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.rowSelectedAccent : inks.mutedFocus, rowRect);
    x = text(frame, x, y, `${icon} `, focused ? inks.rowSelectedAccent : inks.accentOnFocus, rowRect);
    x = text(frame, x, y, p.name, focused ? inks.rowSelected : inks.boldFocus, rowRect);
    if (isDefault) x = text(frame, x + 1, y, `${sym.star} ${zh ? "默认" : "default"}`, inks.amberOnFocus, rowRect);
    if (p.builtin) x = text(frame, x + 1, y, "[built-in]", focused ? inks.rowSelectedMuted : inks.faintFocus, rowRect);

    const bindTag = bound ? `${sym.dotOn} ${zh ? "已绑定" : "bound"}` : `${sym.dotOff} ${zh ? "未绑定" : "unbound"}`;
    text(
      frame,
      inner.x + inner.columns - widthOf(bindTag) - 2,
      y,
      bindTag,
      bound ? (focused ? inks.rowSelectedAccent : inks.greenOnFocus) : (focused ? inks.rowSelectedMuted : inks.faintFocus),
      rowRect,
    );

    if (rows >= 2) {
      const typeName = (zh ? PROVIDER_TYPE_NAMES[p.type]?.zh : PROVIDER_TYPE_NAMES[p.type]?.en) ?? p.type;
      const parts = [typeName];
      if (p.model) parts.push(p.model);
      if (p.email) parts.push(p.email);
      if (p.apiKey) parts.push(`Key: ${p.apiKey.slice(0, 8)}•••`);
      text(frame, inner.x + 5, y + 1, truncate(parts.join(" · "), Math.max(10, inner.columns - 8)), focused ? inks.rowSelectedMuted : inks.mutedFocus, rowRect);
    }
    y += rows;
  }

  paint(frame, actionsRect!, inks.panel);
  const buttons = [
    { offset: 0, label: `➕ ${zh ? "添加服务商" : "Add Provider"}` },
    { offset: 1, label: `🔍 ${zh ? "扫描订阅" : "Scan"}` },
    { offset: 2, label: `📦 ${zh ? "客户端版本管理" : "Client Versions"}` },
    { offset: 3, label: `← ${zh ? "返回" : "Back"}` },
  ];
  let bx = actionsRect!.x + 2;
  const by = actionsRect!.y + 1;
  for (const btn of buttons) {
    const absIdx = state.compatible.length + btn.offset;
    const focused = state.rowIdx === absIdx;
    const pill = focused ? `┃ ${btn.label} ┃` : `│ ${btn.label} │`;
    const pw = widthOf(pill);
    if (bx + pw > actionsRect!.x + actionsRect!.columns - 1) break;
    text(frame, bx, by, pill, focused ? inks.rowSelectedCyan : inks.chip, actionsRect!);
    hitMap.add({ x: bx, y: by, columns: pw, rows: 1 }, { onClick: () => cb.onClickListRow(absIdx) });
    bx += pw + 2;
  }

  drawCockpitFooter(
    frame,
    footerRect!,
    [
      { key: "←→", label: zh ? "切换工具" : "switch" },
      { key: "↑↓", label: zh ? "选择" : "select" },
      { key: "Enter", label: zh ? "绑定/执行" : "bind/run", onClick: () => cb.onClickListRow(state.rowIdx) },
      { key: "k", label: zh ? "改Key" : "edit key" },
      { key: "d", label: zh ? "详情" : "detail" },
      { key: "Esc", label: zh ? "返回" : "back", onClick: cb.onBack },
    ],
    inks,
    hitMap,
  );
}
