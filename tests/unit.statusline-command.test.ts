import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

/**
 * Windows 下 statusLine.command 的生成与旧坏值覆盖。
 *
 * 背景：antigravity-cli 用 Go exec.Command("cmd", "/C", command) 执行状态栏命令，
 * Go 会把命令字符串里的 " 转义成 \"。cmd.exe 把 \" 当字面量，于是
 * "C:/Users/.../tako.cmd" 被当成命令名报 is not recognized；同时 cmd 执行批处理
 * 路径要求反斜杠。修复后 Windows 一律不套引号、用反斜杠，空格与 cmd 元字符加 ^。
 *
 * 平台分支依赖 process.platform，这里替换 os 模块让同一套测试在 macOS/Linux CI
 * 上也能覆盖 win32 路径。
 */

const require = createRequire(import.meta.url);
const os = require("node:os");

function loadInject() {
  return import(`../src/statusline/inject.ts?win32=${Math.random()}`);
}

describe("statusLine.command Windows quoting (cmd /C via Go exec.Command)", () => {
  const realPlatform = process.platform;
  let tmp: string;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: realPlatform });
    mock.restore();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  function asWin32(home: string) {
    Object.defineProperty(process, "platform", { value: "win32" });
    mock.module("node:os", () => ({ ...os, homedir: () => home, platform: () => "win32" }));
  }

  it("Windows 无空格路径：反斜杠、不套双引号", async () => {
    asWin32(String.raw`C:\Users\dfy`);
    const { buildStatusLineCommand, toCommandPath } = await loadInject();

    const command = buildStatusLineCommand();
    expect(command).toBe(String.raw`C:\Users\dfy\.tako\bin\tako.cmd statusline`);
    expect(command).not.toContain('"');
    expect(command).not.toContain("/");
    // JSON 落盘后反斜杠成对转义，与用户实测修复值一致
    expect(JSON.stringify(command)).toBe(
      String.raw`"C:\\Users\\dfy\\.tako\\bin\\tako.cmd statusline"`,
    );
    expect(toCommandPath(String.raw`C:\Users\dfy\.tako\bin\tako.cmd`)).toBe(
      String.raw`C:\Users\dfy\.tako\bin\tako.cmd`,
    );
  });

  it("Windows 用户目录含空格：^ 转义空格且不套双引号", async () => {
    asWin32(String.raw`C:\Users\First Last`);
    const { buildStatusLineCommand } = await loadInject();

    const command = buildStatusLineCommand();
    expect(command).toBe(String.raw`C:\Users\First^ Last\.tako\bin\tako.cmd statusline`);
    expect(command).not.toContain('"');
  });

  it("Windows cmd 元字符（& | < > ^ % ! 引号）逐字符加 ^ 转义", async () => {
    asWin32(String.raw`C:\Users\a&b|c<d>e^f%g!h"i`);
    const { toCommandPath } = await loadInject();

    expect(toCommandPath(String.raw`C:\Users\a&b|c<d>e^f%g!h"i\.tako\bin\tako.cmd`)).toBe(
      String.raw`C:\Users\a^&b^|c^<d^>e^^f^%g^!h^"i\.tako\bin\tako.cmd`,
    );
  });

  it("POSIX：行为保持零回归（原样路径、套双引号）", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    mock.module("node:os", () => ({ ...os, homedir: () => "/home/dfy", platform: () => "linux" }));
    const { buildStatusLineCommand, toCommandPath } = await loadInject();

    expect(buildStatusLineCommand()).toBe('"/home/dfy/.tako/bin/tako" statusline');
    expect(toCommandPath("/home/dfy/.tako/bin/tako")).toBe("/home/dfy/.tako/bin/tako");
  });

  it("旧坏值（正斜杠 + 双引号）重新注入时被覆盖修复", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tako-statusline-cmd-"));
    const agyHome = join(tmp, "agy");
    mkdirSync(agyHome, { recursive: true });
    asWin32(String.raw`C:\Users\dfy`);

    const { injectAgyStatusLineConfig, isTakoStatusLineCommand } = await loadInject();

    // 历史坏值必须仍被识别为 Tako 自有，否则会被当成用户自定义配置跳过
    const broken = '"C:/Users/dfy/.tako/bin/tako.cmd" statusline';
    expect(isTakoStatusLineCommand(broken)).toBe(true);
    expect(isTakoStatusLineCommand(String.raw`"C:\Users\dfy\.tako\bin\tako.cmd" statusline`)).toBe(
      true,
    );
    // 仅提及 statusline、不指向 tako bin 的用户命令仍是自定义配置
    expect(isTakoStatusLineCommand("/opt/tools/my-statusline")).toBe(false);

    const settingsPath = join(agyHome, "settings.json");
    await Bun.write(
      settingsPath,
      JSON.stringify({
        theme: "solarized",
        statusLine: { type: "command", command: broken, stack_with_default: true },
      }),
    );

    await injectAgyStatusLineConfig(agyHome);

    const written = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(written.theme).toBe("solarized");
    expect(written.statusLine).toEqual({
      type: "command",
      command: String.raw`C:\Users\dfy\.tako\bin\tako.cmd statusline`,
      stack_with_default: true,
    });
  });

  it("修复后的值再次注入时不重写文件", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tako-statusline-cmd-"));
    const agyHome = join(tmp, "agy");
    asWin32(String.raw`C:\Users\dfy`);
    const { injectAgyStatusLineConfig } = await loadInject();

    await injectAgyStatusLineConfig(agyHome);
    const settingsPath = join(agyHome, "settings.json");
    const first = readFileSync(settingsPath, "utf8");

    await injectAgyStatusLineConfig(agyHome);
    expect(readFileSync(settingsPath, "utf8")).toBe(first);
  });
});
