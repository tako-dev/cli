import { center, paint, text, truncate, widthOf, type Frame, type Rect } from "tui";
import {
  getDefaultModel,
  getModelChoices,
  PROVIDER_TYPE_NAMES,
  SUBAGENT_MODEL_CC_DEFAULT,
  type ProviderType,
} from "../../providers/types";
import type { TerminalCapabilities } from "./capabilities";
import { drawCockpitFooter, drawTitledCard } from "./chrome";
import type { ProviderRenderCallbacks, ProviderRenderState } from "./providers-render";
import { getSymbols, HitMap, PROV_STYLE, type CockpitInks } from "./theme";

export const ADD_TYPES: ProviderType[] = [
  "claude-subscription",
  "codex-subscription",
  "tako",
  "anthropic",
  "deepseek",
  "xiaomi",
  "custom",
];

export function drawAddTypeBody(
  frame: Frame,
  bodyRect: Rect,
  footerRect: Rect,
  state: ProviderRenderState,
  cb: ProviderRenderCallbacks,
  caps: TerminalCapabilities,
  inks: CockpitInks,
  hitMap: HitMap,
): void {
  const { zh } = state;
  const sym = getSymbols(caps.glyphMode);
  const ascii = caps.glyphMode === "ascii";
  const box = center(bodyRect, Math.min(72, bodyRect.columns - 4), Math.min(ADD_TYPES.length + 4, bodyRect.rows));
  const inner = drawTitledCard(frame, box, `➕ ${zh ? "选择服务商类型" : "Select Provider Type"}`, true, caps, inks, "cyan");

  for (let i = 0; i < ADD_TYPES.length && inner.y + i < inner.y + inner.rows; i++) {
    const tp = ADD_TYPES[i]!;
    const focused = state.rowIdx === i;
    const ps = PROV_STYLE[tp] ?? PROV_STYLE.custom;
    const y = inner.y + i;
    const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
    if (focused) paint(frame, rowRect, inks.rowSelected);
    hitMap.add(rowRect, { onClick: () => cb.onClickAddType(i) });

    const typeName = (zh ? PROVIDER_TYPE_NAMES[tp]?.zh : PROVIDER_TYPE_NAMES[tp]?.en) ?? tp;
    const isLogin = tp === "claude-subscription" || tp === "codex-subscription";
    const modeHint = isLogin ? `(${zh ? "登录授权" : "login auth"})` : `(${zh ? "填写 Key" : "enter key"})`;
    let x = inner.x + 1;
    x = text(frame, x, y, focused ? `${sym.pointer} ` : "  ", focused ? inks.rowSelectedCyan : inks.mutedFocus, rowRect);
    x = text(frame, x, y, `${ascii ? ps.asciiIcon : ps.icon} ${typeName}  `, focused ? inks.rowSelected : inks.boldFocus, rowRect);
    text(frame, x, y, modeHint, focused ? inks.rowSelectedMuted : inks.faintFocus, rowRect);
  }

  drawCockpitFooter(
    frame,
    footerRect,
    [
      { key: "↑↓", label: zh ? "选择" : "select" },
      { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => cb.onClickAddType(state.rowIdx) },
      { key: "Esc", label: zh ? "返回" : "back", onClick: cb.onBack },
    ],
    inks,
    hitMap,
  );
}

