import { runApp, type Frame, type Key } from "tui";
import { resetLogHandler, setLogHandler } from "../../logger";
import type { LauncherResult } from "../shared/types";
import { AgentsController } from "./agents-view";
import {
  ApiKeyController,
  dismissKeyGuide,
  KeyGuideController,
  LanguageController,
  shouldShowKeyGuide,
  StatsController,
  type GuideAction,
} from "./aux-views";
import {
  detectTerminalCapabilities,
  restoreTerminalAfterTui,
  type TerminalCapabilities,
} from "./capabilities";
import type { CockpitLogEntry } from "./chrome";
import { LauncherController } from "./launcher-view";
import { ProviderMenuController } from "./providers-view";
import { COCKPIT_THEME, HitMap } from "./theme";
import { ClientVersionController } from "./versions-view";

export type { LauncherResult } from "../shared/types";

type ActiveView =
  | { kind: "launcher"; ctrl: LauncherController }
  | { kind: "providers"; ctrl: ProviderMenuController }
  | { kind: "client-versions"; ctrl: ClientVersionController; returnTo: "launcher" | "providers"; clientId?: string }
  | { kind: "agents"; ctrl: AgentsController }
  | { kind: "stats"; ctrl: StatsController }
  | { kind: "config"; ctrl: ApiKeyController }
  | { kind: "language"; ctrl: LanguageController }
  | { kind: "key-guide"; ctrl: KeyGuideController };

export class TakoCockpitRouter {
  private active!: ActiveView;
  private logs: CockpitLogEntry[] = [];
  private logTimer: ReturnType<typeof setTimeout> | null = null;
  private nextSpinId = 0;
  private disposed = false;
  private lastProviderNav: { clientId?: string; rekeyProviderId?: string } = {};

  private readonly caps: TerminalCapabilities;
  private readonly hitMap = new HitMap();
  private readonly initialSessionSearch: boolean;
  private readonly onRedraw: () => void;
  private readonly onLaunch: (result: LauncherResult) => void;
  private readonly onExit: () => void;

  constructor(opts: {
    caps: TerminalCapabilities;
    initialSessionSearch?: boolean;
    onRedraw: () => void;
    onLaunch: (result: LauncherResult) => void;
    onExit: () => void;
  }) {
    this.caps = opts.caps;
    this.initialSessionSearch = Boolean(opts.initialSessionSearch);
    this.onRedraw = opts.onRedraw;
    this.onLaunch = opts.onLaunch;
    this.onExit = opts.onExit;
  }

