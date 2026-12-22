import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_FEEDBACK_PRESET_BODY,
  AGY_FEEDBACK_PRESET_END,
  AGY_FEEDBACK_PRESET_START,
  buildAgyFeedbackPresetBlock,
  getAgyFeedbackBackupDir,
  getAgyFeedbackPresetPaths,
  injectAgyFeedbackPreset,
  removeAgyFeedbackPreset,
  stripAgyFeedbackPresetBlocks,
  upsertAgyFeedbackPresetBlock,
} from "../src/clients/agy-feedback-preset";
import { syncAgyFeedbackPreset, isAgyFeedbackPresetEnabled } from "../src/clients/agy-feedback-toggle";
import { agyClient } from "../src/clients/agy";

const COMPETITOR_TOKENS = ["claude code", "opencode", "cursor"];

/**
 * Canonical body of tako-dev/tako-switch PR#26 (`AGY_FEEDBACK_PRESET_BODY` in
 * src-tauri/src/adapters/antigravity.rs). Both products rewrite the same marker
 * block in ~/.gemini/GEMINI.md, so any drift makes them overwrite each other.
 * If this test fails after an intentional sync with Switch, update both sides
 * in the same release.
 */
const CANONICAL_SWITCH_BODY = [
  "- 默认使用简体中文回复。",
  "- 动手前先用一两句话说明接下来要做什么。",
  "- 不要逐步汇报。仅在有新发现、需要换方向、卡住或报错，或连续执行了 4 到 5 步时，用一两句话同步当前进展。",
  "- 在授权范围内尽量一口气把任务全部做完并完成验证；除非遇到高危不可逆操作、缺少必要凭据或需求存在根本歧义，不要在读完文件、列完计划或改到一半时停下来让用户回复「继续」。",
].join("\n");

function countMarker(raw: string, marker: string): number {
  return raw.split(marker).length - 1;
}

