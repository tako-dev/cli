import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSeat,
  buildSeatChildEnv,
  formatCanonicalHardwareId,
  formatRestorePersonalMessage,
  inspectPersonalGoogleAuth,
  restorePersonalOrClearPlaceholder,
  writePlaceholderTokens,
} from "../src/clients/agy-seat";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePersonalUnifiedLogin(homeDir: string, sessionBody: string) {
  const cliDir = join(homeDir, ".gemini", "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
  const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
  const personalUnified = JSON.stringify({
    token: { access_token: "ya29.real-personal", refresh_token: "1//real-personal-rt", token_type: "Bearer" },
    auth_method: "consumer",
    id_token_email: "personal@example.com",
    unified: true,
  });
  writeFileSync(unifiedPath, personalUnified, "utf8");
  writeFileSync(unifiedSessionPath, sessionBody, "utf8");
  return { unifiedPath, unifiedSessionPath, personalUnified };
}

function readUnifiedSessionBackup(stateDir: string): { rel: string; raw: string } | null {
  const manifestPath = join(stateDir, "personal-backup", "gemini-session-manifest.json");
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    files?: { cli_unified_session?: { backupRelPath?: string } };
  };
  const rel = manifest.files?.cli_unified_session?.backupRelPath;
  if (!rel) return null;
  const abs = join(stateDir, "personal-backup", rel);
  if (!existsSync(abs)) return null;
  return { rel, raw: readFileSync(abs, "utf8") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agy 1.6.3 unified oauth token & CA env support", () => {
  test("backs up, injects unified:true + empty session sidecar, and restores personal unified login cleanly", () => {
    const homeDir = makeTempDir("agy-unified-home-");
    const stateDir = makeTempDir("agy-unified-state-");
    const { unifiedPath, unifiedSessionPath, personalUnified } = writePersonalUnifiedLogin(homeDir, "session-personal-abc");

    const before = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(before.hasLivePersonalCliToken).toBe(true);
    expect(before.hasLivePersonalCliUnifiedToken).toBe(true);
    expect(before.hasLivePlaceholder).toBe(false);

    const written = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.unified123", "seat@tako.local");
    expect(written.personalBackedUp).toBe(true);
    expect(written.cliUnifiedTokenPath).toBe(unifiedPath);

    const injectedUnified = JSON.parse(readFileSync(unifiedPath, "utf8"));
    expect(injectedUnified.unified).toBe(true);
    expect(injectedUnified.token.access_token).toBe("ya29.tako-seat.unified123");
    expect(injectedUnified.id_token_email).toBe("seat@tako.local");
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("");

    const during = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(during.hasLivePlaceholder).toBe(true);
    expect(during.hasLivePersonalCliUnifiedToken).toBe(false);
    expect(during.hasBackupCliToken).toBe(true);

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("session-personal-abc");
  });

  test("clears unified token and empty session sidecar on fresh machine without residue", () => {
    const homeDir = makeTempDir("agy-unified-fresh-home-");
    const stateDir = makeTempDir("agy-unified-fresh-state-");
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.fresh456", "seat@tako.local");
    expect(existsSync(unifiedPath)).toBe(true);
    expect(existsSync(unifiedSessionPath)).toBe(true);

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.clearedPlaceholders).toBeGreaterThanOrEqual(3);
    expect(existsSync(unifiedPath)).toBe(false);
    expect(existsSync(unifiedSessionPath)).toBe(false);
  });

  test("rewritten unified session restores the personal original and keeps the only backup if that write fails", () => {
    const homeDir = makeTempDir("agy-unified-rewrite-home-");
    const stateDir = makeTempDir("agy-unified-rewrite-state-");
    const personalSession = "session-personal-abc";
    const { unifiedPath, unifiedSessionPath, personalUnified } = writePersonalUnifiedLogin(homeDir, personalSession);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.rewrite1", "seat@tako.local");
    expect(readUnifiedSessionBackup(stateDir)?.raw).toBe(personalSession);
    writeFileSync(unifiedSessionPath, "seat-rewrote-session", "utf8");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(restored.unifiedSessionRestored).toBe(true);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);
    expect(readUnifiedSessionBackup(stateDir)).toBeNull();
    expect(formatRestorePersonalMessage(restored, false)).toContain("无损恢复");

    const homeDir2 = makeTempDir("agy-unified-rewrite-fail-home-");
    const stateDir2 = makeTempDir("agy-unified-rewrite-fail-state-");
    const seeded = writePersonalUnifiedLogin(homeDir2, personalSession);
    writePlaceholderTokens(homeDir2, stateDir2, "ya29.tako-seat.rewrite2", "seat@tako.local");
    writeFileSync(seeded.unifiedSessionPath, "seat-rewrote-session", "utf8");
    const backupBeforeFailure = readUnifiedSessionBackup(stateDir2);
    expect(backupBeforeFailure?.raw).toBe(personalSession);
    rmSync(seeded.unifiedSessionPath);
    mkdirSync(seeded.unifiedSessionPath);

    expect(() => restorePersonalOrClearPlaceholder(homeDir2, stateDir2)).toThrow();
    expect(readUnifiedSessionBackup(stateDir2)?.raw).toBe(personalSession);
    expect(readUnifiedSessionBackup(stateDir2)?.rel).toBe(backupBeforeFailure?.rel);
    expect(existsSync(join(stateDir2, "personal-backup", "gemini-session-manifest.json"))).toBe(true);

    rmSync(seeded.unifiedSessionPath, { recursive: true, force: true });
    const retried = restorePersonalOrClearPlaceholder(homeDir2, stateDir2);
    expect(retried.unifiedSessionRestored).toBe(true);
    expect(retried.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(seeded.unifiedSessionPath, "utf8")).toBe(personalSession);
    expect(readFileSync(seeded.unifiedPath, "utf8")).toBe(seeded.personalUnified);
    expect(readUnifiedSessionBackup(stateDir2)).toBeNull();
    expect(formatRestorePersonalMessage(retried, false)).toContain("无损恢复");
  });

  test("a second inject does not replace the personal session backup with bytes written during the seat", () => {
    const homeDir = makeTempDir("agy-unified-reinject-home-");
    const stateDir = makeTempDir("agy-unified-reinject-state-");
    const personalSession = "session-personal-abc";
    const { unifiedPath, unifiedSessionPath, personalUnified } = writePersonalUnifiedLogin(homeDir, personalSession);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.once", "seat@tako.local");
    const firstBackup = readUnifiedSessionBackup(stateDir);
    expect(firstBackup?.raw).toBe(personalSession);
    writeFileSync(unifiedSessionPath, "seat-session-during-first-lease", "utf8");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.twice", "seat@tako.local");
    const secondBackup = readUnifiedSessionBackup(stateDir);
    expect(secondBackup?.rel).toBe(firstBackup?.rel);
    expect(secondBackup?.raw).toBe(personalSession);
    expect(secondBackup?.raw).not.toBe("seat-session-during-first-lease");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.unifiedSessionRestored).toBe(true);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);
    expect(formatRestorePersonalMessage(restored, false)).toContain("无损恢复");
  });

  test("fresh machine removes a seat-created session file after it is rewritten", () => {
    const homeDir = makeTempDir("agy-unified-fresh-rewrite-home-");
    const stateDir = makeTempDir("agy-unified-fresh-rewrite-state-");
    const unifiedSessionPath = join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified-session");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.fresh-rewrite", "seat@tako.local");
    expect(existsSync(unifiedSessionPath)).toBe(true);
    writeFileSync(unifiedSessionPath, "seat-created-then-rewritten", "utf8");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(existsSync(unifiedSessionPath)).toBe(false);
    expect(restored.unifiedSessionRestored).toBe(false);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(restored.clearedPlaceholders).toBeGreaterThanOrEqual(3);
    expect(formatRestorePersonalMessage(restored, false)).not.toContain("无损恢复");
  });

  test("keeping a new personal unified login does not overwrite the session or delete the only session backup", () => {
    const homeDir = makeTempDir("agy-unified-new-login-home-");
    const stateDir = makeTempDir("agy-unified-new-login-state-");
    const personalSession = "session-personal-abc";
    const { unifiedPath, unifiedSessionPath } = writePersonalUnifiedLogin(homeDir, personalSession);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.keep-new", "seat@tako.local");
    writeFileSync(unifiedSessionPath, "seat-session-left-in-place", "utf8");
    const newLogin = JSON.stringify({
      token: { access_token: "ya29.new-personal", refresh_token: "1//new-personal-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "new@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, newLogin, "utf8");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(readFileSync(unifiedPath, "utf8")).toBe(newLogin);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("seat-session-left-in-place");
    expect(restored.unifiedSessionRestored).toBe(false);
    expect(restored.unifiedSessionBackupRetained).toBe(true);
    expect(readUnifiedSessionBackup(stateDir)?.raw).toBe(personalSession);
    const message = formatRestorePersonalMessage(restored, false);
    expect(message).not.toContain("已无损恢复");
    expect(message).toContain("备份仍在");
  });

  test("a personal re-login between seat runs replaces the unified session backup", () => {
    const homeDir = makeTempDir("agy-unified-relogin-home-");
    const stateDir = makeTempDir("agy-unified-relogin-state-");
    const { unifiedPath, unifiedSessionPath } = writePersonalUnifiedLogin(homeDir, "session-personal-abc");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.relogin-1", "seat@tako.local");
    const relogin = JSON.stringify({
      token: { access_token: "ya29.relogin-personal", refresh_token: "1//relogin-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "relogin@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, relogin, "utf8");
    writeFileSync(unifiedSessionPath, "session-relogin-xyz", "utf8");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.relogin-2", "seat@tako.local");
    expect(readUnifiedSessionBackup(stateDir)?.raw).toBe("session-relogin-xyz");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.unifiedSessionRestored).toBe(true);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(unifiedPath, "utf8")).toBe(relogin);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("session-relogin-xyz");
  });

  test("buildSeatChildEnv injects AGY_CA_CERT, AGY_LLM_GATEWAY_CA_CERT, and AGY_CLI_FORCE_FILE_TOKEN_STORAGE", () => {
    const res = buildSeatChildEnv({}, "http://127.0.0.1:43210", "/tmp/ca.crt", "/tmp/ca-bundle.pem");
    expect(res.env.AGY_CA_CERT).toBe("/tmp/ca.crt");
    expect(res.env.AGY_LLM_GATEWAY_CA_CERT).toBe("/tmp/ca.crt");
    expect(res.env.SSL_CERT_FILE).toBe("/tmp/ca-bundle.pem");
    expect(res.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
  });

  test("formatCanonicalHardwareId matches exact Go/Rust cross-client SHA-256 vector and acquireSeat sends hardware metadata", async () => {
    expect(
      formatCanonicalHardwareId("darwin", "AABBCCDD-1122-3344-5566-77889900AABB", "MacA", "arm64"),
    ).toBe("hw-c296ccaaa8cea6ef0ec2e4511d0e0eb7");
    expect(formatCanonicalHardwareId("darwin", "", "MacA.local", "x64")).toBe("hw-363ae8cd3478e2b7b4cca5e642b31345");
    expect(
      formatCanonicalHardwareId("win32", "11111111-2222-3333-4444-555555555555", "PC", "x64"),
    ).toBe(formatCanonicalHardwareId("windows", "11111111-2222-3333-4444-555555555555", "PC", "amd64"));

    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          lease_id: 1, lease_token: "ya29.tako-seat.hw-test", account_code: "u20-test",
          account_email: "seat@tako.local", slot_no: 1, expires_at: "2027-01-26T00:00:00Z",
          remain_quota: 1000, remain_cny: 10, reused_existing: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    await acquireSeat(
      "https://seat.shiroha.tech",
      "sk-test",
      { client_kind: "agy-cli", client_os: "darwin", device_fingerprint: "tako-cli-fp" },
      mockFetch,
    );

    expect(typeof capturedBody?.device_hardware_id).toBe("string");
    expect(String(capturedBody?.device_hardware_id)).toMatch(/^hw-[0-9a-f]{32}$/);
    expect(typeof capturedBody?.device_name).toBe("string");
    expect(String(capturedBody?.device_name).length).toBeGreaterThan(0);
    expect(typeof capturedBody?.device_os_version).toBe("string");
  });
});
