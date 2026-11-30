import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_FEEDBACK_PRESET_BODY,
  AGY_FEEDBACK_PRESET_END,
  AGY_FEEDBACK_PRESET_START,
  buildAgyFeedbackPresetBlock,
  getAgyFeedbackPresetPaths,
  injectAgyFeedbackPreset,
  removeAgyFeedbackPreset,
  stripAgyFeedbackPresetBlocks,
  upsertAgyFeedbackPresetBlock,
} from "../src/clients/agy-feedback-preset";
import { agyClient } from "../src/clients/agy";

const COMPETITOR_TOKENS = ["claude code", "opencode", "cursor"];

function countMarker(raw: string, marker: string): number {
  return raw.split(marker).length - 1;
}

describe("Antigravity default feedback preset", () => {
  let tmp: string;
  let geminiDir: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "tako-agy-feedback-"));
    geminiDir = join(tmp, ".gemini");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("writes GEMINI.md and AGENTS.md on first inject", async () => {
    const paths = getAgyFeedbackPresetPaths({ geminiDir });
    expect(paths).toEqual([join(geminiDir, "GEMINI.md"), join(geminiDir, "AGENTS.md")]);

    await injectAgyFeedbackPreset({ geminiDir });

    const expected = `${buildAgyFeedbackPresetBlock()}\n`;
    for (const path of paths) {
      expect(existsSync(path)).toBe(true);
      const raw = readFileSync(path, "utf8");
      expect(raw).toBe(expected);
      expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
      expect(countMarker(raw, AGY_FEEDBACK_PRESET_END)).toBe(1);
      expect(raw).toContain("简体中文");
      expect(raw).toContain("动手前");
      expect(raw).toContain("4 到 5 步");
    }
  });

  it("is idempotent: a second inject does not duplicate the block or rewrite the file", async () => {
    await injectAgyFeedbackPreset({ geminiDir });
    const paths = getAgyFeedbackPresetPaths({ geminiDir });
    const before = paths.map((path) => ({
      raw: readFileSync(path, "utf8"),
      mtime: statSync(path).mtimeMs,
    }));

    await Bun.sleep(20);
    await injectAgyFeedbackPreset({ geminiDir });

    for (let i = 0; i < paths.length; i++) {
      const raw = readFileSync(paths[i], "utf8");
      expect(raw).toBe(before[i].raw);
      expect(statSync(paths[i]).mtimeMs).toBe(before[i].mtime);
      expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
      expect(countMarker(raw, AGY_FEEDBACK_PRESET_END)).toBe(1);
    }
  });

  it("keeps user rules above, below, and around an existing block", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const userBefore = "# 我的规则\n保持提交信息为英文。\n";
    const userAfter = "# 另一条\n不要改动这一段。\n";
    const stale = `${userBefore}\n${AGY_FEEDBACK_PRESET_START}\n旧版提示词\n${AGY_FEEDBACK_PRESET_END}\n\n${userAfter}`;
    for (const path of getAgyFeedbackPresetPaths({ geminiDir })) {
      writeFileSync(path, stale);
    }

    await injectAgyFeedbackPreset({ geminiDir });
    await injectAgyFeedbackPreset({ geminiDir });

    for (const path of getAgyFeedbackPresetPaths({ geminiDir })) {
      const raw = readFileSync(path, "utf8");
      expect(raw.startsWith(userBefore.trimEnd())).toBe(true);
      expect(raw).toContain(userAfter.trim());
      expect(raw).not.toContain("旧版提示词");
      expect(raw).toContain(AGY_FEEDBACK_PRESET_BODY);
      expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
      expect(countMarker(raw, AGY_FEEDBACK_PRESET_END)).toBe(1);
      expect(raw.indexOf(userBefore.trim())).toBeLessThan(raw.indexOf(AGY_FEEDBACK_PRESET_START));
      expect(raw.indexOf(AGY_FEEDBACK_PRESET_END)).toBeLessThan(raw.indexOf(userAfter.trim()));
    }
  });

  it("appends the block without touching a file that has no marker yet", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const user = "# 自定义\n只修复失败的测试。\n";
    const gemini = join(geminiDir, "GEMINI.md");
    writeFileSync(gemini, user);

    await injectAgyFeedbackPreset({ geminiDir });

    const raw = readFileSync(gemini, "utf8");
    expect(raw.startsWith(user.trimEnd())).toBe(true);
    expect(raw).toContain(buildAgyFeedbackPresetBlock());
    expect(countMarker(raw, AGY_FEEDBACK_PRESET_START)).toBe(1);
  });

  it("remove strips only the marked block and deletes a file that was only the preset", async () => {
    const user = "# 保留\n用户原文。\n";
    mkdirSync(geminiDir, { recursive: true });
    writeFileSync(join(geminiDir, "GEMINI.md"), `${user}\n${buildAgyFeedbackPresetBlock()}\n`);

    await injectAgyFeedbackPreset({ geminiDir });
    await removeAgyFeedbackPreset({ geminiDir });

    const gemini = readFileSync(join(geminiDir, "GEMINI.md"), "utf8");
    expect(gemini).toBe(user);
    expect(gemini).not.toContain(AGY_FEEDBACK_PRESET_START);
    expect(gemini).not.toContain(AGY_FEEDBACK_PRESET_END);
    expect(gemini).not.toContain("简体中文");
    expect(existsSync(join(geminiDir, "AGENTS.md"))).toBe(false);
  });

  it("remove is a no-op when the marker is absent", async () => {
    mkdirSync(geminiDir, { recursive: true });
    const user = "# 没有标记\n保持原样。\n";
    writeFileSync(join(geminiDir, "AGENTS.md"), user);
    const mtime = statSync(join(geminiDir, "AGENTS.md")).mtimeMs;

    await Bun.sleep(20);
    await removeAgyFeedbackPreset({ geminiDir });

    expect(readFileSync(join(geminiDir, "AGENTS.md"), "utf8")).toBe(user);
    expect(statSync(join(geminiDir, "AGENTS.md")).mtimeMs).toBe(mtime);
    expect(existsSync(join(geminiDir, "GEMINI.md"))).toBe(false);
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

  it("does not follow a symlink out of the gemini dir and still updates the link text", async () => {
    const outside = join(tmp, "outside.md");
    writeFileSync(outside, "# external\n");
    mkdirSync(geminiDir, { recursive: true });
    symlinkSync(outside, join(geminiDir, "GEMINI.md"));

    await injectAgyFeedbackPreset({ geminiDir });

    const viaLink = readFileSync(join(geminiDir, "GEMINI.md"), "utf8");
    expect(viaLink).toContain("# external");
    expect(viaLink).toContain(AGY_FEEDBACK_PRESET_START);
    expect(readFileSync(outside, "utf8")).toBe(viaLink);
  });

  it("preset text names no competing client", () => {
    const haystack = `${AGY_FEEDBACK_PRESET_BODY}\n${AGY_FEEDBACK_PRESET_START}\n${AGY_FEEDBACK_PRESET_END}`.toLowerCase();
    for (const token of COMPETITOR_TOKENS) {
      expect(haystack).not.toContain(token);
    }
  });

  it("setupConfigFiles writes the preset into an explicit sandbox and can skip it", async () => {
    const provider = { type: "tako" as const, baseUrl: "https://tako.example.test", apiKey: "cr_1" };
    const written = await agyClient.setupConfigFiles?.(provider, [], {
      forLaunch: false,
      feedbackPresetDir: geminiDir,
    });
    expect(written).toBeUndefined();
    for (const path of getAgyFeedbackPresetPaths({ geminiDir })) {
      expect(readFileSync(path, "utf8")).toContain(AGY_FEEDBACK_PRESET_START);
    }

    const skippedDir = join(tmp, "skipped");
    await agyClient.setupConfigFiles?.(provider, [], {
      forLaunch: false,
      feedbackPresetDir: skippedDir,
      skipFeedbackPreset: true,
    });
    expect(existsSync(join(skippedDir, "GEMINI.md"))).toBe(false);
    expect(existsSync(join(skippedDir, "AGENTS.md"))).toBe(false);
  });
});
