import { describe, expect, it } from "bun:test";
import "../src/clients";
import { getAllClients, getClient, getClientLaunchOptions } from "../src/clients/base";
import { piClient } from "../src/clients/pi";
import { piWebClient } from "../src/clients/pi-web";
import { TAKO_DIR } from "../src/config";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PI_CC_HEADER_PACKAGE,
  PI_CLAUDE_CODE_UI_PACKAGE,
  PI_PACKAGE,
  applyPiSettings,
  writeJson,
  hasLocalTakoPi,
  hasPackageSource,
  hasTakoPi,
  missingPiStylePackages,
  patchPiCcHeaderSource,
  planTakoPiAction,
  withDefaultPiPackages,
} from "../src/clients/pi-settings";
import { resolveLaunchTarget, stripPiOnlyArgs, wantsPiWeb } from "../src/launcher";
import { resolveDefaultClientIndex } from "../src/ui/shared/launcher-data";

describe("Pi launcher placement", () => {
  it("keeps Pi visible and hides Pi Web from tabs", () => {
    const ids = getAllClients().map((c) => c.id);
    expect(ids).toContain("pi");
    expect(ids).toContain("grok");
    expect(ids).not.toContain("pi-web");
    expect(getClient("pi-web")?.hidden).toBe(true);
  });

  it("defaults to Pi when this directory has no last client", () => {
    expect(resolveDefaultClientIndex(["codex", "claude-code", "pi", "agy"], null)).toBe(2);
  });

  it("stays on the last client used in this directory", () => {
    expect(resolveDefaultClientIndex(["codex", "claude-code", "pi", "agy"], "claude-code")).toBe(1);
  });

  it("treats leftover pi-web history as Pi", () => {
    expect(resolveDefaultClientIndex(["codex", "claude-code", "pi", "agy"], "pi-web")).toBe(2);
  });

  it("maps retired gemini directory history onto agy", () => {
    expect(resolveDefaultClientIndex(["codex", "claude-code", "pi", "agy"], "gemini")).toBe(3);
  });

  it("exposes Web UI as a Pi option, not a separate tab", () => {
    const ids = getClientLaunchOptions(piClient).map((o) => o.id);
    expect(ids[0]).toBe("web");
    expect(ids).toContain("no-session");
  });
});

describe("Pi Web routing", () => {
  it("routes Pi launches with the Web option to pi-web", () => {
    expect(wantsPiWeb(piClient, { selectedOptionIds: ["web"] })).toBe(true);
    expect(wantsPiWeb(piClient, { args: ["--web"] })).toBe(true);
    expect(wantsPiWeb(piClient, { selectedOptionIds: ["no-session"] })).toBe(false);
    expect(wantsPiWeb(getClient("pi-web")!, {})).toBe(true);
    expect(resolveLaunchTarget(piClient, { selectedOptionIds: ["web"] }).web).toBe(true);
  });

  it("strips terminal-only Pi flags before starting the browser UI", () => {
    expect(stripPiOnlyArgs([
      "--provider", "tako",
      "--model", "grok-4.6",
      "--no-session",
      "--web",
      "--no-open",
    ])).toEqual(["--no-open"]);
  });
});

describe("tako-pi package detection", () => {
  it("treats local and git sources as already installed", () => {
    expect(hasTakoPi(["local/tako-pi"])).toBe(true);
    expect(hasLocalTakoPi(["local/tako-pi"])).toBe(true);
    expect(hasTakoPi(["git:github.com/Barrierml/tako-pi"])).toBe(true);
    expect(hasLocalTakoPi(["git:github.com/Barrierml/tako-pi"])).toBe(false);
    expect(hasTakoPi(["npm:pi-cc-header"])).toBe(false);
  });

  it("installs the public git package on first launch", () => {
    expect(planTakoPiAction({
      packages: [PI_CC_HEADER_PACKAGE],
      installed: false,
      update: true,
      updatedToday: false,
      hasBin: true,
    })).toEqual({
      packages: [PI_CC_HEADER_PACKAGE, PI_PACKAGE, PI_CLAUDE_CODE_UI_PACKAGE],
      action: "install",
    });
  });

  it("adds Claude tool UI without replacing local/tako-pi", () => {
    expect(withDefaultPiPackages(["local/tako-pi", PI_CC_HEADER_PACKAGE])).toEqual([
      "local/tako-pi",
      PI_CC_HEADER_PACKAGE,
      PI_CLAUDE_CODE_UI_PACKAGE,
    ]);
    expect(hasPackageSource([PI_CLAUDE_CODE_UI_PACKAGE], PI_CLAUDE_CODE_UI_PACKAGE)).toBe(true);
    expect(missingPiStylePackages(["pi-cc-header"])).toEqual([PI_CLAUDE_CODE_UI_PACKAGE]);
    expect(missingPiStylePackages(["pi-cc-header", "pi-claude-code-ui"])).toEqual([]);
    expect(planTakoPiAction({
      packages: ["local/tako-pi"],
      installed: false,
      update: true,
      updatedToday: false,
      hasBin: true,
    })).toEqual({
      packages: ["local/tako-pi", PI_CC_HEADER_PACKAGE, PI_CLAUDE_CODE_UI_PACKAGE],
      action: "none",
    });
  });

  it("updates the git package at most once a day", () => {
    const git = [PI_PACKAGE];
    expect(planTakoPiAction({
      packages: git,
      installed: true,
      update: true,
      updatedToday: false,
      hasBin: true,
    }).action).toBe("update");
    expect(planTakoPiAction({
      packages: git,
      installed: true,
      update: true,
      updatedToday: true,
      hasBin: true,
    }).action).toBe("none");
  });

  it("never updates a local/tako-pi checkout", () => {
    expect(planTakoPiAction({
      packages: ["local/tako-pi", PI_CC_HEADER_PACKAGE, PI_CLAUDE_CODE_UI_PACKAGE],
      installed: false,
      update: true,
      updatedToday: false,
      hasBin: true,
    })).toEqual({
      packages: ["local/tako-pi", PI_CC_HEADER_PACKAGE, PI_CLAUDE_CODE_UI_PACKAGE],
      action: "none",
    });
  });
});

