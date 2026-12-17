import { createTestApp, type Frame, type Key } from "tui";
import { getAllClients, type ClientConfig } from "../../clients";
import { getLocale } from "../../i18n";
import { BUNDLED_ENTRIES } from "../../models/bundled";
import {
  deleteProvider,
  getClientProvider,
  getDefaultProvider,
  getProviders,
  setClientProvider,
  setDefaultProvider,
  updateProvider,
} from "../../providers";
import {
  getDefaultModel,
  getModelChoices,
  isProviderCompatible,
  SUBAGENT_MODEL_CC_DEFAULT,
  type Provider,
  type ProviderType,
} from "../../providers/types";
import { detectTerminalCapabilities, type TerminalCapabilities } from "./capabilities";
import type { CockpitLogEntry } from "./chrome";
import {
  persistAddedOrUpdatedProvider,
  runLocalSubscriptionScan,
  runSubscriptionCliLogin,
} from "./providers-oauth";
import { ADD_TYPES, renderProvidersScreen, type ProviderScreen } from "./providers-render";
import { COCKPIT_THEME, HitMap } from "./theme";

export type ProviderDoneAction = "client-versions" | undefined;

export class ProviderMenuController {
  clients: ClientConfig[] = getAllClients();
  screen: ProviderScreen = "list";
  providers: Provider[] = [];
  defaultId?: string;
  clientBindings: Record<string, string | undefined> = {};
  tabIdx = 0;
  rowIdx = 0;
  detailIdx = 0;
  selectedId = "";
  message = "";
  addType: ProviderType = "tako";
  addKey = "";
  addUrl = "";
  addModel = "";
  addCtx = "";
  subModelInput = "";
  loginTool: "claude" | "codex" = "claude";

  private appliedInitialRekey = false;
  private disposed = false;
  private msgTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly initialRekeyProviderId?: string;
  private readonly onRedraw: () => void;
  private readonly onDone: (action?: ProviderDoneAction, clientId?: string) => void;

  constructor(opts: {
    initialClientId?: string;
    initialRekeyProviderId?: string;
    onRedraw: () => void;
    onDone: (action?: ProviderDoneAction, clientId?: string) => void;
  }) {
    if (opts.initialClientId) {
      const idx = this.clients.findIndex((c) => c.id === opts.initialClientId);
      this.tabIdx = idx >= 0 ? idx : 0;
    }
    this.initialRekeyProviderId = opts.initialRekeyProviderId;
    this.onRedraw = opts.onRedraw;
    this.onDone = opts.onDone;
  }

  start(): void {
    void this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    if (this.msgTimer) clearTimeout(this.msgTimer);
  }

  private setToast(msg: string): void {
    this.message = msg;
    if (this.msgTimer) clearTimeout(this.msgTimer);
    this.msgTimer = setTimeout(() => {
      if (this.disposed) return;
      this.message = "";
      this.onRedraw();
    }, 3000);
    this.onRedraw();
  }

  async refresh(): Promise<void> {
    const [list, def] = await Promise.all([getProviders(), getDefaultProvider()]);
    const bindings: Record<string, string | undefined> = {};
    for (const c of this.clients) {
      const bound = await getClientProvider(c.id);
      bindings[c.id] = bound?.id;
    }
    if (this.disposed) return;
    this.providers = list;
    this.defaultId = def?.id;
    this.clientBindings = bindings;

    if (!this.appliedInitialRekey && this.initialRekeyProviderId && list.length > 0) {
      const target = list.find((p) => p.id === this.initialRekeyProviderId);
      if (target) {
        this.appliedInitialRekey = true;
        if (target.type !== "claude-subscription" && target.type !== "codex-subscription") {
          this.selectedId = target.id;
          this.addType = target.type;
          this.addKey = "";
          this.screen = "add-key";
        }
      }
    }
    this.onRedraw();
  }

  get currentClient(): ClientConfig | undefined {
    return this.clients[this.tabIdx];
  }

  get compatible(): Provider[] {
    const cur = this.currentClient;
    return cur ? this.providers.filter((p) => isProviderCompatible(p, cur.id)) : [];
  }

