import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PLACEHOLDER_ACCESS_PREFIX, PLACEHOLDER_REFRESH_TOKEN } from "./constants";
import { atomicWriteFile, readOptionalText, safeUnlink, sha256Hex } from "./fs-util";
import { resolveDesktopAppStoragePath } from "./platform";
import { migrateLegacyBackupDir, personalBackupDir } from "./state-store";

export {
  PLACEHOLDER_ACCESS_PREFIX,
  PLACEHOLDER_REFRESH_TOKEN,
  atomicWriteFile,
  readOptionalText,
  resolveDesktopAppStoragePath,
  safeUnlink,
  sha256Hex,
};

export type ManagedFileKey =
  | "cli_token"
  | "cli_unified_token"
  | "cli_unified_session"
  | "hub_token"
  | "cli_iid"
  | "hub_iid"
  | "ide_iid"
  | "cli_settings"
  | "hub_settings"
  | "ide_settings"
  | "app_storage"
  | "ide_vscdb";

export interface ManagedFileEntry {
  existedBefore: boolean;
  backedUp: boolean;
  /** Relative path under `<stateDir>/personal-backup/` (e.g. `sessions/<nonce>/antigravity-oauth-token.bak`) */
  backupRelPath?: string;
  /** SHA-256 hex digest of the backed-up personal bytes */
  backupHash?: string;
  /** SHA-256 hex digest of the seat-written bytes (used for fresh-machine residue cleanup and detecting user edits) */
  cloudHash?: string;
  /** For app_storage.json: exact keys written by seat mode and the values seat wrote */
  seatValues?: Record<string, string>;
}

export interface GeminiSessionManifest {
  version: 1;
  provider: "gemini";
  tokenHash?: string;
  files: Partial<Record<ManagedFileKey, ManagedFileEntry>>;
}

export interface PersonalAuthInspection {
  hasLivePersonalCliToken: boolean;
  hasLivePersonalCliUnifiedToken: boolean;
  hasLivePersonalHubToken: boolean;
  hasLivePlaceholder: boolean;
  hasBackupCliToken: boolean;
  hasBackupHubToken: boolean;
  hasBackupInstallationId: boolean;
  hasBackupAppStorage: boolean;
  cliTokenPath: string;
  cliUnifiedTokenPath: string;
  hubTokenPath: string;
  backupDir: string;
}

export interface PlaceholderWriteResult {
  cliTokenPath: string;
  cliUnifiedTokenPath: string;
  hubTokenPath: string;
  personalBackedUp: boolean;
}

export interface RestoreOptions {
  claimUntraced?: boolean;
  /** Verified receipt token_hash belonging to the same Tako user + gateway (allows cleaning cross-stateDir placeholders). */
  trustedTokenHash?: string;
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
}

export interface RestoreResult {
  restoredCli: boolean;
  restoredHub: boolean;
  restoredInstallationId: boolean;
  restoredAppStorage: boolean;
  restoredIdeVscdb?: boolean;
  clearedPlaceholders: number;
  clearedCloudInstallationIds: number;
  clearedCloudSettings: number;
  clearedAppStorage: boolean;
  clearedIdeVscdb?: boolean;
  /** Personal unified-session bytes were written back. */
  unifiedSessionRestored: boolean;
  /**
   * Verified personal session backup was kept because the live unified token
   * is a new personal login and the session file was not overwritten.
   */
  unifiedSessionBackupRetained: boolean;
  /**
   * Verified IDE `state.vscdb` backup was retained because SQLite was unavailable or
   * the database was locked/unwritable during restore; a subsequent restore retries idempotently.
   */
  ideVscdbBackupRetained?: boolean;
}

export class UntracedSeatPlaceholderError extends Error {
  constructor(
    message = "当前登录文件没有本配置留下的坐席归属记录，已拒绝自动处理；请回到原配置恢复，或在确认无其他坐席进程后使用 `--claim-untraced`。",
  ) {
    super(message);
    this.name = "UntracedSeatPlaceholderError";
  }
}

