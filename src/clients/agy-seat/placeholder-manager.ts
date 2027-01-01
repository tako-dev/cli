import { existsSync, mkdirSync } from "node:fs";
import { DEFAULT_PLACEHOLDER_EMAIL } from "./constants";
import { desktopSeatHook, type DesktopSeatHook } from "./desktop";
import {
  buildPlaceholderTokenPayload,
  inspectPlaceholderFile,
  PLACEHOLDER_TARGETS,
  type PlaceholderFileHealth,
  type PlaceholderTargetSpec,
} from "./placeholder-spec";
import {
  atomicWriteFile,
  backupAndClearUnifiedSession,
  cleanupSessionBackupFile,
  hasLivePersonalToken,
  isNullSignedOutTokenStub,
  isPlaceholderOwnedByStateDir,
  isPlaceholderTokenContent,
  loadOrInitManifest,
  readLivePlaceholderTokens,
  readManifest,
  readOptionalText,
  readVerifiedBackup,
  resolveSafeBackupPath,
  restoreOrCleanUnifiedSession,
  safeUnlink,
  sha256Hex,
  tokenPaths,
  UntracedSeatPlaceholderError,
  writeIsolatedBackup,
  writeManifest,
  type ManagedFileEntry,
  type ManagedFileKey,
  type PersonalAuthInspection,
  type PlaceholderWriteResult,
  type RestoreOptions,
  type RestoreResult,
} from "./storage";

export {
  buildPlaceholderTokenPayload,
  inspectPlaceholderFile,
  PLACEHOLDER_TARGETS,
  type PlaceholderFileHealth,
};

export interface PlaceholderManagerOptions {
  homeDir: string;
  stateDir: string;
  /** Optional desktop adapter hook for app_storage.json restoration. */
  desktopHook?: DesktopSeatHook | null;
}

export interface HeadlessEnsureOptions {
  leaseToken?: string;
  email?: string;
  onProtected?: (filePath: string) => void;
}

export class PlaceholderManager {
  private readonly homeDir: string;
  private readonly stateDir: string;
  private readonly desktopHook: DesktopSeatHook | null;

  constructor(opts: PlaceholderManagerOptions) {
    this.homeDir = opts.homeDir;
    this.stateDir = opts.stateDir;
    this.desktopHook = opts.desktopHook === undefined ? desktopSeatHook : opts.desktopHook;
  }

