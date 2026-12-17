import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PLACEHOLDER_REFRESH_TOKEN = "tako-seat-placeholder-rt";
export const PLACEHOLDER_ACCESS_PREFIX = "ya29.tako-seat.";

export interface PersonalAuthInspection {
  hasLivePersonalCliToken: boolean;
  hasLivePersonalHubToken: boolean;
  hasLivePlaceholder: boolean;
  hasBackupCliToken: boolean;
  hasBackupHubToken: boolean;
  hasBackupInstallationId: boolean;
  cliTokenPath: string;
  hubTokenPath: string;
  backupDir: string;
}

export interface PlaceholderWriteResult {
  cliTokenPath: string;
  hubTokenPath: string;
  personalBackedUp: boolean;
}

export interface RestoreResult {
  restoredCli: boolean;
  restoredHub: boolean;
  restoredInstallationId: boolean;
  clearedPlaceholders: number;
}

function atomicWriteFile(filePath: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  renameSync(tmpPath, filePath);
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

function tokenPaths(homeDir: string, stateDir: string) {
  const geminiDir = join(homeDir, ".gemini");
  const cliDir = join(geminiDir, "antigravity-cli");
  const hubDir = join(geminiDir, "antigravity");
  const backupDir = join(stateDir, "backup");
  return {
    cliDir,
    hubDir,
    backupDir,
    cliTokenPath: join(cliDir, "antigravity-oauth-token"),
    hubTokenPath: join(geminiDir, "jetski-standalone-oauth-token"),
    cliInstallIdPath: join(cliDir, "installation_id"),
    hubInstallIdPath: join(hubDir, "installation_id"),
    backupCliPath: join(backupDir, "antigravity-oauth-token.bak"),
    backupHubPath: join(backupDir, "jetski-standalone-oauth-token.bak"),
    backupInstallIdPath: join(backupDir, "antigravity_installation_id.bak"),
    backupLastLoginUserPath: join(backupDir, "last_login_username.bak"),
  };
}

export function resolveDesktopAppStoragePath(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string {
  if (platform === "darwin") {
    return join(homeDir, "Library", "Application Support", "Antigravity", "app_storage.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(homeDir, "AppData", "Roaming");
    return join(appData, "Antigravity", "app_storage.json");
  }
  return join(homeDir, ".config", "Antigravity", "app_storage.json");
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
  const p = tokenPaths(homeDir, stateDir);
  let root: Record<string, unknown> = {};
  const existingRaw = readOptionalText(storagePath);
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        root = parsed as Record<string, unknown>;
      }
    } catch {
      root = {};
    }
  }

  const cleanEmail = accountEmail.trim();
  if (cleanEmail && !existsSync(p.backupLastLoginUserPath)) {
    const prev = typeof root["agy.onboarding.lastLoginUsername"] === "string"
      ? root["agy.onboarding.lastLoginUsername"].trim()
      : "";
    if (prev && prev !== cleanEmail) {
      atomicWriteFile(p.backupLastLoginUserPath, prev, 0o600);
    }
  }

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

  let changed = false;
  for (const [k, v] of Object.entries(updates)) {
    if (root[k] !== v) {
      root[k] = v;
      changed = true;
    }
  }
  if (!changed && existsSync(storagePath)) return;
  atomicWriteFile(storagePath, JSON.stringify(root, null, 2) + "\n", 0o644);
}

