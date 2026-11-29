import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildStatusLineCommand,
  injectAgyStatusLineConfig,
  isTakoStatusLineCommand,
  toCommandPath,
} from "../src/statusline";

/**
 * Windows 下 statusLine.command 的生成与旧坏值覆盖。
 *
 * 背景：antigravity-cli 用 Go exec.Command("cmd", "/C", command) 执行状态栏命令，
 * Go 会把命令字符串里的 " 转义成 \"。cmd.exe 把 \" 当字面量，于是
 * "C:/Users/.../tako.cmd" 被当成命令名报 is not recognized；同时 cmd 执行批处理
 * 路径要求反斜杠。修复后 Windows 一律不套引号、用反斜杠，空格与 cmd 元字符加 ^。
 *
 * 平台分支通过参数注入覆盖，不依赖运行测试的机器平台。
 */

const TAKO_CMD = String.raw`C:\Users\dfy\.tako\bin\tako.cmd`;

describe("statusLine.command Windows quoting (cmd /C via Go exec.Command)", () => {
  let tmp = "";

  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = "";
  });

  it("Windows 无空格路径：反斜杠、不套双引号", () => {
    const command = buildStatusLineCommand(TAKO_CMD, "win32");
    expect(command).toBe(String.raw`C:\Users\dfy\.tako\bin\tako.cmd statusline`);
    expect(command).not.toContain('"');
    expect(command).not.toContain("/");
    // JSON 落盘后反斜杠成对转义，与用户实测修复值一致
    expect(JSON.stringify(command)).toBe(
      String.raw`"C:\\Users\\dfy\\.tako\\bin\\tako.cmd statusline"`,
    );
    expect(toCommandPath(TAKO_CMD, "win32")).toBe(TAKO_CMD);
  });

  it("Windows 用户目录含空格：^ 转义空格且不套双引号", () => {
    const command = buildStatusLineCommand(
      String.raw`C:\Users\First Last\.tako\bin\tako.cmd`,
      "win32",
    );
    expect(command).toBe(String.raw`C:\Users\First^ Last\.tako\bin\tako.cmd statusline`);
    expect(command).not.toContain('"');
  });

  it("Windows cmd 元字符（& | < > ^ % ! 引号）逐字符加 ^ 转义", () => {
    expect(
      toCommandPath(String.raw`C:\Users\a&b|c<d>e^f%g!h"i\.tako\bin\tako.cmd`, "win32"),
    ).toBe(String.raw`C:\Users\a^&b^|c^<d^>e^^f^%g^!h^"i\.tako\bin\tako.cmd`);
  });

  it("POSIX：行为保持零回归（原样路径、套双引号）", () => {
    expect(buildStatusLineCommand("/home/dfy/.tako/bin/tako", "linux")).toBe(
      '"/home/dfy/.tako/bin/tako" statusline',
    );
    expect(toCommandPath("/home/dfy/.tako/bin/tako", "linux")).toBe("/home/dfy/.tako/bin/tako");
    expect(toCommandPath("/home/First Last/.tako/bin/tako", "darwin")).toBe(
      "/home/First Last/.tako/bin/tako",
    );
  });

  it("正斜杠输入在 Windows 下被归一为反斜杠", () => {
    expect(toCommandPath("C:/Users/dfy/.tako/bin/tako.cmd", "win32")).toBe(TAKO_CMD);
  });

  it("旧坏值（正斜杠 + 双引号）仍被识别为 Tako 自有配置，非 tako 命令不受影响", () => {
    const broken = '"C:/Users/dfy/.tako/bin/tako.cmd" statusline';
    expect(isTakoStatusLineCommand(broken)).toBe(true);
    expect(isTakoStatusLineCommand(String.raw`"C:\Users\dfy\.tako\bin\tako.cmd" statusline`)).toBe(
      true,
    );
    expect(
      isTakoStatusLineCommand(String.raw`C:\Users\First^ Last\.tako\bin\tako.cmd statusline`),
    ).toBe(true);
    // 仅提及 statusline、不指向 tako bin 的用户命令仍是自定义配置
    expect(isTakoStatusLineCommand("/opt/tools/my-statusline")).toBe(false);
    expect(isTakoStatusLineCommand("/usr/local/bin/my-custom-bar")).toBe(false);
  });

  it("当前平台重新注入时，旧坏值被覆盖为修复后的写法且幂等不重写", async () => {
    tmp = mkdtempSync(join(tmpdir(), "tako-statusline-cmd-"));
    const agyHome = join(tmp, "agy");
    mkdirSync(agyHome, { recursive: true });
    const settingsPath = join(agyHome, "settings.json");

    const fixed = buildStatusLineCommand();
    // 用当前平台的路径拼一个带引号的旧坏值形态
    const broken = `"${fixed.replace(/ statusline$/, "").replace(/"/g, "")}" statusline`;
    expect(isTakoStatusLineCommand(broken)).toBe(true);

    writeFileSync(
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
      command: fixed,
      stack_with_default: true,
    });

    const serialized = readFileSync(settingsPath, "utf8");
    await injectAgyStatusLineConfig(agyHome);
    expect(readFileSync(settingsPath, "utf8")).toBe(serialized);
  });
});
