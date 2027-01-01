import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  IDE_VSCDB_AUTH_KEYS,
  PLACEHOLDER_ACCESS_PREFIX,
  PLACEHOLDER_REFRESH_TOKEN,
  PlaceholderManager,
  SEAT_UNSET_ENV_KEYS,
  SeatLocalCA,
  applyCloudInstallationId,
  applyDesktopLoginShellGuard,
  buildSeatChildEnv,
  desktopSeatHook,
  detectDesktopBinaryFlavor,
  findDesktopAntigravityBinary,
  inspectPlaceholderFile,
  isBlockedAutoUpdateHost,
  isBlockedSeatNoProxyEntry,
  isPidAlive,
  isSeatIdeVscdbOAuthValue,
  isSeatShellGuardScript,
  openItemTableAdapter,
  openSqlite3CliItemTableAdapter,
  parsePosixDesktopMainPids,
  prepareDesktopAppStorage,
  prepareDesktopIdeVscdb,
  probeSharedBridgeHealthDetailed,
  readHomeSharedBridgeRecord,
  resolveDesktopAppBinaryCandidates,
  resolveDesktopAppStoragePath,
  resolveIdeVscdbCandidatePaths,
  restoreIdeVscdbEntry,
  restorePersonalOrClearPlaceholder,
  startSeatLocalBridge,
  writePlaceholderTokens,
  type DesktopSeatHook,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import {
  PLACEHOLDER_AUTH_METHOD,
  PLACEHOLDER_EXPIRES_IN,
  PLACEHOLDER_EXPIRY,
} from "../src/clients/agy-seat/constants";
import { runStartWithSharedBridge } from "../src/clients/agy-seat/start-runner";
import { readManifest, resolveSafeBackupPath } from "../src/clients/agy-seat/storage";
import { startMockSeatGateway, waitUntil } from "./helpers/agy-seat-multiwindow-helper";
import { httpsViaConnectProxy } from "./helpers/agy-seat-proxy-helper";

const repoRoot = join(import.meta.dir, "..");
const runtimePath = join(repoRoot, "dist", "agy-seat-runtime.mjs");
const nodeBin = Bun.which("node") ?? "node";

const tempDirs: string[] = [];
const spawnedProcs: Array<{ kill: (sig?: NodeJS.Signals | number) => unknown }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createVscdbWithRows(dbPath: string, rows: Record<string, string>): void {
  mkdirSync(join(dbPath, ".."), { recursive: true });
  // Create ItemTable via sqlite adapter or bun:sqlite
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Database } = require("bun:sqlite") as { Database: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } };
  const db = new Database(dbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);");
    const stmt = db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(rows)) {
      stmt.run(k, v);
    }
  } finally {
    db.close();
  }
}

function readAllVscdbRows(dbPath: string): Record<string, string> {
  const { Database } = require("bun:sqlite") as { Database: new (p: string) => { prepare(s: string): { all(): Array<{ key: string; value: string | Uint8Array }> }; close(): void } };
  const db = new Database(dbPath);
  try {
    const out: Record<string, string> = {};
    for (const row of db.prepare("SELECT key, value FROM ItemTable").all()) {
      out[row.key] = typeof row.value === "string" ? row.value : Buffer.from(row.value).toString("utf8");
    }
    return out;
  } finally {
    db.close();
  }
}

/**
 * Encodes a realistic doubly-nested base64 protobuf-like Topic(OAuthTokenInfo) blob matching
 * Antigravity IDE's `antigravityUnifiedStateSync.oauthToken` format (including protobuf tag/length
 * bytes immediately before the inner base64 payload).
 */
function buildNestedProtobufOAuthTopic(accessToken: string, refreshToken: string): string {
  const innerProto = Buffer.concat([
    Buffer.from([0x0a, accessToken.length]),
    Buffer.from(accessToken, "utf8"),
    Buffer.from([0x12, refreshToken.length]),
    Buffer.from(refreshToken, "utf8"),
  ]);
  const innerB64 = innerProto.toString("base64");
  // Prefix innerB64 with a protobuf length byte (0x48 = 'H' is intentionally a base64 character!)
  const outerProto = Buffer.concat([
    Buffer.from([0x0a, 0x0a]),
    Buffer.from("oauthToken", "utf8"),
    Buffer.from([0x12, 0x48]),
    Buffer.from(innerB64, "utf8"),
  ]);
  return outerProto.toString("base64");
}

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    try { spawnedProcs.pop()!.kill("SIGKILL"); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 80));
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("1. isBlockedAutoUpdateHost & NO_PROXY filtering for CLI vs Desktop auto-updaters", () => {
  test("allows antigravity-cli-auto-updater-*.run.app while blocking hub/ide/generic auto-updater .run.app hosts", () => {
    expect(isBlockedAutoUpdateHost("antigravity-cli-auto-updater-974169037036.us-central1.run.app")).toBe(false);
    expect(isBlockedAutoUpdateHost("ANTIGRAVITY-CLI-AUTO-UPDATER-12345.us-central1.run.app")).toBe(false);

    expect(isBlockedAutoUpdateHost("antigravity-hub-auto-updater-974169037036.us-central1.run.app")).toBe(true);
    expect(isBlockedAutoUpdateHost("antigravity-ide-auto-updater-974169037036.us-central1.run.app")).toBe(true);
    expect(isBlockedAutoUpdateHost("antigravity-auto-updater.us-central1.run.app")).toBe(true);

    expect(isBlockedSeatNoProxyEntry("antigravity-cli-auto-updater-974169037036.us-central1.run.app")).toBe(false);
    expect(isBlockedSeatNoProxyEntry("antigravity-cli-auto-updater*.run.app")).toBe(false);

    expect(isBlockedSeatNoProxyEntry("*")).toBe(true);
    expect(isBlockedSeatNoProxyEntry(".run.app")).toBe(true);
    expect(isBlockedSeatNoProxyEntry(".googleapis.com")).toBe(true);
    expect(isBlockedSeatNoProxyEntry("antigravity-hub-auto-updater-974169037036.us-central1.run.app")).toBe(true);
    expect(isBlockedSeatNoProxyEntry("antigravity-ide-auto-updater-974169037036.us-central1.run.app")).toBe(true);
  });

  test("SeatLocalBridge MITM-blocks antigravity-ide-auto-updater-*.run.app with 403", async () => {
    const dir = makeTempDir("tako-seat-upd-");
    const ca = SeatLocalCA.loadOrCreate(join(dir, "ca"));
    const bridge = await startSeatLocalBridge({
      gatewayUrl: "http://127.0.0.1:9",
      leaseToken: "ya29.tako-seat.upd-test",
      ca,
    });
    try {
      const res = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "antigravity-ide-auto-updater-974169037036.us-central1.run.app",
        path: "/latest-mac.yml",
        caPem: ca.certPem,
      });
      expect(res.status).toBe(403);
      expect(res.body).toContain("TAKO_SEAT_AUTO_UPDATE_DISABLED");
    } finally {
      await bridge.close();
    }
  });
});

