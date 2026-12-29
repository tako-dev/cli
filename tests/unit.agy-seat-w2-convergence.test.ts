import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PlaceholderManager,
  applyAgySeatModeSync,
  attachNamedSignalHandlers,
  buildDeviceFingerprint,
  directNodeFetch,
  homeSeatStateDir,
  migrateLegacySeatState,
  personalBackupDir,
  readHomeSharedBridgeRecord,
  readSeatReceipt,
  redactSecretValues,
  resolveHardwareDeviceIdentity,
  sanitizeDaemonStderr,
  seatCoordLockPath,
  seatLockPath,
  seatStateFilePath,
  sha256Hex,
  withSeatCoordLock,
} from "../src/clients/agy-seat";
import { DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS } from "../src/clients/agy-seat/direct-http";
import { isStaleUnverifiedSharedBridgeLock } from "../src/clients/agy-seat/shared-bridge-ops";

const tempDirs: string[] = [];
const activeServers: net.Server[] = [];
const activeSockets: net.Socket[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of activeSockets.splice(0)) {
    try { s.destroy(); } catch { /* ignore */ }
  }
  for (const srv of activeServers.splice(0)) {
    await new Promise<void>((r) => srv.close(() => r()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave 2: QA Nits & foundational architecture convergence", () => {
  test("redact.ts fixes ya29.tako-seat.* double-replacement and redacts x_goog_api_key across all formats", () => {
    const once = redactSecretValues("Failed with ya29.tako-seat.supersecret123 in log");
    expect(once).toBe("Failed with ya29.tako-seat.[REDACTED] in log");
    expect(once).not.toContain("[REDACTED].[REDACTED]");
    expect(redactSecretValues(once)).toBe(once);

    const plainYa29 = redactSecretValues("Failed with ya29.ordinarytoken123 in log");
    expect(plainYa29).toBe("Failed with ya29.[REDACTED] in log");
    expect(redactSecretValues(plainYa29)).toBe(plainYa29);

    const sample = [
      JSON.stringify({ x_goog_api_key: "AIzaJsonSecret1" }),
      "X_Goog_Api_Key: AIzaHeaderSecret2",
      "https://example.test/v1?x_goog_api_key=AIzaQuerySecret3",
      "x_goog_api_key=AIzaKvSecret4",
    ].join("\n");
    const scrubbed = redactSecretValues(sample);
    for (const s of ["AIzaJsonSecret1", "AIzaHeaderSecret2", "AIzaQuerySecret3", "AIzaKvSecret4"]) {
      expect(scrubbed).not.toContain(s);
    }
  });

  test("shared-bridge-spawn.ts passes secrets to sanitizeDaemonStderr and shared-bridge-protocol uses randomBytes lockToken", () => {
    const spawnSrc = readFileSync(join(process.cwd(), "src", "clients", "agy-seat", "shared-bridge-spawn.ts"), "utf8");
    expect(spawnSrc).toContain("secrets: daemonSecrets");
    expect(spawnSrc).toContain("sanitizeDaemonStderr(");

    const scrubbed = sanitizeDaemonStderr("err with raw-invite-secret and handshake-hex-9999", {
      secrets: ["raw-invite-secret", "handshake-hex-9999"],
    });
    expect(scrubbed).not.toContain("raw-invite-secret");
    expect(scrubbed).not.toContain("handshake-hex-9999");

    const protoSrc = readFileSync(join(process.cwd(), "src", "clients", "agy-seat", "shared-bridge-protocol.ts"), "utf8");
    expect(protoSrc).toContain("randomBytes(");
    expect(protoSrc).not.toContain("Math.random()");
  });

  test("directNodeFetch validates idleTimeoutMs <= 0 / NaN / Infinity and falls back to default", async () => {
    const srv = net.createServer((sock) => {
      activeSockets.push(sock);
      sock.once("data", () => {
        sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
      });
    });
    activeServers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as AddressInfo).port;

    expect(DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS).toBeGreaterThan(0);
    for (const invalidTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const resp = await directNodeFetch(`http://127.0.0.1:${port}/ok`, { idleTimeoutMs: invalidTimeout });
      expect(resp.status).toBe(200);
      expect(await resp.text()).toBe("ok");
    }
  });

  test("PlaceholderManager unifies 3-file headless protection without overwriting unbacked-up personal OAuth tokens", () => {
    const homeDir = makeTempDir("tako-w2-placeholder-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const personalPath = join(cliDir, "antigravity-oauth-token");
    const realPersonal = JSON.stringify({
      token: { access_token: "ya29.real-personal-oauth", refresh_token: "1//real-refresh" },
      id_token_email: "real@gmail.com",
    });
    writeFileSync(personalPath, realPersonal, "utf8");

    const protectedPaths: string[] = [];
    const mgr = new PlaceholderManager({ homeDir, stateDir });
    mgr.ensureHeadlessPlaceholders({
      email: "daemon@shiroha.tech",
      onProtected: (p) => protectedPaths.push(p),
    });
    expect(protectedPaths).toEqual([personalPath]);
    expect(readFileSync(personalPath, "utf8")).toBe(realPersonal);

    // Fresh home: headless mode writes all 3 placeholder files and skips rewrite on second pass
    const freshHome = makeTempDir("tako-w2-placeholder-fresh-");
    const freshMgr = new PlaceholderManager({ homeDir: freshHome, stateDir: join(freshHome, ".tako", "agy-seat") });
    freshMgr.ensureHeadlessPlaceholders({ email: "daemon@shiroha.tech" });
    const cliTok = join(freshHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const uniTok = join(freshHome, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
    const hubTok = join(freshHome, ".gemini", "jetski-standalone-oauth-token");
    expect(existsSync(cliTok)).toBe(true);
    expect(existsSync(uniTok)).toBe(true);
    expect(existsSync(hubTok)).toBe(true);
    const mtimeBefore = statSync(cliTok).mtimeMs;
    freshMgr.ensureHeadlessPlaceholders({ email: "daemon@shiroha.tech" });
    expect(statSync(cliTok).mtimeMs).toBe(mtimeBefore);
  });

  test("attachNamedSignalHandlers removes ONLY its own handlers and preserves external SIGINT/SIGTERM listeners", () => {
    const externalHandler = () => {};
    process.on("SIGTERM", externalHandler);
    try {
      const detach = attachNamedSignalHandlers(() => {});
      expect(process.listeners("SIGTERM")).toContain(externalHandler);
      detach();
      expect(process.listeners("SIGTERM")).toContain(externalHandler);
    } finally {
      process.off("SIGTERM", externalHandler);
    }

    const agySeatDir = join(process.cwd(), "src", "clients", "agy-seat");
    for (const file of readdirSync(agySeatDir)) {
      if (!file.endsWith(".ts")) continue;
      const src = readFileSync(join(agySeatDir, file), "utf8");
      const codeOnly = src.split(/\r?\n/).filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("//")).join("\n");
      expect(codeOnly).not.toContain("removeAllListeners");
    }
  });

  test("single-directory state-store migrates legacy ~/.gemini/.tako-seat-*, backup/, and legacyBackup*.bak idempotently", async () => {
    const root = makeTempDir("tako-w2-migrate-");
    const homeDir = join(root, "home");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const geminiDir = join(homeDir, ".gemini");
    const oldBackupDir = join(stateDir, "backup");
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(oldBackupDir, { recursive: true });

    const legacySession = join(geminiDir, ".tako-seat-gemini-session.json");
    const legacyBridge = join(geminiDir, ".tako-seat-gemini-bridge.json");
    const legacyLock = join(geminiDir, ".tako-seat-gemini.lock");
    const legacyCoord = join(geminiDir, ".tako-seat-gemini-coord.lock");
    writeFileSync(
      legacySession,
      JSON.stringify({
        owner: sha256Hex(stateDir),
        gateway: sha256Hex("https://seat.shiroha.tech"),
        token_hash: sha256Hex("ya29.tako-seat.migrated"),
        identity: sha256Hex("sk-mig"),
        client_kind: "agy-cli",
        device_fingerprint: "hw-0123456789abcdef0123456789abcdef",
        lease_id: 888,
      }),
      "utf8",
    );
    writeFileSync(
      legacyBridge,
      JSON.stringify({
        version: 1,
        instance_id: "mig-inst-1",
        pid: process.pid,
        owner: sha256Hex(stateDir),
        gateway: sha256Hex("https://seat.shiroha.tech"),
        identity: sha256Hex("sk-mig"),
        device_fingerprint: "hw-0123456789abcdef0123456789abcdef",
        proxy_url: "http://127.0.0.1:19999",
        control_port: 19998,
        bridge_secret: "sec",
        ca_cert_path: "",
        ca_bundle_path: "",
        lease_id: 888,
        lease_token_hash: sha256Hex("ya29.tako-seat.migrated"),
        account_code: "u20-1",
        account_email: "a@tako",
        slot_no: 1,
        auto_switch: true,
        remain_cny: 10,
        personal_backed_up: false,
        started_at: new Date().toISOString(),
      }),
      "utf8",
    );
    writeFileSync(legacyLock, JSON.stringify({ pid: 999999 }), "utf8");
    writeFileSync(legacyCoord, JSON.stringify({ pid: 999999 }), "utf8");
    writeFileSync(
      join(oldBackupDir, "antigravity-oauth-token.bak"),
      JSON.stringify({ token: { access_token: "ya29.real-legacy-bak", refresh_token: "1//rt" } }),
      "utf8",
    );

    migrateLegacySeatState(homeDir, stateDir);
    migrateLegacySeatState(homeDir, stateDir);

    expect(existsSync(seatStateFilePath(homeDir))).toBe(true);
    expect(existsSync(legacySession)).toBe(false);
    expect(existsSync(legacyBridge)).toBe(false);
    expect(existsSync(legacyLock)).toBe(false);
    expect(existsSync(legacyCoord)).toBe(false);
    expect(readSeatReceipt(homeDir)?.lease_id).toBe(888);
    expect(readHomeSharedBridgeRecord(homeDir)?.instance_id).toBe("mig-inst-1");
    expect(seatLockPath(homeDir).startsWith(homeSeatStateDir(homeDir))).toBe(true);
    expect(seatCoordLockPath(homeDir).startsWith(homeSeatStateDir(homeDir))).toBe(true);
    expect(existsSync(join(personalBackupDir(stateDir), "gemini-session-manifest.json"))).toBe(true);
    expect(existsSync(join(oldBackupDir, "antigravity-oauth-token.bak"))).toBe(false);
    expect(await withSeatCoordLock(homeDir, async () => "ok")).toBe("ok");
  });

  test("hardware-id.ts produces unified hw-<32hex> format for both default CLI and profile-scoped daemons", () => {
    const homeDir = makeTempDir("tako-w2-hwid-");
    const hw = resolveHardwareDeviceIdentity();
    expect(hw.device_hardware_id).toMatch(/^hw-[0-9a-f]{32}$/);
    const cliFp = buildDeviceFingerprint(homeDir);
    const profFp = buildDeviceFingerprint(homeDir, { profile: "hq-agy" });
    expect(cliFp).toMatch(/^hw-[0-9a-f]{32}$/);
    expect(profFp).toMatch(/^hw-[0-9a-f]{32}$/);
    expect(cliFp).toBe(hw.device_hardware_id);
    expect(profFp).not.toBe(cliFp);
  });

  test("mode.ts decouples React hooks from implicit FS shim sync and NODE_ENV === 'test'", () => {
    const modeSrc = readFileSync(join(process.cwd(), "src", "clients", "agy-seat", "mode.ts"), "utf8");
    expect(modeSrc).not.toContain('NODE_ENV === "test"');
    expect(modeSrc).not.toContain('NODE_ENV !== "test"');

    const dir = makeTempDir("tako-w2-mode-");
    const cfgPath = join(dir, "config.json");
    let syncedMode: string | null = null;
    const res1 = applyAgySeatModeSync({
      nextMode: "cloud",
      currentSavedMode: "proxy",
      seatAllowed: true,
      configPath: cfgPath,
      syncShim: (m) => {
        syncedMode = m;
        return null;
      },
    });
    expect(res1.mode).toBe("cloud");
    expect(res1.persisted).toBe(true);
    expect(syncedMode).toBe("cloud");
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).agySeatMode).toBe("cloud");

    // Without syncShim callback, applyAgySeatModeSync persists config with zero implicit FS shim sync
    const res2 = applyAgySeatModeSync({
      nextMode: "local",
      currentSavedMode: "cloud",
      seatAllowed: true,
      configPath: cfgPath,
    });
    expect(res2.mode).toBe("local");
    expect(res2.shimResult).toBeNull();
    expect(JSON.parse(readFileSync(cfgPath, "utf8")).agySeatMode).toBe("local");
  });

  test("architecture invariants: single-facade SeatMenuView, centralized constants/platform, no ps heuristic", async () => {
    const menuSrc = readFileSync(join(process.cwd(), "src", "ui", "ink", "views", "SeatMenuView.tsx"), "utf8");
    expect(menuSrc).not.toMatch(/clients\/agy-seat\/[a-z-]+/);

    const agySeatDir = join(process.cwd(), "src", "clients", "agy-seat");
    for (const file of readdirSync(agySeatDir)) {
      if (!file.endsWith(".ts")) continue;
      const src = readFileSync(join(agySeatDir, file), "utf8");
      if (file !== "constants.ts") expect(src).not.toContain("shiroha.tech");
      if (file !== "platform.ts") expect(src).not.toContain("process.platform");
    }

    const sbSrc = readFileSync(join(agySeatDir, "shared-bridge.ts"), "utf8");
    const sbOpsSrc = readFileSync(join(agySeatDir, "shared-bridge-ops.ts"), "utf8");
    expect(sbSrc).not.toContain('spawnSync("ps"');
    expect(sbOpsSrc).not.toContain('spawnSync("ps"');
    expect(sbSrc).not.toContain("SEAT_PROCESS_CMD_RE");

    const homeDir = makeTempDir("tako-w2-stale-lock-");
    expect(
      await isStaleUnverifiedSharedBridgeLock(homeDir, {
        pid: 999999,
        alive: false,
        mode: "shared-bridge",
        instance_id: "dead-1",
      }),
    ).toBe(true);
  });
});
