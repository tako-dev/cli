import { createTestApp, paint, split, text, truncate, type Frame, type Key, type Rect } from "tui";
import { getAllClients, type ClientConfig } from "../../clients";
import { getLocale } from "../../i18n";
import {
  getInstalledVersion,
  installAtVersion,
  listAvailableVersions,
  type VersionInfo,
} from "../../installer-versions";
import { detectTerminalCapabilities, type TerminalCapabilities } from "./capabilities";
import {
  drawClientAndModuleRail,
  drawCockpitFooter,
  drawCockpitHeader,
  drawTitledCard,
  type CockpitLogEntry,
} from "./chrome";
import {
  CLIENT_STYLE,
  COCKPIT_THEME,
  DEFAULT_CLIENT_STYLE,
  getSymbols,
  HitMap,
  makeCockpitInks,
} from "./theme";

const VISIBLE_VERSIONS = 14;
const VERSION = process.env.VERSION || "dev";

interface VersionState {
  loading: boolean;
  error?: string;
  versions: VersionInfo[];
  current: string | null;
}

export class ClientVersionController {
  clients: ClientConfig[] = getAllClients();
  tabIdx = 0;
  rowIdx = 0;
  scrollTop = 0;
  stateByClient: Record<string, VersionState> = {};
  installing: string | null = null;
  installProgress = "";
  message = "";

  private disposed = false;
  private msgTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly onRedraw: () => void;
  private readonly onDone: () => void;

  constructor(opts: {
    initialClientId?: string;
    onRedraw: () => void;
    onDone: () => void;
  }) {
    if (opts.initialClientId) {
      const idx = this.clients.findIndex((c) => c.id === opts.initialClientId);
      this.tabIdx = idx >= 0 ? idx : 0;
    }
    this.onRedraw = opts.onRedraw;
    this.onDone = opts.onDone;
  }

  start(): void {
    const cur = this.clients[this.tabIdx];
    if (cur) void this.loadFor(cur.id);
  }

