import {
  atomicWriteFile,
  cleanupSessionBackupFile,
  loadOrInitManifest,
  readOptionalText,
  readVerifiedBackup,
  resolveSafeBackupPath,
  safeUnlink,
  sha256Hex,
  writeIsolatedBackup,
  writeManifest,
  type ManagedFileEntry,
  type RestoreResult,
} from "../storage";
import { resolveDesktopAppStoragePath } from "../platform";
import { prepareDesktopIdeVscdb } from "./ide-vscdb";

export { resolveDesktopAppStoragePath };

function isAppStorageStillInSeatState(
  prev: ManagedFileEntry | undefined,
  existingRaw: string,
  parsedValidObject: boolean,
  root: Record<string, unknown>,
): boolean {
  if (!prev) return false;
  if (prev.cloudHash && prev.cloudHash === sha256Hex(existingRaw)) {
    return true;
  }
  if (!parsedValidObject || !prev.seatValues) return false;
  const prevSeatEmail = prev.seatValues["agy.onboarding.lastLoginUsername"];
  if (prevSeatEmail) {
    return root["agy.onboarding.lastLoginUsername"] === prevSeatEmail;
  }
  const entries = Object.entries(prev.seatValues);
  return entries.length > 0 && entries.every(([k, v]) => root[k] === v);
}

export function prepareDesktopAppStorage(
  homeDir: string,
  stateDir: string,
  accountEmail: string,
  disableAutoUpdate = true,
  platform?: NodeJS.Platform,
  env: Record<string, string | undefined> = process.env,
): void {
  const storagePath = resolveDesktopAppStoragePath(homeDir, platform, env);
  const manifest = loadOrInitManifest(stateDir);
  const prev = manifest.files.app_storage;
  let supersededBackup: string | null = null;

  let root: Record<string, unknown> = {};
  let parsedValidObject = false;
  const existingRaw = readOptionalText(storagePath);
  if (existingRaw !== null) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
        parsedValidObject = true;
      }
    } catch {
      root = {};
    }
  }

  const cleanEmail = accountEmail.trim();
  const updates: Record<string, string> = {
    "ide-install-wizard-shown": "true",
    "agy.onboarding.lastLoginIsGcpTos": "false",
    "agy.onboarding.welcomeModalSeen": "true",
    "jetski.onboarding.cloudResourceDisclosureSeen": "true",
    didAskForNotificationPermission: "true",
  };
  if (cleanEmail) {
    updates["agy.onboarding.lastLoginUsername"] = cleanEmail;
  }
  if (disableAutoUpdate) {
    updates.autoCheckForUpdates = "false";
  }

  let nextEntry: ManagedFileEntry;
  if (existingRaw !== null) {
    if (prev && isAppStorageStillInSeatState(prev, existingRaw, parsedValidObject, root)) {
      nextEntry = { ...prev, seatValues: { ...(prev.seatValues ?? {}), ...updates } };
    } else {
      const snap = writeIsolatedBackup(stateDir, "app_storage.json.bak", existingRaw);
      supersededBackup = resolveSafeBackupPath(stateDir, prev?.backupRelPath);
      nextEntry = {
        existedBefore: true,
        backedUp: true,
        backupRelPath: snap.relPath,
        backupHash: snap.hash,
        seatValues: updates,
      };
    }
  } else if (prev && readVerifiedBackup(stateDir, prev)) {
    nextEntry = { ...prev, seatValues: { ...(prev.seatValues ?? {}), ...updates } };
  } else {
    nextEntry = { existedBefore: false, backedUp: false, seatValues: updates };
  }

  for (const [k, v] of Object.entries(updates)) {
    root[k] = v;
  }

  const nextContent = JSON.stringify(root, null, 2) + "\n";
  atomicWriteFile(storagePath, nextContent, 0o600);
  nextEntry.cloudHash = sha256Hex(nextContent);
  manifest.files.app_storage = nextEntry;
  writeManifest(stateDir, manifest);
  if (supersededBackup) {
    cleanupSessionBackupFile(stateDir, supersededBackup);
  }
  prepareDesktopIdeVscdb(homeDir, stateDir, platform, env);
}

export function restoreAppStorageEntry(
  homeDir: string,
  stateDir: string,
  appEntry: ManagedFileEntry,
  platform: NodeJS.Platform | undefined,
  env: Record<string, string | undefined>,
  backupsToRemove: string[],
  res: RestoreResult,
): void {
  const storagePath = resolveDesktopAppStoragePath(homeDir, platform, env);
  const liveRaw = readOptionalText(storagePath);
  const verifiedBak = readVerifiedBackup(stateDir, appEntry);

  if (verifiedBak) {
    if (liveRaw === null || (appEntry.cloudHash && sha256Hex(liveRaw) === appEntry.cloudHash)) {
      atomicWriteFile(storagePath, verifiedBak.raw, 0o600);
      res.restoredAppStorage = true;
    } else {
      try {
        const liveObj = JSON.parse(liveRaw) as Record<string, unknown>;
        const bakObj = JSON.parse(verifiedBak.raw) as Record<string, unknown>;
        if (liveObj && typeof liveObj === "object" && !Array.isArray(liveObj) && bakObj && typeof bakObj === "object") {
          for (const [k, seatVal] of Object.entries(appEntry.seatValues ?? {})) {
            if (k === "agy.onboarding.lastLoginUsername" && liveObj[k] !== undefined && liveObj[k] !== seatVal) {
              continue;
            }
            if (Object.prototype.hasOwnProperty.call(bakObj, k)) {
              liveObj[k] = bakObj[k];
            } else {
              delete liveObj[k];
            }
          }
          atomicWriteFile(storagePath, JSON.stringify(liveObj, null, 2) + "\n", 0o600);
          res.restoredAppStorage = true;
        }
      } catch {
        atomicWriteFile(storagePath, verifiedBak.raw, 0o600);
        res.restoredAppStorage = true;
      }
    }
    backupsToRemove.push(verifiedBak.path);
  } else if (!appEntry.existedBefore && liveRaw !== null) {
    if (appEntry.cloudHash && sha256Hex(liveRaw) === appEntry.cloudHash) {
      if (safeUnlink(storagePath)) res.clearedAppStorage = true;
    } else {
      try {
        const liveObj = JSON.parse(liveRaw) as Record<string, unknown>;
        if (liveObj && typeof liveObj === "object" && !Array.isArray(liveObj)) {
          let modified = false;
          for (const [k, seatVal] of Object.entries(appEntry.seatValues ?? {})) {
            if (liveObj[k] === seatVal) {
              delete liveObj[k];
              modified = true;
            }
          }
          if (Object.keys(liveObj).length === 0) {
            if (safeUnlink(storagePath)) res.clearedAppStorage = true;
          } else if (modified) {
            atomicWriteFile(storagePath, JSON.stringify(liveObj, null, 2) + "\n", 0o600);
            res.clearedAppStorage = true;
          }
        }
      } catch {
        // leave non-JSON file untouched
      }
    }
  }
}