describe("Pi account handoff", () => {
  it("passes the selected account and config root to terminal and Web children without persisting a key", () => {
    for (const client of [piClient, piWebClient]) {
      for (const apiKey of ["fixture-pi-account-a", "fixture-pi-account-b"]) {
        expect(client.getEnvVars({ type: "custom", baseUrl: "https://pi.example.test", apiKey })).toEqual({
          PI_DISABLE_UPDATE_CHECK: "1",
          TAKO_BASE_URL: "https://pi.example.test",
          TAKO_API_KEY: apiKey,
          TAKO_HOME: TAKO_DIR,
        });
      }
      expect(client.getEnvVars({ type: "tako" }).TAKO_API_KEY).toBe("");
    }
  });
});

describe("Pi settings merge", () => {
  it("writes Tako defaults without wiping other settings", () => {
    const { next, args } = applyPiSettings(
      { theme: "dark", packages: ["local/plan-mode"] },
      { type: "tako", model: "grok-4.6" },
      ["model-mimo-v2.5"],
    );
    expect(next.theme).toBe("dark");
    expect(next.packages).toEqual(["local/plan-mode"]);
    expect(next.defaultProvider).toBe("tako");
    expect(next.defaultModel).toBe("mimo-v2.5");
    expect(next.compaction).toEqual({
      enabled: true,
      reserveTokens: 16384,
      keepRecentTokens: 20000,
    });
    expect(args).toEqual(["--provider", "tako", "--model", "mimo-v2.5"]);
  });

  it("keeps an existing compaction block", () => {
    const { next } = applyPiSettings(
      { compaction: { enabled: false } },
      { type: "tako" },
    );
    expect(next.compaction).toEqual({ enabled: false });
    expect(next.defaultModel).toBe("grok-4.6");
  });

  it("defaults Pi to grok-4.6 when no model is selected", () => {
    const { next, args } = applyPiSettings({}, { type: "tako" });
    expect(next.defaultModel).toBe("grok-4.6");
    expect(args).toEqual(["--provider", "tako", "--model", "grok-4.6"]);
  });
});

describe("pi-cc-header stale ctx patch", () => {
  it("wraps ctx.mode so a delayed header apply cannot crash Pi 0.84", () => {
    const source = [
      "function apply(pi: ExtensionAPI, ctx: ExtensionContext) {",
      "\tif (ctx.mode !== \"tui\") return;",
      "\tctx.ui.setHeader(() => undefined);",
      "}",
    ].join("\n");
    const first = patchPiCcHeaderSource(source);
    expect(first.changed).toBe(true);
    expect(first.next).toContain("catch {");
    expect(patchPiCcHeaderSource(first.next).changed).toBe(false);
  });
});

describe("writeJson atomic persistence", () => {
  it("fully persists content before the returned promise resolves", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tako-pi-writejson-"));
    try {
      const target = join(dir, "agent", "settings.json");
      await writeJson(target, { defaultProvider: "tako", defaultModel: "gpt-5.5" });
      const onDisk = JSON.parse(await readFile(target, "utf-8"));
      expect(onDisk.defaultProvider).toBe("tako");
      expect(onDisk.defaultModel).toBe("gpt-5.5");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sequential awaited writes never overwrite newer content with a stale snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tako-pi-writejson-seq-"));
    try {
      const target = join(dir, "settings.json");
      await writeJson(target, { defaultProvider: "tako", defaultModel: "gpt-5.5" });
      const second = JSON.parse(await readFile(target, "utf-8"));
      second.packages = ["git:github.com/Barrierml/tako-pi"];
      await writeJson(target, second);
      const final = JSON.parse(await readFile(target, "utf-8"));
      expect(final.defaultProvider).toBe("tako");
      expect(final.defaultModel).toBe("gpt-5.5");
      expect(final.packages).toEqual(["git:github.com/Barrierml/tako-pi"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