  start(): void {
    this.installLogger();
    this.switchToLauncher(this.initialSessionSearch);
    if (!this.initialSessionSearch) {
      void shouldShowKeyGuide().then((show) => {
        if (!this.disposed && show && this.active.kind === "launcher") {
          this.switchToKeyGuide();
        }
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.logTimer) {
      clearTimeout(this.logTimer);
      this.logTimer = null;
    }
    this.disposeCurrentView();
    resetLogHandler();
  }

  private disposeCurrentView(): void {
    if (!this.active) return;
    switch (this.active.kind) {
      case "launcher":
      case "providers":
      case "client-versions":
      case "agents":
      case "stats":
      case "config":
        this.active.ctrl.dispose();
        break;
      default:
        break;
    }
  }

  private installLogger(): void {
    const scheduleClear = () => {
      if (this.logTimer) clearTimeout(this.logTimer);
      this.logTimer = setTimeout(() => {
        if (this.disposed) return;
        this.logs = this.logs.filter((e) => e.type === "spin");
        this.onRedraw();
      }, 5000);
    };

    const pushLog = (entry: CockpitLogEntry) => {
      if (this.disposed) return;
      this.logs = [...this.logs.slice(-4), entry];
      scheduleClear();
      this.onRedraw();
    };

    setLogHandler({
      info: (msg) => pushLog({ text: msg, type: "info" }),
      warn: (msg) => pushLog({ text: msg, type: "warn" }),
      error: (msg) => pushLog({ text: msg, type: "error" }),
      success: (msg) => pushLog({ text: msg, type: "success" }),
      spin: (msg) => {
        const id = ++this.nextSpinId;
        pushLog({ id, text: msg, type: "spin" });
        return {
          stop: (m?: string) => {
            if (this.disposed) return;
            const next = this.logs.filter((e) => e.id !== id);
            if (m) next.push({ text: m, type: "success" });
            this.logs = next.slice(-5);
            scheduleClear();
            this.onRedraw();
          },
          update: (m: string) => {
            if (this.disposed) return;
            this.logs = this.logs.map((e) => (e.id === id ? { ...e, text: m } : e));
            scheduleClear();
            this.onRedraw();
          },
        };
      },
    });
  }

  private switchToLauncher(initialSearch = false): void {
    this.disposeCurrentView();
    const ctrl = new LauncherController({
      initialSessionSearch: initialSearch,
      onRedraw: this.onRedraw,
      onResult: (result) => this.handleLauncherResult(result),
    });
    this.active = { kind: "launcher", ctrl };
    ctrl.start();
    this.onRedraw();
  }

  private switchToProviders(clientId?: string, rekeyProviderId?: string): void {
    this.disposeCurrentView();
    this.lastProviderNav = { clientId, rekeyProviderId };
    const ctrl = new ProviderMenuController({
      initialClientId: clientId,
      initialRekeyProviderId: rekeyProviderId,
      onRedraw: this.onRedraw,
      onDone: (action, targetClientId) => {
        if (action === "client-versions") {
          this.switchToClientVersions(targetClientId ?? this.lastProviderNav.clientId, "providers");
        } else {
          this.lastProviderNav = {};
          this.switchToLauncher(false);
        }
      },
    });
    this.active = { kind: "providers", ctrl };
    ctrl.start();
    this.onRedraw();
  }

  private switchToClientVersions(clientId: string | undefined, returnTo: "launcher" | "providers"): void {
    this.disposeCurrentView();
    const ctrl = new ClientVersionController({
      initialClientId: clientId,
      onRedraw: this.onRedraw,
      onDone: () => {
        if (returnTo === "providers") {
          this.switchToProviders(this.lastProviderNav.clientId);
        } else {
          this.switchToLauncher(false);
        }
      },
    });
    this.active = { kind: "client-versions", ctrl, returnTo, clientId };
    ctrl.start();
    this.onRedraw();
  }

  private switchToAgents(): void {
    this.disposeCurrentView();
    const ctrl = new AgentsController({
      onRedraw: this.onRedraw,
      onDone: () => this.switchToLauncher(false),
    });
    this.active = { kind: "agents", ctrl };
    ctrl.start();
    this.onRedraw();
  }

  private switchToStats(): void {
    this.disposeCurrentView();
    const ctrl = new StatsController({
      onRedraw: this.onRedraw,
      onExit: () => this.switchToLauncher(false),
    });
    this.active = { kind: "stats", ctrl };
    ctrl.start();
    this.onRedraw();
  }

  private switchToConfig(): void {
    this.disposeCurrentView();
    const ctrl = new ApiKeyController({
      isReconfigure: true,
      onRedraw: this.onRedraw,
      onDone: () => this.switchToLauncher(false),
    });
    this.active = { kind: "config", ctrl };
    this.onRedraw();
  }

  private switchToLanguage(): void {
    this.disposeCurrentView();
    const ctrl = new LanguageController({
      onRedraw: this.onRedraw,
      onDone: () => this.switchToLauncher(false),
    });
    this.active = { kind: "language", ctrl };
    this.onRedraw();
  }

  private switchToKeyGuide(): void {
    this.disposeCurrentView();
    const ctrl = new KeyGuideController({
      onRedraw: this.onRedraw,
      onDone: (action: GuideAction) => {
        if (action === "configure") {
          this.switchToConfig();
        } else {
          void dismissKeyGuide(action).then(() => {
            if (!this.disposed) this.switchToLauncher(false);
          });
        }
      },
    });
    this.active = { kind: "key-guide", ctrl };
    this.onRedraw();
  }

  private handleLauncherResult(result: LauncherResult): void {
    switch (result.type) {
      case "launch":
        this.onLaunch(result);
        break;
      case "agent":
        this.switchToAgents();
        break;
      case "providers":
        this.switchToProviders(result.clientId, result.rekeyProviderId);
        break;
      case "client-versions":
        this.switchToClientVersions(result.clientId, "launcher");
        break;
      case "stats":
        this.switchToStats();
        break;
      case "config":
        this.switchToConfig();
        break;
      case "language":
        this.switchToLanguage();
        break;
      case "exit":
        this.onExit();
        break;
      default:
        break;
    }
  }

  handleKey(key: Key): boolean {
    if (key.ctrl && key.base === "c" && this.active?.kind !== "agents") {
      this.onExit();
      return true;
    }
    return this.active ? this.active.ctrl.handleKey(key, this.hitMap) : false;
  }

  render(frame: Frame): void {
    this.hitMap.clear();
    if (!this.active) return;
    this.active.ctrl.render(frame, this.caps, this.hitMap, this.logs);
  }
}

/**
 * Starts the Tako Cyber-Cockpit TUI on the alternate screen and resolves with a LauncherResult or null on exit.
 */
export function startApp(options: { initialSessionSearch?: boolean } = {}): Promise<LauncherResult | null> {
  const caps = detectTerminalCapabilities();

  return new Promise((resolve) => {
    let settled = false;
    let appInstance: ReturnType<typeof runApp> | null = null;
    let router: TakoCockpitRouter | null = null;

    const finish = (result: LauncherResult | null) => {
      if (settled) return;
      settled = true;
      router?.dispose();
      router = null;
      try {
        appInstance?.stop();
      } catch {}
      appInstance = null;
      restoreTerminalAfterTui();
      resolve(result);
    };

    router = new TakoCockpitRouter({
      caps,
      initialSessionSearch: options.initialSessionSearch,
      onRedraw: () => appInstance?.redraw(),
      onLaunch: (res) => finish(res),
      onExit: () => finish(null),
    });

    appInstance = runApp({
      colors: caps.colors,
      glyphs: caps.glyphs,
      theme: COCKPIT_THEME,
      surfaces: false,
      mouse: { motion: false },
      fps: caps.isTruecolor ? 8 : undefined,
      view(frame) {
        router?.render(frame);
      },
      keys(key) {
        return router ? router.handleKey(key) : false;
      },
    });

    router.start();
    void appInstance.done().then(() => finish(null));
  });
}

/**
 * Standalone first-time API Key prompt when no provider exists.
 */
export function startApiKeySetup(): Promise<boolean> {
  const caps = detectTerminalCapabilities();
  const hitMap = new HitMap();

  return new Promise((resolve) => {
    let settled = false;
    let appInstance: ReturnType<typeof runApp> | null = null;
    let ctrl: ApiKeyController | null = null;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      ctrl?.dispose();
      ctrl = null;
      try {
        appInstance?.stop();
      } catch {}
      appInstance = null;
      restoreTerminalAfterTui();
      resolve(ok);
    };

    ctrl = new ApiKeyController({
      isReconfigure: false,
      onRedraw: () => appInstance?.redraw(),
      onDone: (ok) => finish(Boolean(ok)),
    });

    appInstance = runApp({
      colors: caps.colors,
      glyphs: caps.glyphs,
      theme: COCKPIT_THEME,
      surfaces: false,
      mouse: { motion: false },
      fps: caps.isTruecolor ? 8 : undefined,
      view(frame) {
        hitMap.clear();
        ctrl?.render(frame, caps, hitMap);
      },
      keys(key) {
        if (key.ctrl && key.base === "c") {
          finish(false);
          return true;
        }
        return ctrl ? ctrl.handleKey(key, hitMap) : false;
      },
    });

    void appInstance.done().then(() => finish(false));
  });
}
