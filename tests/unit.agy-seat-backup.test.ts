import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ForeignSeatOwnerError,
  PendingSeatReceiptError,
  PLACEHOLDER_REFRESH_TOKEN,
  UntracedSeatPlaceholderError,
  acquireSeatLock,
  applyCloudInstallationId,
  buildSeatReceipt,
  clearSeatReceipt,
  inspectPersonalGoogleAuth,
  isPlaceholderTokenContent,
  prepareDesktopAppStorage,
  readSeatReceipt,
  readSwitchProof,
  resolveDesktopAppStoragePath,
  restorePersonalOrClearPlaceholder,
  validateSessionContinuity,
  writePlaceholderTokens,
  writeSeatReceipt,
} from "../src/clients/agy-seat";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agy-seat personal backup, fresh-machine isolation & lossless restore", () => {
  test("backs up personal login, preserves newer personal re-login between seat runs, and restores losslessly", () => {
    const homeDir = makeTempDir("tako-seat-home-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const loginA = JSON.stringify({
      token: { access_token: "ya29.real-login-A", refresh_token: "1//04real-rt-A" },
      id_token_email: "alice@gmail.com",
    });
    const loginB = JSON.stringify({
      token: { access_token: "ya29.real-login-B", refresh_token: "1//04real-rt-B" },
      id_token_email: "bob@gmail.com",
    });

    writeFileSync(join(cliDir, "antigravity-oauth-token"), loginA);
    writeFileSync(join(cliDir, "installation_id"), "personal-install-id-123");

    const before = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(before.hasLivePersonalCliToken).toBe(true);
    expect(before.hasLivePlaceholder).toBe(false);

    const w1 = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease1", "corp@tako");
    expect(w1.personalBackedUp).toBe(true);
    applyCloudInstallationId(homeDir, stateDir, "cloud-install-id-999");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease1b", "corp@tako");

    writeFileSync(join(cliDir, "antigravity-oauth-token"), loginB);

    const w2 = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease2", "corp2@tako");
    expect(w2.personalBackedUp).toBe(true);
    const manifestRaw = JSON.parse(readFileSync(join(stateDir, "personal-backup", "gemini-session-manifest.json"), "utf8"));
    const activeBakPath = join(stateDir, "personal-backup", manifestRaw.files.cli_token.backupRelPath);
    expect(readFileSync(activeBakPath, "utf8")).toBe(loginB);

    const liveCli = JSON.parse(readFileSync(w2.cliTokenPath, "utf8"));
    expect(liveCli.token.access_token).toBe("ya29.tako-seat.lease2");
    expect(liveCli.token.refresh_token).toBe(PLACEHOLDER_REFRESH_TOKEN);
    expect(isPlaceholderTokenContent(readFileSync(w2.hubTokenPath, "utf8"))).toBe(true);

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(restored.restoredInstallationId).toBe(true);
    expect(restored.clearedPlaceholders).toBe(2);
    expect(readFileSync(w2.cliTokenPath, "utf8")).toBe(loginB);
    expect(existsSync(w2.hubTokenPath)).toBe(false);
    expect(readFileSync(join(cliDir, "installation_id"), "utf8")).toBe("personal-install-id-123");
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "installation_id"))).toBe(false);
    expect(existsSync(join(cliDir, "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "settings.json"))).toBe(false);
  });

  test("fresh machine leaves zero cloud installation_id, settings.json, or app_storage.json residue after restore", () => {
    const homeDir = makeTempDir("tako-seat-fresh-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.fresh1", "seat-u7@tako");
    applyCloudInstallationId(homeDir, stateDir, "cloud-pool-install-id-999");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako", true);

    const storagePath = resolveDesktopAppStoragePath(homeDir);
    expect(existsSync(storagePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(storagePath).mode & 0o777).toBe(0o600);
    }

    const res = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(res.clearedPlaceholders).toBe(3);
    expect(res.clearedCloudInstallationIds).toBe(3);
    expect(res.clearedCloudSettings).toBe(3);
    expect(res.clearedAppStorage).toBe(true);

    expect(existsSync(join(homeDir, ".gemini", "antigravity-cli", "installation_id"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "installation_id"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity-ide", "installation_id"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity-ide", "settings.json"))).toBe(false);
    expect(existsSync(storagePath)).toBe(false);
  });

  test("desktop app_storage.json restores all pre-seat keys losslessly and tracks newer personal re-login", () => {
    const homeDir = makeTempDir("tako-seat-appstorage-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const storagePath = resolveDesktopAppStoragePath(homeDir, "linux");
    mkdirSync(join(homeDir, ".config", "Antigravity"), { recursive: true });

    const personalAlice = {
      autoCheckForUpdates: "true",
      "agy.onboarding.welcomeModalSeen": "false",
      "agy.onboarding.lastLoginIsGcpTos": "true",
      "agy.onboarding.lastLoginUsername": "alice@gmail.com",
      userTheme: "dark",
    };
    writeFileSync(storagePath, JSON.stringify(personalAlice, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.s1", "seat@tako");
    prepareDesktopAppStorage(homeDir, stateDir, "seat@tako", true, "linux");
    const duringSeat = JSON.parse(readFileSync(storagePath, "utf8"));
    expect(duringSeat.autoCheckForUpdates).toBe("false");
    expect(duringSeat["agy.onboarding.welcomeModalSeen"]).toBe("true");
    expect(duringSeat["agy.onboarding.lastLoginUsername"]).toBe("seat@tako");

    const personalBob = {
      ...personalAlice,
      "agy.onboarding.lastLoginUsername": "bob@gmail.com",
    };
    writeFileSync(storagePath, JSON.stringify(personalBob, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.s2", "seat@tako");
    prepareDesktopAppStorage(homeDir, stateDir, "seat@tako", true, "linux");

    const res = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res.restoredAppStorage).toBe(true);
    expect(JSON.parse(readFileSync(storagePath, "utf8"))).toEqual(personalBob);
  });

  test("desktop app_storage.json preserves pre-seat backup across multi-session runtime UI mutations (existing user)", () => {
    const homeDir = makeTempDir("tako-seat-appstorage-multi-user-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const storagePath = resolveDesktopAppStoragePath(homeDir, "linux");
    mkdirSync(join(homeDir, ".config", "Antigravity"), { recursive: true });

    const personalAlice = {
      autoCheckForUpdates: "true",
      "agy.onboarding.welcomeModalSeen": "false",
      "agy.onboarding.lastLoginIsGcpTos": "true",
      "agy.onboarding.lastLoginUsername": "alice@gmail.com",
      userTheme: "dark",
    };
    writeFileSync(storagePath, JSON.stringify(personalAlice, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu1", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");

    const mutatedDuringRun1 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mutatedDuringRun1.windowBounds = { x: 10, y: 20, width: 1280, height: 800 };
    mutatedDuringRun1.lastFocusTs = 1766400000;
    writeFileSync(storagePath, JSON.stringify(mutatedDuringRun1, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu2", "seat-u8@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u8@tako.local", true, "linux");

    const res1 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res1.restoredAppStorage).toBe(true);
    expect(JSON.parse(readFileSync(storagePath, "utf8"))).toEqual(personalAlice);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu3", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");
    const run3Mut = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    run3Mut.windowBounds = { width: 1440, height: 900 };
    writeFileSync(storagePath, JSON.stringify(run3Mut, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu4", "seat-u8@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u8@tako.local", true, "linux");
    const run4Mut = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    run4Mut.sidebarCollapsed = true;
    writeFileSync(storagePath, JSON.stringify(run4Mut, null, 2) + "\n");

    const res2 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res2.restoredAppStorage).toBe(true);
    const restoredMerged = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    expect(restoredMerged["agy.onboarding.lastLoginUsername"]).toBe("alice@gmail.com");
    expect(restoredMerged.autoCheckForUpdates).toBe("true");
    expect(restoredMerged["agy.onboarding.welcomeModalSeen"]).toBe("false");
    expect(restoredMerged["agy.onboarding.lastLoginIsGcpTos"]).toBe("true");
    expect(restoredMerged["ide-install-wizard-shown"]).toBeUndefined();
    expect(restoredMerged["jetski.onboarding.cloudResourceDisclosureSeen"]).toBeUndefined();
    expect(restoredMerged.didAskForNotificationPermission).toBeUndefined();
    expect(restoredMerged.userTheme).toBe("dark");
    expect(restoredMerged.sidebarCollapsed).toBe(true);
  });

  test("desktop app_storage.json cleans all seat keys across multi-session runtime UI mutations (fresh machine)", () => {
    const homeDir = makeTempDir("tako-seat-appstorage-multi-fresh-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const storagePath = resolveDesktopAppStoragePath(homeDir, "linux");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf1", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");
    const mut1 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mut1.windowBounds = { width: 1200, height: 760 };
    writeFileSync(storagePath, JSON.stringify(mut1, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf2", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");

    const res1 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res1.restoredAppStorage).toBe(false);
    expect(res1.clearedAppStorage).toBe(true);
    expect(existsSync(storagePath)).toBe(false);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf3", "");
    prepareDesktopAppStorage(homeDir, stateDir, "", true, "linux");
    const mut2 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mut2.windowBounds = { width: 1024, height: 700 };
    writeFileSync(storagePath, JSON.stringify(mut2, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf4", "seat-u9@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u9@tako.local", true, "linux");
    const mut3 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mut3.panelLayout = "split";
    writeFileSync(storagePath, JSON.stringify(mut3, null, 2) + "\n");

    const res2 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res2.restoredAppStorage).toBe(false);
    expect(res2.clearedAppStorage).toBe(true);
    expect(existsSync(storagePath)).toBe(true);
    const cleaned = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    expect(cleaned["agy.onboarding.lastLoginUsername"]).toBeUndefined();
    expect(cleaned.autoCheckForUpdates).toBeUndefined();
    expect(cleaned["agy.onboarding.welcomeModalSeen"]).toBeUndefined();
    expect(cleaned["agy.onboarding.lastLoginIsGcpTos"]).toBeUndefined();
    expect(cleaned["ide-install-wizard-shown"]).toBeUndefined();
    expect(cleaned["jetski.onboarding.cloudResourceDisclosureSeen"]).toBeUndefined();
    expect(cleaned.didAskForNotificationPermission).toBeUndefined();
    expect(cleaned.windowBounds).toEqual({ width: 1024, height: 700 });
    expect(cleaned.panelLayout).toBe("split");
  });

  test("refuses untraced placeholder restore by default and isolates cross-TAKO_HOME receipts/locks", () => {
    const homeDir = makeTempDir("tako-seat-own-");
    const stateA = join(homeDir, "cfg-a", "agy-seat");
    const stateB = join(homeDir, "cfg-b", "agy-seat");

    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.ownedA", "a@tako");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.ownedA",
        takoToken: "sk-user-a",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 42,
        accountCode: "ultra-3",
      }),
    );

    expect(() => restorePersonalOrClearPlaceholder(homeDir, stateB)).toThrow(UntracedSeatPlaceholderError);
    expect(() =>
      validateSessionContinuity({ homeDir, stateDir: stateB, gatewayUrl: "https://seat.shiroha.tech", takoToken: "sk-user-b" }),
    ).toThrow(ForeignSeatOwnerError);
    expect(() =>
      validateSessionContinuity({ homeDir, stateDir: stateA, gatewayUrl: "https://seat.shiroha.tech", takoToken: "sk-different-user" }),
    ).toThrow(PendingSeatReceiptError);

    const proof = readSwitchProof({
      homeDir,
      stateDir: stateA,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-user-a",
    });
    expect(proof.leaseToken).toBe("ya29.tako-seat.ownedA");
    expect(proof.clientKind).toBe("agy-cli");
    expect(proof.leaseId).toBe(42);

    const lock = acquireSeatLock(homeDir);
    expect(() => acquireSeatLock(homeDir)).toThrow();
    lock.release();
    const lock2 = acquireSeatLock(homeDir);
    lock2.release();

    clearSeatReceipt(homeDir);
    const claimed = restorePersonalOrClearPlaceholder(homeDir, stateB, { claimUntraced: true });
    expect(claimed.clearedPlaceholders).toBe(3);
    expect(readSeatReceipt(homeDir)).toBeNull();
  });

  test("placeholder includes aicode_scope_sign_out_attempted_at and never backs up Antigravity 2.41+ null-token signout stub over personal backup", () => {
    const homeDir = makeTempDir("tako-seat-aicode-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const hubPath = join(homeDir, ".gemini", "jetski-standalone-oauth-token");
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });

    const realPersonal = JSON.stringify({ token: { access_token: "ya29.real-personal-hub", refresh_token: "1//real" } });
    writeFileSync(hubPath, realPersonal, "utf8");

    // 1. First seat session backs up real personal hub token and writes aicode_scope_sign_out_attempted_at
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.s1", "u@tako.local");
    const writtenPlaceholder = JSON.parse(readFileSync(hubPath, "utf8")) as Record<string, unknown>;
    expect(typeof writtenPlaceholder.aicode_scope_sign_out_attempted_at).toBe("number");
    expect(Number(writtenPlaceholder.aicode_scope_sign_out_attempted_at)).toBeGreaterThan(0);

    // 2. Simulate Antigravity 2.41.1 writing {"token": null, "aicode_scope_sign_out_attempted_at": ...}
    writeFileSync(hubPath, '{"token":null,"aicode_scope_sign_out_attempted_at":1798688439}\n', "utf8");

    // 3. Re-entering seat mode must NOT overwrite realPersonal backup with the null-token stub!
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.s2", "u@tako.local");
    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredHub).toBe(true);
    expect(readFileSync(hubPath, "utf8")).toBe(realPersonal);
  });
});
