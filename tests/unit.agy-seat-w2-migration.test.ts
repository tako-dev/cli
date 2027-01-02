import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  migrateLegacyBackupDir,
  migrateLegacyGeminiStateFiles,
  migrateLegacySeatState,
  personalBackupDir,
  readSeatReceiptState,
  seatStateFilePath,
  sha256Hex,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import { startResidentSeatDaemon } from "../src/clients/agy-seat/resident-daemon";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("Wave 2 follow-up: state-store migration unlink safety", () => {
  test("unreadable legacy files are never unlinked; manifest backups are verified before skip; corrupt legacy receipts keep diagnostics", () => {
    if (process.platform === "win32") return;
    if (typeof process.getuid === "function" && process.getuid() === 0) return;

    // (a) unreadable legacy .bak must be preserved
    const rootA = makeTempDir("tako-w2f-unreadable-bak-");
    const stateA = join(rootA, "state");
    mkdirSync(join(stateA, "backup"), { recursive: true });
    const unreadableBak = join(stateA, "backup", "antigravity-oauth-token.bak");
    writeFileSync(unreadableBak, '{"token":{"access_token":"ya29.preserve"}}', "utf8");
    chmodSync(unreadableBak, 0o000);
    try {
      migrateLegacyBackupDir(stateA);
      expect(existsSync(unreadableBak)).toBe(true);
    } finally {
      chmodSync(unreadableBak, 0o600);
    }

    // (b) manifest claims backedUp but backup hash is stale/missing -> re-backup before unlink
    const rootB = makeTempDir("tako-w2f-badmanifest-");
    const stateB = join(rootB, "state");
    const backupDirB = join(stateB, "backup");
    mkdirSync(backupDirB, { recursive: true });
    const legacyB = join(backupDirB, "antigravity-oauth-token.bak");
    const legacyContent = '{"token":{"access_token":"ya29.real-legacy"}}';
    writeFileSync(legacyB, legacyContent, "utf8");
    const newDirB = personalBackupDir(stateB);
    mkdirSync(newDirB, { recursive: true });
    writeFileSync(join(newDirB, "gemini-session-manifest.json"), JSON.stringify({
      version: 1,
      provider: "gemini",
      files: {
        cli_token: {
          existedBefore: true,
          backedUp: true,
          backupRelPath: "sessions/migrated-legacy/antigravity-oauth-token.bak",
          backupHash: sha256Hex("stale-corrupt-original"),
        },
      },
    }), "utf8");
    migrateLegacyBackupDir(stateB);
    expect(existsSync(legacyB)).toBe(false);
    const manifestB = JSON.parse(readFileSync(join(newDirB, "gemini-session-manifest.json"), "utf8")) as {
      files: Record<string, { backupRelPath: string; backupHash: string }>;
    };
    const verifiedPath = join(newDirB, manifestB.files.cli_token.backupRelPath);
    expect(readFileSync(verifiedPath, "utf8")).toBe(legacyContent);
    expect(manifestB.files.cli_token.backupHash).toBe(sha256Hex(legacyContent));

    // (c) manifest backup valid -> legacy .bak is unlinked without rewriting the verified backup
    const rootC = makeTempDir("tako-w2f-goodmanifest-");
    const stateC = join(rootC, "state");
    const backupDirC = join(stateC, "backup");
    mkdirSync(backupDirC, { recursive: true });
    const legacyC = join(backupDirC, "antigravity-oauth-token.bak");
    writeFileSync(legacyC, '{"token":{"access_token":"ya29.duplicate-copy"}}', "utf8");
    const newDirC = personalBackupDir(stateC);
    mkdirSync(join(newDirC, "sessions", "migrated-legacy"), { recursive: true });
    const goodBackupContent = '{"token":{"access_token":"ya29.verified-original"}}';
    writeFileSync(join(newDirC, "sessions", "migrated-legacy", "antigravity-oauth-token.bak"), goodBackupContent, "utf8");
    writeFileSync(join(newDirC, "gemini-session-manifest.json"), JSON.stringify({
      version: 1,
      provider: "gemini",
      files: {
        cli_token: {
          existedBefore: true,
          backedUp: true,
          backupRelPath: "sessions/migrated-legacy/antigravity-oauth-token.bak",
          backupHash: sha256Hex(goodBackupContent),
        },
      },
    }), "utf8");
    migrateLegacyBackupDir(stateC);
    expect(existsSync(legacyC)).toBe(false);
    expect(readFileSync(join(newDirC, "sessions", "migrated-legacy", "antigravity-oauth-token.bak"), "utf8")).toBe(goodBackupContent);

    // (d) corrupt legacy session receipt with no state.json preserves corrupt diagnostics
    const rootD = makeTempDir("tako-w2f-corrupt-session-");
    const homeD = join(rootD, "home");
    mkdirSync(join(homeD, ".gemini"), { recursive: true });
    const legSessionD = join(homeD, ".gemini", ".tako-seat-gemini-session.json");
    writeFileSync(legSessionD, "{not-valid-json", "utf8");
    migrateLegacySeatState(homeD, join(homeD, ".tako", "agy-seat"));
    expect(readSeatReceiptState(homeD).status).toBe("corrupt");
    expect(existsSync(seatStateFilePath(homeD)) || existsSync(legSessionD)).toBe(true);

    // (e) unreadable legacy session file is preserved and no state.json is fabricated
    const rootE = makeTempDir("tako-w2f-unreadable-session-");
    const homeE = join(rootE, "home");
    mkdirSync(join(homeE, ".gemini"), { recursive: true });
    const legSessionE = join(homeE, ".gemini", ".tako-seat-gemini-session.json");
    writeFileSync(legSessionE, JSON.stringify({
      owner: sha256Hex("o"), gateway: sha256Hex("g"), token_hash: sha256Hex("t"), identity: sha256Hex("i"),
      client_kind: "agy-cli", device_fingerprint: "fp", lease_id: 1,
    }), "utf8");
    chmodSync(legSessionE, 0o000);
    try {
      migrateLegacyGeminiStateFiles(homeE);
      expect(existsSync(legSessionE)).toBe(true);
      expect(existsSync(seatStateFilePath(homeE))).toBe(false);
    } finally {
      chmodSync(legSessionE, 0o600);
    }
  });

  test("corrupt legacy receipts are preserved when state.json cannot absorb them (live bridge record or existing bridge-only state)", () => {
    // (a) corrupt legacy session + live legacy bridge record (dirty=true), no state.json:
    //     migration writes shared_bridge into state.json but must NOT unlink the corrupt legSession.
    const rootF = makeTempDir("tako-w2f-corrupt-session-live-bridge-");
    const homeF = join(rootF, "home");
    mkdirSync(join(homeF, ".gemini"), { recursive: true });
    const legSessionF = join(homeF, ".gemini", ".tako-seat-gemini-session.json");
    writeFileSync(legSessionF, "{not-valid-json", "utf8");
    const legBridgeF = join(homeF, ".gemini", ".tako-seat-gemini-bridge.json");
    writeFileSync(legBridgeF, JSON.stringify({
      version: 1,
      instance_id: "legacy-bridge-instance",
      pid: process.pid,
      control_port: 43123,
      bridge_secret: "legacy-bridge-secret",
      proxy_url: "http://127.0.0.1:43124",
    }), "utf8");
    migrateLegacyGeminiStateFiles(homeF);
    expect(existsSync(seatStateFilePath(homeF))).toBe(true);
    expect(existsSync(legSessionF)).toBe(true);

    // (b) pre-existing state.json without a receipt (only shared_bridge) + corrupt legSession:
    //     the corrupt legSession must be kept rather than silently unlinked.
    const rootG = makeTempDir("tako-w2f-corrupt-session-existing-bridge-state-");
    const homeG = join(rootG, "home");
    mkdirSync(join(homeG, ".gemini"), { recursive: true });
    const legSessionG = join(homeG, ".gemini", ".tako-seat-gemini-session.json");
    writeFileSync(legSessionG, "{not-valid-json", "utf8");
    const stateG = seatStateFilePath(homeG);
    mkdirSync(dirname(stateG), { recursive: true });
    writeFileSync(stateG, JSON.stringify({
      version: 2,
      shared_bridge: {
        version: 1,
        instance_id: "existing-bridge-instance",
        pid: 999999,
        control_port: 43223,
        bridge_secret: "existing-bridge-secret",
        proxy_url: "http://127.0.0.1:43224",
      },
    }), "utf8");
    migrateLegacyGeminiStateFiles(homeG);
    expect(existsSync(legSessionG)).toBe(true);
  });

  test("unreadable existing state.json is treated as corrupt and preserves legacy session files", () => {
    if (process.platform === "win32") return;
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    const rootH = makeTempDir("tako-w2f-unreadable-state-");
    const homeH = join(rootH, "home");
    mkdirSync(join(homeH, ".gemini"), { recursive: true });
    const legSessionH = join(homeH, ".gemini", ".tako-seat-gemini-session.json");
    writeFileSync(legSessionH, JSON.stringify({
      owner: sha256Hex("o"), gateway: sha256Hex("g"), token_hash: sha256Hex("t"), identity: sha256Hex("i"),
      client_kind: "agy-cli", device_fingerprint: "fp", lease_id: 1,
    }), "utf8");
    const stateH = seatStateFilePath(homeH);
    mkdirSync(dirname(stateH), { recursive: true });
    writeFileSync(stateH, JSON.stringify({ version: 2 }), "utf8");
    chmodSync(stateH, 0o000);
    try {
      migrateLegacyGeminiStateFiles(homeH);
      expect(existsSync(legSessionH)).toBe(true);
    } finally {
      chmodSync(stateH, 0o600);
    }
  });
});