export function extractPlaceholderAccessToken(raw: string): string | null {
  if (!raw.trim()) return null;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const access = typeof obj.access_token === "string" ? obj.access_token.trim() : "";
    const nested = obj.token && typeof obj.token === "object" ? (obj.token as Record<string, unknown>) : null;
    const nestedAccess = typeof nested?.access_token === "string" ? nested.access_token.trim() : "";
    if (nestedAccess.startsWith(PLACEHOLDER_ACCESS_PREFIX)) return nestedAccess;
    if (access.startsWith(PLACEHOLDER_ACCESS_PREFIX)) return access;
  } catch {
    // ignore
  }
  return null;
}

export function isPlaceholderTokenContent(raw: string): boolean {
  if (!raw.trim()) return false;
  if (raw.includes(PLACEHOLDER_ACCESS_PREFIX) || raw.includes(PLACEHOLDER_REFRESH_TOKEN)) {
    return true;
  }
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    const access = typeof obj.access_token === "string" ? obj.access_token : "";
    const refresh = typeof obj.refresh_token === "string" ? obj.refresh_token : "";
    const nested = obj.token && typeof obj.token === "object" ? (obj.token as Record<string, unknown>) : null;
    const nestedAccess = typeof nested?.access_token === "string" ? nested.access_token : "";
    const nestedRefresh = typeof nested?.refresh_token === "string" ? nested.refresh_token : "";
    return (
      access.startsWith(PLACEHOLDER_ACCESS_PREFIX) ||
      refresh === PLACEHOLDER_REFRESH_TOKEN ||
      nestedAccess.startsWith(PLACEHOLDER_ACCESS_PREFIX) ||
      nestedRefresh === PLACEHOLDER_REFRESH_TOKEN
    );
  } catch {
    return false;
  }
}

/**
 * Recognizes Antigravity 2.41+ sign-out marker stubs (`{"token": null, "aicode_scope_sign_out_attempted_at": ...}`)
 * so they are never mistaken for a real personal Google OAuth token or backed up over an existing personal backup.
 */
export function isNullSignedOutTokenStub(raw: string): boolean {
  if (!raw.trim()) return false;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
    return "token" in obj && obj.token === null;
  } catch {
    return false;
  }
}

export function hasLivePersonalToken(raw: string | null): boolean {
  if (raw === null || !raw.trim()) return false;
  return !isPlaceholderTokenContent(raw) && !isNullSignedOutTokenStub(raw);
}

export interface TokenPaths {
  geminiDir: string;
  cliDir: string;
  hubDir: string;
  ideDir: string;
  backupDir: string;
  cliTokenPath: string;
  cliUnifiedTokenPath: string;
  cliUnifiedSessionPath: string;
  hubTokenPath: string;
  cliInstallIdPath: string;
  hubInstallIdPath: string;
  ideInstallIdPath: string;
  cliSettingsPath: string;
  hubSettingsPath: string;
  ideSettingsPath: string;
  manifestPath: string;
  bindPath: string;
}

export function tokenPaths(homeDir: string, stateDir: string): TokenPaths {
  const geminiDir = join(homeDir, ".gemini");
  const cliDir = join(geminiDir, "antigravity-cli");
  const hubDir = join(geminiDir, "antigravity");
  const ideDir = join(geminiDir, "antigravity-ide");
  const backupDir = personalBackupDir(stateDir);
  return {
    geminiDir,
    cliDir,
    hubDir,
    ideDir,
    backupDir,
    cliTokenPath: join(cliDir, "antigravity-oauth-token"),
    cliUnifiedTokenPath: join(cliDir, "antigravity-oauth-token-unified"),
    cliUnifiedSessionPath: join(cliDir, "antigravity-oauth-token-unified-session"),
    hubTokenPath: join(geminiDir, "jetski-standalone-oauth-token"),
    cliInstallIdPath: join(cliDir, "installation_id"),
    hubInstallIdPath: join(hubDir, "installation_id"),
    ideInstallIdPath: join(ideDir, "installation_id"),
    cliSettingsPath: join(cliDir, "settings.json"),
    hubSettingsPath: join(hubDir, "settings.json"),
    ideSettingsPath: join(ideDir, "settings.json"),
    manifestPath: join(backupDir, "gemini-session-manifest.json"),
    bindPath: join(backupDir, "gemini-placeholder.bind"),
  };
}