  dispose(): void {
    this.disposed = true;
    if (this.msgTimer) {
      clearTimeout(this.msgTimer);
      this.msgTimer = null;
    }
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

  selectTab(idx: number): void {
    if (this.installing) return;
    const clamped = Math.max(0, Math.min(idx, this.clients.length - 1));
    this.tabIdx = clamped;
    this.rowIdx = 0;
    this.scrollTop = 0;
    const cur = this.clients[clamped];
    if (cur && !this.stateByClient[cur.id]) {
      void this.loadFor(cur.id);
    }
    this.onRedraw();
  }

  async loadFor(clientId: string): Promise<void> {
    const zh = getLocale() === "zh";
    this.stateByClient[clientId] = { loading: true, versions: [], current: null };
    this.onRedraw();
    const client = this.clients.find((c) => c.id === clientId);
    if (!client) return;

    try {
      if (client.install === "system") {
        const installed = await getInstalledVersion(client);
        const versions: VersionInfo[] = client.oneClickInstall
          ? [
              {
                version: "latest",
                publishedAt: zh ? "官方最新（安装/更新）" : "official latest",
                isCurrent: false,
              },
              ...(installed ? [{ version: installed, isCurrent: true }] : []),
            ]
          : installed
            ? [{ version: installed, isCurrent: true }]
            : [];
        if (this.disposed) return;
        this.stateByClient[clientId] = { loading: false, versions, current: installed };
        this.onRedraw();
        return;
      }

      const [versions, installed] = await Promise.all([
        listAvailableVersions(client.package),
        getInstalledVersion(client),
      ]);
      if (this.disposed) return;
      const tagged = versions.map((v) => ({ ...v, isCurrent: v.version === installed }));
      this.stateByClient[clientId] = { loading: false, versions: tagged, current: installed };
      this.onRedraw();
    } catch (e) {
      if (this.disposed) return;
      this.stateByClient[clientId] = {
        loading: false,
        error: (e as Error).message,
        versions: [],
        current: null,
      };
      this.onRedraw();
    }
  }

  async doInstall(version: string): Promise<void> {
    const cur = this.clients[this.tabIdx];
    if (!cur || this.installing) return;
    const zh = getLocale() === "zh";
    this.installing = version;
    this.installProgress = "";
    this.onRedraw();
    try {
      const resolved = await installAtVersion(cur, version, {
        onProgress: (msg) => {
          if (!this.disposed) {
            this.installProgress = msg;
            this.onRedraw();
          }
        },
      });
      this.setToast(zh ? `✓ 已切换到 ${resolved}` : `✓ Switched to ${resolved}`);
      await this.loadFor(cur.id);
    } catch (e) {
      this.setToast(zh ? `✗ 安装失败：${(e as Error).message}` : `✗ Install failed: ${(e as Error).message}`);
    } finally {
      this.installing = null;
      this.installProgress = "";
      if (!this.disposed) this.onRedraw();
    }
  }

  private moveRow(delta: number, visibleRows = VISIBLE_VERSIONS): void {
    const cur = this.clients[this.tabIdx];
    const versions = (cur && this.stateByClient[cur.id]?.versions) ?? [];
    if (!versions.length) return;
    const max = versions.length - 1;
    const next = Math.max(0, Math.min(max, this.rowIdx + delta));
    this.rowIdx = next;
    if (next < this.scrollTop) this.scrollTop = next;
    else if (next >= this.scrollTop + visibleRows) this.scrollTop = next - visibleRows + 1;
    this.onRedraw();
  }

  handleKey(key: Key, hitMap: HitMap): boolean {
    if (key.name === "mouse") return hitMap.dispatch(key.mouse);
    if (this.installing) return true;
    const cur = this.clients[this.tabIdx];
    const versions = (cur && this.stateByClient[cur.id]?.versions) ?? [];

    if (key.name === "escape" || (key.name === "char" && key.text === "q")) {
      this.onDone();
      return true;
    }
    if (key.name === "left") {
      this.selectTab(this.tabIdx > 0 ? this.tabIdx - 1 : this.clients.length - 1);
      return true;
    }
    if (key.name === "right") {
      this.selectTab(this.tabIdx < this.clients.length - 1 ? this.tabIdx + 1 : 0);
      return true;
    }
    if (key.name === "char" && key.text === "r") {
      if (cur) void this.loadFor(cur.id);
      return true;
    }
    if (key.name === "char" && !key.ctrl && !key.alt) {
      const num = Number.parseInt(key.text, 10);
      if (num >= 1 && num <= this.clients.length) {
        this.selectTab(num - 1);
        return true;
      }
    }
    if (!versions.length) return true;
    if (key.name === "up") { this.moveRow(-1); return true; }
    if (key.name === "down") { this.moveRow(1); return true; }
    if (key.name === "enter" || key.name === "newline") {
      const v = versions[this.rowIdx];
      if (v && !v.isCurrent) void this.doInstall(v.version);
      return true;
    }
    return false;
  }

  render(frame: Frame, caps: TerminalCapabilities, hitMap: HitMap, logs: CockpitLogEntry[] = []): void {
    const zh = getLocale() === "zh";
    const cur = this.clients[this.tabIdx];
    const cs = cur ? (CLIENT_STYLE[cur.id] ?? DEFAULT_CLIENT_STYLE) : DEFAULT_CLIENT_STYLE;
    const inks = makeCockpitInks(frame, caps.colors, cs);
    const sym = getSymbols(caps.glyphMode);
    paint(frame, frame.rect, inks.abyss);

    const headerRows = frame.rect.rows >= 22 ? 2 : 1;
    const [headerRect, railRect, bodyRect, footerRect] = split(frame.rect, "rows", [
      headerRows,
      1,
      { grow: 1, min: 6 },
      1,
    ]);

    drawCockpitHeader(frame, headerRect!, {
      version: VERSION,
      subtitle: `📦 ${zh ? "客户端版本管家 (Client Versions)" : "Client Versions"}`,
      toast: this.message,
      logs,
      clientStyle: cs,
      caps,
      inks,
      zh,
    });

    drawClientAndModuleRail(frame, railRect!, {
      clients: this.clients.map((c) => ({ id: c.id, name: c.name })),
      activeIdx: this.tabIdx,
      onSelectClient: (idx) => this.selectTab(idx),
      caps,
      inks,
      hitMap,
      zh,
    });

    const inner = drawTitledCard(
      frame,
      bodyRect!,
      `${cur?.name ?? ""} · ${zh ? "可用版本" : "Available Versions"}`,
      true,
      caps,
      inks,
      "accent",
    );

    const state = cur ? this.stateByClient[cur.id] : undefined;
    const versions = state?.versions ?? [];
    const maxRows = Math.max(2, inner.rows - 2);
    hitMap.add(inner, { onWheel: (dir) => this.moveRow(dir === "up" ? -1 : 1, maxRows) });

    if (!state || state.loading) {
      text(frame, inner.x + 2, inner.y + 1, zh ? "⏳ 正在拉取版本列表..." : "⏳ Loading versions...", inks.mutedFocus, inner);
    } else if (state.error) {
      text(frame, inner.x + 2, inner.y + 1, truncate(`${zh ? "加载失败：" : "Failed: "}${state.error}`, Math.max(10, inner.columns - 4)), inks.red, inner);
    } else if (versions.length === 0) {
      text(frame, inner.x + 2, inner.y + 1, zh ? "暂无版本" : "No versions", inks.mutedFocus, inner);
    } else {
      const summary = zh
        ? `共 ${versions.length} 个版本，当前安装：`
        : `${versions.length} versions, current: `;
      const nextX = text(frame, inner.x + 1, inner.y, summary, inks.mutedFocus, inner);
      text(
        frame,
        nextX,
        inner.y,
        state.current ?? (zh ? "未安装" : "not installed"),
        inks.accentOnFocus,
        inner,
      );

      const slice = versions.slice(this.scrollTop, this.scrollTop + maxRows);
      let y = inner.y + 2;
      for (let i = 0; i < slice.length && y < inner.y + inner.rows; i++) {
        const v = slice[i]!;
        const absIdx = this.scrollTop + i;
        const focused = absIdx === this.rowIdx;
        const rowRect: Rect = { x: inner.x, y, columns: inner.columns, rows: 1 };
        if (focused) paint(frame, rowRect, inks.rowSelected);
        hitMap.add(rowRect, {
          onClick: () => {
            if (this.rowIdx !== absIdx) {
              this.rowIdx = absIdx;
              this.onRedraw();
            } else if (!v.isCurrent) {
              void this.doInstall(v.version);
            }
          },
        });

        const date = v.publishedAt
          ? (/^\d{4}-\d{2}-\d{2}T/.test(v.publishedAt) ? v.publishedAt.slice(0, 10) : v.publishedAt)
          : "";
        const marker = v.isCurrent ? ` ${sym.star} ${zh ? "当前" : "current"}` : "";
        const installingThis = this.installing === v.version;
        const progress = installingThis
          ? (this.installProgress ? `  ⏳ ${this.installProgress}` : (zh ? "  ⏳ 安装中..." : "  ⏳ installing..."))
          : "";
        const line = `${focused ? sym.pointer : " "} ${v.version.padEnd(16)}${date.padEnd(20)}${marker}${progress}`;
        const style = focused
          ? inks.rowSelectedAccent
          : v.isCurrent
            ? inks.greenOnFocus
            : inks.plainFocus;
        text(frame, inner.x + 1, y, truncate(line, Math.max(12, inner.columns - 2)), style, rowRect);
        y += 1;
      }
    }

    drawCockpitFooter(
      frame,
      footerRect!,
      [
        { key: "←→", label: zh ? "切换工具" : "switch" },
        { key: "↑↓", label: zh ? "选择" : "select" },
        {
          key: "Enter",
          label: zh ? "安装" : "install",
          onClick: () => {
            const v = versions[this.rowIdx];
            if (v && !v.isCurrent) void this.doInstall(v.version);
          },
        },
        { key: "r", label: zh ? "刷新" : "refresh", onClick: () => cur && void this.loadFor(cur.id) },
        { key: "Esc", label: zh ? "返回" : "back", onClick: () => this.onDone() },
      ],
      inks,
      hitMap,
    );
  }
}

export function createVersionViewTestHarness(opts: {
  initialClientId?: string;
  onDone: () => void;
  columns?: number;
  rows?: number;
}) {
  const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "linux", "");
  const hitMap = new HitMap();
  let appRef: ReturnType<typeof createTestApp> | null = null;
  const ctrl = new ClientVersionController({
    initialClientId: opts.initialClientId,
    onRedraw: () => {
      appRef?.frame.redraw();
      appRef?.settle();
    },
    onDone: opts.onDone,
  });
  const app = createTestApp({
    columns: opts.columns ?? 120,
    rows: opts.rows ?? 30,
    colors: "truecolor",
    theme: COCKPIT_THEME,
    surfaces: false,
    mouse: true,
    view(frame) {
      hitMap.clear();
      ctrl.render(frame, caps, hitMap);
    },
    keys(key) {
      return ctrl.handleKey(key, hitMap);
    },
  });
  appRef = app;
  ctrl.start();
  app.settle();
  return {
    app,
    ctrl,
    screenText: () => app.screen().join("\n"),
    dispose: () => ctrl.dispose(),
  };
}
