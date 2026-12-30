import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachOrStartSharedBridge,
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  detachSharedBridgeSession,
  isPidAlive,
  persistSharedBridgeRecord,
  sha256Hex,
  writePlaceholderTokens,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat";
import { readStickySharedBridgePort } from "../src/clients/agy-seat/shared-bridge-state";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import {
  normalizeHardwareHost,
  resetCachedHardwareIdentityForTests,
  resolveHardwareDeviceIdentity,
} from "../src/clients/agy-seat/hardware-id";
import {
  startRevocableSeatGateway,
  waitForFileJson,
  waitUntil,
  writeMockAgyScript,
} from "./helpers/agy-seat-401-helper";

const tempDirs: string[] = [];
const spawnedProcs: Array<{ kill: (sig?: number | NodeJS.Signals) => void }> = [];
const extraServers: Array<{ close: (cb?: () => void) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  resetCachedHardwareIdentityForTests();
  while (spawnedProcs.length > 0) {
    try { spawnedProcs.pop()!.kill("SIGKILL"); } catch { /* ignore */ }
  }
  while (extraServers.length > 0) {
    const srv = extraServers.pop()!;
    await new Promise<void>((r) => srv.close(() => r()));
  }
  await new Promise((r) => setTimeout(r, 60));
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("v0.3.105 mid-run resilience: sticky proxy port, stable hardware-id, transparent 401 POST replay & legacy upgrade", () => {
  test("sticky proxy port: full daemon stop & restart reuses exact same proxy_url port, and falls back cleanly on EADDRINUSE", async () => {
    const root = makeTempDir("tako-seat-sticky-port-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const stateDir = join(takoHome, "agy-seat");
    mkdirSync(stateDir, { recursive: true });

    const gw = await startRevocableSeatGateway();
    const creds = { token: "sk-sticky-user", tokenSource: "test", gatewayUrl: gw.url, takoDir: takoHome, homeDir, stateDir };
    const flags = parseSeatArgs(["start", "cli", "--restore-on-exit"]);

    try {
      const h1 = await attachOrStartSharedBridge(creds, flags, "cli");
      const firstProxyUrl = h1.bridge.proxy_url;
      const firstPort = Number(new URL(firstProxyUrl).port);
      expect(firstPort).toBeGreaterThan(0);
      expect(readStickySharedBridgePort(homeDir)).toBe(firstPort);

      await detachSharedBridgeSession(h1, { forceRestore: true });
      await waitUntil(() => !isPidAlive(h1.bridge.pid), 5_000, "first daemon exited");

      // Second independent daemon start binds the exact same sticky port!
      const h2 = await attachOrStartSharedBridge(creds, flags, "cli");
      expect(h2.bridge.pid).not.toBe(h1.bridge.pid);
      expect(h2.bridge.proxy_url).toBe(firstProxyUrl);
      await detachSharedBridgeSession(h2, { forceRestore: true });
      await waitUntil(() => !isPidAlive(h2.bridge.pid), 5_000, "second daemon exited");

      // Occupy firstPort externally -> next daemon gracefully falls back to an available port and updates sticky port.
      const blocker = net.createServer();
      extraServers.push(blocker);
      await new Promise<void>((resolve, reject) => {
        blocker.once("error", reject);
        blocker.listen(firstPort, "127.0.0.1", () => resolve());
      });

      const h3 = await attachOrStartSharedBridge(creds, flags, "cli");
      const thirdPort = Number(new URL(h3.bridge.proxy_url).port);
      expect(thirdPort).toBeGreaterThan(0);
      expect(thirdPort).not.toBe(firstPort);
      expect(readStickySharedBridgePort(homeDir)).toBe(thirdPort);

      await detachSharedBridgeSession(h3, { forceRestore: true });
      await waitUntil(() => !isPidAlive(h3.bridge.pid), 5_000, "third daemon exited");
    } finally {
      await gw.close();
    }
  });

  test("hardware-id persistence & Bonjour -2 suffix immunity prevent transient ioreg timeout from creating a 3rd hw-* device", () => {
    const root = makeTempDir("tako-seat-hwid-03105-");
    const homeDir = join(root, "home");
    mkdirSync(homeDir, { recursive: true });

    expect(normalizeHardwareHost("wangshiandeMacBook-Pro-2.local")).toBe("wangshiandemacbook-pro");
    expect(normalizeHardwareHost("wangshiandeMacBook-Pro-15")).toBe("wangshiandemacbook-pro");
    expect(normalizeHardwareHost("wangshiandeMacBook-Pro")).toBe("wangshiandemacbook-pro");
    // Hostnames ending in long model numbers (>3 digits, e.g. dev-2026) are preserved:
    expect(normalizeHardwareHost("workstation-2026")).toBe("workstation-2026");

    const initialId = resolveHardwareDeviceIdentity({
      platform: "darwin",
      arch: "arm64",
      host: "wangshiandeMacBook-Pro",
      homeDir,
      readRawUuid: () => "A1B2C3D4-E5F6-7890-ABCD-EF1234567890",
    }).device_hardware_id;
    expect(initialId).toMatch(/^hw-[0-9a-f]{32}$/);

    const cacheFile = join(homeDir, ".tako", "agy-seat", "hardware-id.json");
    expect(existsSync(cacheFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
    }

    // Simulate bridge restart under heavy CPU where ioreg times out (returns "") AND macOS renamed host to -2:
    resetCachedHardwareIdentityForTests();
    const afterTimeoutId = resolveHardwareDeviceIdentity({
      platform: "darwin",
      arch: "arm64",
      host: "wangshiandeMacBook-Pro-2.local",
      homeDir,
      readRawUuid: () => "",
    }).device_hardware_id;
    expect(afterTimeoutId).toBe(initialId);

    // Even on a fresh machine with NO UUID available on 1st try, transient retry recovers on 2nd read:
    const homeDir2 = join(root, "home2");
    let calls = 0;
    const recoveredOnRetry = resolveHardwareDeviceIdentity({
      platform: "darwin",
      arch: "arm64",
      host: "MacBook-Pro",
      homeDir: homeDir2,
      readRawUuid: () => {
        calls += 1;
        return calls === 1 ? "" : "11112222-3333-4444-5555-666677778888";
      },
    }).device_hardware_id;
    expect(calls).toBe(2);
    expect(existsSync(join(homeDir2, ".tako", "agy-seat", "hardware-id.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(homeDir2, ".tako", "agy-seat", "hardware-id.json"), "utf8")).raw_uuid).toBe(
      "11112222-3333-4444-5555-666677778888",
    );
    expect(recoveredOnRetry).toMatch(/^hw-[0-9a-f]{32}$/);
  });

  test("transparent 1-shot 401 replay: mid-run POST streamGenerateContent with JSON payload recovers with 200 on first try", async () => {
    const root = makeTempDir("tako-seat-post-replay-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const mockAgy = writeMockAgyScript(root);
    const gw = await startRevocableSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-replay-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgy, ctrlDir, "win1",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);

      // Simulate 30m idle / laptop sleep expiring lease 101 on gateway right before user sends next chat turn:
      gw.revokeCurrentLease();
      const payload = JSON.stringify({
        model: "models/gemini-2.5-pro",
        contents: [{ role: "user", parts: [{ text: "请继续执行架构重构任务，不要中断" }] }],
      });
      writeFileSync(
        join(ctrlDir, "win1.probe"),
        JSON.stringify({
          host: "cloudcode-pa.googleapis.com",
          method: "POST",
          path: "/v1internal:streamGenerateContent?alt=sse",
          body: payload,
        }),
        "utf8",
      );
      const probe = await waitForFileJson<{ ok: boolean; status: number; body: string }>(join(ctrlDir, "win1.probe.json"));
      expect(probe.ok).toBe(true);
      expect(probe.status).toBe(200);
      const parsed = JSON.parse(probe.body);
      expect(parsed.lease_id).toBe(102);
      expect(parsed.raw_body).toBe(payload);
      expect(gw.acquireCount).toBe(2);

      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
    } finally {
      await gw.close();
    }
  });

  test("legacy pre-0.3.105 daemon ignoring refresh_lease on /attach is evicted and replaced seamlessly", async () => {
    const root = makeTempDir("tako-seat-legacy-upgrade-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const stateDir = canonicalizeSeatPath(join(takoHome, "agy-seat"), homeDir);
    mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const gw = await startRevocableSeatGateway();
    gw.revokeCurrentLease(); // lease 99 is inactive on gateway
    const owner = computeSeatOwnerHash(stateDir, homeDir);
    const staleToken = "ya29.tako-seat.stale-99";
    const staleHash = sha256Hex(staleToken);
    writePlaceholderTokens(homeDir, stateDir, staleToken, "old@example.com");

    let legacyShutdown = 0;
    const legacySrv = http.createServer((req, res) => {
      const url = (req.url ?? "/").split("?")[0];
      res.setHeader("Content-Type", "application/json");
      if (url === "/health") {
        res.end(
          JSON.stringify({
            ok: true, ready: true, lease_valid: true, cli_version: "0.3.104",
            instance_id: "legacy-03104", pid: process.pid, owner, state_dir: stateDir,
            gateway: sha256Hex(gw.url), identity: sha256Hex("sk-legacy-user"),
            proxy_url: "http://127.0.0.1:19995", control_port: (legacySrv.address() as AddressInfo).port,
            ca_cert_path: "", ca_bundle_path: "", lease_id: 99, lease_token_hash: staleHash,
            account_code: "acct-old", account_email: "old@example.com", slot_no: 1,
            auto_switch: true, remain_cny: 10, personal_backed_up: false, active_sessions: 1,
          }),
        );
        return;
      }
      if (url === "/attach") {
        // Simulate pre-0.3.105 daemon that ignores refresh_lease: true and returns stale lease_id 99
        res.end(
          JSON.stringify({
            ok: true,
            active_window_count: 2,
            bridge: {
              version: 1, instance_id: "legacy-03104", pid: process.pid, owner, state_dir: stateDir,
              gateway: sha256Hex(gw.url), identity: sha256Hex("sk-legacy-user"), device_fingerprint: "fp-old",
              proxy_url: "http://127.0.0.1:19995", control_port: (legacySrv.address() as AddressInfo).port,
              bridge_secret: "sec-legacy", ca_cert_path: "", ca_bundle_path: "",
              lease_id: 99, lease_token_hash: staleHash, account_code: "acct-old", account_email: "old@example.com",
              slot_no: 1, auto_switch: true, remain_cny: 10, personal_backed_up: false, started_at: new Date().toISOString(),
            },
          }),
        );
        return;
      }
      if (url === "/shutdown") {
        legacyShutdown += 1;
        res.end(JSON.stringify({ ok: true, active_sessions: 0, shutting_down: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    extraServers.push(legacySrv);
    await new Promise<void>((r) => legacySrv.listen(0, "127.0.0.1", () => r()));

    const legacyRec: SharedBridgeRecord = {
      version: 1, instance_id: "legacy-03104", pid: process.pid, owner, state_dir: stateDir,
      gateway: sha256Hex(gw.url), identity: sha256Hex("sk-legacy-user"), device_fingerprint: "fp-old",
      proxy_url: "http://127.0.0.1:19995", control_port: (legacySrv.address() as AddressInfo).port,
      bridge_secret: "sec-legacy", ca_cert_path: "", ca_bundle_path: "",
      lease_id: 99, lease_token_hash: staleHash, account_code: "acct-old", account_email: "old@example.com",
      slot_no: 1, auto_switch: true, remain_cny: 10, personal_backed_up: false, started_at: new Date().toISOString(),
    };
    persistSharedBridgeRecord(homeDir, stateDir, legacyRec);

    try {
      const handle = await attachOrStartSharedBridge(
        { token: "sk-legacy-user", tokenSource: "test", gatewayUrl: gw.url, takoDir: takoHome, homeDir, stateDir },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
      expect(legacyShutdown).toBe(1);
      expect(handle.reusedSharedBridge).toBe(false);
      expect(handle.bridge.lease_id).toBe(101);
      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitUntil(() => !isPidAlive(handle.bridge.pid), 5_000, "replacement daemon exit");
    } finally {
      await gw.close();
    }
  });
});
