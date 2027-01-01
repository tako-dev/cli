import { existsSync } from "node:fs";
import type { SeatClientKind } from "../cli-args";
import { PLACEHOLDER_REFRESH_TOKEN } from "../constants";
import {
  detectDesktopBinaryFlavor,
  resolveDesktopAppBinaryCandidates,
  type DesktopBinaryFlavor,
} from "../platform";
import type { ManagedFileEntry, RestoreResult } from "../storage";
import {
  prepareDesktopAppStorage,
  resolveDesktopAppStoragePath,
  restoreAppStorageEntry,
} from "./app-storage";
import {
  IDE_VSCDB_AUTH_KEYS,
  isSeatIdeVscdbOAuthValue,
  openItemTableAdapter,
  openSqlite3CliItemTableAdapter,
  prepareDesktopIdeVscdb,
  resolveIdeVscdbCandidatePaths,
  restoreIdeVscdbEntry,
  type IdeVscdbAuthKey,
  type IdeVscdbBackupDbEntry,
  type IdeVscdbBackupPayload,
  type IdeVscdbRowSnapshot,
  type ItemTableAdapter,
  type RestoreIdeVscdbOptions,
} from "./ide-vscdb";
import {
  extractExecutableFromCmdLine,
  findRunningDesktopMainPids,
  parsePosixDesktopMainPids,
  terminateDesktopPidsGracefully,
} from "./process-guard";
import {
  applyDesktopLoginShellGuard,
  isSeatShellGuardScript,
  type LoginShellGuardResult,
} from "./shell-guard";

export {
  IDE_VSCDB_AUTH_KEYS,
  applyDesktopLoginShellGuard,
  detectDesktopBinaryFlavor,
  extractExecutableFromCmdLine,
  findRunningDesktopMainPids,
  isSeatIdeVscdbOAuthValue,
  isSeatShellGuardScript,
  openItemTableAdapter,
  openSqlite3CliItemTableAdapter,
  parsePosixDesktopMainPids,
  prepareDesktopAppStorage,
  prepareDesktopIdeVscdb,
  resolveDesktopAppStoragePath,
  resolveIdeVscdbCandidatePaths,
  restoreAppStorageEntry,
  restoreIdeVscdbEntry,
  terminateDesktopPidsGracefully,
  type DesktopBinaryFlavor,
  type IdeVscdbAuthKey,
  type IdeVscdbBackupDbEntry,
  type IdeVscdbBackupPayload,
  type IdeVscdbRowSnapshot,
  type ItemTableAdapter,
  type LoginShellGuardResult,
  type RestoreIdeVscdbOptions,
};

export interface DesktopLaunchArgsOptions {
  binPath?: string;
  proxyUrl?: string;
}

const DESKTOP_PROXY_BYPASS_LIST = "127.0.0.1;localhost;[::1];<-loopback>";

/**
 * Optional hook isolating Desktop IDE / Hub integration (`hub` / `ide` binaries,
 * `app_storage.json`, `state.vscdb`, and single-instance process lifecycle) from the CLI seat mainline.
 */
export interface DesktopSeatHook {
  isDesktopClient(kind: SeatClientKind): boolean;
  findBinary(
    homeDir: string,
    platform?: NodeJS.Platform,
    env?: Record<string, string | undefined>,
    kind?: SeatClientKind,
  ): string | null;
  buildLaunchArgs(
    kind: SeatClientKind,
    extraArgs: string[],
    opts?: DesktopLaunchArgsOptions,
  ): string[];
  prepareAppStorage(
    homeDir: string,
    stateDir: string,
    accountEmail: string,
    disableAutoUpdate?: boolean,
  ): void;
  restoreAppStorage(
    homeDir: string,
    stateDir: string,
    appEntry: ManagedFileEntry,
    platform: NodeJS.Platform | undefined,
    env: Record<string, string | undefined>,
    backupsToRemove: string[],
    res: RestoreResult,
  ): void;
  restoreIdeVscdb?(
    homeDir: string,
    stateDir: string,
    vscdbEntry: ManagedFileEntry,
    platform: NodeJS.Platform | undefined,
    env: Record<string, string | undefined>,
    backupsToRemove: string[],
    res: RestoreResult,
  ): void;
  findRunningMainPids?(
    flavor: DesktopBinaryFlavor,
    binPath?: string,
    platform?: NodeJS.Platform,
  ): number[];
  terminateNonSeatDesktopPids?(
    pids: number[],
    flavor: DesktopBinaryFlavor,
    platform?: NodeJS.Platform,
  ): Promise<void>;
}

export function isDesktopClientKind(kind: SeatClientKind): boolean {
  return kind === "hub" || kind === "ide";
}

export function findDesktopAntigravityBinary(
  homeDir: string,
  platform?: NodeJS.Platform,
  env: Record<string, string | undefined> = process.env,
  kind?: SeatClientKind,
): string | null {
  for (const candidate of resolveDesktopAppBinaryCandidates(homeDir, platform, env, kind)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export const desktopSeatHook: DesktopSeatHook = {
  isDesktopClient: isDesktopClientKind,
  findBinary: findDesktopAntigravityBinary,
  buildLaunchArgs(kind, extraArgs, opts) {
    const flavor: DesktopBinaryFlavor = opts?.binPath
      ? detectDesktopBinaryFlavor(opts.binPath)
      : kind === "ide"
        ? "antigravity-ide"
        : "antigravity-hub";
    const args: string[] = [];
    const hasRefreshToken = extraArgs.some(
      (a) => a === "--refresh-token" || a.startsWith("--refresh-token="),
    );
    const hasProxyServer = extraArgs.some(
      (a) => a === "--proxy-server" || a.startsWith("--proxy-server="),
    );
    const hasProxyBypass = extraArgs.some(
      (a) => a === "--proxy-bypass-list" || a.startsWith("--proxy-bypass-list="),
    );

    if (flavor === "antigravity-ide") {
      if (!hasRefreshToken) {
        args.push("--refresh-token", PLACEHOLDER_REFRESH_TOKEN);
      }
      if (opts?.proxyUrl && !hasProxyServer) {
        args.push(`--proxy-server=${opts.proxyUrl}`);
        if (!hasProxyBypass) {
          args.push(`--proxy-bypass-list=${DESKTOP_PROXY_BYPASS_LIST}`);
        }
      }
    } else {
      if (kind === "hub") {
        args.push("--subclient_type", "hub");
      }
      if (opts?.proxyUrl && !hasProxyServer) {
        args.push(`--proxy-server=${opts.proxyUrl}`);
        if (!hasProxyBypass) {
          args.push(`--proxy-bypass-list=${DESKTOP_PROXY_BYPASS_LIST}`);
        }
      }
    }

    args.push(...extraArgs);
    return args;
  },
  prepareAppStorage: (homeDir, stateDir, accountEmail, disableAutoUpdate = true) =>
    prepareDesktopAppStorage(homeDir, stateDir, accountEmail, disableAutoUpdate),
  restoreAppStorage: restoreAppStorageEntry,
  restoreIdeVscdb: restoreIdeVscdbEntry,
  findRunningMainPids: findRunningDesktopMainPids,
  terminateNonSeatDesktopPids: terminateDesktopPidsGracefully,
};