  get selectedProv(): Provider | undefined {
    return this.providers.find((p) => p.id === this.selectedId);
  }

  get detailActions(): string[] {
    const sel = this.selectedProv;
    if (!sel) return ["back"];
    const isSub = sel.type === "claude-subscription" || sel.type === "codex-subscription";
    return [
      ...(sel.id !== this.defaultId ? ["default"] : []),
      ...(isSub ? ["relogin"] : []),
      ...(!isSub ? ["submodel", "rekey"] : []),
      ...(!sel.builtin ? ["delete"] : []),
      "back",
    ];
  }

  private async finishAdd(): Promise<void> {
    const zh = getLocale() === "zh";
    const res = await persistAddedOrUpdatedProvider({
      selectedId: this.selectedId,
      providers: this.providers,
      addType: this.addType,
      addKey: this.addKey,
      addUrl: this.addUrl,
      addModel: this.addModel,
      addCtx: this.addCtx,
      zh,
    });
    this.selectedId = "";
    this.addCtx = "";
    if (res.mode === "rekeyed" && this.initialRekeyProviderId) {
      this.onDone();
      return;
    }
    this.setToast(res.toast);
    await this.refresh();
    this.screen = "list";
    this.rowIdx = 0;
    this.onRedraw();
  }

  private async doScan(): Promise<void> {
    const zh = getLocale() === "zh";
    this.screen = "scanning";
    this.onRedraw();
    const toast = await runLocalSubscriptionScan(zh);
    this.setToast(toast);
    await this.refresh();
    this.screen = "list";
    this.rowIdx = 0;
    this.onRedraw();
  }

  private async doLogin(tool: "claude" | "codex"): Promise<void> {
    const zh = getLocale() === "zh";
    this.loginTool = tool;
    this.screen = "logging-in";
    this.onRedraw();
    const toast = await runSubscriptionCliLogin(tool, this.providers, zh);
    this.setToast(toast);
    await this.refresh();
    this.screen = "list";
    this.rowIdx = 0;
    this.onRedraw();
  }

  private activateListRow(idx: number): void {
    const compat = this.compatible;
    const cur = this.currentClient;
    this.rowIdx = idx;
    if (idx < compat.length) {
      if (cur) void setClientProvider(cur.id, compat[idx]!.id).then(() => this.onDone());
    } else if (idx === compat.length) {
      this.selectedId = "";
      this.screen = "add-type";
      this.rowIdx = 0;
      this.onRedraw();
    } else if (idx === compat.length + 1) {
      void this.doScan();
    } else if (idx === compat.length + 2) {
      this.onDone("client-versions", cur?.id);
    } else {
      this.onDone();
    }
  }

  private activateDetailAction(idx: number): void {
    const zh = getLocale() === "zh";
    this.detailIdx = idx;
    const a = this.detailActions[idx];
    const sel = this.selectedProv;
    if (!a || a === "back") { this.screen = "list"; this.rowIdx = 0; this.onRedraw(); return; }
    if (a === "default") {
      void setDefaultProvider(this.selectedId).then(() => {
        this.setToast(zh ? "已设为默认" : "Set as default");
        void this.refresh(); this.screen = "list"; this.rowIdx = 0; this.onRedraw();
      });
      return;
    }
    if (a === "delete") {
      void deleteProvider(this.selectedId).then(() => {
        this.setToast(zh ? "已删除" : "Deleted");
        void this.refresh(); this.screen = "list"; this.rowIdx = 0; this.onRedraw();
      });
      return;
    }
    if (a === "rekey") {
      this.addType = sel?.type || "tako";
      this.addKey = "";
      this.screen = "add-key";
      this.rowIdx = 0;
      this.onRedraw();
      return;
    }
    if (a === "submodel") {
      const cur = sel?.subagentModel;
      this.rowIdx = cur === SUBAGENT_MODEL_CC_DEFAULT ? 1 : cur ? 2 : 0;
      this.subModelInput = cur && cur !== SUBAGENT_MODEL_CC_DEFAULT ? cur : "";
      this.screen = "submodel";
      this.onRedraw();
      return;
    }
    if (a === "relogin") {
      const tool = sel?.type === "codex-subscription" ? "codex" : "claude";
      this.screen = "list";
      this.rowIdx = 0;
      void this.doLogin(tool);
    }
  }

