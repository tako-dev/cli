import { existsSync, mkdirSync } from "node:fs";
import {
  atomicWriteFile,
  backupAndClearUnifiedSession,
  restoreOrCleanUnifiedSession,
  cleanupSessionBackupFile,
  isPlaceholderOwnedByStateDir,
  isPlaceholderTokenContent,
  loadOrInitManifest,
  readLivePlaceholderTokens,
  readManifest,
  readOptionalText,
  readVerifiedBackup,
  resolveDesktopAppStoragePath,
  resolveSafeBackupPath,
  safeUnlink,
  sha256Hex,
  tokenPaths,
  UntracedSeatPlaceholderError,
  writeIsolatedBackup,
  writeManifest,
  type ManagedFileEntry,
  type PersonalAuthInspection,
  type PlaceholderWriteResult,
  type RestoreOptions,
  type RestoreResult,
} from "./storage";

export {
  PLACEHOLDER_ACCESS_PREFIX,
  PLACEHOLDER_REFRESH_TOKEN,
  UntracedSeatPlaceholderError,
  atomicWriteFile,
  extractPlaceholderAccessToken,
  isPlaceholderOwnedByStateDir,
  isPlaceholderTokenContent,
  readLivePlaceholderTokens,
  resolveDesktopAppStoragePath,
  sha256Hex,
  tokenPaths,
  type GeminiSessionManifest,
  type ManagedFileEntry,
  type ManagedFileKey,
  type PersonalAuthInspection,
  type PlaceholderWriteResult,
  type RestoreOptions,
  type RestoreResult,
} from "./storage";

export function inspectPersonalGoogleAuth(homeDir: string, stateDir: string): PersonalAuthInspection {
  const p = tokenPaths(homeDir, stateDir);
  const cliRaw = readOptionalText(p.cliTokenPath);
  const cliUnifiedRaw = readOptionalText(p.cliUnifiedTokenPath);
  const hubRaw = readOptionalText(p.hubTokenPath);

  const cliIsPlaceholder = cliRaw !== null && isPlaceholderTokenContent(cliRaw);
  const cliUnifiedIsPlaceholder = cliUnifiedRaw !== null && isPlaceholderTokenContent(cliUnifiedRaw);
  const hubIsPlaceholder = hubRaw !== null && isPlaceholderTokenContent(hubRaw);
  const manifest = readManifest(stateDir);

  const hasBackupCli =
    readVerifiedBackup(stateDir, manifest?.files.cli_token) !== null ||
    readVerifiedBackup(stateDir, manifest?.files.cli_unified_token) !== null ||
    existsSync(p.legacyBackupCliPath) ||
    existsSync(p.legacyBackupCliUnifiedPath);
  const hasBackupHub =
    readVerifiedBackup(stateDir, manifest?.files.hub_token) !== null || existsSync(p.legacyBackupHubPath);
  const hasBackupIid =
    readVerifiedBackup(stateDir, manifest?.files.cli_iid) !== null ||
    readVerifiedBackup(stateDir, manifest?.files.hub_iid) !== null ||
    existsSync(p.legacyBackupInstallIdPath);
  const hasBackupAppStorage = readVerifiedBackup(stateDir, manifest?.files.app_storage) !== null;

  const hasLivePersonalCliLegacy = cliRaw !== null && cliRaw.trim().length > 0 && !cliIsPlaceholder;
  const hasLivePersonalCliUnified =
    cliUnifiedRaw !== null && cliUnifiedRaw.trim().length > 0 && !cliUnifiedIsPlaceholder;

  return {
    hasLivePersonalCliToken: hasLivePersonalCliLegacy || hasLivePersonalCliUnified,
    hasLivePersonalCliUnifiedToken: hasLivePersonalCliUnified,
    hasLivePersonalHubToken: hubRaw !== null && hubRaw.trim().length > 0 && !hubIsPlaceholder,
    hasLivePlaceholder: cliIsPlaceholder || cliUnifiedIsPlaceholder || hubIsPlaceholder,
    hasBackupCliToken: hasBackupCli,
    hasBackupHubToken: hasBackupHub,
    hasBackupInstallationId: hasBackupIid,
    hasBackupAppStorage,
    cliTokenPath: p.cliTokenPath,
    cliUnifiedTokenPath: p.cliUnifiedTokenPath,
    hubTokenPath: p.hubTokenPath,
    backupDir: p.backupDir,
  };
}