export function drawInputBody(
  frame: Frame,
  bodyRect: Rect,
  footerRect: Rect,
  state: ProviderRenderState,
  cb: ProviderRenderCallbacks,
  caps: TerminalCapabilities,
  inks: CockpitInks,
  hitMap: HitMap,
): void {
  const { zh } = state;
  const sym = getSymbols(caps.glyphMode);
  const typeName = (zh ? PROVIDER_TYPE_NAMES[state.addType]?.zh : PROVIDER_TYPE_NAMES[state.addType]?.en) ?? state.addType;
  const choices = state.screen === "add-model" ? getModelChoices(state.addType) : undefined;

  if (choices) {
    const box = center(bodyRect, Math.min(72, bodyRect.columns - 4), Math.min(choices.length + 4, bodyRect.rows));
    const inner = drawTitledCard(frame, box, `${typeName} — ${zh ? "选择模型" : "Select Model"}`, true, caps, inks, "cyan");
    for (let i = 0; i < choices.length && inner.y + i < inner.y + inner.rows; i++) {
      const m = choices[i]!;
      const focused = state.rowIdx === i;
      const y = inner.y + i;
      const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
      if (focused) paint(frame, rowRect, inks.rowSelected);
      hitMap.add(rowRect, { onClick: () => cb.onClickModelChoice(i) });
      text(
        frame,
        inner.x + 1,
        y,
        `${focused ? sym.pointer : " "} ${m}`,
        focused ? inks.rowSelectedCyan : inks.plainFocus,
        rowRect,
      );
    }
    drawCockpitFooter(
      frame,
      footerRect,
      [
        { key: "↑↓", label: zh ? "选择" : "select" },
        { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => cb.onClickModelChoice(state.rowIdx) },
        { key: "Esc", label: zh ? "取消" : "cancel", onClick: cb.onBack },
      ],
      inks,
      hitMap,
    );
    return;
  }

  const fieldLabel =
    state.screen === "add-key"
      ? (state.isRekeyExisting ? (zh ? "更新 API Key" : "Update API Key") : (zh ? "输入 API Key" : "Enter API Key"))
      : state.screen === "add-url"
        ? "Base URL"
        : state.screen === "add-ctx"
          ? (zh ? "上下文窗口 (tokens，可留空)" : "Context Window (tokens, optional)")
          : (zh ? "模型 ID" : "Model ID");
  const value =
    state.screen === "add-key" ? state.addKey
      : state.screen === "add-url" ? state.addUrl
        : state.screen === "add-ctx" ? state.addCtx
          : state.addModel;
  const defaultHint =
    state.screen === "add-url" ? "https://your-proxy.com"
      : state.screen === "add-ctx" ? (zh ? "如 200000；未知模型建议填写" : "e.g. 200000; recommended for custom models")
        : state.screen === "add-model" ? (getDefaultModel(state.addType) || (zh ? "留空使用默认" : "leave empty"))
          : undefined;

  const box = center(bodyRect, Math.min(78, bodyRect.columns - 4), 9);
  const inner = drawTitledCard(frame, box, `${typeName} — ${fieldLabel}`, true, caps, inks, "cyan");
  let y = inner.y;
  if (state.screen === "add-key" && state.addType === "xiaomi" && y < inner.y + inner.rows) {
    text(
      frame,
      inner.x + 1,
      y,
      truncate(
        zh ? "sk- 走按量付费，tp- 走 Token Plan 订阅（自动识别）" : "sk- = pay-as-you-go, tp- = Token Plan subscription",
        Math.max(10, inner.columns - 2),
      ),
      inks.mutedFocus,
      inner,
    );
    y += 1;
  }
  if (defaultHint && y < inner.y + inner.rows) {
    text(frame, inner.x + 1, y, `${zh ? "默认" : "Default"}: ${defaultHint}`, inks.faintFocus, inner);
    y += 1;
  }
  if (y + 1 < inner.y + inner.rows) y += 1;
  if (y < inner.y + inner.rows) {
    const shown = state.screen === "add-key" && value.length > 10
      ? `${value.slice(0, 4)}${"•".repeat(Math.min(24, value.length - 7))}${value.slice(-3)}`
      : (value || "");
    let ix = inner.x + 1;
    ix = text(frame, ix, y, `${sym.chevronRight} `, inks.cyanOnFocus, inner);
    ix = text(frame, ix, y, shown || defaultHint || "", value ? inks.boldFocus : inks.faintFocus, inner);
    text(frame, ix, y, "█", inks.cyanOnFocus, inner);
  }

  drawCockpitFooter(
    frame,
    footerRect,
    [
      { key: "Enter", label: zh ? "保存/下一步" : "confirm" },
      { key: "Esc", label: zh ? "取消" : "cancel", onClick: cb.onBack },
    ],
    inks,
    hitMap,
  );
}