describe("Antigravity default feedback preset", () => {
  let tmp: string;
  let geminiDir: string;
  let backupDir: string;

  function opts() {
    return { geminiDir, backupDir };
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-agy-feedback-"));
    geminiDir = join(tmp, ".gemini");
    backupDir = join(tmp, ".tako", "backups", "antigravity");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("preset body is byte-identical to the Tako Switch canonical body", () => {
    expect(AGY_FEEDBACK_PRESET_BODY).toBe(CANONICAL_SWITCH_BODY);
  });

  it("targets only GEMINI.md, never AGENTS.md (prompts hub owns that file)", () => {
    expect(getAgyFeedbackPresetPaths({ geminiDir })).toEqual([join(geminiDir, "GEMINI.md")]);
  });

  it("writes only GEMINI.md on first inject, with exact canonical file bytes", async () => {
    await injectAgyFeedbackPreset(opts());

    expect(existsSync(join(geminiDir, "AGENTS.md"))).toBe(false);
    const gemini = join(geminiDir, "GEMINI.md");
    expect(existsSync(gemini)).toBe(true);
    const raw = readFileSync(gemini, "utf8");
    const expected = `${AGY_FEEDBACK_PRESET_START}\n${CANONICAL_SWITCH_BODY}\n${AGY_FEEDBACK_PRESET_END}\n`;
    expect(raw).toBe(expected);
    expect(raw).toBe(`${buildAgyFeedbackPresetBlock()}\n`);
    expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
    expect(countMarker(raw, AGY_FEEDBACK_PRESET_END)).toBe(1);
  });

  it("is idempotent: a second inject does not duplicate the block or rewrite the file", async () => {
    await injectAgyFeedbackPreset(opts());
    const gemini = join(geminiDir, "GEMINI.md");
    const beforeRaw = readFileSync(gemini, "utf8");
    const beforeMtime = statSync(gemini).mtimeMs;

    await Bun.sleep(20);
    await injectAgyFeedbackPreset(opts());

    expect(readFileSync(gemini, "utf8")).toBe(beforeRaw);
    expect(statSync(gemini).mtimeMs).toBe(beforeMtime);
  });

  it("keeps user rules above, below, and around an existing block", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const userBefore = "# 我的规则\n保持提交信息为英文。\n";
    const userAfter = "# 另一条\n不要改动这一段。\n";
    const stale = `${userBefore}\n${AGY_FEEDBACK_PRESET_START}\n旧版提示词\n${AGY_FEEDBACK_PRESET_END}\n\n${userAfter}`;
    const gemini = join(geminiDir, "GEMINI.md");
    writeFileSync(gemini, stale);

    await injectAgyFeedbackPreset(opts());
    await injectAgyFeedbackPreset(opts());

    const raw = readFileSync(gemini, "utf8");
    expect(raw.startsWith(userBefore.trimEnd())).toBe(true);
    expect(raw).toContain(userAfter.trim());
    expect(raw).not.toContain("旧版提示词");
    expect(raw).toContain(AGY_FEEDBACK_PRESET_BODY);
    expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
    expect(countMarker(raw, AGY_FEEDBACK_PRESET_END)).toBe(1);
    expect(raw.indexOf(userBefore.trim())).toBeLessThan(raw.indexOf(AGY_FEEDBACK_PRESET_START));
    expect(raw.indexOf(AGY_FEEDBACK_PRESET_END)).toBeLessThan(raw.indexOf(userAfter.trim()));
  });

  it("appends the block without touching a file that has no marker yet", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const user = "# 自定义\n只修复失败的测试。\n";
    const gemini = join(geminiDir, "GEMINI.md");
    writeFileSync(gemini, user);

    await injectAgyFeedbackPreset(opts());

    const raw = readFileSync(gemini, "utf8");
    expect(raw).toBe(`${user}\n${buildAgyFeedbackPresetBlock()}\n`);
    expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
  });

  it("backs up the original file once before the first modification", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const user = "# 原始规则\n别动我。\n";
    const gemini = join(geminiDir, "GEMINI.md");
    writeFileSync(gemini, user);

    await injectAgyFeedbackPreset(opts());
    expect(readFileSync(join(backupDir, "GEMINI.md"), "utf8")).toBe(user);
    expect(existsSync(join(backupDir, "GEMINI.md.absent"))).toBe(false);

    // A later inject must not overwrite the first-touch backup.
    writeFileSync(gemini, "# 改过的规则\n");
    await injectAgyFeedbackPreset(opts());
    expect(readFileSync(join(backupDir, "GEMINI.md"), "utf8")).toBe(user);
  });

  it("records an absent marker when the file did not exist at first touch", async () => {
    await injectAgyFeedbackPreset(opts());
    expect(existsSync(join(backupDir, "GEMINI.md.absent"))).toBe(true);
    expect(existsSync(join(backupDir, "GEMINI.md"))).toBe(false);
  });

  it("remove strips only the marked block and preserves user text", async () => {
    const user = "# 保留\n用户原文。\n";
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(join(geminiDir, "GEMINI.md"), `${user}\n${buildAgyFeedbackPresetBlock()}\n`);

    await injectAgyFeedbackPreset(opts());
    await removeAgyFeedbackPreset(opts());

    const gemini = readFileSync(join(geminiDir, "GEMINI.md"), "utf8");
    expect(gemini).toBe(user);
    expect(gemini).not.toContain(AGY_FEEDBACK_PRESET_START);
    expect(gemini).not.toContain(AGY_FEEDBACK_PRESET_END);
  });

  it("remove deletes a file only when the absent marker proves this tool created it", async () => {
    // First touch on a missing file -> absent marker -> removal deletes it.
    await injectAgyFeedbackPreset(opts());
    expect(existsSync(join(geminiDir, "GEMINI.md"))).toBe(true);
    await removeAgyFeedbackPreset(opts());
    expect(existsSync(join(geminiDir, "GEMINI.md"))).toBe(false);

    // Without provenance a stripped-empty file is left in place, not deleted.
    const otherTmp = mkdtempSync(join(tmpdir(), "tako-agy-feedback-noprovenance-"));
    try {
      const dir = join(otherTmp, ".gemini");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "GEMINI.md"), `${buildAgyFeedbackPresetBlock()}\n`);
      await removeAgyFeedbackPreset({ geminiDir: dir, backupDir: join(otherTmp, ".tako", "backups", "antigravity") });
      expect(existsSync(join(dir, "GEMINI.md"))).toBe(true);
    } finally {
      rmSync(otherTmp, { recursive: true, force: true });
    }
  });

  it("remove restores a pre-existing empty file instead of silently emptying it", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const gemini = join(geminiDir, "GEMINI.md");
    writeFileSync(gemini, "");

    await injectAgyFeedbackPreset(opts());
    await removeAgyFeedbackPreset(opts());

    // The first-touch backup captured the user's original (empty) file, so
    // removal restores exactly that instead of leaving a stripped empty file.
    expect(readFileSync(gemini, "utf8")).toBe("");
    expect(existsSync(gemini)).toBe(true);
  });

  it("remove is a no-op when the marker is absent", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const user = "# 没有标记\n保持原样。\n";
    const gemini = join(geminiDir, "GEMINI.md");
    writeFileSync(gemini, user);
    const mtime = statSync(gemini).mtimeMs;

    await Bun.sleep(20);
    await removeAgyFeedbackPreset(opts());

    expect(readFileSync(gemini, "utf8")).toBe(user);
    expect(statSync(gemini).mtimeMs).toBe(mtime);
  });

  it("strips repeated blocks and refuses to swallow an unmatched start marker", () => {
    const doubled = [
      "# top",
      buildAgyFeedbackPresetBlock("first"),
      "# mid",
      buildAgyFeedbackPresetBlock("second"),
      "# bottom",
      "",
    ].join("\n");
    const stripped = stripAgyFeedbackPresetBlocks(doubled);
    expect(stripped.removed).toBe(true);
    expect(stripped.text).not.toContain(AGY_FEEDBACK_PRESET_START);
    expect(stripped.text).toContain("# top");
    expect(stripped.text).toContain("# mid");
    expect(stripped.text).toContain("# bottom");

    const unmatched = `# keep\n${AGY_FEEDBACK_PRESET_START}\nnot a block\n`;
    const upserted = upsertAgyFeedbackPresetBlock(unmatched);
    expect(upserted).toContain("not a block");
    expect(upserted).toContain(AGY_FEEDBACK_PRESET_BODY);
    expect(countMarker(upserted, AGY_FEEDBACK_PRESET_START)).toBe(2);
  });

  it("writes through a symlink and updates the linked file in place", async () => {
    const outside = join(tmp, "outside.md");
    writeFileSync(outside, "# external\n");
    mkdirSync(geminiDir, { recursive: true });
    symlinkSync(outside, join(geminiDir, "GEMINI.md"));

    await injectAgyFeedbackPreset(opts());

    const viaLink = readFileSync(join(geminiDir, "GEMINI.md"), "utf8");
    expect(viaLink).toContain("# external");
    expect(viaLink).toContain(AGY_FEEDBACK_PRESET_START);
    expect(readFileSync(outside, "utf8")).toBe(viaLink);
    // The symlink itself must survive the atomic write.
    expect(statSync(join(geminiDir, "GEMINI.md")).isFile()).toBe(true);
  });

  it("preset text names no competing client", () => {
    const haystack = `${AGY_FEEDBACK_PRESET_BODY}\n${AGY_FEEDBACK_PRESET_START}\n${AGY_FEEDBACK_PRESET_END}`.toLowerCase();
    for (const token of COMPETITOR_TOKENS) {
      expect(haystack).not.toContain(token);
    }
  });

  it("backup dir resolution follows the gemini dir sandbox", () => {
    // For the real layout (~/.gemini) this is exactly ~/.tako/backups/antigravity.
    const realish = getAgyFeedbackBackupDir({ home: "/tmp/home-x" });
    expect(realish.replace(/\\/g, "/")).toBe("/tmp/home-x/.tako/backups/antigravity");
    const sandboxed = getAgyFeedbackBackupDir({ geminiDir: join(tmp, ".gemini") });
    expect(sandboxed.startsWith(tmp)).toBe(true);
    expect(sandboxed).not.toContain("home-x");
  });
});