  private activateAddType(idx: number): void {
    this.rowIdx = idx;
    const sel = ADD_TYPES[idx];
    if (!sel) return;
    this.addType = sel;
    if (sel === "claude-subscription") { void this.doLogin("claude"); return; }
    if (sel === "codex-subscription") { void this.doLogin("codex"); return; }
    this.addKey = "";
    this.addUrl = "";
    this.addModel = getDefaultModel(sel) || "";
    this.screen = "add-key";
    this.rowIdx = 0;
    this.onRedraw();
  }

  private activateSubmodel(idx: number): void {
    const zh = getLocale() === "zh";
    this.rowIdx = idx;
    const done = (msg: string) => {
      this.setToast(msg);
      void this.refresh();
      this.screen = "detail";
      this.detailIdx = 0;
      this.onRedraw();
    };
    if (idx === 0) {
      void updateProvider(this.selectedId, { subagentModel: undefined }).then(() =>
        done(zh ? "子代理模型：跟随主模型" : "Subagent: follow main"),
      );
    } else if (idx === 1) {
      void updateProvider(this.selectedId, { subagentModel: SUBAGENT_MODEL_CC_DEFAULT }).then(() =>
        done(zh ? "子代理模型：Claude Code 默认" : "Subagent: CC default"),
      );
    } else {
      this.screen = "submodel-custom";
      this.onRedraw();
    }
  }

