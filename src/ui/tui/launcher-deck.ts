import { paint, split, text, truncate, widthOf, type Frame, type Rect } from "tui";
import type { LaunchOption } from "../../clients";
import type { Provider } from "../../providers/types";
import { resolveModelPickerEntries } from "../shared/model-picker";
import type { LauncherClientData, LauncherResult, OptionRow } from "../shared/types";
import type { TerminalCapabilities } from "./capabilities";
import { drawOptionsPanel, drawTitledCard } from "./chrome";
import type { LauncherFocus } from "./launcher-keys";
import { drawGroupPickerModal, drawProviderPickerModal } from "./pickers";
import { getSymbols, HitMap, type CockpitInks } from "./theme";

export interface LaunchDeckCallbacks {
  focus: LauncherFocus;
  projectIdx: number;
  optionIdx: number;
  hasProviders: boolean;
  installingClient: string | null;
  enabled: Set<string>;
  onSelectProject: (idx: number, launchIfSame: boolean) => void;
  onWheelProjects: (dir: "up" | "down") => void;
  onClickOptionRow: (idx: number) => void;
  onWheelOptions: (dir: "up" | "down") => void;
  onTriggerInstall: () => void;
}

export function drawLaunchDeckColumn(
  frame: Frame,
  colRect: Rect,
  cur: LauncherClientData,
  opts: LaunchOption[],
  optionRows: OptionRow[],
  currentProv: Provider | undefined,
  provName: string,
  isInstalled: boolean | undefined,
  zh: boolean,
  caps: TerminalCapabilities,
  inks: CockpitInks,
  hitMap: HitMap,
  cb: LaunchDeckCallbacks,
): void {
  const sym = getSymbols(caps.glyphMode);
  let workRect = colRect;

  const needsNoProvBanner = !cb.hasProviders;
  const needsInstallBanner = isInstalled === false;
  if ((needsNoProvBanner || needsInstallBanner) && workRect.rows >= 6) {
    const [bannerRect, rest] = split(workRect, "rows", [1, { grow: 1 }]);
    paint(frame, bannerRect!, inks.panelFocus);
    if (needsInstallBanner) {
      const msg =
        cb.installingClient === cur.client.id
          ? (zh ? `⏳ 正在安装 ${cur.client.name}...` : `⏳ Installing ${cur.client.name}...`)
          : (zh ? `⚠ 尚未安装 ${cur.client.name} — 按 i 或回车一键安装` : `⚠ ${cur.client.name} not installed — press i or Enter`);
      text(frame, bannerRect!.x + 1, bannerRect!.y, truncate(msg, Math.max(10, bannerRect!.columns - 2)), inks.amberOnFocus, bannerRect!);
      hitMap.add(bannerRect!, { onClick: cb.onTriggerInstall });
    } else {
      const msg = zh ? "⚠ 未配置服务商 — 按 c 添加 API Key 或 p 管理" : "⚠ No provider — press c for Key or p to manage";
      text(frame, bannerRect!.x + 1, bannerRect!.y, truncate(msg, Math.max(10, bannerRect!.columns - 2)), inks.amberOnFocus, bannerRect!);
    }
    workRect = rest!;
  }

  const wantOptionRows =
    optionRows.length > 0 ? Math.min(Math.max(4, optionRows.length + 3), Math.floor(workRect.rows * 0.5)) : 0;
  const [projCardRect, optCardRect] =
    optionRows.length > 0
      ? split(workRect, "rows", [{ grow: 1, min: 4 }, wantOptionRows])
      : [workRect, undefined];

  const projFocused = cb.focus === "projects";
  const projInner = drawTitledCard(
    frame,
    projCardRect!,
    zh ? "◈ 工作区 (Workspaces)" : "◈ Workspaces",
    projFocused,
    caps,
    inks,
    "accent",
  );
  hitMap.add(projInner, { onWheel: cb.onWheelProjects });

  for (let i = 0; i < cur.projects.length && projInner.y + i < projInner.y + projInner.rows; i++) {
    const p = cur.projects[i]!;
    const y = projInner.y + i;
    const focused = projFocused && i === cb.projectIdx;
    const rowRect: Rect = { x: projInner.x, y, columns: projInner.columns, rows: 1 };
    if (focused) paint(frame, rowRect, inks.rowSelected);

    hitMap.add(rowRect, {
      onClick: () => cb.onSelectProject(i, projFocused && cb.projectIdx === i),
    });

    const ptr = focused ? `${sym.pointer} ` : "  ";
    let x = projInner.x + 1;
    x = text(frame, x, y, ptr, focused ? inks.rowSelectedAccent : (projFocused ? inks.plainFocus : inks.plain), rowRect);
    const hintW = p.hint ? widthOf(p.hint) + 2 : 0;
    const maxLabelCols = Math.max(8, projInner.columns - 4 - hintW);
    text(
      frame,
      x,
      y,
      truncate(p.label, maxLabelCols),
      focused ? inks.rowSelected : (projFocused ? inks.boldFocus : inks.plain),
      rowRect,
    );
    if (p.hint && projInner.columns > hintW + 12) {
      text(
        frame,
        projInner.x + projInner.columns - widthOf(p.hint) - 1,
        y,
        p.hint,
        focused ? inks.rowSelectedMuted : (projFocused ? inks.faintFocus : inks.faint),
        rowRect,
      );
    }
  }

  if (optCardRect && optionRows.length > 0) {
    const optFocused = cb.focus === "options";
    const optInner = drawTitledCard(
      frame,
      optCardRect,
      zh ? "⚙ 启动配置 (Launch Config)" : "⚙ Launch Config",
      optFocused,
      caps,
      inks,
      "accent",
    );
    drawOptionsPanel(frame, optInner, {
      optionRows,
      options: opts,
      enabled: cb.enabled,
      focusedArea: optFocused,
      optionIdx: cb.optionIdx,
      currentProv,
      provName,
      zh,
      caps,
      inks,
      hitMap,
      onClickRow: cb.onClickOptionRow,
      onWheel: cb.onWheelOptions,
    });
  }
}

