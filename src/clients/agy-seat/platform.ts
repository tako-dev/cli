import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { release } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { splitAgyPathEnv } from "../agy-binary";
import type { SeatClientKind } from "./cli-args";
import { HARDWARE_UUID_CMD_TIMEOUT_MS, SW_VERS_CMD_TIMEOUT_MS } from "./timeouts";

export type DesktopBinaryFlavor = "antigravity-ide" | "antigravity-hub";

export function detectDesktopBinaryFlavor(binPath: string): DesktopBinaryFlavor {
  const lower = binPath.toLowerCase();
  return lower.includes("antigravity ide") || lower.includes("antigravity-ide")
    ? "antigravity-ide"
    : "antigravity-hub";
}

export function currentPlatform(): NodeJS.Platform {
  return process.platform;
}

export function isWindowsPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32";
}

export function isMacPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin";
}

export function isLinuxPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "linux";
}

export function pathModuleForPlatform(platform: NodeJS.Platform = process.platform) {
  return isWindowsPlatform(platform) ? win32Path : posixPath;
}

export function normalizeDriveLetterCase(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (isWindowsPlatform(platform) && /^[a-z]:/.test(filePath)) {
    return filePath[0]!.toUpperCase() + filePath.slice(1);
  }
  return filePath;
}

export function normalizeClientOs(platform: NodeJS.Platform = process.platform): string {
  if (isWindowsPlatform(platform)) return "windows";
  if (isMacPlatform(platform)) return "darwin";
  return platform;
}

export function normalizeHardwareArch(arch: string = process.arch): string {
  switch (arch.trim().toLowerCase()) {
    case "x64":
    case "x86_64":
    case "amd64":
      return "amd64";
    case "aarch64":
    case "arm64":
      return "arm64";
    default:
      return arch.trim().toLowerCase();
  }
}

export function supportsSigpipe(platform: NodeJS.Platform = process.platform): boolean {
  return !isWindowsPlatform(platform);
}

export function shouldPauseByDefaultOnError(platform: NodeJS.Platform = process.platform): boolean {
  return isWindowsPlatform(platform);
}

export function shimExecutableMode(platform: NodeJS.Platform = process.platform): number {
  return isWindowsPlatform(platform) ? 0o644 : 0o755;
}

export function isExecutableMode(mode: number, platform: NodeJS.Platform = process.platform): boolean {
  if (isWindowsPlatform(platform)) return true;
  return (mode & 0o111) !== 0;
}

export function isShimTargetSupported(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isWindowsPlatform(platform)) return true;
  const ext = win32Path.extname(targetPath).toLowerCase();
  return ext === ".cmd" || ext === ".bat";
}

export function openExternalUrlCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): { cmd: string; args: string[] } {
  if (isMacPlatform(platform)) return { cmd: "open", args: [url] };
  if (isWindowsPlatform(platform)) return { cmd: "cmd", args: ["/c", "start", "", url] };
  return { cmd: "xdg-open", args: [url] };
}

export function resolveDesktopAppStoragePath(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  if (isMacPlatform(platform)) {
    return join(homeDir, "Library", "Application Support", "Antigravity", "app_storage.json");
  }
  if (isWindowsPlatform(platform)) {
    const appData = env.APPDATA?.trim() || join(homeDir, "AppData", "Roaming");
    return join(appData, "Antigravity", "app_storage.json");
  }
  return join(homeDir, ".config", "Antigravity", "app_storage.json");
}

export function resolveDesktopAppBinaryCandidates(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  kind?: SeatClientKind,
): string[] {
  const pathImpl = pathModuleForPlatform(platform);
  let ideCandidates: string[];
  let hubCandidates: string[];

  if (isMacPlatform(platform)) {
    ideCandidates = [
      "/Applications/Antigravity IDE.app/Contents/MacOS/Electron",
      pathImpl.join(homeDir, "Applications", "Antigravity IDE.app", "Contents", "MacOS", "Electron"),
      "/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE",
      pathImpl.join(homeDir, "Applications", "Antigravity IDE.app", "Contents", "MacOS", "Antigravity IDE"),
    ];
    hubCandidates = [
      "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      pathImpl.join(homeDir, "Applications", "Antigravity.app", "Contents", "MacOS", "Antigravity"),
    ];
  } else if (isWindowsPlatform(platform)) {
    const localAppData = env.LOCALAPPDATA?.trim() || pathImpl.join(homeDir, "AppData", "Local");
    const programFiles = env.ProgramFiles?.trim() || "C:\\Program Files";
    ideCandidates = [
      pathImpl.join(localAppData, "Programs", "Antigravity IDE", "Antigravity IDE.exe"),
      pathImpl.join(localAppData, "Antigravity IDE", "Antigravity IDE.exe"),
      pathImpl.join(programFiles, "Antigravity IDE", "Antigravity IDE.exe"),
    ];
    hubCandidates = [
      pathImpl.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      pathImpl.join(localAppData, "Antigravity", "Antigravity.exe"),
      pathImpl.join(programFiles, "Antigravity", "Antigravity.exe"),
    ];
  } else {
    ideCandidates = [
      pathImpl.join(homeDir, ".local", "share", "antigravity-ide", "antigravity-ide"),
      "/usr/share/antigravity-ide/antigravity-ide",
      "/opt/Antigravity IDE/antigravity-ide",
    ];
    hubCandidates = [
      pathImpl.join(homeDir, ".local", "share", "antigravity", "antigravity"),
      "/usr/share/antigravity/antigravity",
    ];
  }

  return kind === "ide" ? [...ideCandidates, ...hubCandidates] : [...hubCandidates, ...ideCandidates];
}