export function readManifest(stateDir: string): GeminiSessionManifest | null {
  migrateLegacyBackupDir(stateDir);
  const manifestPath = join(personalBackupDir(stateDir), "gemini-session-manifest.json");
  const raw = readOptionalText(manifestPath);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as GeminiSessionManifest;
    if (
      parsed &&
      parsed.version === 1 &&
      parsed.provider === "gemini" &&
      parsed.files &&
      typeof parsed.files === "object"
    ) {
      return parsed;
    }
  } catch {
    // ignore corrupted manifest
  }
  return null;
}

export function writeManifest(stateDir: string, manifest: GeminiSessionManifest): void {
  const backupDir = personalBackupDir(stateDir);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  atomicWriteFile(join(backupDir, "gemini-session-manifest.json"), JSON.stringify(manifest, null, 2) + "\n", 0o600);
}

export function loadOrInitManifest(stateDir: string): GeminiSessionManifest {
  return (
    readManifest(stateDir) ?? {
      version: 1,
      provider: "gemini",
      files: {},
    }
  );
}

export function resolveSafeBackupPath(stateDir: string, backupRelPath: string | undefined): string | null {
  if (!backupRelPath || !backupRelPath.trim()) return null;
  const backupRoot = resolve(personalBackupDir(stateDir));
  const candidate = resolve(backupRoot, backupRelPath);
  const prefix = backupRoot.endsWith(sep) ? backupRoot : `${backupRoot}${sep}`;
  if (!candidate.startsWith(prefix)) return null;
  return candidate;
}

export function readVerifiedBackup(
  stateDir: string,
  entry: ManagedFileEntry | undefined,
): { path: string; raw: string } | null {
  if (!entry?.backedUp || !entry.backupRelPath || !entry.backupHash) return null;
  const absPath = resolveSafeBackupPath(stateDir, entry.backupRelPath);
  if (!absPath) return null;
  const raw = readOptionalText(absPath);
  if (raw === null) return null;
  if (sha256Hex(raw) !== entry.backupHash) return null;
  return { path: absPath, raw };
}

export function writeIsolatedBackup(stateDir: string, filename: string, content: string): { relPath: string; hash: string } {
  const nonce = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const relPath = join("sessions", nonce, filename);
  const absPath = join(personalBackupDir(stateDir), relPath);
  mkdirSync(dirname(absPath), { recursive: true, mode: 0o700 });
  atomicWriteFile(absPath, content, 0o600);
  return { relPath, hash: sha256Hex(content) };
}

export function cleanupSessionBackupFile(stateDir: string, absPath: string): void {
  safeUnlink(absPath);
  const sessionsRoot = resolve(join(personalBackupDir(stateDir), "sessions"));
  let cur = resolve(dirname(absPath));
  while (cur !== sessionsRoot && cur.startsWith(sessionsRoot)) {
    try {
      if (readdirSync(cur).length === 0) {
        rmdirSync(cur);
      } else {
        break;
      }
    } catch {
      break;
    }
    cur = resolve(dirname(cur));
  }
}

export function readLivePlaceholderTokens(homeDir: string): {
  tokens: string[];
  hashes: string[];
  hasMismatch: boolean;
} {
  const p = tokenPaths(homeDir, "");
  const tokens: string[] = [];
  const hashes: string[] = [];
  for (const livePath of [p.cliUnifiedTokenPath, p.cliTokenPath, p.hubTokenPath]) {
    const raw = readOptionalText(livePath);
    if (!raw || !isPlaceholderTokenContent(raw)) continue;
    const tok = extractPlaceholderAccessToken(raw);
    if (tok) {
      tokens.push(tok);
      hashes.push(sha256Hex(tok));
    }
  }
  const uniqueHashes = new Set(hashes);
  return {
    tokens,
    hashes: [...uniqueHashes],
    hasMismatch: uniqueHashes.size > 1,
  };
}