describe("Wave 2 follow-up: resident daemon shutdown memoization", () => {
  test("concurrent shutdown() calls invoke onExit and shutdown log only once", async () => {
    const home = makeTempDir("tako-w2f-shutdown-");
    const stateDir = join(home, "state");
    const tokenFile = join(home, "token.txt");
    writeFileSync(tokenFile, "sk-shutdown-test\n", { mode: 0o600 });
    const logs: string[] = [];
    let exitCalls = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/leases/acquire")) {
        return new Response(JSON.stringify({
          lease_id: 101,
          provider: "gemini",
          lease_token: "ya29.tako-seat.shutdown-lease",
          account_code: "acct",
          account_email: "a@example.com",
          slot_no: 1,
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
          remain_cny: 10,
        }), { status: 200 });
      }
      if (url.endsWith("/api/v1/leases/release")) {
        return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--state-dir", stateDir, "--token-file", tokenFile, "--no-placeholders"]),
      {
        token: "sk-shutdown-test",
        tokenSource: "flag:--token",
        gatewayUrl: "http://127.0.0.1:9",
        takoDir: join(home, ".tako"),
        homeDir: home,
        stateDir,
      },
      { fetchFn: mockFetch, registerSignals: false, log: (m) => logs.push(m), onExit: () => { exitCalls += 1; } },
    );
    await Promise.all([handle.shutdown("one"), handle.shutdown("two")]);
    await handle.shutdown("three");
    expect(exitCalls).toBe(1);
    expect(logs.filter((m) => m.startsWith("shutting down")).length).toBe(1);
  });
});
