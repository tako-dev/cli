import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  PlaceholderManager,
  SeatBridgeEngine,
  acquireSeatLock,
  applyAgySeatModeSync,
  attachNamedSignalHandlers,
  buildDeviceFingerprint,
  directNodeFetch,
  homeSeatStateDir,
  migrateLegacyBackupDir,
  migrateLegacySeatState,
  persistSharedBridgeRecord,
  personalBackupDir,
  readHomeSharedBridgeRecord,
  readSeatLockInfo,
  readSeatReceipt,
  redactSecretValues,
  resolveHardwareDeviceIdentity,
  sanitizeDaemonStderr,
  seatCoordLockPath,
  seatLockPath,
  seatStateFilePath,
  sha256Hex,
  withSeatCoordLock,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat";
import { DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS } from "../src/clients/agy-seat/direct-http";
import { isStaleUnverifiedSharedBridgeLock } from "../src/clients/agy-seat/shared-bridge-ops";
import { httpsViaConnectProxy } from "./helpers/agy-seat-proxy-helper";

const tempDirs: string[] = [];
const activeServers: Array<net.Server | http.Server> = [];
const activeSockets: net.Socket[] = [];
const activeEngines: SeatBridgeEngine[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const eng of activeEngines.splice(0)) {
    await eng.shutdown().catch(() => {});
  }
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

  test("state-store migrates legacy files idempotently, merges receipt into existing state.json, writes before unlink, and respects live legacy locks", async () => {
    const root = makeTempDir("tako-w2-migrate-");
    const homeDir = join(root, "home");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const geminiDir = join(homeDir, ".gemini");
    const oldBackupDir = join(stateDir, "backup");
    mkdirSync(geminiDir, { recursive: true });
    mkdirSync(oldBackupDir, { recursive: true });

    const sampleBridge: SharedBridgeRecord = {
      version: 1, instance_id: "mig-inst-1", pid: process.pid, owner: sha256Hex(stateDir),
      gateway: sha256Hex("https://seat.shiroha.tech"), identity: sha256Hex("sk-mig"),
      device_fingerprint: "tako-cli-0123456789abcdef", proxy_url: "http://127.0.0.1:19999",
      control_port: 19998, bridge_secret: "sec", ca_cert_path: "", ca_bundle_path: "",
      lease_id: 888, lease_token_hash: sha256Hex("ya29.tako-seat.migrated"),
      account_code: "u20-1", account_email: "a@tako", slot_no: 1, auto_switch: true,
      remain_cny: 10, personal_backed_up: false, started_at: new Date().toISOString(),
    };
    // Pre-seed state.json with ONLY shared_bridge (no receipt yet) -> legacy session receipt MUST still merge!
    persistSharedBridgeRecord(homeDir, stateDir, sampleBridge);

    const legacySession = join(geminiDir, ".tako-seat-gemini-session.json");
    const legacyLock = join(geminiDir, ".tako-seat-gemini.lock");
    const legacyCoord = join(geminiDir, ".tako-seat-gemini-coord.lock");
    const sessionJson = JSON.stringify({
      owner: sha256Hex(stateDir), gateway: sha256Hex("https://seat.shiroha.tech"),
      token_hash: sha256Hex("ya29.tako-seat.migrated"), identity: sha256Hex("sk-mig"),
      client_kind: "agy-cli", device_fingerprint: "tako-cli-0123456789abcdef", lease_id: 888,
    });
    writeFileSync(legacySession, sessionJson, "utf8");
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
    expect(existsSync(legacyLock)).toBe(false);
    expect(existsSync(legacyCoord)).toBe(false);
    expect(readSeatReceipt(homeDir)?.lease_id).toBe(888);
    expect(readHomeSharedBridgeRecord(homeDir)?.instance_id).toBe("mig-inst-1");
    expect(seatLockPath(homeDir).startsWith(homeSeatStateDir(homeDir))).toBe(true);
    expect(seatCoordLockPath(homeDir).startsWith(homeSeatStateDir(homeDir))).toBe(true);
    expect(existsSync(join(personalBackupDir(stateDir), "gemini-session-manifest.json"))).toBe(true);
    expect(existsSync(join(oldBackupDir, "antigravity-oauth-token.bak"))).toBe(false);
    expect(await withSeatCoordLock(homeDir, async () => "ok")).toBe("ok");

    // Live legacy lock coexistence: backup/ and legacy session stay intact AND readSeatLockInfo / acquireSeatLock detect it!
    const root2 = makeTempDir("tako-w2-live-legacy-");
    const home2 = join(root2, "home");
    const state2 = join(home2, ".tako", "agy-seat");
    const gemini2 = join(home2, ".gemini");
    const bak2 = join(state2, "backup");
    mkdirSync(gemini2, { recursive: true });
    mkdirSync(bak2, { recursive: true });
    const legLock2 = join(gemini2, ".tako-seat-gemini.lock");
    const legSess2 = join(gemini2, ".tako-seat-gemini-session.json");
    writeFileSync(legLock2, JSON.stringify({ pid: process.pid, mode: "shared-bridge" }), "utf8");
    writeFileSync(legSess2, sessionJson, "utf8");
    writeFileSync(join(bak2, "antigravity-oauth-token.bak"), '{"token":{"access_token":"ya29.real"}}', "utf8");

    migrateLegacySeatState(home2, state2);
    expect(existsSync(legLock2)).toBe(true);
    expect(existsSync(legSess2)).toBe(true);
    expect(existsSync(join(bak2, "antigravity-oauth-token.bak"))).toBe(true);
    expect(readSeatLockInfo(home2)?.pid).toBe(process.pid);
    expect(() => acquireSeatLock(home2)).toThrow("云端坐席窗口正在运行");

    // Write-before-unlink on manifest failure: .bak source must remain untouched if manifestPath write fails
    const root3 = makeTempDir("tako-w2-wbu-");
    const state3 = join(root3, "state");
    mkdirSync(join(state3, "backup"), { recursive: true });
    const bakFile3 = join(state3, "backup", "antigravity-oauth-token.bak");
    writeFileSync(bakFile3, '{"token":{"access_token":"ya29.preserve-me"}}', "utf8");
    // Block manifestPath with a directory so atomicWriteFile(manifestPath) throws
    mkdirSync(join(personalBackupDir(state3), "gemini-session-manifest.json"), { recursive: true });
    expect(() => migrateLegacyBackupDir(state3)).toThrow();
    expect(existsSync(bakFile3)).toBe(true);

    // Write-before-unlink on state.json failure: legacy session file must remain untouched
    const root4 = makeTempDir("tako-w2-wbu-state-");
    const home4 = join(root4, "home");
    mkdirSync(join(home4, ".gemini"), { recursive: true });
    const legSess4 = join(home4, ".gemini", ".tako-seat-gemini-session.json");
    writeFileSync(legSess4, sessionJson, "utf8");
    mkdirSync(seatStateFilePath(home4), { recursive: true });
    expect(() => migrateLegacySeatState(home4)).toThrow();
    expect(existsSync(legSess4)).toBe(true);
  });

  test("hardware-id.ts preserves exact legacy CLI & resident-daemon fingerprints alongside canonical hw-<32hex> hardware ID", () => {
    const homeDir = makeTempDir("tako-w2-hwid-");
    const hw = resolveHardwareDeviceIdentity();
    expect(hw.device_hardware_id).toMatch(/^hw-[0-9a-f]{32}$/);

    const expectedCliFp = `tako-cli-${sha256Hex(`${hostname()}|${process.platform}|${process.arch}|${homeDir}`).slice(0, 16)}`;
    expect(buildDeviceFingerprint(homeDir)).toBe(expectedCliFp);

    const expectedResidentFp = sha256Hex(`tako-seat-daemon:${hostname()}:hq-agy`).slice(0, 32);
    expect(buildDeviceFingerprint(homeDir, { profile: "hq-agy" })).toBe(expectedResidentFp);
    expect(expectedResidentFp.length).toBe(32);
    expect(expectedResidentFp.startsWith("hw-")).toBe(false);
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

  test("isStaleUnverifiedSharedBridgeLock retries transient unreachable probes and SeatBridgeEngine window mode reacquires on 503 lease-invalid", async () => {
    const homeDir = makeTempDir("tako-w2-retry-lock-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const rec: SharedBridgeRecord = {
      version: 1, instance_id: "live-inst-1", pid: process.pid + 1, owner: sha256Hex(stateDir),
      gateway: sha256Hex("https://seat.shiroha.tech"), identity: sha256Hex("sk-retry"),
      device_fingerprint: "tako-cli-0123456789abcdef", proxy_url: "http://127.0.0.1:19999",
      control_port: 19998, bridge_secret: "sec", ca_cert_path: "", ca_bundle_path: "",
      lease_id: 1, lease_token_hash: sha256Hex("ya29.tako-seat.live"),
      account_code: "u20-1", account_email: "a@tako", slot_no: 1, auto_switch: true,
      remain_cny: 10, personal_backed_up: false, started_at: new Date().toISOString(),
    };
    persistSharedBridgeRecord(homeDir, stateDir, rec);

    // 2 transient unreachable failures followed by 1 healthy response -> lock is LIVE (returns false)
    let probeCalls = 0;
    const staleTransient = await isStaleUnverifiedSharedBridgeLock(
      homeDir,
      { pid: rec.pid, alive: true, mode: "shared-bridge", instance_id: rec.instance_id },
      {
        maxAttempts: 3,
        retryDelayMs: 5,
        probeFn: async () => {
          probeCalls++;
          if (probeCalls < 3) return { state: "unreachable", health: null };
          return { state: "healthy", health: { ...rec, ok: true, ready: true, active_sessions: 1 } };
        },
      },
    );
    expect(probeCalls).toBe(3);
    expect(staleTransient).toBe(false);

    // 3 consecutive unreachable failures -> lock IS stale (returns true)
    let deadCalls = 0;
    const staleDead = await isStaleUnverifiedSharedBridgeLock(
      homeDir,
      { pid: rec.pid, alive: true, mode: "shared-bridge", instance_id: rec.instance_id },
      {
        maxAttempts: 3,
        retryDelayMs: 5,
        probeFn: async () => {
          deadCalls++;
          return { state: "unreachable", health: null };
        },
      },
    );
    expect(deadCalls).toBe(3);
    expect(staleDead).toBe(true);

    // SeatBridgeEngine window mode: 503 with TAKO_ACCOUNT_NOT_ACTIVE_REACQUIRE_SEAT triggers singleflight reacquire
    const gwSrv = http.createServer((req, res) => {
      if (req.url?.includes("trigger503")) {
        res.writeHead(503, {
          "Content-Type": "application/json",
          "X-Tako-Seat-Error-Code": "TAKO_ACCOUNT_NOT_ACTIVE_REACQUIRE_SEAT",
        });
        res.end(JSON.stringify({ error: { code: 503, message: "TAKO_ACCOUNT_NOT_ACTIVE_REACQUIRE_SEAT" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    activeServers.push(gwSrv);
    await new Promise<void>((r) => gwSrv.listen(0, "127.0.0.1", () => r()));
    const gwUrl = `http://127.0.0.1:${(gwSrv.address() as AddressInfo).port}`;

    let acquireCalls = 0;
    const eng = new SeatBridgeEngine({
      homeDir,
      stateDir,
      gatewayUrl: gwUrl,
      clientKind: "agy-cli",
      clientOs: "darwin",
      deviceFingerprint: "tako-cli-test",
      autoSwitch: true,
      readToken: () => "sk-test-503",
      reacquireMode: "window",
      fetchFn: (async () => {
        acquireCalls++;
        return new Response(
          JSON.stringify({
            lease_id: 200 + acquireCalls, lease_token: `ya29.tako-seat.reacq-${acquireCalls}`,
            account_code: "u20-new", account_email: "seat@tako", slot_no: 1,
            expires_at: "2099-01-01T00:00:00Z", remain_cny: 100,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    });
    activeEngines.push(eng);
    eng.applyAcquireResponse({
      lease_id: 100, lease_token: "ya29.tako-seat.init", account_code: "u20-old",
      account_email: "seat@tako", slot_no: 1, expires_at: "2099-01-01T00:00:00Z", remain_cny: 100,
    });
    await eng.startBridge();

    // First a 200 so loop-breaker records progress on initial lease
    expect((await httpsViaConnectProxy({
      proxyPort: eng.port, targetHost: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:ok", caPem: eng.ca.certPem,
    })).status).toBe(200);
    // Then 503 with TAKO_SEAT_LEASE_INVALID must trigger singleflight reacquire
    expect((await httpsViaConnectProxy({
      proxyPort: eng.port, targetHost: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:trigger503", caPem: eng.ca.certPem,
    })).status).toBe(503);
    await eng.drainInFlight(3_000);
    expect(acquireCalls).toBe(1);
    expect(eng.currentLease?.leaseId).toBe(201);
  });

  test("architecture invariants: single-facade views, centralized constants/platform, no ps heuristic", () => {
    for (const view of ["SeatMenuView.tsx", "LauncherView.tsx", "LauncherChrome.tsx"]) {
      const src = readFileSync(join(process.cwd(), "src", "ui", "ink", "views", view), "utf8");
      expect(src).not.toMatch(/clients\/agy-seat\/[a-z-]+/);
    }
    const agySeatDir = join(process.cwd(), "src", "clients", "agy-seat");
    for (const file of readdirSync(agySeatDir)) {
      if (!file.endsWith(".ts")) continue;
      const src = readFileSync(join(agySeatDir, file), "utf8");
      if (file !== "constants.ts") expect(src).not.toContain("shiroha.tech");
      if (file !== "platform.ts") expect(src).not.toContain("process.platform");
    }
    expect(readFileSync(join(agySeatDir, "shared-bridge.ts"), "utf8")).not.toContain('spawnSync("ps"');
    expect(readFileSync(join(agySeatDir, "shared-bridge-ops.ts"), "utf8")).not.toContain('spawnSync("ps"');
  });
});