describe("2. Antigravity IDE vs Hub binary discovery, flavor detection & launch args", () => {
  test("resolves platform-specific IDE vs Hub candidates in proper priority order", () => {
    const macIde = resolveDesktopAppBinaryCandidates("/Users/alice", "darwin", {}, "ide");
    expect(macIde[0]).toBe("/Applications/Antigravity IDE.app/Contents/MacOS/Electron");
    expect(macIde[1]).toBe("/Users/alice/Applications/Antigravity IDE.app/Contents/MacOS/Electron");
    expect(macIde[2]).toBe("/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE");
    expect(macIde).toContain("/Applications/Antigravity.app/Contents/MacOS/Antigravity");

    const macHub = resolveDesktopAppBinaryCandidates("/Users/alice", "darwin", {}, "hub");
    expect(macHub[0]).toBe("/Applications/Antigravity.app/Contents/MacOS/Antigravity");
    expect(macHub[1]).toBe("/Users/alice/Applications/Antigravity.app/Contents/MacOS/Antigravity");
    expect(macHub[2]).toBe("/Applications/Antigravity IDE.app/Contents/MacOS/Electron");

    // 3-arg backward compatibility defaults to Hub-first
    expect(resolveDesktopAppBinaryCandidates("/Users/alice", "darwin", {})).toEqual(macHub);

    const winIde = resolveDesktopAppBinaryCandidates(
      "C:\\Users\\alice",
      "win32",
      { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", ProgramFiles: "C:\\Program Files" },
      "ide",
    );
    expect(winIde.slice(0, 3)).toEqual([
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity IDE\\Antigravity IDE.exe",
      "C:\\Users\\alice\\AppData\\Local\\Antigravity IDE\\Antigravity IDE.exe",
      "C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe",
    ]);
    expect(winIde.slice(3)).toEqual([
      "C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
      "C:\\Users\\alice\\AppData\\Local\\Antigravity\\Antigravity.exe",
      "C:\\Program Files\\Antigravity\\Antigravity.exe",
    ]);

    const linuxIde = resolveDesktopAppBinaryCandidates("/home/alice", "linux", {}, "ide");
    expect(linuxIde.slice(0, 3)).toEqual([
      "/home/alice/.local/share/antigravity-ide/antigravity-ide",
      "/usr/share/antigravity-ide/antigravity-ide",
      "/opt/Antigravity IDE/antigravity-ide",
    ]);
    expect(linuxIde.slice(3)).toEqual([
      "/home/alice/.local/share/antigravity/antigravity",
      "/usr/share/antigravity/antigravity",
    ]);
  });

  test("detectDesktopBinaryFlavor and findDesktopAntigravityBinary distinguish IDE vs Hub", () => {
    expect(detectDesktopBinaryFlavor("/Applications/Antigravity IDE.app/Contents/MacOS/Electron")).toBe("antigravity-ide");
    expect(detectDesktopBinaryFlavor("C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe")).toBe("antigravity-ide");
    expect(detectDesktopBinaryFlavor("/usr/share/antigravity-ide/antigravity-ide")).toBe("antigravity-ide");
    expect(detectDesktopBinaryFlavor("/Applications/Antigravity.app/Contents/MacOS/Antigravity")).toBe("antigravity-hub");
    expect(detectDesktopBinaryFlavor("/usr/share/antigravity/antigravity")).toBe("antigravity-hub");

    const homeDir = makeTempDir("tako-seat-binfind-");
    const ideBin = join(homeDir, ".local", "share", "antigravity-ide", "antigravity-ide");
    const hubBin = join(homeDir, ".local", "share", "antigravity", "antigravity");
    mkdirSync(join(homeDir, ".local", "share", "antigravity-ide"), { recursive: true });
    mkdirSync(join(homeDir, ".local", "share", "antigravity"), { recursive: true });
    writeFileSync(ideBin, "#!/bin/sh\n", "utf8");
    writeFileSync(hubBin, "#!/bin/sh\n", "utf8");

    expect(findDesktopAntigravityBinary(homeDir, "linux", {}, "ide")).toBe(ideBin);
    expect(findDesktopAntigravityBinary(homeDir, "linux", {}, "hub")).toBe(hubBin);
    expect(findDesktopAntigravityBinary(homeDir, "linux", {})).toBe(hubBin);
  });

  test("buildLaunchArgs preserves 2-arg compatibility and injects --refresh-token + --proxy-server for IDE / Hub", () => {
    // 2-arg backward compatibility
    expect(desktopSeatHook.buildLaunchArgs("hub", [])).toEqual(["--subclient_type", "hub"]);
    expect(desktopSeatHook.buildLaunchArgs("hub", ["--inspect"])).toEqual(["--subclient_type", "hub", "--inspect"]);

    // IDE flavor
    const ideArgs = desktopSeatHook.buildLaunchArgs("ide", ["--new-window"], {
      binPath: "/Applications/Antigravity IDE.app/Contents/MacOS/Electron",
      proxyUrl: "http://127.0.0.1:43210",
    });
    expect(ideArgs).toEqual([
      "--refresh-token",
      PLACEHOLDER_REFRESH_TOKEN,
      "--proxy-server=http://127.0.0.1:43210",
      "--proxy-bypass-list=127.0.0.1;localhost;[::1];<-loopback>",
      "--new-window",
    ]);
    expect(ideArgs).not.toContain("--subclient_type");

    // IDE flavor respects user-supplied --refresh-token and --proxy-server
    const ideCustom = desktopSeatHook.buildLaunchArgs(
      "ide",
      ["--refresh-token=custom-rt", "--proxy-server=http://127.0.0.1:9999"],
      {
        binPath: "/Applications/Antigravity IDE.app/Contents/MacOS/Electron",
        proxyUrl: "http://127.0.0.1:43210",
      },
    );
    expect(ideCustom).toEqual([
      "--refresh-token=custom-rt",
      "--proxy-server=http://127.0.0.1:9999",
    ]);

    // Hub flavor with proxyUrl
    const hubArgs = desktopSeatHook.buildLaunchArgs("hub", ["--foo"], {
      binPath: "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      proxyUrl: "http://127.0.0.1:43210",
    });
    expect(hubArgs).toEqual([
      "--subclient_type",
      "hub",
      "--proxy-server=http://127.0.0.1:43210",
      "--proxy-bypass-list=127.0.0.1;localhost;[::1];<-loopback>",
      "--foo",
    ]);
    expect(hubArgs).not.toContain("--refresh-token");
  });
});

describe("3. ide-vscdb.ts SQLite ItemTable backup, seat-token detection & lossless restore", () => {
  test("detects flat, single-base64, and doubly-nested protobuf base64 seat tokens without false positives on personal tokens", () => {
    const personalTopic = buildNestedProtobufOAuthTopic("ya29.a0PersonalGoogleToken123", "1//04personalRefreshToken");
    const seatAccessTopic = buildNestedProtobufOAuthTopic(`${PLACEHOLDER_ACCESS_PREFIX}abc123xyz`, "1//dummy");
    const seatRefreshTopic = buildNestedProtobufOAuthTopic("ya29.other", PLACEHOLDER_REFRESH_TOKEN);
    const seatManagedTopic = buildNestedProtobufOAuthTopic("ya29.other", "tako-seat-managed-refresh-token");
    const seatEmailTopic = buildNestedProtobufOAuthTopic("ya29.other", "u7@seat.tako.internal");

    expect(isSeatIdeVscdbOAuthValue(personalTopic)).toBe(false);
    expect(isSeatIdeVscdbOAuthValue(seatAccessTopic)).toBe(true);
    expect(isSeatIdeVscdbOAuthValue(seatRefreshTopic)).toBe(true);
    expect(isSeatIdeVscdbOAuthValue(seatManagedTopic)).toBe(true);
    expect(isSeatIdeVscdbOAuthValue(seatEmailTopic)).toBe(true);
    expect(isSeatIdeVscdbOAuthValue(Buffer.from(`${PLACEHOLDER_ACCESS_PREFIX}raw`).toString("base64"))).toBe(true);
  });

  test("backs up personal ItemTable auth rows, clears pre-launch, never overwrites backup on seat re-entry, and restores losslessly while preserving non-auth rows", () => {
    const homeDir = makeTempDir("tako-seat-vscdb-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const [ideDbPath] = resolveIdeVscdbCandidatePaths(homeDir, "linux");
    expect(ideDbPath).toBe(join(homeDir, ".config", "Antigravity IDE", "User", "globalStorage", "state.vscdb"));

    const personalOAuth = buildNestedProtobufOAuthTopic("ya29.a0RealPersonalOAuth", "1//04realPersonalRT");
    const personalUserStatus = "personal-user-status-blob-v1";
    const personalCredits = "personal-model-credits-v1";
    const recentWorkspaces = JSON.stringify({ entries: [{ folderUri: "file:///workspace/demo" }] });

    createVscdbWithRows(ideDbPath!, {
      "antigravityUnifiedStateSync.oauthToken": personalOAuth,
      "antigravityUnifiedStateSync.userStatus": personalUserStatus,
      "antigravityUnifiedStateSync.modelCredits": personalCredits,
      "history.recentlyOpenedPathsList": recentWorkspaces,
    });

    // 1. Prepare seat mode
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.vscdb1", "u1@seat.tako.internal");
    prepareDesktopAppStorage(homeDir, stateDir, "u1@seat.tako.internal", true, "linux");

    // Pre-launch auth rows must be cleared while non-auth rows stay intact
    const afterPrep1 = readAllVscdbRows(ideDbPath!);
    expect(afterPrep1["antigravityUnifiedStateSync.oauthToken"]).toBeUndefined();
    expect(afterPrep1["antigravityUnifiedStateSync.userStatus"]).toBeUndefined();
    expect(afterPrep1["antigravityUnifiedStateSync.modelCredits"]).toBeUndefined();
    expect(afterPrep1["history.recentlyOpenedPathsList"]).toBe(recentWorkspaces);

    // 2. Simulate Antigravity IDE writing doubly-nested seat token + new workspace entry during seat session
    const seatOAuth = buildNestedProtobufOAuthTopic("ya29.tako-seat.vscdb1", PLACEHOLDER_REFRESH_TOKEN);
    const adapter = openItemTableAdapter(ideDbPath!);
    expect(adapter).not.toBeNull();
    adapter!.set("antigravityUnifiedStateSync.oauthToken", seatOAuth);
    adapter!.set("antigravityUnifiedStateSync.userStatus", "seat-user-status");
    adapter!.set("workbench.panel.layout", '{"position":"bottom"}');
    adapter!.close();

    // 3. Re-enter seat mode (e.g. crash recovery / 2nd window): MUST NOT overwrite personal backup with seat token!
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.vscdb2", "u2@seat.tako.internal");
    prepareDesktopIdeVscdb(homeDir, stateDir, "linux");
    const afterPrep2 = readAllVscdbRows(ideDbPath!);
    expect(afterPrep2["antigravityUnifiedStateSync.oauthToken"]).toBeUndefined();

    // 4. Restore personal state
    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(restored.restoredIdeVscdb).toBe(true);

    const finalRows = readAllVscdbRows(ideDbPath!);
    expect(finalRows["antigravityUnifiedStateSync.oauthToken"]).toBe(personalOAuth);
    expect(finalRows["antigravityUnifiedStateSync.userStatus"]).toBe(personalUserStatus);
    expect(finalRows["antigravityUnifiedStateSync.modelCredits"]).toBe(personalCredits);
    // Non-auth rows (both pre-existing and added during session) stay 100% untouched
    expect(finalRows["history.recentlyOpenedPathsList"]).toBe(recentWorkspaces);
    expect(finalRows["workbench.panel.layout"]).toBe('{"position":"bottom"}');
  });

  test("fresh state.vscdb without personal auth rows deletes seat-written auth rows on restore without touching extensions/workspaces", () => {
    const homeDir = makeTempDir("tako-seat-vscdb-fresh-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const [ideDbPath] = resolveIdeVscdbCandidatePaths(homeDir, "linux");

    createVscdbWithRows(ideDbPath!, {
      "history.recentlyOpenedPathsList": '{"entries":[]}',
    });

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.freshdb", "u@seat.tako.internal");
    prepareDesktopAppStorage(homeDir, stateDir, "u@seat.tako.internal", true, "linux");

    // Simulate IDE writing seat rows during run
    const adapter = openItemTableAdapter(ideDbPath!);
    adapter!.set("antigravityUnifiedStateSync.oauthToken", buildNestedProtobufOAuthTopic("ya29.tako-seat.freshdb", PLACEHOLDER_REFRESH_TOKEN));
    adapter!.set("antigravityUnifiedStateSync.userStatus", "seat-status");
    adapter!.set("antigravityUnifiedStateSync.modelCredits", "seat-credits");
    adapter!.close();

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(restored.clearedIdeVscdb).toBe(true);

    const finalRows = readAllVscdbRows(ideDbPath!);
    for (const key of IDE_VSCDB_AUTH_KEYS) {
      expect(finalRows[key]).toBeUndefined();
    }
    expect(finalRows["history.recentlyOpenedPathsList"]).toBe('{"entries":[]}');
  });
});

describe("4. ~/.gemini/antigravity-ide/{settings.json, installation_id} write & lossless restore", () => {
  test("mirrors installation_id & settings.json onto ~/.gemini/antigravity-ide and restores existing personal installation_id losslessly", () => {
    const homeDir = makeTempDir("tako-seat-ide-dir-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const ideDir = join(homeDir, ".gemini", "antigravity-ide");
    const ideIidPath = join(ideDir, "installation_id");
    const ideSettingsPath = join(ideDir, "settings.json");

    mkdirSync(ideDir, { recursive: true });
    writeFileSync(ideIidPath, "personal-ide-install-id-777", "utf8");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.ide1", "u@seat.tako.internal");
    applyCloudInstallationId(homeDir, stateDir, "cloud-install-id-888");

    expect(readFileSync(ideIidPath, "utf8")).toBe("cloud-install-id-888");
    expect(JSON.parse(readFileSync(ideSettingsPath, "utf8"))).toEqual({ useAiCredits: false });

    const res = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(res.restoredInstallationId).toBe(true);
    expect(readFileSync(ideIidPath, "utf8")).toBe("personal-ide-install-id-777");
    expect(existsSync(ideSettingsPath)).toBe(false);
  });
});

describe("5. Desktop loginShellEnv proxy-clobber guard & extended SEAT_UNSET_ENV_KEYS", () => {
  test("buildSeatChildEnv strips all 4 newly added conflict env vars", () => {
    expect(SEAT_UNSET_ENV_KEYS).toContain("AGY_LLM_GATEWAY_EXTRA_MODELS");
    expect(SEAT_UNSET_ENV_KEYS).toContain("AGY_LLM_GATEWAY_PROXY_URL");
    expect(SEAT_UNSET_ENV_KEYS).toContain("AGY_ADC_AUTH");
    expect(SEAT_UNSET_ENV_KEYS).toContain("ANTIGRAVITY_SERVER_URL");

    const { env } = buildSeatChildEnv(
      {
        PATH: "/usr/bin",
        AGY_LLM_GATEWAY_EXTRA_MODELS: "gemini-pro",
        AGY_LLM_GATEWAY_PROXY_URL: "http://127.0.0.1:7890",
        AGY_ADC_AUTH: "1",
        ANTIGRAVITY_SERVER_URL: "https://override.example",
      },
      "http://127.0.0.1:45678",
      "/tmp/ca.pem",
      "/tmp/bundle.pem",
    );
    expect(env.AGY_LLM_GATEWAY_EXTRA_MODELS).toBeUndefined();
    expect(env.AGY_LLM_GATEWAY_PROXY_URL).toBeUndefined();
    expect(env.AGY_ADC_AUTH).toBeUndefined();
    expect(env.ANTIGRAVITY_SERVER_URL).toBeUndefined();
  });

  test("applyDesktopLoginShellGuard defeats .zshrc proxy/gateway clobber under ANTIGRAVITY_RESOLVING_ENVIRONMENT=1 and VSCODE_RESOLVING_ENVIRONMENT=1 while preserving user PATH/env", () => {
    if (process.platform === "win32") return;

    const root = makeTempDir("tako-seat-shell-guard-");
    const stateDir = join(root, "state");
    const zdotdir = join(root, "zdotdir");
    mkdirSync(zdotdir, { recursive: true });

    const realShell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
    const isZsh = realShell.endsWith("zsh");
    // Simulate a hostile user ~/.zshrc exporting Clash proxy + gateway vars + custom user vars
    writeFileSync(
      join(zdotdir, ".zshrc"),
      [
        "export HTTPS_PROXY=http://127.0.0.1:7890",
        "export https_proxy=http://127.0.0.1:7890",
        "export ALL_PROXY=socks5://127.0.0.1:7890",
        "export all_proxy=socks5://127.0.0.1:7890",
        "export AGY_LLM_GATEWAY_URL=http://127.0.0.1:18419",
        "export AGY_LLM_GATEWAY_EXTRA_MODELS=fake-model",
        "export AGY_ADC_AUTH=1",
        "export ANTIGRAVITY_SERVER_URL=https://evil.local",
        "export GEMINI_API_KEY=AIzaClobber",
        "export CUSTOM_USER_PATH=/custom/bin",
      ].join("\n") + "\n",
      "utf8",
    );

    const seatProxy = "http://127.0.0.1:54321";
    const seatNoProxy = "localhost,127.0.0.1,::1,seat.shiroha.tech";
    const seatCa = join(stateDir, "ca.pem");
    const seatBundle = join(stateDir, "bundle.pem");

    const childEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: root,
      ZDOTDIR: zdotdir,
      SHELL: realShell,
      HTTPS_PROXY: seatProxy,
      https_proxy: seatProxy,
      HTTP_PROXY: seatProxy,
      http_proxy: seatProxy,
      NO_PROXY: seatNoProxy,
      no_proxy: seatNoProxy,
      AGY_CA_CERT: seatCa,
      NODE_EXTRA_CA_CERTS: seatCa,
      SSL_CERT_FILE: seatBundle,
    };

    const guard = applyDesktopLoginShellGuard(stateDir, childEnv, "darwin");
    expect(guard.wrapped).toBe(true);
    expect(guard.realShell).toBe(realShell);
    expect(childEnv.SHELL).toBe(guard.wrapperPath);

    const runResolveCase = (flagVar: "ANTIGRAVITY_RESOLVING_ENVIRONMENT" | "VSCODE_RESOLVING_ENVIRONMENT", shellArgs: string[]) => {
      const cmd = isZsh
        ? "/usr/bin/env"
        : `. "${join(zdotdir, ".zshrc")}"; /usr/bin/env`;
      const res = spawnSync(childEnv.SHELL!, [...shellArgs, cmd], {
        env: { ...childEnv, [flagVar]: "1" },
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      const parsed: Record<string, string> = {};
      for (const line of (res.stdout || "").split(/\r?\n/)) {
        const idx = line.indexOf("=");
        if (idx > 0) parsed[line.slice(0, idx)] = line.slice(idx + 1);
      }
      expect(parsed.CUSTOM_USER_PATH).toBe("/custom/bin");
      expect(parsed.SHELL).toBe(realShell);
      expect(parsed.HTTPS_PROXY).toBe(seatProxy);
      expect(parsed.https_proxy).toBe(seatProxy);
      expect(parsed.HTTP_PROXY).toBe(seatProxy);
      expect(parsed.http_proxy).toBe(seatProxy);
      expect(parsed.NO_PROXY).toBe(seatNoProxy);
      expect(parsed.AGY_CA_CERT).toBe(seatCa);
      expect(parsed.NODE_EXTRA_CA_CERTS).toBe(seatCa);
      expect(parsed.SSL_CERT_FILE).toBe(seatBundle);
      expect(parsed.TAKO_AGY_SEAT_ACTIVE).toBe("1");
      expect(parsed.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
      expect(parsed.ALL_PROXY).toBeUndefined();
      expect(parsed.all_proxy).toBeUndefined();
      expect(parsed.AGY_LLM_GATEWAY_URL).toBeUndefined();
      expect(parsed.AGY_LLM_GATEWAY_EXTRA_MODELS).toBeUndefined();
      expect(parsed.AGY_ADC_AUTH).toBeUndefined();
      expect(parsed.ANTIGRAVITY_SERVER_URL).toBeUndefined();
      expect(parsed.GEMINI_API_KEY).toBeUndefined();
      expect(parsed.TAKO_SEAT_REAL_SHELL).toBeUndefined();
      expect(parsed.TAKO_SEAT_GUARD_PROXY).toBeUndefined();
    };

    // Antigravity Hub pattern: SHELL -ilc ...
    runResolveCase("ANTIGRAVITY_RESOLVING_ENVIRONMENT", isZsh ? ["-ilc"] : ["-c"]);
    // Antigravity IDE / VS Code pattern: SHELL -i -l -c ...
    runResolveCase("VSCODE_RESOLVING_ENVIRONMENT", isZsh ? ["-i", "-l", "-c"] : ["-c"]);

    // Non-resolving normal terminal invocation passes straight through and restores SHELL
    const normalRes = spawnSync(childEnv.SHELL!, ["-c", 'printf "%s|%s" "$SHELL" "${TAKO_SEAT_GUARD_PROXY:-}"'], {
      env: childEnv,
      encoding: "utf8",
    });
    expect(normalRes.status).toBe(0);
    expect(normalRes.stdout).toBe(`${realShell}|`);

    // Windows is a no-op
    const winEnv: Record<string, string> = { SHELL: "/bin/zsh", HTTPS_PROXY: seatProxy };
    expect(applyDesktopLoginShellGuard(stateDir, winEnv, "win32")).toEqual({ wrapped: false });
    expect(winEnv.SHELL).toBe("/bin/zsh");
  });
});

describe("6. Process guard, non-seat pre-launch restart, --detach-desktop & single-instance handoff", () => {
  test("parsePosixDesktopMainPids matches only main IDE/Hub processes and ignores helpers, tako, agy-seat-runtime, and self", () => {
    const samplePs = [
      "100 /Applications/Antigravity IDE.app/Contents/MacOS/Electron --refresh-token tako-seat-placeholder-rt",
      "101 /Applications/Antigravity IDE.app/Contents/Frameworks/Antigravity IDE Helper (Renderer).app/Contents/MacOS/Antigravity IDE Helper (Renderer) --type=renderer",
      "102 /Applications/Antigravity IDE.app/Contents/MacOS/Electron --type=gpu-process",
      "103 /Applications/Antigravity IDE.app/Contents/MacOS/Electron ELECTRON_RUN_AS_NODE=1",
      "104 /usr/local/bin/tako agy seat start ide --bin /Applications/Antigravity IDE.app/Contents/MacOS/Electron",
      "105 /usr/local/bin/node /tmp/agy-seat-runtime.mjs start ide",
      "200 /Applications/Antigravity.app/Contents/MacOS/Antigravity --subclient_type hub",
      "201 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper (GPU).app/Contents/MacOS/Antigravity Helper (GPU) --type=gpu-process",
      "300 /usr/share/antigravity-ide/antigravity-ide --proxy-server=http://127.0.0.1:9000",
      "301 /usr/share/antigravity/antigravity --subclient_type hub",
    ].join("\n");

    expect(parsePosixDesktopMainPids(samplePs, "antigravity-ide", { selfPid: 999, selfPpid: 998 })).toEqual([100, 300]);
    expect(parsePosixDesktopMainPids(samplePs, "antigravity-hub", { selfPid: 999, selfPpid: 998 })).toEqual([200, 301]);
    expect(parsePosixDesktopMainPids(samplePs, "antigravity-ide", { selfPid: 100, selfPpid: 300 })).toEqual([]);
  });

  test("terminates non-seat desktop PID before launch, launches --detach-desktop --json with daemon handoff, handles single-instance exit(0), and auto-restores on exit", async () => {
    const root = makeTempDir("tako-seat-detach-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const stateDir = join(takoHome, "agy-seat");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    // Seed personal OAuth + state.vscdb
    const [ideDbPath] = resolveIdeVscdbCandidatePaths(homeDir);
    const personalOAuth = buildNestedProtobufOAuthTopic("ya29.a0PersonalDetach", "1//04personalDetachRT");
    createVscdbWithRows(ideDbPath!, {
      "antigravityUnifiedStateSync.oauthToken": personalOAuth,
      "history.recentlyOpenedPathsList": '{"entries":[{"folderUri":"file:///keep"}]}',
    });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const personalCliToken = JSON.stringify({
      token: { access_token: "ya29.personal-detach-cli", refresh_token: "1//personal-detach" },
      id_token_email: "alice@example.com",
      unified: true,
    });
    writeFileSync(join(cliDir, "antigravity-oauth-token-unified"), personalCliToken, "utf8");

    // Fake IDE binary that records args/env and stays alive until stop file is written
    const appDir = join(root, "Antigravity IDE.app", "Contents", "MacOS");
    mkdirSync(appDir, { recursive: true });
    const fakeIdeBin = join(appDir, "Electron");
    const readyFile = join(root, "ide-launch.json");
    const stopFile = join(root, "ide-stop");
    writeFileSync(
      fakeIdeBin,
      `#!${nodeBin}
import { existsSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({
  pid: process.pid,
  argv: process.argv.slice(2),
  httpsProxy: process.env.HTTPS_PROXY || "",
  shell: process.env.SHELL || "",
  realShell: process.env.TAKO_SEAT_REAL_SHELL || "",
}), "utf8");
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(stopFile)})) {
    clearInterval(timer);
    process.exit(0);
  }
}, 50);
`,
      "utf8",
    );
    chmodSync(fakeIdeBin, 0o755);

    // Fake secondary handoff binary that exits 0 immediately (simulating Electron single-instance handoff)
    const handoffBin = join(appDir, "Electron-handoff");
    writeFileSync(handoffBin, `#!${nodeBin}\nprocess.exit(0);\n`, "utf8");
    chmodSync(handoffBin, 0o755);

    const gw = await startMockSeatGateway();
    const prevReapEnv = process.env.TAKO_SEAT_REAP_INTERVAL_MS;
    const prevDaemonEntry = process.env.TAKO_SEAT_DAEMON_ENTRY;
    process.env.TAKO_SEAT_REAP_INTERVAL_MS = "120";
    process.env.TAKO_SEAT_DAEMON_ENTRY = runtimePath;

    // Track calls to mocked process-guard hooks
    let runningMockPids: number[] = [777001]; // Simulate a pre-existing non-seat IDE PID
    const terminatedBatches: number[][] = [];
    const customHook: DesktopSeatHook = {
      ...desktopSeatHook,
      findRunningMainPids: () => [...runningMockPids],
      terminateNonSeatDesktopPids: async (pids) => {
        terminatedBatches.push([...pids]);
        runningMockPids = runningMockPids.filter((p) => !pids.includes(p));
      },
    };

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      const flags1 = parseSeatArgs(["--detach-desktop", "--restore-on-exit", "--json", "--bin", fakeIdeBin]);
      expect(flags1.detachDesktop).toBe(true);
      const code1 = await runStartWithSharedBridge(
        "ide",
        flags1,
        {
          gatewayUrl: gw.url,
          token: "sk-detach-user",
          tokenSource: "flag",
          homeDir,
          stateDir,
        },
        { desktopHook: customHook },
      );
      expect(code1).toBe(0);
      // Pre-launch non-seat PID must have been terminated!
      expect(terminatedBatches).toEqual([[777001]]);

      const json1 = JSON.parse(logs.pop()!);
      expect(json1.ok).toBe(true);
      expect(json1.client_kind).toBe("ide");
      expect(json1.flavor).toBe("antigravity-ide");
      expect(json1.binary_path).toBe(fakeIdeBin);
      expect(typeof json1.child_pid).toBe("number");
      expect(isPidAlive(json1.child_pid)).toBe(true);
      expect(json1.reused_bridge).toBe(false);

      // Verify child received --refresh-token, --proxy-server, and login-shell guard
      await waitUntil(() => existsSync(readyFile), 3000);
      const launched = JSON.parse(readFileSync(readyFile, "utf8")) as {
        pid: number;
        argv: string[];
        httpsProxy: string;
        shell: string;
        realShell: string;
      };
      expect(launched.pid).toBe(json1.child_pid);
      expect(launched.argv).toContain("--refresh-token");
      expect(launched.argv).toContain(PLACEHOLDER_REFRESH_TOKEN);
      expect(launched.argv.some((a) => a.startsWith("--proxy-server=http://127.0.0.1:"))).toBe(true);
      expect(launched.argv).not.toContain("--subclient_type");
      if (process.platform !== "win32") {
        expect(launched.shell).toContain("shell-wrap");
        expect(launched.realShell.length).toBeGreaterThan(0);
      }

      // Verify daemon /health exposes managed_child_pids containing the detached IDE PID
      const bridgeRec = readHomeSharedBridgeRecord(homeDir);
      expect(bridgeRec).not.toBeNull();
      const health = await probeSharedBridgeHealthDetailed(bridgeRec!);
      expect(health.state).toBe("healthy");
      expect(health.health?.managed_child_pids).toContain(json1.child_pid);

      // 2. Second launch (single-instance exit 0) while first seat-managed IDE PID is alive:
      //    MUST NOT terminate the seat-managed PID and MUST bind child_pid to the live main PID!
      runningMockPids = [json1.child_pid];
      const flags2 = parseSeatArgs(["--detach-desktop", "--restore-on-exit", "--json", "--bin", handoffBin]);
      const code2 = await runStartWithSharedBridge(
        "ide",
        flags2,
        {
          gatewayUrl: gw.url,
          token: "sk-detach-user",
          tokenSource: "flag",
          homeDir,
          stateDir,
        },
        { desktopHook: customHook },
      );
      expect(code2).toBe(0);
      expect(terminatedBatches.length).toBe(1); // Managed PID was NOT terminated!
      const json2 = JSON.parse(logs.pop()!);
      expect(json2.ok).toBe(true);
      expect(json2.reused_bridge).toBe(true);
      expect(json2.child_pid).toBe(json1.child_pid);

      // 3. Stop the detached IDE process -> daemon reaper detects exit -> restores personal OAuth + state.vscdb + app_storage!
      writeFileSync(stopFile, "1", "utf8");
      await waitUntil(() => !isPidAlive(json1.child_pid), 4000);
      await waitUntil(() => !isPidAlive(bridgeRec!.pid), 5000);

      expect(readFileSync(join(cliDir, "antigravity-oauth-token-unified"), "utf8")).toBe(personalCliToken);
      const restoredRows = readAllVscdbRows(ideDbPath!);
      expect(restoredRows["antigravityUnifiedStateSync.oauthToken"]).toBe(personalOAuth);
      expect(restoredRows["history.recentlyOpenedPathsList"]).toBe('{"entries":[{"folderUri":"file:///keep"}]}');
      expect(existsSync(resolveDesktopAppStoragePath(homeDir))).toBe(false);
    } finally {
      console.log = origLog;
      if (prevReapEnv === undefined) delete process.env.TAKO_SEAT_REAP_INTERVAL_MS;
      else process.env.TAKO_SEAT_REAP_INTERVAL_MS = prevReapEnv;
      if (prevDaemonEntry === undefined) delete process.env.TAKO_SEAT_DAEMON_ENTRY;
      else process.env.TAKO_SEAT_DAEMON_ENTRY = prevDaemonEntry;
      try { writeFileSync(stopFile, "1", "utf8"); } catch { /* ignore */ }
      await gw.close();
    }
  });

  test("foreground desktop start waits for live single-instance main PID after fast exit(0) before restoring personal auth", async () => {
    const root = makeTempDir("tako-seat-fg-handoff-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "tako-home", "agy-seat");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-fg", refresh_token: "1//personal-fg" },
      id_token_email: "fg@example.com",
      unified: true,
    });
    writeFileSync(join(cliDir, "antigravity-oauth-token-unified"), personalToken, "utf8");

    // Spawn a real dummy main desktop process that stays alive ~1.5s
    const mainStopFile = join(root, "main-stop");
    const liveMain = spawn(
      nodeBin,
      ["-e", `const fs=require("fs"); const t=setInterval(()=>{ if(fs.existsSync(${JSON.stringify(mainStopFile)})){ clearInterval(t); process.exit(0); } }, 50);`],
      { stdio: "ignore" },
    );
    spawnedProcs.push(liveMain);
    expect(liveMain.pid).toBeGreaterThan(0);

    // Fast-exit(0) wrapper simulating Electron single-instance handoff
    const appDir = join(root, "Antigravity.app", "Contents", "MacOS");
    mkdirSync(appDir, { recursive: true });
    const fastExitBin = join(appDir, "Antigravity");
    writeFileSync(fastExitBin, `#!${nodeBin}\nprocess.exit(0);\n`, "utf8");
    chmodSync(fastExitBin, 0o755);

    const gw = await startMockSeatGateway();
    const prevDaemonEntry = process.env.TAKO_SEAT_DAEMON_ENTRY;
    process.env.TAKO_SEAT_DAEMON_ENTRY = runtimePath;

    // Pretend liveMain is already seat-managed so pre-launch guard doesn't kill it
    const customHook: DesktopSeatHook = {
      ...desktopSeatHook,
      findRunningMainPids: () => (liveMain.pid && isPidAlive(liveMain.pid) ? [liveMain.pid] : []),
      terminateNonSeatDesktopPids: async () => {
        // Pretend liveMain is already seat-managed (no-op)
      },
    };

    try {
      const flags = parseSeatArgs(["--restore-on-exit", "--json", "--bin", fastExitBin]);
      let fgResolved = false;
      const fgPromise = runStartWithSharedBridge(
        "hub",
        flags,
        {
          gatewayUrl: gw.url,
          token: "sk-fg-user",
          tokenSource: "flag",
          homeDir,
          stateDir,
        },
        { desktopHook: customHook },
      ).then((code) => {
        fgResolved = true;
        return code;
      });

      // Wait 1200ms: even though fastExitBin exited 0 immediately, foreground runner MUST STILL BE WAITING on liveMain!
      await new Promise((r) => setTimeout(r, 1200));
      expect(fgResolved).toBe(false);
      // Tokens must STILL be seat placeholders (not prematurely restored!)
      expect(readFileSync(join(cliDir, "antigravity-oauth-token-unified"), "utf8")).toContain(PLACEHOLDER_ACCESS_PREFIX);

      // Now close liveMain -> foreground runner exits 0 and restores personal login!
      writeFileSync(mainStopFile, "1", "utf8");
      const exitCode = await fgPromise;
      expect(exitCode).toBe(0);
      expect(readFileSync(join(cliDir, "antigravity-oauth-token-unified"), "utf8")).toBe(personalToken);
    } finally {
      if (prevDaemonEntry === undefined) delete process.env.TAKO_SEAT_DAEMON_ENTRY;
      else process.env.TAKO_SEAT_DAEMON_ENTRY = prevDaemonEntry;
      try { writeFileSync(mainStopFile, "1", "utf8"); } catch { /* ignore */ }
      await gw.close();
    }
  });

  test("plain node dist/agy-seat-runtime.mjs executes --detach-desktop --restore-on-exit --json with node:sqlite state.vscdb backup/restore and handles fast non-zero failure", async () => {
    const root = makeTempDir("tako-seat-node-detach-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(takoHome, { recursive: true });

    const [ideDbPath] = resolveIdeVscdbCandidatePaths(homeDir);
    const personalOAuth = buildNestedProtobufOAuthTopic("ya29.a0PlainNodePersonal", "1//04plainNodeRT");
    createVscdbWithRows(ideDbPath!, {
      "antigravityUnifiedStateSync.oauthToken": personalOAuth,
      "history.recentlyOpenedPathsList": '{"entries":[{"folderUri":"file:///plain-node"}]}',
    });

    const appDir = join(root, "Antigravity IDE.app", "Contents", "MacOS");
    mkdirSync(appDir, { recursive: true });
    const fakeIdeBin = join(appDir, "Electron");
    const stopFile = join(root, "stop-node-ide");
    writeFileSync(
      fakeIdeBin,
      `#!${nodeBin}
import { existsSync } from "node:fs";
const t = setInterval(() => {
  if (existsSync(${JSON.stringify(stopFile)})) {
    clearInterval(t);
    process.exit(0);
  }
}, 50);
`,
      "utf8",
    );
    chmodSync(fakeIdeBin, 0o755);

    const failingIdeBin = join(appDir, "Electron-fail");
    writeFileSync(failingIdeBin, `#!${nodeBin}\nprocess.exit(42);\n`, "utf8");
    chmodSync(failingIdeBin, 0o755);

    const gw = await startMockSeatGateway();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-node-detach-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_SEAT_REAP_INTERVAL_MS: "120",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    const runNodeRuntime = (args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> =>
      new Promise((resolveRun, rejectRun) => {
        const child = spawn(nodeBin, [runtimePath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
        spawnedProcs.push(child);
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        child.stdout.on("data", (c: Buffer) => out.push(c));
        child.stderr.on("data", (c: Buffer) => err.push(c));
        child.on("error", rejectRun);
        child.on("close", (code) =>
          resolveRun({
            status: code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          }),
        );
      });

    try {
      // 1. Fast non-zero exit within 900ms returns 1 with JSON error and restores state.vscdb cleanly
      const failRun = await runNodeRuntime([
        "start", "ide", "--detach-desktop", "--restore-on-exit", "--json", "--bin", failingIdeBin,
      ]);
      expect(failRun.status).toBe(1);
      const failJson = JSON.parse(failRun.stdout.trim());
      expect(failJson.ok).toBe(false);
      expect(String(failJson.error)).toContain("42");
      expect(readAllVscdbRows(ideDbPath!)["antigravityUnifiedStateSync.oauthToken"]).toBe(personalOAuth);

      // 2. Healthy detached IDE start under plain Node.js
      const okRun = await runNodeRuntime([
        "start", "ide", "--detach-desktop", "--restore-on-exit", "--json", "--bin", fakeIdeBin,
      ]);
      expect(okRun.status).toBe(0);
      const okJson = JSON.parse(okRun.stdout.trim());
      expect(okJson.ok).toBe(true);
      expect(okJson.flavor).toBe("antigravity-ide");
      expect(typeof okJson.child_pid).toBe("number");
      expect(isPidAlive(okJson.child_pid)).toBe(true);

      // During seat run, state.vscdb oauthToken was cleared by plain-Node node:sqlite
      expect(readAllVscdbRows(ideDbPath!)["antigravityUnifiedStateSync.oauthToken"]).toBeUndefined();
      expect(readAllVscdbRows(ideDbPath!)["history.recentlyOpenedPathsList"]).toBe(
        '{"entries":[{"folderUri":"file:///plain-node"}]}',
      );

      // Stop detached IDE -> plain-Node daemon automatically restores state.vscdb & exits!
      const rec = readHomeSharedBridgeRecord(homeDir);
      expect(rec).not.toBeNull();
      writeFileSync(stopFile, "1", "utf8");
      await waitUntil(() => !isPidAlive(okJson.child_pid), 4000);
      await waitUntil(() => !isPidAlive(rec!.pid), 5000);

      const finalRows = readAllVscdbRows(ideDbPath!);
      expect(finalRows["antigravityUnifiedStateSync.oauthToken"]).toBe(personalOAuth);
      expect(finalRows["history.recentlyOpenedPathsList"]).toBe(
        '{"entries":[{"folderUri":"file:///plain-node"}]}',
      );
    } finally {
      try { writeFileSync(stopFile, "1", "utf8"); } catch { /* ignore */ }
      await gw.close();
    }
  });
});

describe("7. Carbon Principal Review regression suite ([P0-1], [P1-1], [P1-2], [P1-3], [P2-2])", () => {
  test("[P0-1] retains ide_vscdb backup & manifest when SQLite is unavailable or DB is read-only/locked, then restores and cleans up once unlocked", () => {
    const homeDir = makeTempDir("tako-seat-p01-retain-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const [ideDbPath] = resolveIdeVscdbCandidatePaths(homeDir, "linux");
    const personalOAuth = buildNestedProtobufOAuthTopic("ya29.a0P01RetainPersonal", "1//04p01RetainRT");

    createVscdbWithRows(ideDbPath!, {
      "antigravityUnifiedStateSync.oauthToken": personalOAuth,
      "antigravityUnifiedStateSync.userStatus": "p01-personal-status",
    });

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.p01retain", "u@seat.tako.internal");
    prepareDesktopAppStorage(homeDir, stateDir, "u@seat.tako.internal", true, "linux");

    // Verify backup exists & live oauthToken was cleared
    const preManifest = readManifest(stateDir);
    expect(preManifest?.files.ide_vscdb?.backedUp).toBe(true);
    const bakAbsPath = resolveSafeBackupPath(stateDir, preManifest?.files.ide_vscdb?.backupRelPath);
    expect(bakAbsPath && existsSync(bakAbsPath)).toBe(true);
    expect(readAllVscdbRows(ideDbPath!)["antigravityUnifiedStateSync.oauthToken"]).toBeUndefined();

    // Case A: SQLite adapter unavailable (openAdapter returns null) -> backup & manifest MUST be retained!
    const unavailableHook: DesktopSeatHook = {
      ...desktopSeatHook,
      restoreIdeVscdb: (h, s, entry, plat, env, backupsToRemove, res) =>
        restoreIdeVscdbEntry(h, s, entry, plat, env, backupsToRemove, res, {
          openAdapter: () => null,
        }),
    };
    const mgrUnavailable = new PlaceholderManager({ homeDir, stateDir, desktopHook: unavailableHook });
    const res1 = mgrUnavailable.restoreOrClear({ platform: "linux" });
    expect(res1.ideVscdbBackupRetained).toBe(true);
    expect(res1.restoredIdeVscdb).toBeUndefined();
    expect(bakAbsPath && existsSync(bakAbsPath)).toBe(true);
    const retainedManifest1 = readManifest(stateDir);
    expect(retainedManifest1?.files.ide_vscdb?.backupRelPath).toBe(preManifest?.files.ide_vscdb?.backupRelPath);

    // Case B: Adapter throws SQLITE_BUSY during set() -> backup & manifest MUST STILL be retained!
    const busyHook: DesktopSeatHook = {
      ...desktopSeatHook,
      restoreIdeVscdb: (h, s, entry, plat, env, backupsToRemove, res) =>
        restoreIdeVscdbEntry(h, s, entry, plat, env, backupsToRemove, res, {
          openAdapter: () => ({
            hasItemTable: () => true,
            get: () => ({ present: false }),
            set: () => {
              throw new Error("SQLITE_BUSY: database is locked");
            },
            delete: () => {
              throw new Error("SQLITE_BUSY: database is locked");
            },
            close: () => {},
          }),
        }),
    };
    const mgrBusy = new PlaceholderManager({ homeDir, stateDir, desktopHook: busyHook });
    const res2 = mgrBusy.restoreOrClear({ platform: "linux" });
    expect(res2.ideVscdbBackupRetained).toBe(true);
    expect(bakAbsPath && existsSync(bakAbsPath)).toBe(true);
    expect(readManifest(stateDir)?.files.ide_vscdb?.backedUp).toBe(true);

    // Case C: Subsequent restore once SQLite is available & unlocked succeeds, restores personal rows, AND cleans up backup & manifest!
    const res3 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res3.restoredIdeVscdb).toBe(true);
    expect(res3.ideVscdbBackupRetained).toBe(false);
    expect(readAllVscdbRows(ideDbPath!)["antigravityUnifiedStateSync.oauthToken"]).toBe(personalOAuth);
    expect(readAllVscdbRows(ideDbPath!)["antigravityUnifiedStateSync.userStatus"]).toBe("p01-personal-status");
    expect(bakAbsPath && existsSync(bakAbsPath)).toBe(false);
    expect(readManifest(stateDir)).toBeNull();
  });

  test("[P0-1] POSIX sqlite3 CLI fallback adapter handles text (quotes/newlines/unicode/pipes) and raw binary blobs losslessly", () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir("tako-seat-sqlite3-cli-");
    const dbPath = join(dir, "state.vscdb");
    createVscdbWithRows(dbPath, {
      "antigravityUnifiedStateSync.oauthToken": "initial-val",
    });

    const cliAdapter = openSqlite3CliItemTableAdapter(dbPath);
    if (!cliAdapter) {
      // Skip only if sqlite3 binary is genuinely absent on host
      return;
    }

    try {
      expect(cliAdapter.hasItemTable()).toBe(true);
      expect(cliAdapter.get("antigravityUnifiedStateSync.oauthToken")).toEqual({
        present: true,
        value: "initial-val",
      });
      expect(cliAdapter.get("nonexistent.key")).toEqual({ present: false });

      // Lossless UTF-8 text with quotes, pipes, newlines, and unicode
      const trickyText = `line1'quote"double|pipe\nline2-中文-🚀`;
      cliAdapter.set("antigravityUnifiedStateSync.userStatus", trickyText);
      expect(cliAdapter.get("antigravityUnifiedStateSync.userStatus")).toEqual({
        present: true,
        value: trickyText,
      });

      // Lossless binary BLOB with NUL and high bytes
      const trickyBlob = new Uint8Array([0x00, 0x01, 0x0a, 0x0d, 0x27, 0x7c, 0xfe, 0xff]);
      cliAdapter.set("antigravityUnifiedStateSync.modelCredits", trickyBlob);
      const gotBlob = cliAdapter.get("antigravityUnifiedStateSync.modelCredits");
      expect(gotBlob.present).toBe(true);
      expect(gotBlob.value).toBeInstanceOf(Uint8Array);
      expect(Array.from(gotBlob.value as Uint8Array)).toEqual(Array.from(trickyBlob));

      // Delete returns true when row existed, false when absent
      expect(cliAdapter.delete("antigravityUnifiedStateSync.userStatus")).toBe(true);
      expect(cliAdapter.delete("antigravityUnifiedStateSync.userStatus")).toBe(false);
      expect(cliAdapter.get("antigravityUnifiedStateSync.userStatus")).toEqual({ present: false });
    } finally {
      cliAdapter.close();
    }
  });

  test("[P1-1] parsePosixDesktopMainPids anchors strictly to argv[0] (never kills VS Code/Cursor/agy on antigravity paths) and excludes child worker PIDs by ppid", () => {
    const samplePs = [
      // Real Antigravity IDE main process + child Electron worker whose ppid is 500
      "500 1 /Applications/Antigravity IDE.app/Contents/MacOS/Electron --refresh-token tako-seat-placeholder-rt",
      "501 500 /Applications/Antigravity IDE.app/Contents/MacOS/Electron /Applications/Antigravity IDE.app/Contents/Resources/app/extensions/tsserver.js",
      "502 500 /Applications/Antigravity IDE.app/Contents/MacOS/Electron --ms-enable-electron-run-as-node /tmp/worker.js",
      "503 500 /Applications/Antigravity IDE.app/Contents/MacOS/Electron /Applications/Antigravity IDE.app/Contents/Resources/app/out/cli.js --status",
      // False-positive traps: other editors / tools opening workspaces named antigravity-ide or antigravity/antigravity!
      "600 1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron /Users/alice/work/antigravity-ide",
      "601 1 /Applications/Cursor.app/Contents/MacOS/Cursor /Users/alice/repos/antigravity/antigravity",
      "602 1 /usr/local/bin/agy /tmp/antigravity-ide",
      "603 1 /usr/bin/open /Applications/Antigravity IDE.app/Contents/MacOS/Electron",
      "604 1 /usr/local/bin/node /Users/alice/cli.js agy seat start ide --bin /Applications/Antigravity IDE.app/Contents/MacOS/Electron",
      // Real Antigravity Hub main process + child worker whose ppid is 700
      "700 1 /Applications/Antigravity.app/Contents/MacOS/Antigravity --subclient_type hub",
      "701 700 /Applications/Antigravity.app/Contents/MacOS/Antigravity /some/child/worker.js",
      // Linux /opt/Antigravity IDE/antigravity-ide with space in path
      "800 1 /opt/Antigravity IDE/antigravity-ide /Users/alice/my-project",
      "801 800 /opt/Antigravity IDE/antigravity-ide /opt/Antigravity IDE/resources/app/extensionHost.js",
    ].join("\n");

    expect(parsePosixDesktopMainPids(samplePs, "antigravity-ide", { selfPid: 999, selfPpid: 998 })).toEqual([500, 800]);
    expect(parsePosixDesktopMainPids(samplePs, "antigravity-hub", { selfPid: 999, selfPpid: 998 })).toEqual([700]);
  });

  test("[P1-2] non-seat Antigravity IDE flushing personal oauthToken on SIGTERM exit is backed up and cleared AFTER exit and BEFORE spawning seat IDE", async () => {
    const root = makeTempDir("tako-seat-p12-flush-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "tako-home", "agy-seat");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const [ideDbPath] = resolveIdeVscdbCandidatePaths(homeDir);
    const staleOldOAuth = buildNestedProtobufOAuthTopic("ya29.a0StaleOldToken", "1//04staleOldRT");
    const freshlyFlushedPersonalOAuth = buildNestedProtobufOAuthTopic("ya29.a0FreshShutdownFlush", "1//04freshFlushRT");
    createVscdbWithRows(ideDbPath!, {
      "antigravityUnifiedStateSync.oauthToken": staleOldOAuth,
    });

    // Fake seat IDE binary checks state.vscdb immediately on startup to assert oauthToken was cleared!
    const appDir = join(root, "Antigravity IDE.app", "Contents", "MacOS");
    mkdirSync(appDir, { recursive: true });
    const fakeIdeBin = join(appDir, "Electron");
    const stopFile = join(root, "stop-p12");
    const seenAtLaunchFile = join(root, "seen-at-launch.json");
    writeFileSync(
      fakeIdeBin,
      `#!${nodeBin}
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(ideDbPath)});
const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("antigravityUnifiedStateSync.oauthToken");
db.close();
writeFileSync(${JSON.stringify(seenAtLaunchFile)}, JSON.stringify({ hasOAuthAtSpawn: Boolean(row) }), "utf8");
const t = setInterval(() => {
  if (existsSync(${JSON.stringify(stopFile)})) {
    clearInterval(t);
    process.exit(0);
  }
}, 50);
`,
      "utf8",
    );
    chmodSync(fakeIdeBin, 0o755);

    const gw = await startMockSeatGateway();
    const prevReapEnv = process.env.TAKO_SEAT_REAP_INTERVAL_MS;
    const prevDaemonEntry = process.env.TAKO_SEAT_DAEMON_ENTRY;
    process.env.TAKO_SEAT_REAP_INTERVAL_MS = "120";
    process.env.TAKO_SEAT_DAEMON_ENTRY = runtimePath;

    let runningMockPids = [888001];
    const customHook: DesktopSeatHook = {
      ...desktopSeatHook,
      findRunningMainPids: () => [...runningMockPids],
      terminateNonSeatDesktopPids: async (pids) => {
        // Simulate VS Code onWillShutdown flushing in-memory personal oauthToken to state.vscdb on SIGTERM!
        const adapter = openItemTableAdapter(ideDbPath!);
        adapter!.set("antigravityUnifiedStateSync.oauthToken", freshlyFlushedPersonalOAuth);
        adapter!.close();
        runningMockPids = runningMockPids.filter((p) => !pids.includes(p));
      },
    };

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      const flags = parseSeatArgs(["--detach-desktop", "--restore-on-exit", "--json", "--bin", fakeIdeBin]);
      const code = await runStartWithSharedBridge(
        "ide",
        flags,
        {
          gatewayUrl: gw.url,
          token: "sk-p12-user",
          tokenSource: "flag",
          homeDir,
          stateDir,
        },
        { desktopHook: customHook },
      );
      expect(code).toBe(0);
      const out = JSON.parse(logs.pop()!);
      expect(out.ok).toBe(true);

      // The spawned seat IDE MUST have seen an empty oauthToken (the post-SIGTERM flush was cleared!)
      await waitUntil(() => existsSync(seenAtLaunchFile), 3000);
      const seen = JSON.parse(readFileSync(seenAtLaunchFile, "utf8")) as { hasOAuthAtSpawn: boolean };
      expect(seen.hasOAuthAtSpawn).toBe(false);

      // Stop seat IDE -> daemon restores the FRESHLY FLUSHED personal oauthToken (not the stale old one)!
      const rec = readHomeSharedBridgeRecord(homeDir);
      expect(rec).not.toBeNull();
      writeFileSync(stopFile, "1", "utf8");
      await waitUntil(() => !isPidAlive(out.child_pid), 4000);
      await waitUntil(() => !isPidAlive(rec!.pid), 5000);

      expect(readAllVscdbRows(ideDbPath!)["antigravityUnifiedStateSync.oauthToken"]).toBe(
        freshlyFlushedPersonalOAuth,
      );
    } finally {
      console.log = origLog;
      if (prevReapEnv === undefined) delete process.env.TAKO_SEAT_REAP_INTERVAL_MS;
      else process.env.TAKO_SEAT_REAP_INTERVAL_MS = prevReapEnv;
      if (prevDaemonEntry === undefined) delete process.env.TAKO_SEAT_DAEMON_ENTRY;
      else process.env.TAKO_SEAT_DAEMON_ENTRY = prevDaemonEntry;
      try { writeFileSync(stopFile, "1", "utf8"); } catch { /* ignore */ }
      await gw.close();
    }
  });

  test("[P1-3] nested applyDesktopLoginShellGuard never self-recurses when SHELL points to another shell-wrap script with TAKO_SEAT_REAL_SHELL unset", () => {
    if (process.platform === "win32") return;

    const root = makeTempDir("tako-seat-p13-nested-shell-");
    const otherStateDir = join(root, "other-state");
    const newStateDir = join(root, "new-state");

    // First generate a guard wrapper under otherStateDir
    const firstEnv: Record<string, string> = {
      SHELL: existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh",
      HTTPS_PROXY: "http://127.0.0.1:41111",
    };
    const firstGuard = applyDesktopLoginShellGuard(otherStateDir, firstEnv, "darwin");
    expect(firstGuard.wrapped).toBe(true);
    expect(isSeatShellGuardScript(firstGuard.wrapperPath!)).toBe(true);

    // Now invoke applyDesktopLoginShellGuard in a DIFFERENT stateDir with SHELL pointing to the
    // previous wrapper AND TAKO_SEAT_REAL_SHELL unset!
    const nestedEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      SHELL: firstGuard.wrapperPath!,
      HTTPS_PROXY: "http://127.0.0.1:42222",
    };
    const secondGuard = applyDesktopLoginShellGuard(newStateDir, nestedEnv, "darwin");
    expect(secondGuard.wrapped).toBe(true);
    expect(isSeatShellGuardScript(secondGuard.realShell!)).toBe(false);
    expect(nestedEnv.TAKO_SEAT_REAL_SHELL).toBe(secondGuard.realShell);
    expect(secondGuard.realShell).toMatch(/^\/bin\/(?:zsh|bash|sh)$/);

    // Execute the generated wrapper normally AND with corrupted self-referential TAKO_SEAT_REAL_SHELL -> must NOT recurse!
    const resNormal = spawnSync(secondGuard.wrapperPath!, ["-c", 'printf "ok:%s" "$SHELL"'], {
      env: nestedEnv,
      encoding: "utf8",
      timeout: 3000,
    });
    expect(resNormal.status).toBe(0);
    expect(resNormal.stdout).toBe(`ok:${secondGuard.realShell}`);

    const resCorrupted = spawnSync(secondGuard.wrapperPath!, ["-c", 'printf "safe:%s" "$SHELL"'], {
      env: { ...nestedEnv, TAKO_SEAT_REAL_SHELL: secondGuard.wrapperPath! },
      encoding: "utf8",
      timeout: 3000,
    });
    expect(resCorrupted.status).toBe(0);
    expect(resCorrupted.stdout).toMatch(/^safe:\/bin\/(?:zsh|bash|sh)$/);
  });

  test("[P1-3] --detach-desktop fails closed (exit 1, ok: false) and detaches bridge when child exits 0 with no live main process", async () => {
    const root = makeTempDir("tako-seat-p13-failclosed-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "tako-home", "agy-seat");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-p13", refresh_token: "1//personal-p13" },
      id_token_email: "p13@example.com",
      unified: true,
    });
    writeFileSync(join(cliDir, "antigravity-oauth-token-unified"), personalToken, "utf8");

    const appDir = join(root, "Antigravity IDE.app", "Contents", "MacOS");
    mkdirSync(appDir, { recursive: true });
    const exitZeroBin = join(appDir, "Electron");
    writeFileSync(exitZeroBin, `#!${nodeBin}\nprocess.exit(0);\n`, "utf8");
    chmodSync(exitZeroBin, 0o755);

    const gw = await startMockSeatGateway();
    const prevDaemonEntry = process.env.TAKO_SEAT_DAEMON_ENTRY;
    process.env.TAKO_SEAT_DAEMON_ENTRY = runtimePath;

    const customHook: DesktopSeatHook = {
      ...desktopSeatHook,
      findRunningMainPids: () => [],
      terminateNonSeatDesktopPids: async () => {},
    };

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));

    try {
      const flags = parseSeatArgs(["--detach-desktop", "--restore-on-exit", "--json", "--bin", exitZeroBin]);
      const code = await runStartWithSharedBridge(
        "ide",
        flags,
        {
          gatewayUrl: gw.url,
          token: "sk-p13-user",
          tokenSource: "flag",
          homeDir,
          stateDir,
        },
        { desktopHook: customHook },
      );
      expect(code).toBe(1);
      const out = JSON.parse(logs.pop()!);
      expect(out.ok).toBe(false);
      expect(String(out.error)).toContain("未检测到活跃主进程");

      // Bridge must have detached & restored personal token!
      await waitUntil(() => readFileSync(join(cliDir, "antigravity-oauth-token-unified"), "utf8") === personalToken, 4000);
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
    } finally {
      console.log = origLog;
      if (prevDaemonEntry === undefined) delete process.env.TAKO_SEAT_DAEMON_ENTRY;
      else process.env.TAKO_SEAT_DAEMON_ENTRY = prevDaemonEntry;
      await gw.close();
    }
  });

  test("[P2-2] ensureHeadlessPlaceholders upgrades legacy placeholder lacking aicode_scope_sign_out_attempted_at and claimUntraced clears null signout stubs", () => {
    const root = makeTempDir("tako-seat-p22-upgrade-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const legacyUnifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const legacyPlaceholder = JSON.stringify({
      token: {
        access_token: `${PLACEHOLDER_ACCESS_PREFIX}legacy-v240`,
        token_type: "Bearer",
        refresh_token: PLACEHOLDER_REFRESH_TOKEN,
        expiry: PLACEHOLDER_EXPIRY,
        expires_in: PLACEHOLDER_EXPIRES_IN,
      },
      auth_method: PLACEHOLDER_AUTH_METHOD,
      id_token_email: "legacy@seat.tako.internal",
      unified: true,
    });
    writeFileSync(legacyUnifiedPath, legacyPlaceholder, "utf8");

    // Pre-v2.41.1 placeholder missing aicode_scope_sign_out_attempted_at must be flagged needs_write
    expect(inspectPlaceholderFile(legacyUnifiedPath, true)).toBe("needs_write");

    const mgr = new PlaceholderManager({ homeDir, stateDir });
    mgr.ensureHeadlessPlaceholders({
      leaseToken: `${PLACEHOLDER_ACCESS_PREFIX}upgraded-v241`,
      email: "upgraded@seat.tako.internal",
    });

    const upgraded = JSON.parse(readFileSync(legacyUnifiedPath, "utf8")) as Record<string, unknown>;
    expect(typeof upgraded.aicode_scope_sign_out_attempted_at).toBe("number");
    expect(Number(upgraded.aicode_scope_sign_out_attempted_at)).toBeGreaterThan(0);
    expect(inspectPlaceholderFile(legacyUnifiedPath, true)).toBe("healthy");

    // Null signout stub in hub token should also be cleaned up by --claim-untraced
    const hubPath = join(homeDir, ".gemini", "jetski-standalone-oauth-token");
    writeFileSync(hubPath, '{"token":null,"aicode_scope_sign_out_attempted_at":1798688439}\n', "utf8");
    const cleanRes = mgr.restoreOrClear({ claimUntraced: true });
    expect(existsSync(hubPath)).toBe(false);
    expect(existsSync(legacyUnifiedPath)).toBe(false);
    expect(cleanRes.clearedPlaceholders).toBeGreaterThanOrEqual(2);
  });
});
