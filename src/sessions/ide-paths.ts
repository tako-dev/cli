import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolves cross-platform `<App>/User` directories for VS Code-family IDEs.
 * Environment variable overrides are ONLY consulted when `home === homedir()`
 * so tests passing an isolated temporary `home` remain 100% hermetic.
 */
export function resolveIdeUserDirs(
  appNames: readonly string[],
  home = homedir(),
  envOverride?: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const isDefaultHome = home === homedir();
  if (isDefaultHome && envOverride) {
    const rawOverride = process.env[envOverride]?.trim();
    if (rawOverride) {
      return [rawOverride];
    }
  }

  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const appName of appNames) {
    const trimmed = appName.trim();
    if (!trimmed) continue;
    let resolved: string;
    if (platform === "darwin") {
      resolved = join(home, "Library", "Application Support", trimmed, "User");
    } else if (platform === "win32") {
      const appData = isDefaultHome ? process.env.APPDATA?.trim() : undefined;
      resolved = appData
        ? join(appData, trimmed, "User")
        : join(home, "AppData", "Roaming", trimmed, "User");
    } else {
      const xdgConfig = isDefaultHome ? process.env.XDG_CONFIG_HOME?.trim() : undefined;
      resolved = xdgConfig
        ? join(xdgConfig, trimmed, "User")
        : join(home, ".config", trimmed, "User");
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      dirs.push(resolved);
    }
  }
  return dirs;
}

export function resolveCursorUserDirs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return resolveIdeUserDirs(["Cursor"], home, "CURSOR_USER_DIR", platform);
}

export function resolveVscodeUserDirs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return resolveIdeUserDirs(["Code", "Code - Insiders"], home, "VSCODE_USER_DIR", platform);
}

export function resolveWindsurfUserDirs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return resolveIdeUserDirs(["Windsurf"], home, "WINDSURF_USER_DIR", platform);
}

export function resolveTraeUserDirs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  return resolveIdeUserDirs(["Trae", "Trae CN"], home, "TRAE_USER_DIR", platform);
}

export function resolveAllExtensionHostUserDirs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const combined = [
    ...resolveVscodeUserDirs(home, platform),
    ...resolveCursorUserDirs(home, platform),
    ...resolveWindsurfUserDirs(home, platform),
    ...resolveTraeUserDirs(home, platform),
  ];
  return [...new Set(combined)];
}

export function resolveKiroDataDirs(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const isDefaultHome = home === homedir();
  if (isDefaultHome) {
    const override = process.env.KIRO_DATA_DIR?.trim();
    if (override) return [override];
  }
  if (platform === "darwin") {
    return [join(home, "Library", "Application Support", "kiro-cli")];
  }
  if (platform === "win32") {
    const appData = isDefaultHome ? process.env.APPDATA?.trim() : undefined;
    return [
      appData
        ? join(appData, "kiro-cli")
        : join(home, "AppData", "Roaming", "kiro-cli"),
    ];
  }
  const xdgData = isDefaultHome ? process.env.XDG_DATA_HOME?.trim() : undefined;
  return [
    xdgData
      ? join(xdgData, "kiro-cli")
      : join(home, ".local", "share", "kiro-cli"),
  ];
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Safely converts a `file://` URI (or plain local absolute path) to a local filesystem path.
 * Supports macOS, Linux, and Windows drive-letter URIs (`file:///C:/...` and `file:///c%3A/...`).
 * Never throws.
 */
export function fileUriToLocalPath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (!/^file:\/\//i.test(trimmed)) {
    if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
      return trimmed;
    }
    return undefined;
  }

  // Handle Windows drive letter URIs cross-platform, including percent-encoded colons (%3A).
  const winMatch = trimmed.match(/^file:\/\/\/([A-Za-z])(?::|%3A)([\\/].*|$)/i);
  if (winMatch) {
    const drive = winMatch[1].toUpperCase();
    const rest = safeDecodeUriComponent(winMatch[2] || "/").replace(/\//g, "\\");
    return `${drive}:${rest.startsWith("\\") ? rest : `\\${rest}`}`;
  }

  try {
    return fileURLToPath(trimmed);
  } catch {
    const stripped = trimmed.replace(/^file:\/\//i, "");
    const decoded = safeDecodeUriComponent(stripped);
    if (decoded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(decoded)) {
      return decoded;
    }
    return undefined;
  }
}

function extractCwdFromWorkspaceJsonObject(parsed: unknown): string | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;

  const folderPath = fileUriToLocalPath(record.folder);
  if (folderPath) return folderPath;

  const workspaceVal = record.workspace;
  let workspaceUri: unknown;
  if (typeof workspaceVal === "string") {
    workspaceUri = workspaceVal;
  } else if (workspaceVal && typeof workspaceVal === "object" && !Array.isArray(workspaceVal)) {
    workspaceUri = (workspaceVal as Record<string, unknown>).configPath;
  }
  const workspacePath = fileUriToLocalPath(workspaceUri);
  if (!workspacePath) return undefined;
  if (/\.code-workspace$/i.test(workspacePath)) {
    if (/^[A-Za-z]:[\\/]/.test(workspacePath)) {
      return win32Path.dirname(workspacePath);
    }
    return dirname(workspacePath);
  }
  return workspacePath;
}

/**
 * Reads `<workspaceDir>/workspace.json` and resolves its `folder` or `workspace` URI to a local path.
 * Never throws.
 */
export async function readVscodeWorkspaceCwd(workspaceDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(join(workspaceDir, "workspace.json"), "utf8");
    return extractCwdFromWorkspaceJsonObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/**
 * Synchronous variant of `readVscodeWorkspaceCwd` for SQLite virtual-entry readers.
 * Never throws.
 */
export function readVscodeWorkspaceCwdSync(workspaceDir: string): string | undefined {
  try {
    const raw = readFileSync(join(workspaceDir, "workspace.json"), "utf8");
    return extractCwdFromWorkspaceJsonObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}