  private handleBack(): void {
    if (this.screen === "list") this.onDone();
    else if (this.screen === "add-key" && this.initialRekeyProviderId) { this.selectedId = ""; this.onDone(); }
    else if (this.screen === "submodel") { this.screen = "detail"; this.detailIdx = 0; this.onRedraw(); }
    else if (this.screen === "submodel-custom") { this.screen = "submodel"; this.onRedraw(); }
    else { this.selectedId = ""; this.screen = "list"; this.rowIdx = 0; this.onRedraw(); }
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (this.screen === "scanning" || this.screen === "logging-in") return true;

    const compat = this.compatible;
    const totalRows = compat.length + 4;

    if (this.screen === "list") {
      if (key.name === "escape" || (key.name === "char" && key.text === "q")) { this.onDone(); return true; }
      if (key.name === "left") { this.tabIdx = this.tabIdx > 0 ? this.tabIdx - 1 : this.clients.length - 1; this.rowIdx = 0; this.onRedraw(); return true; }
      if (key.name === "right") { this.tabIdx = this.tabIdx < this.clients.length - 1 ? this.tabIdx + 1 : 0; this.rowIdx = 0; this.onRedraw(); return true; }
      if (key.name === "up") { this.rowIdx = this.rowIdx > 0 ? this.rowIdx - 1 : totalRows - 1; this.onRedraw(); return true; }
      if (key.name === "down") { this.rowIdx = this.rowIdx < totalRows - 1 ? this.rowIdx + 1 : 0; this.onRedraw(); return true; }
      if (key.name === "enter" || key.name === "newline") { this.activateListRow(this.rowIdx); return true; }
      if (key.name === "char" && !key.ctrl && !key.alt) {
        const num = Number.parseInt(key.text, 10);
        if (num >= 1 && num <= this.clients.length) { this.tabIdx = num - 1; this.rowIdx = 0; this.onRedraw(); return true; }
        if (key.text === "k" && this.rowIdx < compat.length) {
          const prov = compat[this.rowIdx]!;
          if (prov.type !== "claude-subscription" && prov.type !== "codex-subscription") {
            this.selectedId = prov.id; this.addType = prov.type; this.addKey = ""; this.screen = "add-key"; this.rowIdx = 0; this.onRedraw();
          }
          return true;
        }
        if ((key.text === "d" || key.text === "e") && this.rowIdx < compat.length) {
          this.selectedId = compat[this.rowIdx]!.id; this.screen = "detail"; this.detailIdx = 0; this.onRedraw(); return true;
        }
      }
      return false;
    }

    if (this.screen === "detail") {
      const actions = this.detailActions;
      if (key.name === "escape") { this.handleBack(); return true; }
      if (key.name === "left") { this.detailIdx = this.detailIdx > 0 ? this.detailIdx - 1 : actions.length - 1; this.onRedraw(); return true; }
      if (key.name === "right") { this.detailIdx = this.detailIdx < actions.length - 1 ? this.detailIdx + 1 : 0; this.onRedraw(); return true; }
      if (key.name === "enter" || key.name === "newline") { this.activateDetailAction(this.detailIdx); return true; }
      return true;
    }

    if (this.screen === "submodel") {
      if (key.name === "escape") { this.handleBack(); return true; }
      if (key.name === "up") { this.rowIdx = this.rowIdx > 0 ? this.rowIdx - 1 : 2; this.onRedraw(); return true; }
      if (key.name === "down") { this.rowIdx = this.rowIdx < 2 ? this.rowIdx + 1 : 0; this.onRedraw(); return true; }
      if (key.name === "enter" || key.name === "newline") { this.activateSubmodel(this.rowIdx); return true; }
      return true;
    }

    if (this.screen === "submodel-custom") {
      const zh = getLocale() === "zh";
      if (key.name === "escape") { this.handleBack(); return true; }
      if (key.name === "enter" || key.name === "newline") {
        const v = this.subModelInput.trim();
        void updateProvider(this.selectedId, { subagentModel: v || undefined }).then(() => {
          this.setToast(v ? (zh ? `子代理模型：${v}` : `Subagent: ${v}`) : (zh ? "子代理模型：跟随主模型" : "Subagent: follow main"));
          void this.refresh(); this.screen = "detail"; this.detailIdx = 0; this.onRedraw();
        });
        return true;
      }
      this.applyTextEdit(key, () => this.subModelInput, (v) => { this.subModelInput = v; });
      return true;
    }

    if (this.screen === "add-type") {
      if (key.name === "escape") { this.handleBack(); return true; }
      if (key.name === "up") { this.rowIdx = this.rowIdx > 0 ? this.rowIdx - 1 : ADD_TYPES.length - 1; this.onRedraw(); return true; }
      if (key.name === "down") { this.rowIdx = this.rowIdx < ADD_TYPES.length - 1 ? this.rowIdx + 1 : 0; this.onRedraw(); return true; }
      if (key.name === "enter" || key.name === "newline") { this.activateAddType(this.rowIdx); return true; }
      return true;
    }

    if (this.screen === "add-key") {
      if (key.name === "escape") { this.handleBack(); return true; }
      if ((key.name === "enter" || key.name === "newline") && this.addKey) {
        if (this.selectedId && this.providers.some((p) => p.id === this.selectedId)) { void this.finishAdd(); return true; }
        if (this.addType === "custom") this.screen = "add-url";
        else if (this.addType === "deepseek" || this.addType === "anthropic" || this.addType === "tako" || this.addType === "xiaomi") {
          this.screen = "add-model"; this.rowIdx = 0;
        } else void this.finishAdd();
        this.onRedraw();
        return true;
      }
      this.applyTextEdit(key, () => this.addKey, (v) => { this.addKey = v; });
      return true;
    }

    if (this.screen === "add-url") {
      if (key.name === "escape") { this.handleBack(); return true; }
      if (key.name === "enter" || key.name === "newline") { this.screen = "add-model"; this.rowIdx = 0; this.onRedraw(); return true; }
      this.applyTextEdit(key, () => this.addUrl, (v) => { this.addUrl = v; });
      return true;
    }

    if (this.screen === "add-model") {
      const choices = getModelChoices(this.addType);
      if (key.name === "escape") { this.handleBack(); return true; }
      if (choices) {
        if (key.name === "up") { this.rowIdx = this.rowIdx > 0 ? this.rowIdx - 1 : choices.length - 1; this.onRedraw(); return true; }
        if (key.name === "down") { this.rowIdx = this.rowIdx < choices.length - 1 ? this.rowIdx + 1 : 0; this.onRedraw(); return true; }
        if (key.name === "enter" || key.name === "newline") { this.addModel = choices[this.rowIdx]!; void this.finishAdd(); return true; }
      } else {
        if (key.name === "enter" || key.name === "newline") {
          const id = this.addModel.trim();
          if (id && BUNDLED_ENTRIES.some((e) => e.id === id)) void this.finishAdd();
          else { this.screen = "add-ctx"; this.onRedraw(); }
          return true;
        }
        this.applyTextEdit(key, () => this.addModel, (v) => { this.addModel = v; });
      }
      return true;
    }

    if (this.screen === "add-ctx") {
      if (key.name === "escape") { this.handleBack(); return true; }
      if (key.name === "enter" || key.name === "newline") { void this.finishAdd(); return true; }
      this.applyTextEdit(key, () => this.addCtx, (v) => { this.addCtx = v.replace(/[^0-9]/g, ""); });
      return true;
    }
    return false;
  }