export function drawLauncherOverlays(
  frame: Frame,
  opts: {
    pickingProvider: boolean;
    pickingGroup: string | null;
    cur: LauncherClientData;
    launchOptions: LaunchOption[];
    enabled: Set<string>;
    provIdx: number;
    pickerIdx: number;
    pickCounts: Record<string, number>;
    modelQuery: string;
    zh: boolean;
    caps: TerminalCapabilities;
    inks: CockpitInks;
    hitMap: HitMap;
    onConfirmProvider: (idx: number) => void;
    onConfirmGroup: (idx: number) => void;
    onStepPicker: (len: number, dir: "up" | "down") => void;
    onCancelModal: () => void;
    onResult: (result: LauncherResult) => void;
  },
): void {
  const { cur, zh, caps, inks, hitMap } = opts;
  if (opts.pickingProvider) {
    drawProviderPickerModal(frame, frame.rect, {
      provs: cur.providers,
      provIdx: opts.provIdx,
      pickerIdx: opts.pickerIdx,
      zh,
      caps,
      inks,
      hitMap,
      onSelectRow: opts.onConfirmProvider,
      onEditKey: () => {
        const prov = opts.pickerIdx < cur.providers.length ? cur.providers[opts.pickerIdx] : undefined;
        if (prov && prov.type !== "claude-subscription" && prov.type !== "codex-subscription") {
          opts.onCancelModal();
          opts.onResult({ type: "providers", clientId: cur.client.id, rekeyProviderId: prov.id });
        }
      },
      onManage: () => {
        opts.onCancelModal();
        opts.onResult({ type: "providers", clientId: cur.client.id });
      },
      onCancel: opts.onCancelModal,
      onWheel: (dir) => opts.onStepPicker(cur.providers.length + 1, dir),
    });
    return;
  }

  if (opts.pickingGroup) {
    drawGroupPickerModal(frame, frame.rect, {
      group: opts.pickingGroup,
      options: opts.launchOptions,
      enabled: opts.enabled,
      pickerIdx: opts.pickerIdx,
      zh,
      pickCounts: opts.pickCounts,
      query: opts.modelQuery,
      caps,
      inks,
      hitMap,
      onSelectRow: opts.onConfirmGroup,
      onCancel: opts.onCancelModal,
      onWheel: (dir) => {
        const groupOpts = opts.launchOptions.filter((o) => o.group === opts.pickingGroup);
        const len =
          opts.pickingGroup === "model"
            ? resolveModelPickerEntries(groupOpts, opts.pickCounts, opts.modelQuery, zh).length
            : groupOpts.length + 1;
        opts.onStepPicker(len, dir);
      },
    });
  }
}
