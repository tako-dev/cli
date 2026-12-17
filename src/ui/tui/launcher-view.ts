import { createTestApp, paint, split, text, truncate, type Frame, type Key } from "tui";
import type { LaunchOption } from "../../clients";
import { getClientLaunchOptions } from "../../clients/base";
import { GROK_DEFAULT_MODEL } from "../../clients/grok";
import { PI_DEFAULT_MODEL } from "../../clients/pi";
import { getLocale } from "../../i18n";
import { installAtVersion } from "../../installer-versions";
import { resolveProviderContext, setClientProvider } from "../../providers";
import { getOfficialQuota, type OfficialQuota } from "../../quota";
import {
  buildOptionRows,
  enabledWithProviderDefaultModel,
  EXPLICIT_DEFAULT_MODEL_SENTINEL,
  selectedArgs,
} from "../shared/launch-options";
import { loadLauncherData } from "../shared/launcher-data";
import { resolveModelPickerEntries } from "../shared/model-picker";
import type { LauncherClientData, LauncherLoadResult, LauncherResult } from "../shared/types";
import { detectTerminalCapabilities, type TerminalCapabilities } from "./capabilities";
import {
  buildLauncherFooterItems,
  drawClientAndModuleRail,
  drawCockpitFooter,
  drawCockpitHeader,
  type CockpitLogEntry,
} from "./chrome";
import { drawLaunchDeckColumn, drawLauncherOverlays } from "./launcher-deck";
import { nextLauncherFocus, type LauncherFocus } from "./launcher-keys";
import {
  drawSessionRadarPane,
  SessionSearchController,
  sessionSourceColor,
  sessionSourceLabel,
} from "./session-pane";
import {
  CLIENT_STYLE,
  COCKPIT_THEME,
  DEFAULT_CLIENT_STYLE,
  getSymbols,
  HitMap,
  makeCockpitInks,
} from "./theme";

export type { LauncherResult } from "../shared/types";
export { sessionSourceColor, sessionSourceLabel };

const VERSION = process.env.VERSION || "dev";

export function buildInitialEnabled(
  launchOptions: LaunchOption[],
  lastSelectedOptionIds: string[],
): Set<string> {
  if (lastSelectedOptionIds.length > 0) return new Set(lastSelectedOptionIds);
  return new Set(launchOptions.filter((o) => o.defaultOn).map((o) => o.id));
}

export class LauncherController {
  data: LauncherLoadResult | null = null;
  clientIdx = 0;
  focus: LauncherFocus = "projects";
  projectIdx = 0;
  optionIdx = 0;
  provIdx = 0;
  enabled = new Set<string>();
  installedMap: Record<string, boolean | undefined> = {};
  installingClient: string | null = null;
  provMsg = "";
  pickingGroup: string | null = null;
  modelQuery = "";
  pickingProvider = false;
  pickerIdx = 0;
  quota: OfficialQuota | null = null;

  readonly sessionSearch: SessionSearchController;
  private disposed = false;
  private quotaToken = 0;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly initialSessionSearch: boolean;
  private readonly onRedraw: () => void;
  private readonly onResult: (result: LauncherResult) => void;

  constructor(opts: {
    initialSessionSearch?: boolean;
    initialData?: LauncherLoadResult;
    onRedraw: () => void;
    onResult: (result: LauncherResult) => void;
  }) {
    this.initialSessionSearch = Boolean(opts.initialSessionSearch);
    this.focus = this.initialSessionSearch ? "search" : "projects";
    this.onRedraw = opts.onRedraw;
    this.onResult = opts.onResult;
    this.sessionSearch = new SessionSearchController({
      currentCwd: process.cwd(),
      onChange: () => { if (!this.disposed) this.onRedraw(); },
      onExitSearch: () => { this.focus = "projects"; this.onRedraw(); },
      onResult: (res) => this.onResult(res),
    });
    if (opts.initialData) this.applyLoadedData(opts.initialData);
  }

