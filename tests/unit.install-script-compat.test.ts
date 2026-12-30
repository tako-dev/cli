// 回归测试 — Windows PowerShell 5.1/7 安装脚本兼容性
//
// 2026-12-30 用户反馈 `irm .../install.ps1 | iex` 在下载阶段失败后，安装脚本本身
// 必须满足两条硬约束：
//   1. 纯 ASCII 且无 UTF-8 BOM：Windows PowerShell 5.1 按系统 ANSI 代码页读取无
//      BOM 的 .ps1，任何非 ASCII 字符都可能变成乱码甚至语法错误。
//   2. 在任何网络调用之前显式开启 TLS 1.2：旧版 Windows PowerShell 5.1 默认可能
//      只启用 TLS 1.0/1.1，直接 `irm` 下载会握手失败。

import { describe, it, expect } from "bun:test";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { getProjectRoot } from "./_helpers/paths";

const projectRoot = getProjectRoot();
const ps1Path = join(projectRoot, "install.ps1");

// Cold-starting the PowerShell runtime on shared CI runners (especially Ubuntu)
// can take several seconds, so availability probing and parsing run in a single
// subprocess invocation and both the subprocess and the test have headroom.
const PS_SUBPROCESS_TIMEOUT_MS = 20_000;
const PS_TEST_TIMEOUT_MS = 30_000;

interface ParseAttempt {
  shell?: string;
  errors: string[];
}

function parseWithFirstAvailableShell(candidates: string[]): ParseAttempt {
  const escaped = ps1Path.replace(/'/g, "''");
  const script = [
    "$tokens = $null; $errors = $null",
    `[System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors) | Out-Null`,
    "if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }",
    "Write-Output 'PARSE_OK'",
  ].join("; ");
  for (const shell of candidates) {
    const res = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      timeout: PS_SUBPROCESS_TIMEOUT_MS,
    });
    const spawnError = res.error as NodeJS.ErrnoException | undefined;
    if (spawnError?.code === "ENOENT") {
      continue;
    }
    if (spawnError) {
      return { shell, errors: [`spawn failed: ${spawnError.message}`] };
    }
    if (res.status === 0 && res.stdout.includes("PARSE_OK")) {
      return { shell, errors: [] };
    }
    return {
      shell,
      errors: [`${res.stdout ?? ""}${res.stderr ?? ""}`.trim() || `exit=${res.status}`],
    };
  }
  return { errors: [] };
}

describe("install.ps1 — Windows PowerShell 5.1/7 compatibility", () => {
  it("is pure ASCII without a UTF-8 BOM", async () => {
    const bytes = new Uint8Array(await Bun.file(ps1Path).arrayBuffer());
    expect(bytes.length).toBeGreaterThan(1000);
    expect(Array.from(bytes.slice(0, 3))).not.toEqual([0xef, 0xbb, 0xbf]);
    const nonAscii = Array.from(bytes).filter((byte) => byte > 0x7f);
    expect(nonAscii).toEqual([]);
  });

  it("enables TLS 1.2 before any network call", async () => {
    const text = await Bun.file(ps1Path).text();
    const tlsIndex = text.indexOf("[Net.ServicePointManager]::SecurityProtocol");
    const networkIndexes = ["Invoke-RestMethod", "Invoke-WebRequest"]
      .map((needle) => text.indexOf(needle))
      .filter((index) => index >= 0);
    expect(tlsIndex).toBeGreaterThan(0);
    expect(networkIndexes.length).toBeGreaterThan(0);
    expect(Math.min(...networkIndexes)).toBeGreaterThan(tlsIndex);
  });

  it("advertises the same-origin mirror and jsDelivr fallback", async () => {
    const text = await Bun.file(ps1Path).text();
    expect(text).toContain("https://tako.shiroha.tech/cli/install.ps1");
    expect(text).toContain("https://cdn.jsdelivr.net/npm/tako-cli/install.ps1");
  });

  it("parses cleanly under Windows PowerShell 5.1 when available", () => {
    const { shell, errors } = parseWithFirstAvailableShell(
      process.platform === "win32" ? ["powershell.exe"] : ["powershell"],
    );
    if (!shell) {
      if (process.platform === "win32") {
        throw new Error("Windows PowerShell 5.1 is required on Windows runners");
      }
      return;
    }
    expect(errors).toEqual([]);
  }, PS_TEST_TIMEOUT_MS);

  it("parses cleanly under PowerShell 7 when available", () => {
    const { shell, errors } = parseWithFirstAvailableShell(["pwsh", "pwsh.exe"]);
    if (!shell) {
      return;
    }
    expect(errors).toEqual([]);
  }, PS_TEST_TIMEOUT_MS);
});
