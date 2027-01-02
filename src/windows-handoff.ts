import { writeFile } from "node:fs/promises";

export const WINDOWS_HANDOFF_ENV = "TAKO_WINDOWS_HANDOFF_FILE";

const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

function psSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function psArray(values: string[]): string {
  if (values.length === 0) return "@()";
  return `@(${values.map(psSingleQuoted).join(", ")})`;
}

export interface WindowsSeatBridgeHandoffOptions {
  controlPort: number;
  bridgeSecret: string;
  sessionId: string;
}

export interface WindowsHandoffScriptOptions {
  command: string[];
  cwd: string;
  /**
   * 需要显式写进脚本的环境变量。
   *
   * 仅当 handoff 脚本由**外层 cmd/ps1 wrapper**执行时才需要 —— 那个 wrapper
   * 进程的环境里没有 client.getEnvVars() 算出来的 token。若 handoff 由 Bun 自己
   * 起 PowerShell 执行（交互式菜单路径），PowerShell 会继承 Bun 进程的环境，
   * 传空对象即可，避免 token 明文落盘。
   */
  env?: Record<string, string | undefined>;
  /** 需要从继承环境中删除（unset）的冲突变量名 */
  unsetEnv?: readonly string[];
  /**
   * 子进程退出后要重新执行的命令（如重开 Tako 面板）。
   *
   * 面板路径（Ink 主循环）用这个：Claude 退出后 handoff 脚本再拉起 `tako`，
   * 让用户回到菜单。新 tako 会拿到自己 wrapper 的新 handoff 文件，循环得以继续。
   * 不传则子进程退出后 handoff 直接结束（等价于 quick-launch）。
   */
  relaunchCommand?: string[];
  /** Ephemeral client config files removed after the child exits. */
  cleanupFiles?: string[];
  /**
   * 控制台清屏模式：
   * - `"full"`（默认）：清空可见区域与滚动历史（`$esc[2J$esc[3J$esc[H`）
   * - `"none"`：保留前置状态输出与历史（用于云端坐席启动横幅）
   */
  clearScreen?: "full" | "none";
  /**
   * 云端坐席共享桥接守护进程交接参数：
   * 启动子进程前向本机控制端口 POST `/update-child` 登记当前 PowerShell `$PID`，
   * 子进程退出后在 `finally` 中自删脚本并 POST `/detach` 释放本窗口会话。
   */
  seatBridge?: WindowsSeatBridgeHandoffOptions;
}

export function encodeWindowsPowerShellScript(script: string): Uint8Array {
  const body = new TextEncoder().encode(script);
  const bytes = new Uint8Array(UTF8_BOM.length + body.length);
  bytes.set(UTF8_BOM, 0);
  bytes.set(body, UTF8_BOM.length);
  return bytes;
}

export async function writeWindowsHandoffScript(
  path: string,
  options: WindowsHandoffScriptOptions,
): Promise<void> {
  // Windows PowerShell 5.1 reads UTF-8 without BOM as the active ANSI code page.
  // That turns paths like "WPS云盘\我的模板" into mojibake before Set-Location runs.
  await writeFile(path, encodeWindowsPowerShellScript(buildWindowsHandoffScript(options)));
}

/**
 * Build a PowerShell script that runs after the Bun wrapper exits.
 *
 * On Windows, interactive TUIs spawned directly by Bun can render but fail to
 * receive console input. The outer wrapper runs this script after Bun exits so
 * Claude/Codex/Agy inherit the terminal from PowerShell/CMD instead of from Bun.
 *
 * 脚本用 try/finally 保证无论子进程如何退出（含 Ctrl+C）都自删，避免含 token
 * 的临时脚本残留在 %TEMP%。清屏用 [char]27 而非 `e（PowerShell 5.1 不支持 `e）。
 */