  inspectPersonalAuth(): PersonalAuthInspection {
    const p = tokenPaths(this.homeDir, this.stateDir);
    const cliRaw = readOptionalText(p.cliTokenPath);
    const cliUnifiedRaw = readOptionalText(p.cliUnifiedTokenPath);
    const hubRaw = readOptionalText(p.hubTokenPath);

    const cliIsPlaceholder = cliRaw !== null && isPlaceholderTokenContent(cliRaw);
    const cliUnifiedIsPlaceholder = cliUnifiedRaw !== null && isPlaceholderTokenContent(cliUnifiedRaw);
    const hubIsPlaceholder = hubRaw !== null && isPlaceholderTokenContent(hubRaw);
    const manifest = readManifest(this.stateDir);

    const hasBackupCli =
      readVerifiedBackup(this.stateDir, manifest?.files.cli_token) !== null ||
      readVerifiedBackup(this.stateDir, manifest?.files.cli_unified_token) !== null;
    const hasBackupHub = readVerifiedBackup(this.stateDir, manifest?.files.hub_token) !== null;
    const hasBackupIid =
      readVerifiedBackup(this.stateDir, manifest?.files.cli_iid) !== null ||
      readVerifiedBackup(this.stateDir, manifest?.files.hub_iid) !== null ||
      readVerifiedBackup(this.stateDir, manifest?.files.ide_iid) !== null;
    const hasBackupAppStorage =
      readVerifiedBackup(this.stateDir, manifest?.files.app_storage) !== null ||
      readVerifiedBackup(this.stateDir, manifest?.files.ide_vscdb) !== null;

    const hasLivePersonalCliLegacy = hasLivePersonalToken(cliRaw);
    const hasLivePersonalCliUnified = hasLivePersonalToken(cliUnifiedRaw);

    return {
      hasLivePersonalCliToken: hasLivePersonalCliLegacy || hasLivePersonalCliUnified,
      hasLivePersonalCliUnifiedToken: hasLivePersonalCliUnified,
      hasLivePersonalHubToken: hasLivePersonalToken(hubRaw),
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

  /**
   * Headless daemon mode: normalizes missing/corrupt placeholder files while strictly protecting
   * any unbacked-up real personal Google OAuth token and preserving mtime of healthy placeholders.
   */
  ensureHeadlessPlaceholders(opts: HeadlessEnsureOptions): void {
    const p = tokenPaths(this.homeDir, this.stateDir);
    const email = opts.email?.trim() || DEFAULT_PLACEHOLDER_EMAIL;
    for (const target of PLACEHOLDER_TARGETS) {
      const livePath = target.resolvePath(p);
      const state = inspectPlaceholderFile(livePath, target.unified);
      if (state === "healthy") continue;
      if (state === "protected_personal") {
        opts.onProtected?.(livePath);
        continue;
      }
      const payload = buildPlaceholderTokenPayload({
        leaseToken: opts.leaseToken,
        accountEmail: email,
        unified: target.unified,
      });
      atomicWriteFile(livePath, payload, 0o600);
    }
  }

  /**
   * Managed CLI/bridge mode: backs up any real personal OAuth tokens & unified session sidecar
   * before atomically writing the 3 placeholder files, default settings, and binding manifest.
   */
  writeManagedPlaceholders(leaseToken: string, accountEmail: string): PlaceholderWriteResult {
    const p = tokenPaths(this.homeDir, this.stateDir);
    const manifest = loadOrInitManifest(this.stateDir);
    const supersededBackups: string[] = [];
    const payloads = new Map<PlaceholderTargetSpec["key"], { content: string; hash: string }>();

    for (const target of PLACEHOLDER_TARGETS) {
      const content = buildPlaceholderTokenPayload({ leaseToken, accountEmail, unified: target.unified });
      payloads.set(target.key, { content, hash: sha256Hex(content) });
    }

    let backedUpThisRun = false;
    for (const target of PLACEHOLDER_TARGETS) {
      const livePath = target.resolvePath(p);
      const targetCloudHash = payloads.get(target.key)!.hash;
      const liveRaw = readOptionalText(livePath);
      const prev = manifest.files[target.key];

      if (liveRaw && hasLivePersonalToken(liveRaw)) {
        const snap = writeIsolatedBackup(this.stateDir, target.bakName, liveRaw);
        const oldAbs = resolveSafeBackupPath(this.stateDir, prev?.backupRelPath);
        if (oldAbs) supersededBackups.push(oldAbs);
        manifest.files[target.key] = {
          existedBefore: true,
          backedUp: true,
          backupRelPath: snap.relPath,
          backupHash: snap.hash,
          cloudHash: targetCloudHash,
        };
        backedUpThisRun = true;
      } else if (prev && readVerifiedBackup(this.stateDir, prev)) {
        manifest.files[target.key] = { ...prev, cloudHash: targetCloudHash };
      } else {
        manifest.files[target.key] = { existedBefore: false, backedUp: false, cloudHash: targetCloudHash };
      }
    }

    if (backupAndClearUnifiedSession(p.cliUnifiedSessionPath, p.cliUnifiedTokenPath, this.stateDir, manifest, supersededBackups)) {
      backedUpThisRun = true;
    }

    for (const target of PLACEHOLDER_TARGETS) {
      atomicWriteFile(target.resolvePath(p), payloads.get(target.key)!.content, 0o600);
    }

    const defaultSettingsContent = '{\n  "useAiCredits": false\n}\n';
    const defaultSettingsHash = sha256Hex(defaultSettingsContent);
    for (const st of [
      { key: "cli_settings" as const, path: p.cliSettingsPath },
      { key: "hub_settings" as const, path: p.hubSettingsPath },
      { key: "ide_settings" as const, path: p.ideSettingsPath },
    ]) {
      if (!existsSync(st.path)) {
        atomicWriteFile(st.path, defaultSettingsContent, 0o600);
        manifest.files[st.key] = { existedBefore: false, backedUp: false, cloudHash: defaultSettingsHash };
      } else if (!manifest.files[st.key]) {
        manifest.files[st.key] = { existedBefore: true, backedUp: false };
      }
    }

    const tokenHash = sha256Hex(leaseToken);
    manifest.tokenHash = tokenHash;
    mkdirSync(p.backupDir, { recursive: true, mode: 0o700 });
    atomicWriteFile(p.bindPath, `${tokenHash}\n`, 0o600);
    writeManifest(this.stateDir, manifest);
    for (const oldAbs of supersededBackups) cleanupSessionBackupFile(this.stateDir, oldAbs);

    const hasAnyBackup =
      backedUpThisRun ||
      PLACEHOLDER_TARGETS.some((t) => readVerifiedBackup(this.stateDir, manifest.files[t.key]) !== null);

    return {
      cliTokenPath: p.cliTokenPath,
      cliUnifiedTokenPath: p.cliUnifiedTokenPath,
      hubTokenPath: p.hubTokenPath,
      personalBackedUp: hasAnyBackup,
    };
  }

  applyCloudInstallationId(installationId: string | undefined): void {
    const cleanId = installationId?.trim();
    if (!cleanId) return;
    const p = tokenPaths(this.homeDir, this.stateDir);
    const manifest = loadOrInitManifest(this.stateDir);
    const cloudHash = sha256Hex(cleanId);
    const supersededBackups: string[] = [];

    for (const target of [
      { key: "cli_iid" as const, livePath: p.cliInstallIdPath, bakName: "cli_installation_id.bak" },
      { key: "hub_iid" as const, livePath: p.hubInstallIdPath, bakName: "hub_installation_id.bak" },
      { key: "ide_iid" as const, livePath: p.ideInstallIdPath, bakName: "ide_installation_id.bak" },
    ]) {
      const existingRaw = readOptionalText(target.livePath);
      const prev = manifest.files[target.key];
      if (existingRaw !== null) {
        const isOurPriorCloudValue = Boolean(prev?.cloudHash && prev.cloudHash === sha256Hex(existingRaw));
        if (!isOurPriorCloudValue) {
          const snap = writeIsolatedBackup(this.stateDir, target.bakName, existingRaw);
          const oldAbs = resolveSafeBackupPath(this.stateDir, prev?.backupRelPath);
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
      } else if (prev && readVerifiedBackup(this.stateDir, prev)) {
        manifest.files[target.key] = { ...prev, cloudHash };
      } else {
        manifest.files[target.key] = { existedBefore: false, backedUp: false, cloudHash };
      }
      atomicWriteFile(target.livePath, cleanId, 0o600);
    }

    writeManifest(this.stateDir, manifest);
    for (const oldAbs of supersededBackups) cleanupSessionBackupFile(this.stateDir, oldAbs);
  }

  restoreOrClear(opts?: RestoreOptions): RestoreResult {
    const p = tokenPaths(this.homeDir, this.stateDir);
    const claimUntraced = Boolean(opts?.claimUntraced);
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
      ideVscdbBackupRetained: false,
    };

    const clearLivePlaceholdersOnly = () => {
      for (const target of PLACEHOLDER_TARGETS) {
        const livePath = target.resolvePath(p);
        const liveRaw = readOptionalText(livePath);
        if (
          liveRaw !== null &&
          (isPlaceholderTokenContent(liveRaw) || isNullSignedOutTokenStub(liveRaw)) &&
          safeUnlink(livePath)
        ) {
          res.clearedPlaceholders++;
        }
      }
      if (readOptionalText(p.cliUnifiedSessionPath) === "") safeUnlink(p.cliUnifiedSessionPath);
    };

    const livePlaceholders = readLivePlaceholderTokens(this.homeDir);
    const owned = isPlaceholderOwnedByStateDir(this.homeDir, this.stateDir);
    const manifest = readManifest(this.stateDir);
    const trustedMatch = Boolean(
      opts?.trustedTokenHash &&
        !livePlaceholders.hasMismatch &&
        livePlaceholders.hashes.length === 1 &&
        livePlaceholders.hashes[0] === opts.trustedTokenHash,
    );
    const ownedMismatchRecovery = Boolean(
      livePlaceholders.hasMismatch &&
        manifest?.tokenHash &&
        livePlaceholders.hashes.includes(manifest.tokenHash) &&
        (claimUntraced || opts?.trustedTokenHash === manifest.tokenHash),
    );

    if (
      (livePlaceholders.hasMismatch && !ownedMismatchRecovery) ||
      (livePlaceholders.hashes.length > 0 && !owned && !trustedMatch && !ownedMismatchRecovery)
    ) {
      if (!claimUntraced) throw new UntracedSeatPlaceholderError();
      clearLivePlaceholdersOnly();
      return res;
    }

    if (!manifest) {
      if (trustedMatch) clearLivePlaceholdersOnly();
      return res;
    }

    const backupsToRemove: string[] = [];
    let keepUnifiedSessionForNewLogin = false;

    for (const target of PLACEHOLDER_TARGETS) {
      const livePath = target.resolvePath(p);
      const entry = manifest.files[target.key];
      const liveRaw = readOptionalText(livePath);
      const liveIsPersonal = hasLivePersonalToken(liveRaw);
      const liveIsPlaceholder =
        liveRaw !== null && (isPlaceholderTokenContent(liveRaw) || isNullSignedOutTokenStub(liveRaw));
      const verifiedBak = readVerifiedBackup(this.stateDir, entry);

      if (target.key === "cli_unified_token" && liveIsPersonal && !(verifiedBak !== null && verifiedBak.raw === liveRaw)) {
        keepUnifiedSessionForNewLogin = true;
      }
      if (liveIsPersonal) {
        if (verifiedBak) backupsToRemove.push(verifiedBak.path);
        continue;
      }
      if (verifiedBak) {
        atomicWriteFile(livePath, verifiedBak.raw, 0o600);
        backupsToRemove.push(verifiedBak.path);
        res[target.restoreFlag] = true;
      } else if (liveIsPlaceholder && safeUnlink(livePath)) {
        res.clearedPlaceholders++;
      }
    }

    const sessionOutcome = restoreOrCleanUnifiedSession(
      p.cliUnifiedSessionPath,
      this.stateDir,
      manifest.files.cli_unified_session,
      backupsToRemove,
      keepUnifiedSessionForNewLogin,
    );
    res.unifiedSessionRestored = sessionOutcome.restored;
    res.unifiedSessionBackupRetained = sessionOutcome.retainedBackup;

    for (const target of [
      { key: "cli_iid" as const, livePath: p.cliInstallIdPath },
      { key: "hub_iid" as const, livePath: p.hubInstallIdPath },
      { key: "ide_iid" as const, livePath: p.ideInstallIdPath },
    ]) {
      const entry = manifest.files[target.key];
      if (!entry) continue;
      const liveRaw = readOptionalText(target.livePath);
      const verifiedBak = readVerifiedBackup(this.stateDir, entry);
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

    for (const st of [
      { key: "cli_settings" as const, livePath: p.cliSettingsPath },
      { key: "hub_settings" as const, livePath: p.hubSettingsPath },
      { key: "ide_settings" as const, livePath: p.ideSettingsPath },
    ]) {
      const entry = manifest.files[st.key];
      if (!entry || entry.existedBefore || !entry.cloudHash) continue;
      const liveRaw = readOptionalText(st.livePath);
      if (liveRaw !== null && sha256Hex(liveRaw) === entry.cloudHash && safeUnlink(st.livePath)) {
        res.clearedCloudSettings++;
      }
    }

    if (manifest.files.app_storage && this.desktopHook) {
      this.desktopHook.restoreAppStorage(this.homeDir, this.stateDir, manifest.files.app_storage, opts?.platform, env, backupsToRemove, res);
    }
    if (manifest.files.ide_vscdb && this.desktopHook?.restoreIdeVscdb) {
      this.desktopHook.restoreIdeVscdb(this.homeDir, this.stateDir, manifest.files.ide_vscdb, opts?.platform, env, backupsToRemove, res);
    }

    for (const bakPath of backupsToRemove) cleanupSessionBackupFile(this.stateDir, bakPath);
    safeUnlink(p.bindPath);
    const retainedFiles: Partial<Record<ManagedFileKey, ManagedFileEntry>> = {};
    if (sessionOutcome.retainedBackup && manifest.files.cli_unified_session) {
      retainedFiles.cli_unified_session = manifest.files.cli_unified_session;
    }
    if (res.ideVscdbBackupRetained && manifest.files.ide_vscdb) {
      retainedFiles.ide_vscdb = manifest.files.ide_vscdb;
    }
    if (Object.keys(retainedFiles).length > 0) {
      writeManifest(this.stateDir, {
        version: 1,
        provider: "gemini",
        files: retainedFiles,
      });
    } else {
      safeUnlink(p.manifestPath);
    }
    return res;
  }
}

export function inspectPersonalGoogleAuth(homeDir: string, stateDir: string): PersonalAuthInspection {
  return new PlaceholderManager({ homeDir, stateDir }).inspectPersonalAuth();
}

export function writePlaceholderTokens(
  homeDir: string,
  stateDir: string,
  leaseToken: string,
  accountEmail: string,
): PlaceholderWriteResult {
  return new PlaceholderManager({ homeDir, stateDir }).writeManagedPlaceholders(leaseToken, accountEmail);
}

export function applyCloudInstallationId(
  homeDir: string,
  stateDir: string,
  installationId: string | undefined,
): void {
  new PlaceholderManager({ homeDir, stateDir }).applyCloudInstallationId(installationId);
}

export function restorePersonalOrClearPlaceholder(
  homeDir: string,
  stateDir: string,
  opts?: RestoreOptions,
): RestoreResult {
  return new PlaceholderManager({ homeDir, stateDir }).restoreOrClear(opts);
}