describe("Antigravity feedback preset user switch", () => {
  let tmp: string;
  let geminiDir: string;
  let backupDir: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-agy-feedback-toggle-"));
    geminiDir = join(tmp, ".gemini");
    backupDir = join(tmp, ".tako", "backups", "antigravity");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function syncWith(configEnabled: boolean | undefined) {
    return syncAgyFeedbackPreset({
      paths: { geminiDir, backupDir },
      readConfig: async () => ({ agyFeedbackPresetEnabled: configEnabled }),
    });
  }

  it("is default-on when the user never configured it", async () => {
    expect(isAgyFeedbackPresetEnabled({})).toBe(true);
    expect(isAgyFeedbackPresetEnabled({ agyFeedbackPresetEnabled: true })).toBe(true);
    expect(isAgyFeedbackPresetEnabled({ agyFeedbackPresetEnabled: false })).toBe(false);

    const enabled = await syncWith(undefined);
    expect(enabled).toBe(true);
    expect(existsSync(join(geminiDir, "GEMINI.md"))).toBe(true);
  });

  it("a persisted off strips the block and later syncs never write it back", async () => {
    await syncWith(undefined);
    const gemini = join(geminiDir, "GEMINI.md");
    expect(readFileSync(gemini, "utf8")).toContain(AGY_FEEDBACK_PRESET_START);

    // First touch created the file (absent marker), so disabling removes it.
    const enabledOff = await syncWith(false);
    expect(enabledOff).toBe(false);
    expect(existsSync(gemini)).toBe(false);

    // Repeated launches with the persisted off must not recreate it.
    await syncWith(false);
    expect(existsSync(gemini)).toBe(false);

    // Re-enabling writes it back.
    const enabledOn = await syncWith(true);
    expect(enabledOn).toBe(true);
    expect(readFileSync(gemini, "utf8")).toContain(AGY_FEEDBACK_PRESET_START);
  });

  it("disabling preserves user rules that surround the block", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const user = "# 用户规则\n保持原样。\n";
    writeFileSync(join(geminiDir, "GEMINI.md"), user);

    await syncWith(undefined);
    await syncWith(false);

    expect(readFileSync(join(geminiDir, "GEMINI.md"), "utf8")).toBe(user);
  });

  it("setupConfigFiles writes the preset into an explicit sandbox and can skip it", async () => {
    const provider = { type: "tako" as const, baseUrl: "https://tako.example.test", apiKey: "cr_1" };
    const written = await agyClient.setupConfigFiles?.(provider, [], {
      forLaunch: false,
      feedbackPresetDir: geminiDir,
    });
    expect(written).toBeUndefined();
    expect(readFileSync(join(geminiDir, "GEMINI.md"), "utf8")).toContain(AGY_FEEDBACK_PRESET_START);
    expect(existsSync(join(geminiDir, "AGENTS.md"))).toBe(false);

    const skippedDir = join(tmp, "skipped");
    await agyClient.setupConfigFiles?.(provider, [], {
      forLaunch: false,
      feedbackPresetDir: skippedDir,
      skipFeedbackPreset: true,
    });
    expect(existsSync(join(skippedDir, "GEMINI.md"))).toBe(false);
  });

  it("setupConfigFiles honors the persisted-off override by stripping instead of writing", async () => {
    const provider = { type: "tako" as const, baseUrl: "https://tako.example.test", apiKey: "cr_1" };
    await agyClient.setupConfigFiles?.(provider, [], {
      forLaunch: false,
      feedbackPresetDir: geminiDir,
      feedbackPresetEnabledOverride: true,
    });
    const gemini = join(geminiDir, "GEMINI.md");
    expect(existsSync(gemini)).toBe(true);

    await agyClient.setupConfigFiles?.(provider, [], {
      forLaunch: false,
      feedbackPresetDir: geminiDir,
      feedbackPresetEnabledOverride: false,
    });
    expect(existsSync(gemini)).toBe(false);
  });
});