export function drawDetailBody(
  frame: Frame,
  bodyRect: Rect,
  footerRect: Rect,
  state: ProviderRenderState,
  cb: ProviderRenderCallbacks,
  caps: TerminalCapabilities,
  inks: CockpitInks,
  hitMap: HitMap,
): void {
  const { zh } = state;
  const p = state.selectedProv!;
  const box = center(bodyRect, Math.min(80, bodyRect.columns - 4), Math.min(13, bodyRect.rows));
  const inner = drawTitledCard(frame, box, `⚙ ${p.name}`, true, caps, inks, "accent");
  const typeName = (zh ? PROVIDER_TYPE_NAMES[p.type]?.zh : PROVIDER_TYPE_NAMES[p.type]?.en) ?? p.type;

  const lines: Array<[string, string]> = [[zh ? "类型" : "Type", `${typeName}${p.builtin ? " [built-in]" : ""}`]];
  if (p.model) lines.push([zh ? "模型" : "Model", p.model]);
  if (p.type !== "claude-subscription" && p.type !== "codex-subscription") {
    const subLabel =
      p.subagentModel === SUBAGENT_MODEL_CC_DEFAULT
        ? (zh ? "Claude Code 默认" : "CC default")
        : p.subagentModel || (zh ? "跟随主模型" : "follow main");
    lines.push([zh ? "子代理" : "Subagent", subLabel]);
  }
  if (p.email) lines.push(["Email", p.email]);
  if (p.apiKey) lines.push(["Key", `${p.apiKey.slice(0, 10)}•••`]);
  if (p.baseUrl) lines.push(["URL", p.baseUrl]);

  let y = inner.y;
  for (const [k, v] of lines) {
    if (y >= inner.y + inner.rows - 2) break;
    const vx = text(frame, inner.x + 2, y, `${k}: `, inks.mutedFocus, inner);
    text(frame, vx, y, truncate(v, Math.max(10, inner.x + inner.columns - vx - 2)), inks.boldFocus, inner);
    y += 1;
  }

  const btnY = inner.y + inner.rows - 1;
  let bx = inner.x + 1;
  state.detailActions.forEach((act, idx) => {
    const label =
      act === "default" ? `⭐ ${zh ? "设为默认" : "Set Default"}`
        : act === "rekey" ? `🔑 ${zh ? "修改 Key" : "Change Key"}`
          : act === "submodel" ? `🧩 ${zh ? "子代理模型" : "Subagent"}`
            : act === "relogin" ? `🔄 ${zh ? "重新登录" : "Re-login"}`
              : act === "delete" ? `🗑 ${zh ? "删除" : "Delete"}`
                : `← ${zh ? "返回" : "Back"}`;
    const focused = idx === state.detailIdx;
    const pill = focused ? `┃ ${label} ┃` : `│ ${label} │`;
    const pw = widthOf(pill);
    if (bx + pw > inner.x + inner.columns) return;
    text(frame, bx, btnY, pill, focused ? inks.rowSelectedCyan : inks.chip, inner);
    hitMap.add({ x: bx, y: btnY, columns: pw, rows: 1 }, { onClick: () => cb.onClickDetailAction(idx) });
    bx += pw + 1;
  });

  drawCockpitFooter(
    frame,
    footerRect,
    [
      { key: "←→", label: zh ? "选择操作" : "select" },
      { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => cb.onClickDetailAction(state.detailIdx) },
      { key: "Esc", label: zh ? "返回" : "back", onClick: cb.onBack },
    ],
    inks,
    hitMap,
  );
}