  private applyTextEdit(key: Key, read: () => string, write: (next: string) => void): void {
    if (key.name === "backspace" || key.name === "delete") { write(read().slice(0, -1)); this.onRedraw(); return; }
    if (key.name === "paste" && key.text) { write(read() + key.text.replace(/[\r\n]+/g, "")); this.onRedraw(); return; }
    if (key.name === "char" && !key.ctrl && !key.alt && key.text) { write(read() + key.text); this.onRedraw(); }
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const cur = this.currentClient;
    const compat = this.compatible;
    const totalRows = compat.length + 4;
    renderProvidersScreen(
      frame,
      {
        screen: this.screen,
        clients: this.clients,
        tabIdx: this.tabIdx,
        compatible: compat,
        defaultId: this.defaultId,
        boundId: (cur && this.clientBindings[cur.id]) || this.defaultId,
        rowIdx: this.rowIdx,
        detailIdx: this.detailIdx,
        detailActions: this.detailActions,
        selectedProv: this.selectedProv,
        isRekeyExisting: Boolean(this.selectedId && this.providers.some((p) => p.id === this.selectedId)),
        message: this.message,
        addType: this.addType,
        addKey: this.addKey,
        addUrl: this.addUrl,
        addModel: this.addModel,
        addCtx: this.addCtx,
        subModelInput: this.subModelInput,
        loginTool: this.loginTool,
        zh,
      },
      {
        onSelectTab: (idx) => { this.tabIdx = idx; this.rowIdx = 0; this.onRedraw(); },
        onClickListRow: (idx) => {
          if (this.rowIdx !== idx && idx < compat.length) { this.rowIdx = idx; this.onRedraw(); }
          else this.activateListRow(idx);
        },
        onClickDetailAction: (idx) => this.activateDetailAction(idx),
        onClickAddType: (idx) => this.activateAddType(idx),
        onClickModelChoice: (idx) => {
          const choices = getModelChoices(this.addType);
          if (choices?.[idx]) { this.rowIdx = idx; this.addModel = choices[idx]!; void this.finishAdd(); }
        },
        onClickSubmodel: (idx) => this.activateSubmodel(idx),
        onWheelList: (dir) => {
          this.rowIdx = dir === "up"
            ? (this.rowIdx > 0 ? this.rowIdx - 1 : totalRows - 1)
            : (this.rowIdx < totalRows - 1 ? this.rowIdx + 1 : 0);
          this.onRedraw();
        },
        onBack: () => this.handleBack(),
      },
      caps,
      hitMap,
      logs,
    );
  }
}

export function createProviderMenuTestHarness(opts: {
  initialClientId?: string;
  initialRekeyProviderId?: string;
  onDone: (action?: ProviderDoneAction, clientId?: string) => void;
  columns?: number;
  rows?: number;
}) {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const hitMap = new HitMap();
  let appRef: ReturnType<typeof createTestApp> | null = null;
  const ctrl = new ProviderMenuController({
    initialClientId: opts.initialClientId,
    initialRekeyProviderId: opts.initialRekeyProviderId,
    onRedraw: () => { appRef?.frame.redraw(); appRef?.settle(); },
    onDone: opts.onDone,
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