export function writePlaceholderTokens(
  homeDir: string,
  stateDir: string,
  leaseToken: string,
  accountEmail: string,
): PlaceholderWriteResult {
  const p = tokenPaths(homeDir, stateDir);
  const manifest = loadOrInitManifest(stateDir);
  const supersededBackups: string[] = [];

  const payload =
    JSON.stringify(
      {
        token: {
          access_token: leaseToken,
          token_type: "Bearer",
          refresh_token: "tako-seat-placeholder-rt",
          expiry: "2099-01-01T00:00:00Z",
          expires_in: 3599,
        },
        auth_method: "consumer",
        id_token_email: accountEmail,
      },
      null,
      2,
    ) + "\n";
  const cloudHash = sha256Hex(payload);
  const unifiedPayload =
    JSON.stringify(
      {
        ...JSON.parse(payload),
        unified: true,
      },
      null,
      2,
    ) + "\n";
  const unifiedCloudHash = sha256Hex(unifiedPayload);

  let backedUpThisRun = false;
  const targets: Array<{
    key: "cli_token" | "cli_unified_token" | "hub_token";
    livePath: string;
    bakName: string;
    targetCloudHash: string;
  }> = [
    { key: "cli_token", livePath: p.cliTokenPath, bakName: "antigravity-oauth-token.bak", targetCloudHash: cloudHash },
    {
      key: "cli_unified_token",
      livePath: p.cliUnifiedTokenPath,
      bakName: "antigravity-oauth-token-unified.bak",
      targetCloudHash: unifiedCloudHash,
    },
    {
      key: "hub_token",
      livePath: p.hubTokenPath,
      bakName: "jetski-standalone-oauth-token.bak",
      targetCloudHash: cloudHash,
    },
  ];

  for (const target of targets) {
    const liveRaw = readOptionalText(target.livePath);
    const prev = manifest.files[target.key];
    if (liveRaw && liveRaw.trim() && !isPlaceholderTokenContent(liveRaw)) {
      const snap = writeIsolatedBackup(stateDir, target.bakName, liveRaw);
      const oldAbs = resolveSafeBackupPath(stateDir, prev?.backupRelPath);
      if (oldAbs) supersededBackups.push(oldAbs);
      manifest.files[target.key] = {
        existedBefore: true,
        backedUp: true,
        backupRelPath: snap.relPath,
        backupHash: snap.hash,
        cloudHash: target.targetCloudHash,
      };
      backedUpThisRun = true;
    } else if (prev && readVerifiedBackup(stateDir, prev)) {
      manifest.files[target.key] = { ...prev, cloudHash: target.targetCloudHash };
    } else {
      manifest.files[target.key] = { existedBefore: false, backedUp: false, cloudHash: target.targetCloudHash };
    }
  }

  if (
    backupAndClearUnifiedSession(
      p.cliUnifiedSessionPath,
      p.cliUnifiedTokenPath,
      stateDir,
      manifest,
      supersededBackups,
    )
  ) {
    backedUpThisRun = true;
  }

  // Write placeholder token files atomically (0600) for legacy CLI, agy 1.6.3+ unified CLI, and Hub/IDE
  atomicWriteFile(p.cliTokenPath, payload, 0o600);
  atomicWriteFile(p.cliUnifiedTokenPath, unifiedPayload, 0o600);
  atomicWriteFile(p.hubTokenPath, payload, 0o600);

  // Ensure settings.json has useAiCredits:false when absent, tracking fresh creation for clean restore
  const defaultSettingsContent = '{\n  "useAiCredits": false\n}\n';
  const defaultSettingsHash = sha256Hex(defaultSettingsContent);
  const settingsTargets: Array<{ key: "cli_settings" | "hub_settings"; path: string }> = [
    { key: "cli_settings", path: p.cliSettingsPath },
    { key: "hub_settings", path: p.hubSettingsPath },
  ];
  for (const st of settingsTargets) {
    if (!existsSync(st.path)) {
      atomicWriteFile(st.path, defaultSettingsContent, 0o600);
      manifest.files[st.key] = {
        existedBefore: false,
        backedUp: false,
        cloudHash: defaultSettingsHash,
      };
    } else if (!manifest.files[st.key]) {
      manifest.files[st.key] = { existedBefore: true, backedUp: false };
    }
  }

  // Record cryptographic placeholder binding & manifest
  const tokenHash = sha256Hex(leaseToken);
  manifest.tokenHash = tokenHash;
  mkdirSync(p.backupDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(p.bindPath, `${tokenHash}\n`, 0o600);
  writeManifest(stateDir, manifest);
  for (const oldAbs of supersededBackups) {
    cleanupSessionBackupFile(stateDir, oldAbs);
  }

  const hasAnyBackup =
    backedUpThisRun ||
    readVerifiedBackup(stateDir, manifest.files.cli_token) !== null ||
    readVerifiedBackup(stateDir, manifest.files.cli_unified_token) !== null ||
    readVerifiedBackup(stateDir, manifest.files.hub_token) !== null;

  return {
    cliTokenPath: p.cliTokenPath,
    cliUnifiedTokenPath: p.cliUnifiedTokenPath,
    hubTokenPath: p.hubTokenPath,
    personalBackedUp: hasAnyBackup,
  };
}

export function applyCloudInstallationId(
  homeDir: string,
  stateDir: string,
  installationId: string | undefined,
): void {
  const cleanId = installationId?.trim();
  if (!cleanId) return;
  const p = tokenPaths(homeDir, stateDir);
  const manifest = loadOrInitManifest(stateDir);
  const cloudHash = sha256Hex(cleanId);
  const supersededBackups: string[] = [];

  const targets: Array<{ key: "cli_iid" | "hub_iid"; livePath: string; bakName: string }> = [
    { key: "cli_iid", livePath: p.cliInstallIdPath, bakName: "cli_installation_id.bak" },
    { key: "hub_iid", livePath: p.hubInstallIdPath, bakName: "hub_installation_id.bak" },
  ];

  for (const target of targets) {
    const existingRaw = readOptionalText(target.livePath);
    const prev = manifest.files[target.key];
    if (existingRaw !== null) {
      const existingHash = sha256Hex(existingRaw);
      const isOurPriorCloudValue = Boolean(prev?.cloudHash && prev.cloudHash === existingHash);
      if (!isOurPriorCloudValue) {
        const snap = writeIsolatedBackup(stateDir, target.bakName, existingRaw);
        const oldAbs = resolveSafeBackupPath(stateDir, prev?.backupRelPath);
        if (oldAbs) supersededBackups.push(oldAbs);
        manifest.files[target.key] = {
          existedBefore: true,
          backedUp: true,
          backupRelPath: snap.relPath,
          backupHash: snap.hash,
          cloudHash,
        };
      } else if (prev) {
        manifest.files[target.key] = { ...prev, cloudHash };
      }
    } else if (prev && readVerifiedBackup(stateDir, prev)) {
      manifest.files[target.key] = { ...prev, cloudHash };
    } else {
      manifest.files[target.key] = { existedBefore: false, backedUp: false, cloudHash };
    }

    atomicWriteFile(target.livePath, cleanId, 0o600);
  }

  writeManifest(stateDir, manifest);
  for (const oldAbs of supersededBackups) {
    cleanupSessionBackupFile(stateDir, oldAbs);
  }
}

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
  platform: NodeJS.Platform = process.platform,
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
}