export function drawSubmodelBody(
  frame: Frame,
  bodyRect: Rect,
  footerRect: Rect,
  state: ProviderRenderState,
  cb: ProviderRenderCallbacks,
  caps: TerminalCapabilities,
  inks: CockpitInks,
  hitMap: HitMap,
): void {
  const { zh } = state;
  const sym = getSymbols(caps.glyphMode);
  const p = state.selectedProv!;

  if (state.screen === "submodel-custom") {
    const box = center(bodyRect, Math.min(74, bodyRect.columns - 4), 8);
    const inner = drawTitledCard(frame, box, `🧩 ${zh ? "指定子代理模型" : "Custom Subagent Model"}`, true, caps, inks, "cyan");
    text(
      frame,
      inner.x + 1,
      inner.y,
      zh ? "输入模型 ID；留空保存 = 恢复跟随主模型" : "Enter model ID; save empty = follow main model",
      inks.mutedFocus,
      inner,
    );
    let ix = inner.x + 1;
    ix = text(frame, ix, inner.y + 2, `${sym.chevronRight} `, inks.cyanOnFocus, inner);
    ix = text(frame, ix, inner.y + 2, state.subModelInput, inks.boldFocus, inner);
    text(frame, ix, inner.y + 2, "█", inks.cyanOnFocus, inner);
    drawCockpitFooter(frame, footerRect, [{ key: "Enter", label: zh ? "保存" : "save" }, { key: "Esc", label: zh ? "返回" : "back", onClick: cb.onBack }], inks, hitMap);
    return;
  }

  const cur = p.subagentModel;
  const curIdx = cur === SUBAGENT_MODEL_CC_DEFAULT ? 1 : cur ? 2 : 0;
  const items = [
    {
      label: zh ? "跟随主模型" : "Follow main model",
      desc: zh ? "subagent / 别名全部锁定到主模型（推荐）" : "Pin subagent / aliases to main model (recommended)",
    },
    {
      label: zh ? "Claude Code 默认" : "Claude Code default",
      desc: zh ? "不锁定，由 Claude Code 自行解析" : "No pinning; Claude Code resolves on its own",
    },
    {
      label: zh ? "指定模型…" : "Custom model…",
      desc: zh ? "锁定到指定模型 ID" : "Pin to a specific model ID",
    },
  ];
  const box = center(bodyRect, Math.min(76, bodyRect.columns - 4), 11);
  const inner = drawTitledCard(frame, box, `🧩 ${zh ? "子代理模型" : "Subagent Model"} — Claude Code`, true, caps, inks, "cyan");
  let y = inner.y;
  items.forEach((it, idx) => {
    if (y >= inner.y + inner.rows) return;
    const focused = state.rowIdx === idx;
    const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
    if (focused) paint(frame, rowRect, inks.rowSelected);
    hitMap.add(rowRect, { onClick: () => cb.onClickSubmodel(idx) });
    const suffix = idx === curIdx ? (zh ? "（当前）" : " (current)") : "";
    text(
      frame,
      inner.x + 1,
      y,
      `${focused ? sym.pointer : " "} ${it.label}${suffix}`,
      focused ? inks.rowSelectedCyan : inks.boldFocus,
      rowRect,
    );
    y += 1;
    if (focused && y < inner.y + inner.rows) {
      text(frame, inner.x + 3, y, truncate(it.desc, Math.max(10, inner.columns - 4)), inks.mutedFocus, inner);
      y += 1;
    }
  });
  drawCockpitFooter(frame, footerRect, [{ key: "↑↓", label: zh ? "选择" : "select" }, { key: "Enter", label: zh ? "确认" : "confirm", onClick: () => cb.onClickSubmodel(state.rowIdx) }, { key: "Esc", label: zh ? "返回" : "back", onClick: cb.onBack }], inks, hitMap);
}
