import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { createTestApp } from "tui";
import "../src/clients";
import { getAllClients } from "../src/clients";
import { getClientLaunchOptions } from "../src/clients/base";
import { clearLocaleOverride, getLocale, setLocale } from "../src/i18n";
import type { Provider } from "../src/providers/types";
import type { LauncherLoadResult, LauncherResult } from "../src/ui/shared/types";
import { ApiKeyController, LanguageController, StatsController } from "../src/ui/tui/aux-views";
import {
  detectTerminalCapabilities,
  isWindowsTruecolorCapableRelease,
  resolveGlyphMode,
  resolveTerminalColorDepth,
  restoreTerminalAfterTui,
} from "../src/ui/tui/capabilities";
import { createLauncherTestHarness } from "../src/ui/tui/launcher-view";
import { COCKPIT_THEME, HitMap } from "../src/ui/tui/theme";

afterEach(() => {
  clearLocaleOverride();
});

function buildSampleLauncherData(): LauncherLoadResult {
  const all = getAllClients();
  const prov: Provider = {
    id: "tako-test",
    name: "Tako Cloud",
    type: "tako",
    apiKey: "cr_test_key_123456",
    baseUrl: "https://api.example.test/v1",
    model: "gemini-4-hydrogen",
    builtin: true,
    supportedClients: all.map((c) => c.id),
  };

  const clients = all.map((client) => {
    const launchOptions = getClientLaunchOptions(client, prov);
    return {
      client,
      projects: [
        { label: "在当前目录启动", hint: "~/workspace/demo-app", path: "/tmp/demo-app" },
        { label: "~/workspace/api-server", hint: "5分钟前", path: "/tmp/api-server" },
      ],
      providers: [prov],
      activeProvider: prov,
      activeProvIdx: 0,
      launchOptions,
      lastSelectedOptionIds: launchOptions.filter((o) => o.defaultOn).map((o) => o.id),
      installed: true,
    };
  });
  const agyIdx = Math.max(0, clients.findIndex((c) => c.client.id === "agy"));

  return {
    clients,
    defaultIdx: agyIdx,
    hasProviders: true,
    pickCounts: {},
    zh: true,
  };
}