export function buildWindowsHandoffScript(options: WindowsHandoffScriptOptions): string {
  const [exe, ...args] = options.command;
  if (!exe) throw new Error("handoff command is empty");

  const validUnset: string[] = [];
  for (const key of options.unsetEnv ?? []) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    validUnset.push(key);
  }

  const validEnv: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    validEnv.push([key, String(value)]);
  }

  const relaunch = options.relaunchCommand ?? [];
  const savedEnvKeys: string[] = [];
  if (relaunch.length > 0 && (validUnset.length > 0 || validEnv.length > 0)) {
    const seenLower = new Set<string>();
    for (const key of [...validUnset, ...validEnv.map(([k]) => k)]) {
      const lower = key.toLowerCase();
      if (seenLower.has(lower)) continue;
      seenLower.add(lower);
      savedEnvKeys.push(key);
    }
  }

  const seatBridge = options.seatBridge;
  if (seatBridge) {
    if (!Number.isInteger(seatBridge.controlPort) || seatBridge.controlPort <= 0 || seatBridge.controlPort > 65535) {
      throw new Error("invalid seatBridge controlPort");
    }
    if (!seatBridge.bridgeSecret || !seatBridge.sessionId) {
      throw new Error("seatBridge requires bridgeSecret and sessionId");
    }
  }

  const lines: string[] = [
    "$ErrorActionPreference = 'Stop'",
    "$scriptPath = $PSCommandPath",
  ];

  if (savedEnvKeys.length > 0) {
    lines.push("$__takoSavedEnv = @{}");
    for (const key of savedEnvKeys) {
      lines.push(
        `$__takoSavedEnv[${psSingleQuoted(key)}] = [System.Environment]::GetEnvironmentVariable(${psSingleQuoted(key)}, 'Process')`,
      );
    }
  }

  for (const key of validUnset) {
    lines.push(`Remove-Item -Path Env:${key} -ErrorAction SilentlyContinue`);
  }

  for (const [key, value] of validEnv) {
    lines.push(`$env:${key} = ${psSingleQuoted(value)}`);
  }

  if (seatBridge) {
    lines.push(
      `$script:__takoSeatControlPort = ${seatBridge.controlPort}`,
      `$script:__takoSeatBridgeSecret = ${psSingleQuoted(seatBridge.bridgeSecret)}`,
      "function Invoke-TakoSeatControl([string]$Path, [string]$BodyJson, [int]$TimeoutMs) {",
      "  try {",
      '    $req = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create(("http://127.0.0.1:" + $script:__takoSeatControlPort + $Path))',
      "    $req.Method = 'POST'",
      "    $req.Proxy = $null",
      "    $req.KeepAlive = $false",
      "    $req.Timeout = $TimeoutMs",
      "    $req.ReadWriteTimeout = $TimeoutMs",
      "    $req.ContentType = 'application/json'",
      "    $req.Headers.Add('X-Tako-Bridge-Secret', $script:__takoSeatBridgeSecret)",
      "    $bytes = [System.Text.Encoding]::UTF8.GetBytes($BodyJson)",
      "    $req.ContentLength = $bytes.Length",
      "    $stream = $req.GetRequestStream()",
      "    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Close() }",
      "    $resp = $req.GetResponse()",
      "    try { } finally { $resp.Close() }",
      "  } catch {}",
      "}",
    );
  }

  lines.push(
    "try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
    "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
    `Set-Location -LiteralPath ${psSingleQuoted(options.cwd)}`,
  );

  if (options.clearScreen !== "none") {
    lines.push(
      // ESC = [char]27，兼容 Windows 自带的 PowerShell 5.1（`e 是 7+ 才支持）
      "$esc = [char]27",
      'try { [Console]::Write("$esc[2J$esc[3J$esc[H") } catch {}',
    );
  }

  lines.push(
    `$argv = ${psArray(args)}`,
    "$code = 0",
    "try {",
  );

  if (seatBridge) {
    const updatePrefix = `{"session_id":${JSON.stringify(seatBridge.sessionId)},"child_pid":`;
    lines.push(
      `  Invoke-TakoSeatControl '/update-child' (${psSingleQuoted(updatePrefix)} + $PID + '}') 2000`,
    );
  }

  lines.push(
    `  & ${psSingleQuoted(exe)} @argv`,
    "  $code = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 }",
    "} finally {",
    // 无论子进程正常退出 / 抛错 / Ctrl+C，都先删掉含 token/secret 的临时脚本，
    // 再通知共享桥解绑并（可选）重开 Tako。先删除是为了即使后续步骤抛错也不残留凭证。
    "  Remove-Item -LiteralPath $scriptPath -Force -ErrorAction SilentlyContinue",
  );

  for (const path of options.cleanupFiles ?? []) {
    lines.push(`  Remove-Item -LiteralPath ${psSingleQuoted(path)} -Force -ErrorAction SilentlyContinue`);
  }

  if (seatBridge) {
    const detachBody = JSON.stringify({
      session_id: seatBridge.sessionId,
      force_restore: false,
      force_release: false,
    });
    lines.push(
      `  Invoke-TakoSeatControl '/detach' ${psSingleQuoted(detachBody)} 5000`,
      "  $script:__takoSeatBridgeSecret = $null",
    );
  }

  if (savedEnvKeys.length > 0) {
    lines.push(
      "  foreach ($k in @($__takoSavedEnv.Keys)) {",
      "    if ($null -eq $__takoSavedEnv[$k]) { Remove-Item -Path ('Env:' + $k) -ErrorAction SilentlyContinue } else { [System.Environment]::SetEnvironmentVariable($k, $__takoSavedEnv[$k], 'Process') }",
      "  }",
    );
  }

  if (relaunch.length > 0) {
    const [relaunchExe, ...relaunchArgs] = relaunch;
    lines.push(
      `  $relaunchArgv = ${psArray(relaunchArgs)}`,
      // 重开 Tako 面板。让它继承当前控制台，用户回到菜单；退出码以 Tako 为准。
      `  & ${psSingleQuoted(relaunchExe!)} @relaunchArgv`,
      "  $code = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { $code }",
    );
  }

  lines.push(
    "}",
    "exit $code",
    "",
  );

  return lines.join("\r\n");
}
