import { existsSync } from "node:fs";
import type { SeatClientKind } from "../cli-args";
import { resolveDesktopAppBinaryCandidates } from "../platform";
import type { ManagedFileEntry, RestoreResult } from "../storage";
import {
  prepareDesktopAppStorage,
  resolveDesktopAppStoragePath,
  restoreAppStorageEntry,
} from "./app-storage";

export { prepareDesktopAppStorage, resolveDesktopAppStoragePath, restoreAppStorageEntry };

/**
 * Optional hook isolating experimental Desktop IDE / Hub integration (`hub` / `ide`
 * binaries & `app_storage.json` lifecycle) from the CLI seat mainline.
 */
export interface DesktopSeatHook {
  isDesktopClient(kind: SeatClientKind): boolean;
  findBinary(
    homeDir: string,
    platform?: NodeJS.Platform,
    env?: Record<string, string | undefined>,
  ): string | null;
  buildLaunchArgs(kind: SeatClientKind, extraArgs: string[]): string[];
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
}

export function isDesktopClientKind(kind: SeatClientKind): boolean {
  return kind === "hub" || kind === "ide";
}

export function findDesktopAntigravityBinary(
  homeDir: string,
  platform?: NodeJS.Platform,
  env: Record<string, string | undefined> = process.env,
): string | null {
  for (const candidate of resolveDesktopAppBinaryCandidates(homeDir, platform, env)) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export const desktopSeatHook: DesktopSeatHook = {
  isDesktopClient: isDesktopClientKind,
  findBinary: findDesktopAntigravityBinary,
  buildLaunchArgs(kind, extraArgs) {
    const args: string[] = [];
    if (kind === "hub") {
      args.push("--subclient_type", "hub");
    }
    args.push(...extraArgs);
    return args;
  },
  prepareAppStorage: (homeDir, stateDir, accountEmail, disableAutoUpdate = true) =>
    prepareDesktopAppStorage(homeDir, stateDir, accountEmail, disableAutoUpdate),
  restoreAppStorage: restoreAppStorageEntry,
};