describe("Tako Cyber-Cockpit TUI (tui@0.5.2) — Windows capabilities, dual-pane layout & mouse/key UX", () => {
  it("detects truecolor accurately across Windows 11, Windows Terminal, ConPTY & legacy consoles", () => {
    expect(isWindowsTruecolorCapableRelease("10.0.22631")).toBe(true); // Win11 23H2
    expect(isWindowsTruecolorCapableRelease("10.0.26100")).toBe(true); // Win11 24H2
    expect(isWindowsTruecolorCapableRelease("10.0.19045")).toBe(true); // Win10 22H2
    expect(isWindowsTruecolorCapableRelease("10.0.10240")).toBe(false); // Early Win10 RTM

    // Windows 11 PowerShell / ConPTY without COLORTERM env var -> still truecolor!
    expect(resolveTerminalColorDepth({}, "win32", "10.0.22631")).toBe("truecolor");
    expect(resolveGlyphMode({}, "win32", "10.0.22631")).toBe("unicode");

    // Windows Terminal session -> truecolor even on older release string
    expect(resolveTerminalColorDepth({ WT_SESSION: "guid-123" }, "win32", "10.0.10240")).toBe("truecolor");
    expect(resolveGlyphMode({ WT_SESSION: "guid-123" }, "win32", "10.0.10240")).toBe("unicode");

    // Legacy pre-14931 Windows console without WT_SESSION -> safe 16-color + ASCII fallback
    expect(resolveTerminalColorDepth({}, "win32", "10.0.10240")).toBe("16");
    expect(resolveGlyphMode({}, "win32", "10.0.10240")).toBe("ascii");

    // Explicit NO_COLOR and TAKO_ASCII overrides
    expect(resolveTerminalColorDepth({ NO_COLOR: "1", WT_SESSION: "guid" }, "win32", "10.0.22631")).toBe("none");
    const asciiCaps = detectTerminalCapabilities({ TAKO_ASCII: "1" }, "win32", "10.0.22631");
    expect(asciiCaps.glyphMode).toBe("ascii");
    expect(asciiCaps.boxBorder).toBe("ascii");
  });

  it("cleans up all stdin data & stdout resize listeners on restoreTerminalAfterTui()", () => {
    let rawMode: boolean | null = null;
    let paused = false;
    let unrefCalled = false;
    let writtenReset = "";

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode(v: boolean) {
        rawMode = v;
      },
      pause() {
        paused = true;
      },
      unref() {
        unrefCalled = true;
      },
    }) as unknown as NodeJS.ReadStream;

    const fakeStdout = Object.assign(new EventEmitter(), {
      isTTY: true,
      write(chunk: string) {
        writtenReset += chunk;
        return true;
      },
    }) as unknown as NodeJS.WriteStream;

    fakeStdin.on("data", () => {});
    fakeStdin.on("keypress", () => {});
    fakeStdout.on("resize", () => {});

    expect(fakeStdin.listenerCount("data")).toBe(1);
    expect(fakeStdout.listenerCount("resize")).toBe(1);

    restoreTerminalAfterTui(fakeStdin, fakeStdout);

    expect(fakeStdin.listenerCount("data")).toBe(0);
    expect(fakeStdin.listenerCount("keypress")).toBe(0);
    expect(fakeStdout.listenerCount("resize")).toBe(0);
    expect(rawMode).toBe(false);
    expect(paused).toBe(true);
    expect(unrefCalled).toBe(true);
    expect(writtenReset).toContain("\x1b[?1000l");
    expect(writtenReset).toContain("\x1b[?2004l");
  });

  it("renders dual-column Cyber-Cockpit on wide screens, adapts to narrow screens, and supports mouse + keyboard", () => {
    setLocale("zh");
    const results: LauncherResult[] = [];
    const h = createLauncherTestHarness({
      initialData: buildSampleLauncherData(),
      onResult: (r) => results.push(r),
      columns: 136,
      rows: 32,
    });

    try {
      const wideScreen = h.screenText();
      // Both Left Deck (Workspaces + Launch Config) and Right Deck (Session & Mesh Radar) appear simultaneously!
      expect(wideScreen).toContain("Tako");
      expect(wideScreen).toContain("工作区 (Workspaces)");
      expect(wideScreen).toContain("启动配置 (Launch Config)");
      expect(wideScreen).toContain("会话与 Mesh 雷达");
      expect(wideScreen).toMatch(/┃[^┃│\n]*Antigravity \(agy\)[^┃│\n]*┃/);

      // Mouse click on "Codex" tab switches active client to Codex!
      const codexTab = h.app.find("Codex");
      expect(codexTab).not.toBeNull();
      h.app.click(codexTab!.x, codexTab!.y);
      expect(h.screenText()).toMatch(/┃[^┃│\n]*Codex[^┃│\n]*┃/);

      // Mouse click back on "Antigravity (agy)" tab
      const agyTab = h.app.find("Antigravity (agy)");
      expect(agyTab).not.toBeNull();
      h.app.click(agyTab!.x, agyTab!.y);
      expect(h.screenText()).toMatch(/┃[^┃│\n]*Antigravity \(agy\)[^┃│\n]*┃/);

      // Press 'm' to open Model Picker modal, filter, and dismiss with Esc
      h.app.press("m");
      expect(h.screenText()).toContain("选择模型");
      expect(h.screenText()).toContain("默认（跟随客户端，不传 --model）");
      h.app.press("escape");
      expect(h.screenText()).not.toContain("选择模型");

      // Press 'p' to open Provider Picker modal, dismiss by clicking outside backdrop (0, 0)
      h.app.press("p");
      expect(h.screenText()).toContain("选择服务商");
      h.app.click(1, 1);
      expect(h.screenText()).not.toContain("选择服务商");

      // Resize to narrow terminal (74x24): collapses cleanly to responsive single-column mode
      h.app.resize(74, 24);
      const narrowScreen = h.screenText();
      expect(narrowScreen).toContain("搜索跨端历史会话");
      expect(narrowScreen).toContain("工作区 (Workspaces)");

      // Press Enter on second project launches it cleanly
      h.app.press("down");
      h.app.press("enter");
      expect(results.length).toBe(1);
      expect(results[0]).toMatchObject({
        type: "launch",
        clientId: "agy",
        projectPath: "/tmp/api-server",
      });
    } finally {
      h.dispose();
    }
  });

  it("renders auxiliary cockpit views (Language toggle, masked ApiKey paste, Stats meters)", () => {
    setLocale("zh");
    const caps = detectTerminalCapabilities({ COLORTERM: "truecolor" }, "win32", "10.0.22631");
    const hitMap = new HitMap();

    // 1. LanguageController switches locale to English on click / Enter
    let langDone = false;
    let appRef: ReturnType<typeof createTestApp> | null = null;
    const langCtrl = new LanguageController({
      onRedraw: () => { appRef?.frame.redraw(); appRef?.settle(); },
      onDone: () => { langDone = true; },
    });
    const langApp = createTestApp({
      columns: 90,
      rows: 22,
      colors: "truecolor",
      theme: COCKPIT_THEME,
      surfaces: false,
      mouse: true,
      view(frame) { hitMap.clear(); langCtrl.render(frame, caps, hitMap); },
      keys(key) { return langCtrl.handleKey(key, hitMap); },
    });
    appRef = langApp;
    const enPos = langApp.find("English");
    expect(enPos).not.toBeNull();
    langApp.click(enPos!.x, enPos!.y);
    expect(langDone).toBe(true);
    expect(getLocale()).toBe("en");

    // 2. ApiKeyController accepts bracketed paste & masks middle characters
    const keyCtrl = new ApiKeyController({
      isReconfigure: true,
      onRedraw: () => {},
      onDone: () => {},
    });
    const keyApp = createTestApp({
      columns: 90,
      rows: 22,
      colors: "truecolor",
      theme: COCKPIT_THEME,
      surfaces: false,
      view(frame) { hitMap.clear(); keyCtrl.render(frame, caps, hitMap); },
      keys(key) {
        const ok = keyCtrl.handleKey(key, hitMap);
        keyApp.frame.redraw();
        return ok;
      },
    });
    keyApp.input("\x1b[200~cr_abcdefghijklmnop_xyz\x1b[201~");
    expect(keyCtrl.value).toBe("cr_abcdefghijklmnop_xyz");
    const keyScreen = keyApp.screen().join("\n");
    expect(keyScreen).toContain("cr_•••••••••••••••••xyz");
    expect(keyScreen).not.toContain("abcdefghijklmnop");
    keyCtrl.dispose();

    // 3. StatsController renders model distribution bars cleanly
    const statsCtrl = new StatsController({ onRedraw: () => {}, onExit: () => {} });
    statsCtrl.loading = false;
    statsCtrl.data = {
      totalRequests: 1280,
      totalCost: "$42.80",
      todayCost: "$6.15",
      modelStats: [
        { model: "claude-opus-4-7", requests: 800, cost: "$32.00", percentage: 62.5 },
        { model: "gemini-4-hydrogen", requests: 480, cost: "$10.80", percentage: 37.5 },
      ],
    };
    const statsApp = createTestApp({
      columns: 100,
      rows: 24,
      colors: "truecolor",
      theme: COCKPIT_THEME,
      surfaces: false,
      view(frame) { hitMap.clear(); statsCtrl.render(frame, caps, hitMap); },
    });
    const statsScreen = statsApp.screen().join("\n");
    expect(statsScreen).toContain("1,280");
    expect(statsScreen).toContain("$42.80");
    expect(statsScreen).toContain("claude-opus-4-7");
    expect(statsScreen).toContain("gemini-4-hydrogen");
    statsCtrl.dispose();
  });
});