function readOptionalText(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function inspectPersonalGoogleAuth(homeDir: string, stateDir: string): PersonalAuthInspection {
  const p = tokenPaths(homeDir, stateDir);
  const cliRaw = readOptionalText(p.cliTokenPath);
  const hubRaw = readOptionalText(p.hubTokenPath);

  const cliIsPlaceholder = cliRaw !== null && isPlaceholderTokenContent(cliRaw);
  const hubIsPlaceholder = hubRaw !== null && isPlaceholderTokenContent(hubRaw);

  return {
    hasLivePersonalCliToken: cliRaw !== null && cliRaw.trim().length > 0 && !cliIsPlaceholder,
    hasLivePersonalHubToken: hubRaw !== null && hubRaw.trim().length > 0 && !hubIsPlaceholder,
    hasLivePlaceholder: cliIsPlaceholder || hubIsPlaceholder,
    hasBackupCliToken: existsSync(p.backupCliPath),
    hasBackupHubToken: existsSync(p.backupHubPath),
    hasBackupInstallationId: existsSync(p.backupInstallIdPath),
    cliTokenPath: p.cliTokenPath,
    hubTokenPath: p.hubTokenPath,
    backupDir: p.backupDir,
  };
}

function backupOnceIfReal(livePath: string, backupPath: string): boolean {
  if (existsSync(backupPath)) return false;
  const raw = readOptionalText(livePath);
  if (!raw || !raw.trim() || isPlaceholderTokenContent(raw)) return false;
  mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
  atomicWriteFile(backupPath, raw, 0o600);
  return true;
}

export function writePlaceholderTokens(
  homeDir: string,
  stateDir: string,
  leaseToken: string,
  accountEmail: string,
): PlaceholderWriteResult {
  const p = tokenPaths(homeDir, stateDir);
  let backedUp = false;
  if (backupOnceIfReal(p.cliTokenPath, p.backupCliPath)) backedUp = true;
  if (backupOnceIfReal(p.hubTokenPath, p.backupHubPath)) backedUp = true;

  // Format compatible with both agy CLI (antigravity-oauth-token) and Antigravity Desktop 2.39.0+
  // Hub mode (jetski-standalone-oauth-token, where restore.go requires non-empty refresh_token).
  const payload = JSON.stringify(
    {
      token: {
        access_token: leaseToken,
        token_type: "Bearer",
        refresh_token: PLACEHOLDER_REFRESH_TOKEN,
        expiry: "2099-01-01T00:00:00Z",
        expires_in: 3599,
      },
      auth_method: "consumer",
      id_token_email: accountEmail,
    },
    null,
    2,
  );

  atomicWriteFile(p.cliTokenPath, payload + "\n", 0o600);
  atomicWriteFile(p.hubTokenPath, payload + "\n", 0o600);

  for (const sdir of [p.cliDir, p.hubDir]) {
    const settingsPath = join(sdir, "settings.json");
    if (!existsSync(settingsPath)) {
      atomicWriteFile(settingsPath, '{\n  "useAiCredits": false\n}\n', 0o600);
    }
  }

  return {
    cliTokenPath: p.cliTokenPath,
    hubTokenPath: p.hubTokenPath,
    personalBackedUp: backedUp || existsSync(p.backupCliPath) || existsSync(p.backupHubPath),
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

  if (!existsSync(p.backupInstallIdPath)) {
    const existing = readOptionalText(p.cliInstallIdPath) ?? readOptionalText(p.hubInstallIdPath);
    if (existing && existing.trim() && existing.trim() !== cleanId) {
      atomicWriteFile(p.backupInstallIdPath, existing, 0o600);
    }
  }
  atomicWriteFile(p.cliInstallIdPath, cleanId, 0o600);
  atomicWriteFile(p.hubInstallIdPath, cleanId, 0o600);
}

export function restorePersonalOrClearPlaceholder(homeDir: string, stateDir: string): RestoreResult {
  const p = tokenPaths(homeDir, stateDir);
  const res: RestoreResult = {
    restoredCli: false,
    restoredHub: false,
    restoredInstallationId: false,
    clearedPlaceholders: 0,
  };

  if (existsSync(p.backupCliPath)) {
    const raw = readFileSync(p.backupCliPath, "utf8");
    atomicWriteFile(p.cliTokenPath, raw, 0o600);
    unlinkSync(p.backupCliPath);
    res.restoredCli = true;
  } else {
    const live = readOptionalText(p.cliTokenPath);
    if (live !== null && isPlaceholderTokenContent(live)) {
      unlinkSync(p.cliTokenPath);
      res.clearedPlaceholders++;
    }
  }

  if (existsSync(p.backupHubPath)) {
    const raw = readFileSync(p.backupHubPath, "utf8");
    atomicWriteFile(p.hubTokenPath, raw, 0o600);
    unlinkSync(p.backupHubPath);
    res.restoredHub = true;
  } else {
    const live = readOptionalText(p.hubTokenPath);
    if (live !== null && isPlaceholderTokenContent(live)) {
      unlinkSync(p.hubTokenPath);
      res.clearedPlaceholders++;
    }
  }

  if (existsSync(p.backupInstallIdPath)) {
    const raw = readFileSync(p.backupInstallIdPath, "utf8");
    atomicWriteFile(p.cliInstallIdPath, raw, 0o600);
    atomicWriteFile(p.hubInstallIdPath, raw, 0o600);
    unlinkSync(p.backupInstallIdPath);
    res.restoredInstallationId = true;
  }

  if (existsSync(p.backupLastLoginUserPath)) {
    const prevUser = readFileSync(p.backupLastLoginUserPath, "utf8").trim();
    if (prevUser) {
      const storagePath = resolveDesktopAppStoragePath(homeDir);
      let root: Record<string, unknown> = {};
      const existingRaw = readOptionalText(storagePath);
      if (existingRaw) {
        try {
          const parsed = JSON.parse(existingRaw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            root = parsed as Record<string, unknown>;
          }
        } catch {
          root = {};
        }
      }
      root["agy.onboarding.lastLoginUsername"] = prevUser;
      atomicWriteFile(storagePath, JSON.stringify(root, null, 2) + "\n", 0o644);
    }
    unlinkSync(p.backupLastLoginUserPath);
  }

  return res;
}
