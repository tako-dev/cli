import { constants as fsConstants, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { randomUUID } from "node:crypto";
import { buildAgyStatusLineConfig, hasCustomNonTakoStatusLine } from "../statusline/inject";

export const AGY_SKIP_PERMISSIONS_FLAG = "--dangerously-skip-permissions" as const;

export function agyBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "agy.exe" : "agy";
}

function joinPlatformPath(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  if (/^[A-Za-z]:[\\/]/.test(base) || base.startsWith("\\\\")) {
    return win32Path.join(base, ...parts);
  }
  if (base.startsWith("/")) {
    return posixPath.join(base, ...parts);
  }
  return (platform === "win32" ? win32Path : posixPath).join(base, ...parts);
}

/**
 * 拆分 PATH 环境变量，同时兼容在 Windows 上模拟 POSIX 平台时带盘符（如 C:\...）的路径。
 */
export function splitAgyPathEnv(
  pathVar: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (!pathVar) return [];
  if (platform === "win32" || pathVar.includes(";")) {
    return pathVar.split(";").map((s) => s.trim()).filter(Boolean);
  }
  const parts: string[] = [];
  const raw = pathVar.split(":");
  for (let i = 0; i < raw.length; i++) {
    const cur = raw[i]!;
    if (/^[A-Za-z]$/.test(cur) && i + 1 < raw.length && /^[\\/]/.test(raw[i + 1]!)) {
      parts.push(`${cur}:${raw[i + 1]}`.trim());
      i++;
    } else if (cur.trim()) {
      parts.push(cur.trim());
    }
  }
  return parts;
}

function readAgySettingsObject(agyHome?: string): Record<string, unknown> | null {
  const dir = agyHome?.trim() || process.env.AGY_HOME?.trim() || join(homedir(), ".gemini", "antigravity-cli");
  try {
    const raw = readFileSync(join(dir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable settings.json is ignored; disk file is never modified.
  }
  return null;
}

export function buildAgySkipPermissionsSettings(
  workingDir: string,
  agyHome?: string,
): string {
  const parsed = readAgySettingsObject(agyHome);
  const seen = new Set<string>();
  const trustedWorkspaces: string[] = [];
  const pushUnique = (candidate: string | undefined) => {
    if (!candidate || seen.has(candidate)) return;
    seen.add(candidate);
    trustedWorkspaces.push(candidate);
  };

  const existing = parsed?.trustedWorkspaces;
  if (Array.isArray(existing)) {
    for (const item of existing) {
      if (typeof item === "string") pushUnique(item);
    }
  }

  pushUnique(workingDir);
  if (workingDir) {
    try {
      pushUnique(realpathSync(workingDir));
    } catch {
      // Non-existent or inaccessible workingDir realpath is ignored.
    }
  }

  const payload: Record<string, unknown> = {
    trustedWorkspaces,
    allowNonWorkspaceAccess: true,
    toolPermission: "always-proceed",
  };
  if (!hasCustomNonTakoStatusLine(parsed)) {
    payload.statusLine = buildAgyStatusLineConfig();
  }

  return JSON.stringify(payload);
}

/** 惰性解析（config.TAKO_DIR 在 import 时绑定，测试需要 TAKO_HOME 后改生效） */
function agyLaunchSettingsDir(): string {
  const takoDir = process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
  return join(takoDir, "agy", "launch-settings");
}

/**
 * 把 session-only settings JSON 落到临时文件并返回文件路径。
 */
export async function writeAgySessionSettingsFile(
  workingDir: string,
  agyHome?: string,
  dir: string = agyLaunchSettingsDir(),
): Promise<string> {
  const fs = await import("node:fs/promises");
  const targetPath = join(dir, `${process.pid}-${Date.now()}-${randomUUID()}.json`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(targetPath, buildAgySkipPermissionsSettings(workingDir, agyHome) + "\n", {
    encoding: "utf-8",
    flag: "wx",
    mode: 0o600,
  });
  return targetPath;
}

/**
 * 标准安装路径候选（不含 AGY_PATH 与 PATH）：
 * - macOS/Linux: ~/.local/bin/agy, ~/.gemini/bin/agy, /usr/local/bin/agy, /opt/homebrew/bin/agy
 * - Windows: %LOCALAPPDATA%\agy\bin\agy.exe, %LOCALAPPDATA%\Programs\Antigravity\bin\agy.exe, ~/.local/bin/agy.exe
 */
export function agyStandardCandidates(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const customInstallDir = env.AGY_INSTALL_DIR?.trim();
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || joinPlatformPath("win32", home, "AppData", "Local");
    const list = [
      joinPlatformPath("win32", localAppData, "agy", "bin", "agy.exe"),
      joinPlatformPath("win32", localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
      joinPlatformPath("win32", home, ".local", "bin", "agy.exe"),
    ];
    return customInstallDir
      ? [joinPlatformPath("win32", customInstallDir, "agy.exe"), ...list]
      : list;
  }

  const list = [
    joinPlatformPath(platform, home, ".local", "bin", "agy"),
    joinPlatformPath(platform, home, ".gemini", "bin", "agy"),
    "/usr/local/bin/agy",
    "/opt/homebrew/bin/agy",
  ];
  return customInstallDir
    ? [joinPlatformPath(platform, customInstallDir, "agy"), ...list]
    : list;
}

async function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const fs = await import("node:fs/promises");
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32" && process.platform !== "win32") {
      await fs.access(filePath, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export interface FindAgyBinaryOptions {
  env?: Record<string, string | undefined>;
  home?: string;
  platform?: NodeJS.Platform;
  /** 可选自定义文件可执行检测（便于跨平台单测） */
  checkFile?: (filePath: string, platform: NodeJS.Platform) => Promise<boolean>;
}

/**
 * 解析 agy 二进制路径，严格按以下优先级：
 * 1. env.AGY_PATH（存在且可执行）
 * 2. env.PATH 中的可执行文件
 * 3. 平台标准安装位置
 */
export async function findAgyBinary(opts?: FindAgyBinaryOptions): Promise<string | null> {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const home = opts?.home || env.HOME || env.USERPROFILE || homedir();
  const check = opts?.checkFile ?? isExecutableFile;

  // 1. AGY_PATH 优先
  const explicitPath = env.AGY_PATH?.trim();
  if (explicitPath && (await check(explicitPath, platform))) {
    return explicitPath;
  }

  // 2. PATH 搜索
  const pathVar = env.PATH ?? env.Path ?? "";
  if (pathVar) {
    const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
    for (const dir of splitAgyPathEnv(pathVar, platform)) {
      for (const name of names) {
        const candidate = joinPlatformPath(platform, dir, name);
        if (await check(candidate, platform)) {
          return candidate;
        }
      }
    }
  }

  // 3. 标准安装目录
  for (const candidate of agyStandardCandidates(home, platform, env)) {
    if (await check(candidate, platform)) {
      return candidate;
    }
  }

  return null;
}
