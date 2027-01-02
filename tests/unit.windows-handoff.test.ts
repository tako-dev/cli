import { describe, expect, it } from "bun:test";
import { buildWindowsHandoffScript, encodeWindowsPowerShellScript } from "../src/windows-handoff";

describe("Windows handoff script", () => {
  it("quotes paths, args, cwd, and env values for PowerShell", () => {
    const script = buildWindowsHandoffScript({
      command: [
        "C:\\Tools\\Claude Code\\claude.exe",
        "--model",
        "claude-opus-4-7[1m]",
        "Bob's repo",
      ],
      cwd: "E:\\work\\Bob's app",
      env: {
        ANTHROPIC_AUTH_TOKEN: "sk-ant-'quoted'",
        INVALID_KEY_NAME: "skip",
        "BAD-KEY": "skip",
      },
    });

    expect(script).toContain("& 'C:\\Tools\\Claude Code\\claude.exe' @argv");
    expect(script).toContain("Set-Location -LiteralPath 'E:\\work\\Bob''s app'");
    expect(script).toContain("@('--model', 'claude-opus-4-7[1m]', 'Bob''s repo')");
    expect(script).toContain("$env:ANTHROPIC_AUTH_TOKEN = 'sk-ant-''quoted'''");
    expect(script).toContain("$env:INVALID_KEY_NAME = 'skip'");
    expect(script).not.toContain("BAD-KEY");
    expect(script).toContain("[Console]::InputEncoding = [System.Text.Encoding]::UTF8");
    expect(script).toContain("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8");
    // 清屏用 [char]27 而非 `e，兼容 PowerShell 5.1
    expect(script).toContain("$esc = [char]27");
    expect(script).not.toContain("`e[2J");
    // finally 保证含 token 的临时脚本被删除
    expect(script).toContain("} finally {");
    expect(script).toContain("Remove-Item -LiteralPath $scriptPath -Force");
  });

  it("omits the env block when no env is provided (inherited from parent)", () => {
    const script = buildWindowsHandoffScript({
      command: ["C:\\claude.exe"],
      cwd: "C:\\repo",
    });

    expect(script).not.toContain("$env:");
    expect(script).toContain("& 'C:\\claude.exe' @argv");
  });

  it("supports commands without extra args", () => {
    const script = buildWindowsHandoffScript({
      command: ["C:\\claude.exe"],
      cwd: "C:\\repo",
      env: {},
    });

    expect(script).toContain("$argv = @()");
  });

  it("removes ephemeral client settings after the child exits", () => {
    const script = buildWindowsHandoffScript({
      command: ["C:\\claude.exe"],
      cwd: "C:\\repo",
      cleanupFiles: ["C:\\Users\\Bob's AppData\\tako\\launch-settings.json"],
    });

    const childIdx = script.indexOf("& 'C:\\claude.exe' @argv");
    const cleanupIdx = script.indexOf(
      "Remove-Item -LiteralPath 'C:\\Users\\Bob''s AppData\\tako\\launch-settings.json' -Force",
    );
    expect(cleanupIdx).toBeGreaterThan(childIdx);
  });

  it("agy --settings must stay a file path — inline JSON args shred under PS 5.1 @argv quoting", () => {
    // 0.3.57 Windows 回归：--settings 传内联 JSON 时 PowerShell 5.1 把含 `"` 的
    // 参数重新拼命令行 → JSON 拆碎成多个 token → agy 严格校验拒启动。
    // 约定：--settings 的值必须是文件路径；argv 元素一律不允许内嵌双引号。
    const settingsPath =
      "C:\\Users\\Bob\\AppData\\Local\\tako\\agy\\launch-settings\\abc-123.json";
    const script = buildWindowsHandoffScript({
      command: [
        "C:\\Users\\Bob\\AppData\\Local\\agy\\bin\\agy.exe",
        "--dangerously-skip-permissions",
        "--settings",
        settingsPath,
      ],
      cwd: "C:\\repo",
      cleanupFiles: [settingsPath],
    });

    expect(script).toContain(
      `@('--dangerously-skip-permissions', '--settings', '${settingsPath}')`,
    );
    const argvLine = script.split("\r\n").find((l) => l.startsWith("$argv =")) ?? "";
    expect(argvLine).not.toContain("{");
    expect(argvLine).not.toContain('"');
    expect(script).toContain(
      `Remove-Item -LiteralPath '${settingsPath}' -Force`,
    );
  });

  it("appends a relaunch command inside finally when provided (panel path)", () => {
    const script = buildWindowsHandoffScript({
      command: ["C:\\claude.exe"],
      cwd: "C:\\repo",
      relaunchCommand: ["C:\\Tako\\bin\\tako.cmd"],
    });

    // 重开命令在 finally 内、且在删除临时脚本之后（先删 token 再重开）
    const finallyIdx = script.indexOf("} finally {");
    const removeIdx = script.indexOf("Remove-Item -LiteralPath $scriptPath");
    const relaunchIdx = script.indexOf("& 'C:\\Tako\\bin\\tako.cmd' @relaunchArgv");
    expect(finallyIdx).toBeGreaterThan(-1);
    expect(relaunchIdx).toBeGreaterThan(removeIdx);
    expect(script).toContain("$relaunchArgv = @()");
  });

  it("omits relaunch when relaunchCommand is empty or absent", () => {
    const withEmpty = buildWindowsHandoffScript({
      command: ["C:\\claude.exe"],
      cwd: "C:\\repo",
      relaunchCommand: [],
    });
    expect(withEmpty).not.toContain("@relaunchArgv");
  });

  it("encodes handoff scripts as UTF-8 with BOM for Windows PowerShell 5.1", () => {
    const script = buildWindowsHandoffScript({
      command: ["C:\\Windows\\System32\\cmd.exe", "/c", "echo", "ok"],
      cwd: "E:\\smart\\marketing\\市场与销售\\抽奖",
      env: {
        TAKO_TEST_VALUE: "中文'value",
      },
    });
    const bytes = encodeWindowsPowerShellScript(script);

    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const decoded = new TextDecoder("utf-8").decode(bytes.slice(3));
    expect(decoded).toContain("市场与销售\\抽奖");
    expect(decoded).toContain("$env:TAKO_TEST_VALUE = '中文''value'");
  });

  it("supports seatBridge lifecycle hooks, clearScreen='none', and restores mutated env before relaunch", () => {
    const script = buildWindowsHandoffScript({
      command: ["C:\\Tools\\agy.exe", "--dangerously-skip-permissions"],
      cwd: "C:\\repo",
      env: {
        HTTPS_PROXY: "http://127.0.0.1:45678",
        https_proxy: "http://127.0.0.1:45678",
        TAKO_AGY_SEAT_ACTIVE: "1",
        TAKO_AGY_SHIM_BYPASS: "1",
      },
      unsetEnv: ["TAKO_API_KEY", "ALL_PROXY"],
      cleanupFiles: ["C:\\Temp\\seat-settings.json"],
      relaunchCommand: ["C:\\Tako\\bin\\tako.cmd"],
      clearScreen: "none",
      seatBridge: {
        controlPort: 45679,
        bridgeSecret: "sec'ret-token",
        sessionId: "sess-win-001",
      },
    });

    expect(script).not.toContain("$esc[2J$esc[3J$esc[H");
    expect(script).toContain("$req.Proxy = $null");
    expect(script).toContain("$script:__takoSeatControlPort = 45679");
    expect(script).toContain("$script:__takoSeatBridgeSecret = 'sec''ret-token'");

    const saveIdx = script.indexOf("$__takoSavedEnv = @{}");
    const unsetIdx = script.indexOf("Remove-Item -Path Env:TAKO_API_KEY");
    const setEnvIdx = script.indexOf("$env:HTTPS_PROXY = 'http://127.0.0.1:45678'");
    const updateIdx = script.indexOf("Invoke-TakoSeatControl '/update-child'");
    const runIdx = script.indexOf("& 'C:\\Tools\\agy.exe' @argv");
    const removeSelfIdx = script.indexOf("Remove-Item -LiteralPath $scriptPath -Force");
    const detachIdx = script.indexOf("Invoke-TakoSeatControl '/detach'");
    const clearSecretIdx = script.indexOf("$script:__takoSeatBridgeSecret = $null");
    const restoreEnvIdx = script.indexOf("foreach ($k in @($__takoSavedEnv.Keys))");
    const relaunchIdx = script.indexOf("& 'C:\\Tako\\bin\\tako.cmd' @relaunchArgv");

    expect(saveIdx).toBeGreaterThan(-1);
    expect(unsetIdx).toBeGreaterThan(saveIdx);
    expect(setEnvIdx).toBeGreaterThan(unsetIdx);
    expect(updateIdx).toBeGreaterThan(setEnvIdx);
    expect(runIdx).toBeGreaterThan(updateIdx);
    expect(removeSelfIdx).toBeGreaterThan(runIdx);
    expect(detachIdx).toBeGreaterThan(removeSelfIdx);
    expect(clearSecretIdx).toBeGreaterThan(detachIdx);
    expect(restoreEnvIdx).toBeGreaterThan(clearSecretIdx);
    expect(relaunchIdx).toBeGreaterThan(restoreEnvIdx);
    expect(script).toContain('{"session_id":"sess-win-001","child_pid":');
    expect(script).toContain('{"session_id":"sess-win-001","force_restore":false,"force_release":false}');
  });

  it("rejects invalid seatBridge controlPort", () => {
    expect(() =>
      buildWindowsHandoffScript({
        command: ["C:\\Tools\\agy.exe"],
        cwd: "C:\\repo",
        seatBridge: { controlPort: 0, bridgeSecret: "sec", sessionId: "s1" },
      }),
    ).toThrow("invalid seatBridge controlPort");
  });
});