  start(): void {
    this.sessionSearch.start();
    if (!this.data) {
      void loadLauncherData(45).then((loaded) => {
        if (this.disposed) return;
        this.applyLoadedData(loaded);
        this.onRedraw();
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.sessionSearch.dispose();
  }

  private showToast(msg: string, ms = 2500): void {
    this.provMsg = msg;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (this.disposed) return;
      this.provMsg = "";
      this.onRedraw();
    }, ms);
    this.onRedraw();
  }

  private applyLoadedData(loaded: LauncherLoadResult): void {
    this.data = loaded;
    this.clientIdx = loaded.defaultIdx;
    this.installedMap = Object.fromEntries(loaded.clients.map((c) => [c.client.id, c.installed]));
    this.syncClientState(this.clientIdx, true);
  }

  private syncClientState(nextIdx: number, preserveInitialFocus = false): void {
    if (!this.data || this.data.clients.length === 0) return;
    this.clientIdx = Math.max(0, Math.min(nextIdx, this.data.clients.length - 1));
    const cur = this.data.clients[this.clientIdx]!;
    this.projectIdx = 0;
    this.optionIdx = 0;
    if (!preserveInitialFocus) this.focus = "projects";
    this.provIdx = cur.activeProvIdx || 0;
    this.pickingGroup = null;
    this.modelQuery = "";
    this.pickingProvider = false;
    this.enabled = buildInitialEnabled(cur.launchOptions, cur.lastSelectedOptionIds);
    this.normalizeEnabledModels();
    this.refreshQuota();
  }

  get currentClientData(): LauncherClientData | undefined {
    return this.data?.clients[this.clientIdx];
  }

  private getCurrentOptions(): LaunchOption[] {
    const cur = this.currentClientData;
    return cur ? getClientLaunchOptions(cur.client, cur.providers[this.provIdx]) : [];
  }

  private normalizeEnabledModels(): void {
    const cur = this.currentClientData;
    if (!cur) return;
    const prov = cur.providers[this.provIdx];
    this.enabled = enabledWithProviderDefaultModel(
      this.enabled,
      this.getCurrentOptions(),
      prov?.model,
      cur.client.id === "pi" ? `model-${PI_DEFAULT_MODEL}`
        : cur.client.id === "grok" ? `model-${GROK_DEFAULT_MODEL}`
          : undefined,
    );
  }

  private refreshQuota(): void {
    const prov = this.currentClientData?.providers[this.provIdx];
    const token = ++this.quotaToken;
    if (!prov) { this.quota = null; return; }
    void getOfficialQuota(prov).then((q) => {
      if (this.disposed || token !== this.quotaToken) return;
      this.quota = q;
      this.onRedraw();
    });
  }

  selectClient(idx: number): void {
    if (!this.data || this.installingClient || idx === this.clientIdx) return;
    this.syncClientState(idx);
    this.onRedraw();
  }

  openGroupPicker(group: string): void {
    if (!this.getCurrentOptions().some((o) => o.group === group)) return;
    this.modelQuery = "";
    this.pickerIdx = 0;
    this.pickingGroup = group;
    this.onRedraw();
  }

  enterSearchFocus(): void {
    this.sessionSearch.resetForSearchEntry();
    this.focus = "search";
    this.onRedraw();
  }

  private async triggerInstall(launchAfter: boolean): Promise<void> {
    const cur = this.currentClientData;
    if (!cur || this.installingClient) return;
    const zh = getLocale() === "zh";
    const targetProject = cur.projects[this.projectIdx];
    const selected = selectedArgs({ launchOptions: this.getCurrentOptions(), enabled: this.enabled });
    this.installingClient = cur.client.id;
    this.onRedraw();
    try {
      await installAtVersion(cur.client, "latest");
      cur.installed = true;
      this.installedMap[cur.client.id] = true;
      this.showToast(zh ? `✓ ${cur.client.name} 安装完成` : `✓ ${cur.client.name} installed`, 2500);
      if (launchAfter) {
        this.onResult({ type: "launch", clientId: cur.client.id, projectPath: targetProject?.path, ...selected });
      }
    } catch (e) {
      this.showToast(zh ? `✗ 安装失败: ${(e as Error).message}` : `✗ Install failed: ${(e as Error).message}`, 3500);
    } finally {
      this.installingClient = null;
      if (!this.disposed) this.onRedraw();
    }
  }

  private confirmProviderPick(idx: number): void {
    const cur = this.currentClientData;
    if (!cur) return;
    const zh = getLocale() === "zh";
    this.pickerIdx = idx;
    if (idx < cur.providers.length) {
      const prov = cur.providers[idx]!;
      this.provIdx = idx;
      this.pickingProvider = false;
      this.normalizeEnabledModels();
      this.refreshQuota();
      this.onRedraw();
      void (async () => {
        await setClientProvider(cur.client.id, prov.id);
        if (cur.client.setupConfigFiles) {
          try { await cur.client.setupConfigFiles(resolveProviderContext(prov)); }
          catch { this.showToast(zh ? "⚠ 配置同步失败" : "⚠ Config sync failed", 2500); return; }
        }
        cur.activeProvIdx = idx;
        this.showToast(zh ? `✓ 已绑定 ${prov.name}` : `✓ Bound ${prov.name}`, 2000);
      })();
    } else {
      this.pickingProvider = false;
      this.onResult({ type: "providers", clientId: cur.client.id });
    }
  }

  private confirmGroupPick(idx: number): void {
    if (!this.pickingGroup || !this.data) return;
    const zh = getLocale() === "zh";
    const groupOpts = this.getCurrentOptions().filter((o) => o.group === this.pickingGroup);
    if (this.pickingGroup === "model") {
      const entries = resolveModelPickerEntries(groupOpts, this.data.pickCounts, this.modelQuery, zh);
      const picked = entries[idx];
      if (!picked) return;
      for (const o of groupOpts) this.enabled.delete(o.id);
      if (picked.kind === "default") this.enabled.add(EXPLICIT_DEFAULT_MODEL_SENTINEL);
      else if (picked.option) {
        this.enabled.delete(EXPLICIT_DEFAULT_MODEL_SENTINEL);
        this.enabled.add(picked.option.id);
      }
    } else {
      for (const o of groupOpts) this.enabled.delete(o.id);
      if (idx > 0 && groupOpts[idx - 1]) this.enabled.add(groupOpts[idx - 1]!.id);
    }
    this.pickingGroup = null;
    this.modelQuery = "";
    this.onRedraw();
  }

  private activateOptionRow(idx: number, toggleFlag = false): void {
    const cur = this.currentClientData;
    if (!cur) return;
    const rows = buildOptionRows(this.getCurrentOptions(), getLocale() === "zh");
    const row = rows[idx];
    if (!row) return;
    this.focus = "options";
    this.optionIdx = idx;
    if (row.kind === "flag") {
      if (toggleFlag) {
        if (this.enabled.has(row.opt.id)) this.enabled.delete(row.opt.id);
        else this.enabled.add(row.opt.id);
        this.onRedraw();
      } else {
        this.launchSelectedProject();
      }
    } else if (row.kind === "group") {
      this.openGroupPicker(row.group);
    } else {
      this.pickerIdx = this.provIdx;
      this.pickingProvider = true;
      this.onRedraw();
    }
  }

  launchSelectedProject(): void {
    const cur = this.currentClientData;
    if (!cur) return;
    if ((this.installedMap[cur.client.id] ?? cur.installed) === false) {
      void this.triggerInstall(true);
      return;
    }
    const selected = selectedArgs({ launchOptions: this.getCurrentOptions(), enabled: this.enabled });
    this.onResult({
      type: "launch",
      clientId: cur.client.id,
      projectPath: cur.projects[this.projectIdx]?.path,
      ...selected,
    });
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (!this.data || this.installingClient) return false;
    const cur = this.currentClientData;
    if (!cur) return false;
    const zh = getLocale() === "zh";
    const opts = this.getCurrentOptions();
    const optionRows = buildOptionRows(opts, zh);

    if (this.pickingProvider) {
      const len = cur.providers.length + 1;
      if (key.name === "escape" || (key.name === "char" && key.text === "q")) { this.pickingProvider = false; this.onRedraw(); return true; }
      if (key.name === "up") { this.pickerIdx = this.pickerIdx > 0 ? this.pickerIdx - 1 : len - 1; this.onRedraw(); return true; }
      if (key.name === "down") { this.pickerIdx = this.pickerIdx < len - 1 ? this.pickerIdx + 1 : 0; this.onRedraw(); return true; }
      if (key.name === "char" && key.text === "k") {
        const p = this.pickerIdx < cur.providers.length ? cur.providers[this.pickerIdx] : undefined;
        if (p && p.type !== "claude-subscription" && p.type !== "codex-subscription") {
          this.pickingProvider = false;
          this.onResult({ type: "providers", clientId: cur.client.id, rekeyProviderId: p.id });
        }
        return true;
      }
      if (key.name === "char" && key.text === "m") {
        this.pickingProvider = false;
        this.onResult({ type: "providers", clientId: cur.client.id });
        return true;
      }
      if (key.name === "enter" || key.name === "newline") { this.confirmProviderPick(this.pickerIdx); return true; }
      return true;
    }

    if (this.pickingGroup) {
      const groupOpts = opts.filter((o) => o.group === this.pickingGroup);
      const isModel = this.pickingGroup === "model";
      const len = isModel
        ? resolveModelPickerEntries(groupOpts, this.data.pickCounts, this.modelQuery, zh).length
        : groupOpts.length + 1;
      if (key.name === "escape" || (!isModel && key.name === "char" && key.text === "q")) {
        this.pickingGroup = null; this.modelQuery = ""; this.onRedraw(); return true;
      }
      if (key.name === "up") { if (len > 0) this.pickerIdx = this.pickerIdx > 0 ? this.pickerIdx - 1 : len - 1; this.onRedraw(); return true; }
      if (key.name === "down") { if (len > 0) this.pickerIdx = this.pickerIdx < len - 1 ? this.pickerIdx + 1 : 0; this.onRedraw(); return true; }
      if (key.name === "enter" || key.name === "newline") { this.confirmGroupPick(this.pickerIdx); return true; }
      if (isModel) {
        if (key.name === "backspace" || key.name === "delete") { this.modelQuery = this.modelQuery.slice(0, -1); this.pickerIdx = 0; this.onRedraw(); return true; }
        if (key.name === "paste" && key.text) { this.modelQuery += key.text.replace(/[\r\n\t]+/g, ""); this.pickerIdx = 0; this.onRedraw(); return true; }
        if (key.name === "char" && !key.ctrl && !key.alt && key.text) { this.modelQuery += key.text; this.pickerIdx = 0; this.onRedraw(); return true; }
      }
      return true;
    }

    if (key.name === "tab") {
      const next = nextLauncherFocus(this.focus, key.shift, optionRows.length > 0);
      if (this.focus === "search" && next !== "search") this.sessionSearch.clearDetail();
      if (next === "search" && this.focus !== "search") { this.enterSearchFocus(); return true; }
      this.focus = next;
      this.onRedraw();
      return true;
    }

    if (this.focus === "search") return this.sessionSearch.handleKey(key);

    if (key.name === "char" && !key.ctrl && !key.alt) {
      const ch = key.text;
      if (ch === "/") { this.enterSearchFocus(); return true; }
      if (ch === "q") { this.onResult({ type: "exit" }); return true; }
      if (ch === "a") { this.onResult({ type: "agent" }); return true; }
      if (ch === "s") { this.onResult({ type: "stats" }); return true; }
      if (ch === "c") { this.onResult({ type: "config" }); return true; }
      if (ch === "l") { this.onResult({ type: "language" }); return true; }
      if (ch === "p") { this.pickerIdx = this.provIdx; this.pickingProvider = true; this.onRedraw(); return true; }
      if (ch === "v") { this.onResult({ type: "client-versions", clientId: cur.client.id }); return true; }
      if (ch === "m") { this.openGroupPicker("model"); return true; }
      if (ch === "i" && (this.installedMap[cur.client.id] ?? cur.installed) === false) { void this.triggerInstall(false); return true; }
      const num = Number.parseInt(ch, 10);
      if (num >= 1 && num <= this.data.clients.length) { this.selectClient(num - 1); return true; }
      if (ch === " " && this.focus === "options" && optionRows.length > 0) { this.activateOptionRow(this.optionIdx, true); return true; }
    }

    if (key.name === "left") { this.selectClient(this.clientIdx > 0 ? this.clientIdx - 1 : this.data.clients.length - 1); return true; }
    if (key.name === "right") { this.selectClient(this.clientIdx < this.data.clients.length - 1 ? this.clientIdx + 1 : 0); return true; }

    if (this.focus === "projects") {
      if (key.name === "down") {
        if (this.projectIdx < cur.projects.length - 1) this.projectIdx += 1;
        else if (optionRows.length > 0) { this.focus = "options"; this.optionIdx = 0; }
        this.onRedraw();
        return true;
      }
      if (key.name === "up") {
        if (this.projectIdx > 0) { this.projectIdx -= 1; this.onRedraw(); }
        else this.enterSearchFocus();
        return true;
      }
    } else if (this.focus === "options") {
      if (key.name === "down") { if (this.optionIdx < optionRows.length - 1) this.optionIdx += 1; this.onRedraw(); return true; }
      if (key.name === "up") {
        if (this.optionIdx > 0) this.optionIdx -= 1;
        else { this.focus = "projects"; this.projectIdx = Math.max(0, cur.projects.length - 1); }
        this.onRedraw();
        return true;
      }
    }

    if (key.name === "enter" || key.name === "newline") {
      if (this.focus === "options" && optionRows.length > 0) this.activateOptionRow(this.optionIdx, false);
      else this.launchSelectedProject();
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const cur = this.currentClientData;
    const cs = cur ? (CLIENT_STYLE[cur.client.id] ?? DEFAULT_CLIENT_STYLE) : DEFAULT_CLIENT_STYLE;
    const inks = makeCockpitInks(frame, caps.colors, cs);
    const sym = getSymbols(caps.glyphMode);
    paint(frame, frame.rect, inks.abyss);

    if (!this.data || !cur) {
      text(frame, 2, 1, zh ? "⏳ 正在装载指挥舱..." : "⏳ Loading Tako Cockpit...", inks.cyan);
      return;
    }

    const currentProv = cur.providers[this.provIdx];
    const provName = currentProv?.name || (zh ? "未配置" : "N/A");
    const opts = this.getCurrentOptions();
    const optionRows = buildOptionRows(opts, zh);
    const isInstalled = this.installedMap[cur.client.id] ?? cur.installed;

    this.sessionSearch.updateViewport(cur.projects[0]?.path, frame.rect.columns, frame.rect.rows - 6);

    const headerRows = frame.rect.rows >= 22 ? 2 : 1;
    const [headerRect, railRect, bodyRect, footerRect] = split(frame.rect, "rows", [headerRows, 1, { grow: 1, min: 6 }, 1]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION, provider: currentProv, quota: this.quota, toast: this.provMsg,
      logs, clientStyle: cs, caps, inks, zh,
    });
    drawClientAndModuleRail(frame, railRect!, {
      clients: this.data.clients.map((c) => ({
        id: c.client.id, name: c.client.name, installed: this.installedMap[c.client.id] ?? c.installed,
      })),
      activeIdx: this.clientIdx, onSelectClient: (idx) => this.selectClient(idx),
      onQuickAction: (res) => this.onResult(res), caps, inks, hitMap, zh,
    });

    const deckCallbacks = {
      focus: this.focus, projectIdx: this.projectIdx, optionIdx: this.optionIdx,
      hasProviders: this.data.hasProviders, installingClient: this.installingClient, enabled: this.enabled,
      onSelectProject: (idx: number, launchIfSame: boolean) => {
        if (launchIfSame) this.launchSelectedProject();
        else { this.focus = "projects"; this.projectIdx = idx; this.onRedraw(); }
      },
      onWheelProjects: (dir: "up" | "down") => {
        this.focus = "projects";
        this.projectIdx = dir === "up" ? Math.max(0, this.projectIdx - 1) : Math.min(cur.projects.length - 1, this.projectIdx + 1);
        this.onRedraw();
      },
      onClickOptionRow: (idx: number) => this.activateOptionRow(idx, true),
      onWheelOptions: (dir: "up" | "down") => {
        this.focus = "options";
        this.optionIdx = dir === "up" ? Math.max(0, this.optionIdx - 1) : Math.min(optionRows.length - 1, this.optionIdx + 1);
        this.onRedraw();
      },
      onTriggerInstall: () => void this.triggerInstall(false),
    };

    if (bodyRect!.columns >= 96) {
      const [leftCol, rightCol] = split(bodyRect!, "columns", [{ percent: 47, min: 42 }, { grow: 1, min: 44 }], 1);
      drawLaunchDeckColumn(frame, leftCol!, cur, opts, optionRows, currentProv, provName, isInstalled, zh, caps, inks, hitMap, deckCallbacks);
      drawSessionRadarPane(frame, rightCol!, {
        ctrl: this.sessionSearch, active: this.focus === "search", zh, caps, inks, hitMap,
        onFocusSearch: () => { if (this.focus !== "search") this.enterSearchFocus(); },
      });
    } else if (this.focus === "search") {
      drawSessionRadarPane(frame, bodyRect!, {
        ctrl: this.sessionSearch, active: true, zh, caps, inks, hitMap, onFocusSearch: () => {},
      });
    } else {
      const [searchStrip, deckRect] = split(bodyRect!, "rows", [1, { grow: 1, min: 5 }]);
      paint(frame, searchStrip!, inks.panel);
      const searchHint = ` ${sym.search} ${zh ? "搜索跨端历史会话...（按 / 或点击）" : "Search cross-client sessions... (press / or click)"}`;
      text(frame, searchStrip!.x + 1, searchStrip!.y, truncate(searchHint, Math.max(10, searchStrip!.columns - 2)), inks.muted, searchStrip!);
      hitMap.add(searchStrip!, { onClick: () => this.enterSearchFocus() });
      drawLaunchDeckColumn(frame, deckRect!, cur, opts, optionRows, currentProv, provName, isInstalled, zh, caps, inks, hitMap, deckCallbacks);
    }

    const resumeUnsupported =
      this.sessionSearch.sessionResults[this.sessionSearch.sessionIdx]?.session.resumeCapability === "unsupported";
    drawCockpitFooter(
      frame, footerRect!,
      buildLauncherFooterItems(this.focus, resumeUnsupported, zh, {
        onEnter: () => {
          if (this.focus === "search") this.sessionSearch.selectAndResumeIndex(this.sessionSearch.sessionIdx);
          else this.launchSelectedProject();
        },
        onToggleFocus: () => {
          const next = nextLauncherFocus(this.focus, false, optionRows.length > 0);
          if (next === "search") this.enterSearchFocus();
          else { this.sessionSearch.clearDetail(); this.focus = next; this.onRedraw(); }
        },
        onSearch: () => this.enterSearchFocus(),
        onModel: () => this.openGroupPicker("model"),
        onProvider: () => { this.pickerIdx = this.provIdx; this.pickingProvider = true; this.onRedraw(); },
        onVersion: () => this.onResult({ type: "client-versions", clientId: cur.client.id }),
        onAgent: () => this.onResult({ type: "agent" }),
        onStats: () => this.onResult({ type: "stats" }),
        onQuit: () => this.onResult({ type: "exit" }),
      }),
      inks, hitMap,
    );

    drawLauncherOverlays(frame, {
      pickingProvider: this.pickingProvider, pickingGroup: this.pickingGroup, cur,
      launchOptions: opts, enabled: this.enabled, provIdx: this.provIdx, pickerIdx: this.pickerIdx,
      pickCounts: this.data.pickCounts, modelQuery: this.modelQuery, zh, caps, inks, hitMap,
      onConfirmProvider: (idx) => this.confirmProviderPick(idx),
      onConfirmGroup: (idx) => this.confirmGroupPick(idx),
      onStepPicker: (len, dir) => {
        if (len > 0) {
          this.pickerIdx = dir === "up" ? (this.pickerIdx > 0 ? this.pickerIdx - 1 : len - 1) : (this.pickerIdx < len - 1 ? this.pickerIdx + 1 : 0);
          this.onRedraw();
        }
      },
      onCancelModal: () => { this.pickingProvider = false; this.pickingGroup = null; this.modelQuery = ""; this.onRedraw(); },
      onResult: (res) => this.onResult(res),
    });
  }
}

export function createLauncherTestHarness(opts: {
  initialSessionSearch?: boolean;
  initialData?: LauncherLoadResult;
  onResult: (result: LauncherResult) => void;
  columns?: number;
  rows?: number;
}) {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const hitMap = new HitMap();
  let appRef: ReturnType<typeof createTestApp> | null = null;
  const ctrl = new LauncherController({
    initialSessionSearch: opts.initialSessionSearch,
    initialData: opts.initialData,
    onRedraw: () => { appRef?.frame.redraw(); appRef?.settle(); },
    onResult: opts.onResult,
  });
  const app = createTestApp({
    columns: opts.columns ?? 128,
    rows: opts.rows ?? 34,
    colors: "truecolor",
    theme: COCKPIT_THEME,
    surfaces: false,
    mouse: true,
    view(frame) { hitMap.clear(); ctrl.render(frame, caps, hitMap); },
    keys(key) { return ctrl.handleKey(key, hitMap); },
  });
  appRef = app;
  ctrl.start();
  app.settle();
  return { app, ctrl, screenText: () => app.screen().join("\n"), dispose: () => ctrl.dispose() };
}