function restoreAppStorageEntry(
  homeDir: string,
  stateDir: string,
  appEntry: ManagedFileEntry,
  platform: NodeJS.Platform,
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

export function restorePersonalOrClearPlaceholder(
  homeDir: string,
  stateDir: string,
  opts?: RestoreOptions,
): RestoreResult {
  const p = tokenPaths(homeDir, stateDir);
  const claimUntraced = Boolean(opts?.claimUntraced);
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;

  const res: RestoreResult = {
    restoredCli: false,
    restoredHub: false,
    restoredInstallationId: false,
    restoredAppStorage: false,
    clearedPlaceholders: 0,
    clearedCloudInstallationIds: 0,
    clearedCloudSettings: 0,
    clearedAppStorage: false,
    unifiedSessionRestored: false,
    unifiedSessionBackupRetained: false,
  };

  const livePlaceholders = readLivePlaceholderTokens(homeDir);
  const owned = isPlaceholderOwnedByStateDir(homeDir, stateDir);
  if (livePlaceholders.hasMismatch || (livePlaceholders.hashes.length > 0 && !owned)) {
    if (!claimUntraced) {
      throw new UntracedSeatPlaceholderError();
    }
    for (const livePath of [p.cliUnifiedTokenPath, p.cliTokenPath, p.hubTokenPath]) {
      const liveRaw = readOptionalText(livePath);
      if (liveRaw !== null && isPlaceholderTokenContent(liveRaw)) {
        if (safeUnlink(livePath)) res.clearedPlaceholders++;
      }
    }
    const untracedSession = readOptionalText(p.cliUnifiedSessionPath);
    if (untracedSession !== null && untracedSession === "") {
      safeUnlink(p.cliUnifiedSessionPath);
    }
    return res;
  }

  const manifest = readManifest(stateDir);
  if (!manifest) return res;

  const backupsToRemove: string[] = [];
  let keepUnifiedSessionForNewLogin = false;

  // 1. Restore or clear CLI (legacy + agy 1.6.3+ unified) & Hub OAuth tokens
  const tokenTargets: Array<{
    key: "cli_token" | "cli_unified_token" | "hub_token";
    livePath: string;
    flag: "restoredCli" | "restoredHub";
  }> = [
    { key: "cli_token", livePath: p.cliTokenPath, flag: "restoredCli" },
    { key: "cli_unified_token", livePath: p.cliUnifiedTokenPath, flag: "restoredCli" },
    { key: "hub_token", livePath: p.hubTokenPath, flag: "restoredHub" },
  ];
  for (const target of tokenTargets) {
    const entry = manifest.files[target.key];
    const liveRaw = readOptionalText(target.livePath);
    const liveIsPersonal = liveRaw !== null && liveRaw.trim().length > 0 && !isPlaceholderTokenContent(liveRaw);
    const liveIsPlaceholder = liveRaw !== null && isPlaceholderTokenContent(liveRaw);
    const verifiedBak = readVerifiedBackup(stateDir, entry);

    if (target.key === "cli_unified_token" && liveIsPersonal) {
      // Identical bytes are our own restored token (including a retry), not a new login.
      const sameAsBackup = verifiedBak !== null && verifiedBak.raw === liveRaw;
      if (!sameAsBackup) keepUnifiedSessionForNewLogin = true;
    }
    if (liveIsPersonal) {
      if (verifiedBak) backupsToRemove.push(verifiedBak.path);
      continue;
    }
    if (verifiedBak) {
      atomicWriteFile(target.livePath, verifiedBak.raw, 0o600);
      backupsToRemove.push(verifiedBak.path);
      res[target.flag] = true;
    } else if (liveIsPlaceholder) {
      if (safeUnlink(target.livePath)) res.clearedPlaceholders++;
    }
  }

  // 1b. Restore or clean agy 1.6.3+ unified session sidecar.
  // Write the personal session back even when agy replaced the empty sidecar.
  // The only skip is a new personal unified login, and that path must keep the backup.
  const sessionOutcome = restoreOrCleanUnifiedSession(
    p.cliUnifiedSessionPath,
    stateDir,
    manifest.files.cli_unified_session,
    backupsToRemove,
    keepUnifiedSessionForNewLogin,
  );
  res.unifiedSessionRestored = sessionOutcome.restored;
  res.unifiedSessionBackupRetained = sessionOutcome.retainedBackup;

  // 2. Restore personal installation_id or remove fresh-machine cloud installation_id residue
  const iidTargets: Array<{ key: "cli_iid" | "hub_iid"; livePath: string }> = [
    { key: "cli_iid", livePath: p.cliInstallIdPath },
    { key: "hub_iid", livePath: p.hubInstallIdPath },
  ];
  for (const target of iidTargets) {
    const entry = manifest.files[target.key];
    if (!entry) continue;
    const liveRaw = readOptionalText(target.livePath);
    const verifiedBak = readVerifiedBackup(stateDir, entry);
    if (verifiedBak) {
      if (liveRaw === null || !entry.cloudHash || sha256Hex(liveRaw) === entry.cloudHash) {
        atomicWriteFile(target.livePath, verifiedBak.raw, 0o600);
        res.restoredInstallationId = true;
      }
      backupsToRemove.push(verifiedBak.path);
    } else if (!entry.existedBefore && entry.cloudHash && liveRaw !== null && sha256Hex(liveRaw) === entry.cloudHash) {
      if (safeUnlink(target.livePath)) res.clearedCloudInstallationIds++;
    }
  }

  // 3. Remove fresh-machine seat-created settings.json if unchanged
  for (const st of [
    { key: "cli_settings" as const, livePath: p.cliSettingsPath },
    { key: "hub_settings" as const, livePath: p.hubSettingsPath },
  ]) {
    const entry = manifest.files[st.key];
    if (!entry || entry.existedBefore || !entry.cloudHash) continue;
    const liveRaw = readOptionalText(st.livePath);
    if (liveRaw !== null && sha256Hex(liveRaw) === entry.cloudHash) {
      if (safeUnlink(st.livePath)) res.clearedCloudSettings++;
    }
  }

  // 4. Losslessly restore or clean desktop app_storage.json
  if (manifest.files.app_storage) {
    restoreAppStorageEntry(homeDir, stateDir, manifest.files.app_storage, platform, env, backupsToRemove, res);
  }

  for (const bakPath of backupsToRemove) {
    cleanupSessionBackupFile(stateDir, bakPath);
  }
  safeUnlink(p.bindPath);
  if (sessionOutcome.retainedBackup && manifest.files.cli_unified_session) {
    writeManifest(stateDir, {
      version: 1,
      provider: "gemini",
      files: { cli_unified_session: manifest.files.cli_unified_session },
    });
  } else {
    safeUnlink(p.manifestPath);
  }

  return res;
}