export function resolveAgyShimCandidates(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const pathImpl = pathModuleForPlatform(platform);
  const candidates: string[] = [];
  if (isWindowsPlatform(platform)) {
    const localAppData = env.LOCALAPPDATA?.trim() || pathImpl.join(home, "AppData", "Local");
    candidates.push(
      pathImpl.join(home, ".local", "bin", "agy.cmd"),
      pathImpl.join(home, ".local", "bin", "agy.exe"),
      pathImpl.join(localAppData, "agy", "bin", "agy.exe"),
      pathImpl.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
    );
  } else {
    candidates.push(pathImpl.join(home, ".local", "bin", "agy"));
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  if (pathVar) {
    const names = isWindowsPlatform(platform) ? ["agy.cmd", "agy.exe", "agy.bat"] : ["agy"];
    for (const dir of splitAgyPathEnv(pathVar, platform)) {
      for (const name of names) candidates.push(pathImpl.join(dir, name));
    }
  }

  if (!isWindowsPlatform(platform)) {
    candidates.push(
      pathImpl.join(home, ".gemini", "bin", "agy"),
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
    );
  }
  return candidates;
}

export function resolveTakoCommandCandidates(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const pathImpl = pathModuleForPlatform(platform);
  const out: string[] = [];
  const pathVar = env.PATH ?? env.Path ?? "";
  const names = isWindowsPlatform(platform) ? ["tako.cmd", "tako.exe", "tako"] : ["tako"];
  if (pathVar) {
    for (const dir of splitAgyPathEnv(pathVar, platform)) {
      for (const name of names) out.push(pathImpl.join(dir, name));
    }
  }
  const standard = isWindowsPlatform(platform)
    ? [pathImpl.join(home, ".tako", "bin", "tako.cmd"), pathImpl.join(home, ".tako", "bin", "tako.exe")]
    : [pathImpl.join(home, ".tako", "bin", "tako")];
  out.push(...standard);
  return out;
}

export function readOsHardwareUuid(platform: NodeJS.Platform = process.platform): string {
  try {
    if (isMacPlatform(platform)) {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: HARDWARE_UUID_CMD_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      return m?.[1]?.trim() ?? "";
    }
    if (isLinuxPlatform(platform)) {
      for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (existsSync(p)) {
          const v = readFileSync(p, "utf8").trim();
          if (v) return v;
        }
      }
      return "";
    }
    if (isWindowsPlatform(platform)) {
      const out = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", timeout: HARDWARE_UUID_CMD_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] },
      );
      const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
      return m?.[1]?.trim() ?? "";
    }
  } catch {
    // Fallback to normalized host+platform+arch
  }
  return "";
}

export function detectOsVersionLabel(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const normArch = normalizeHardwareArch(arch);
  if (isMacPlatform(platform)) {
    try {
      const ver = execFileSync("sw_vers", ["-productVersion"], {
        encoding: "utf8",
        timeout: SW_VERS_CMD_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (ver) return `macOS ${ver} (${normArch})`;
    } catch {
      // ignore
    }
    return `macOS (${normArch})`;
  }
  if (isWindowsPlatform(platform)) return `Windows ${release()} (${normArch})`;
  if (isLinuxPlatform(platform)) return `Linux (${normArch})`;
  return `${platform} (${normArch})`;
}

export function runSyncChildWithTty(
  resolved: { cmd: string; args: string[]; windowsVerbatimArguments?: boolean },
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): { exitCode: number; signaled: boolean; spawnError?: string } {
  const bunRuntime = (globalThis as { Bun?: { spawnSync?: typeof Bun.spawnSync } }).Bun;
  if (isWindowsPlatform(platform) || typeof bunRuntime?.spawnSync !== "function") {
    const res = spawnSync(resolved.cmd, resolved.args, {
      env,
      stdio: "inherit",
      shell: false,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    if (res.error) {
      return { exitCode: 1, signaled: false, spawnError: res.error.message };
    }
    const signaled = res.signal === "SIGINT" || res.signal === "SIGTERM";
    return { exitCode: res.status ?? (res.signal ? 1 : 0), signaled };
  }
  try {
    const res = bunRuntime.spawnSync([resolved.cmd, ...resolved.args], {
      env,
      stdio: ["inherit", "inherit", "inherit"],
    });
    const signaled = res.signalCode === "SIGINT" || res.signalCode === "SIGTERM";
    return { exitCode: res.exitCode ?? (res.signalCode ? 1 : 0), signaled };
  } catch (err) {
    return {
      exitCode: 1,
      signaled: false,
      spawnError: err instanceof Error ? err.message : String(err),
    };
  }
}