export function isPlaceholderOwnedByStateDir(homeDir: string, stateDir: string): boolean {
  const live = readLivePlaceholderTokens(homeDir);
  if (live.hasMismatch) return false;
  if (live.hashes.length === 0) return true;
  migrateLegacyBackupDir(stateDir);
  const liveHash = live.hashes[0]!;
  const p = tokenPaths(homeDir, stateDir);
  const bindRaw = readOptionalText(p.bindPath)?.trim();
  if (bindRaw && bindRaw === liveHash) return true;
  const manifest = readManifest(stateDir);
  if (manifest?.tokenHash && manifest.tokenHash === liveHash) return true;
  return false;
}

export function backupAndClearUnifiedSession(
  sessionPath: string,
  unifiedTokenPath: string,
  stateDir: string,
  manifest: GeminiSessionManifest,
  supersededBackups: string[],
): boolean {
  const emptyHash = sha256Hex("");
  const live = readOptionalText(sessionPath);
  const prev = manifest.files.cli_unified_session;
  const unifiedRaw = readOptionalText(unifiedTokenPath);
  const seatStillOwnsUnifiedToken = unifiedRaw !== null && isPlaceholderTokenContent(unifiedRaw);
  let backedUp = false;
  if (seatStillOwnsUnifiedToken && prev) {
    manifest.files.cli_unified_session = { ...prev, cloudHash: emptyHash };
  } else if (live !== null) {
    const isOurSeatSession = Boolean(prev?.cloudHash && prev.cloudHash === sha256Hex(live));
    if (!isOurSeatSession && live.length > 0) {
      const snap = writeIsolatedBackup(stateDir, "antigravity-oauth-token-unified-session.bak", live);
      const oldAbs = resolveSafeBackupPath(stateDir, prev?.backupRelPath);
      if (oldAbs) supersededBackups.push(oldAbs);
      manifest.files.cli_unified_session = {
        existedBefore: true,
        backedUp: true,
        backupRelPath: snap.relPath,
        backupHash: snap.hash,
        cloudHash: emptyHash,
      };
      backedUp = true;
    } else if (prev && readVerifiedBackup(stateDir, prev)) {
      manifest.files.cli_unified_session = { ...prev, cloudHash: emptyHash };
    } else if (!prev) {
      manifest.files.cli_unified_session = { existedBefore: true, backedUp: false, cloudHash: emptyHash };
    }
  } else if (prev && readVerifiedBackup(stateDir, prev)) {
    manifest.files.cli_unified_session = { ...prev, cloudHash: emptyHash };
  } else {
    manifest.files.cli_unified_session = { existedBefore: false, backedUp: false, cloudHash: emptyHash };
  }
  atomicWriteFile(sessionPath, "", 0o600);
  return backedUp;
}

export function restoreOrCleanUnifiedSession(
  sessionPath: string,
  stateDir: string,
  entry: ManagedFileEntry | undefined,
  backupsToRemove: string[],
  keepLiveForNewLogin = false,
): { restored: boolean; retainedBackup: boolean } {
  if (!entry) return { restored: false, retainedBackup: false };
  const live = readOptionalText(sessionPath);
  const verifiedBak = readVerifiedBackup(stateDir, entry);
  if (verifiedBak) {
    if (keepLiveForNewLogin) {
      return { restored: false, retainedBackup: true };
    }
    atomicWriteFile(sessionPath, verifiedBak.raw, 0o600);
    backupsToRemove.push(verifiedBak.path);
    return { restored: true, retainedBackup: false };
  }
  if (!keepLiveForNewLogin && !entry.existedBefore && live !== null) {
    safeUnlink(sessionPath);
  }
  return { restored: false, retainedBackup: false };
}
