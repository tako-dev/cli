import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
  isPidAlive,
  readHomeSharedBridgeRecord,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import {
  createOnDemandLeaseGuard,
  shouldKeepBridgeAfterInactiveGatewayCheck,
  shouldReacquireOnDemandLeaseStatus,
} from "../src/clients/agy-seat/shared-bridge-lease";
import { requestSharedBridgeControl } from "../src/clients/agy-seat/shared-bridge-state";
import {
  startRevocableSeatGateway,
  waitForFileJson,
  waitUntil,
  writeMockAgyScript,
} from "./helpers/agy-seat-401-helper";

const tempDirs: string[] = [];
const spawnedProcs: Array<{ kill: (sig?: number | NodeJS.Signals) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("agy-seat shared bridge force-release & on-demand lease guard", () => {
  test("force shutdown without lease_invalidated still releases the seat on exit (hang recovery path)", async () => {
    const root = makeTempDir("tako-seat-force-release-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const gw = await startRevocableSeatGateway();
    const env = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-force-release-test", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1",
    };
    const mock = writeMockAgyScript(root);
    const win1 = Bun.spawn([
      process.execPath, join(import.meta.dir, "../src/index.ts"), "agy", "seat", "start", "cli",
      "--restore-on-exit", "--release-on-exit", "--bin", process.execPath, "--", mock, root, "win1",
    ], { env, stdout: "pipe", stderr: "pipe" });
    spawnedProcs.push(win1);
    try {
      const ready = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(root, "win1.ready.json"));
      expect(ready.initialStatus).toBe(200);
      const rec = readHomeSharedBridgeRecord(homeDir)!;
      expect(rec).not.toBeNull();
      const resp = await requestSharedBridgeControl({
        port: rec.control_port,
        secret: rec.bridge_secret,
        method: "POST",
        path: "/shutdown",
        body: { force: true, lease_invalidated: false, reason: "attach_hung_control_plane" },
        timeoutMs: 3_000,
      });
      expect(resp.status).toBe(200);
      await waitUntil(() => !isPidAlive(rec.pid), 6_000, "forced bridge exit");
      expect(gw.releaseCount).toBe(1);
    } finally {
      writeFileSync(join(root, "win1.stop"), "1");
      await gw.close();
    }
  }, 20_000);

  test("on demand after idle expiry the first request goes through once, reacquiring on absent or mismatched lease", async () => {
    for (const mode of ["expired", "mismatch", "active"] as const) {
      const root = makeTempDir(`tako-seat-idle-${mode}-`);
      const homeDir = join(root, "home");
      const takoDir = join(root, "tako");
      const stateDir = join(takoDir, "agy-seat");
      const gw = await startRevocableSeatGateway();
      gw.setFirstExpiry(new Date(Date.now() - 60_000).toISOString());
      const creds = { homeDir, takoDir, stateDir, token: "sk-test-idle", tokenSource: "test", gatewayUrl: gw.url };
      const flags = parseSeatArgs(["start", "cli", "--restore-on-exit"]);
      const handle = await attachOrStartSharedBridge(creds, flags, "cli");
      try {
        if (mode === "expired") gw.revokeCurrentLease();
        if (mode === "mismatch") gw.setLeasesMeMode("other_lease");
        const expectReacquire = mode !== "active";
        expect(gw.leasesMeCount).toBe(0);
        expect(gw.acquireCount).toBe(1);
        const client = Bun.spawn([process.execPath, writeMockAgyScript(root), root, "idle"], {
          env: { ...process.env, HTTPS_PROXY: handle.bridge.proxy_url, AGY_CA_CERT: handle.bridge.ca_cert_path },
          stdout: "pipe", stderr: "pipe",
        });
        spawnedProcs.push(client);
        const ready = await waitForFileJson<{ initialStatus: number; initialBody: string }>(join(root, "idle.ready.json"));
        expect(ready.initialStatus).toBe(200);
        expect(JSON.parse(ready.initialBody).lease_id).toBe(expectReacquire ? 102 : 101);
        expect(gw.proxyCount).toBe(1);
        expect(gw.leasesMeCount).toBe(1);
        expect(gw.acquireCount).toBe(expectReacquire ? 2 : 1);
        writeFileSync(join(root, "idle.probe"), "/v1internal:ping");
        expect((await waitForFileJson<{ status: number }>(join(root, "idle.probe.json"))).status).toBe(200);
        expect(gw.leasesMeCount).toBe(1);
        writeFileSync(join(root, "idle.stop"), "1");
        expect(await client.exited).toBe(0);
      } finally {
        await detachSharedBridgeSession(handle);
        await gw.close();
      }
    }
  }, 20000);

  test("on-demand lease guard handles lease_id_mismatch, no_active_lease, fallback backoff, and refresh preservation", async () => {
    expect(shouldReacquireOnDemandLeaseStatus({ state: "inactive", reason: "no_active_lease" })).toBe("idle_expiry");
    expect(shouldReacquireOnDemandLeaseStatus({ state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 })).toBe("lease_id_mismatch");
    expect(shouldReacquireOnDemandLeaseStatus({ state: "inactive", reason: "HTTP_401" })).toBeNull();
    expect(shouldReacquireOnDemandLeaseStatus({ state: "active", activeLeaseId: 101 })).toBeNull();

    const freshTs = new Date().toISOString();
    const staleTs = new Date(Date.now() - 15_000).toISOString();
    expect(shouldKeepBridgeAfterInactiveGatewayCheck({
      gwCheck: { state: "inactive", reason: "no_active_lease" }, previousLeaseId: 101,
      currentHealth: { lease_id: 101, lease_refreshing: true, lease_refresh_started_at: freshTs },
    })).toBe(true);
    expect(shouldKeepBridgeAfterInactiveGatewayCheck({
      gwCheck: { state: "inactive", reason: "no_active_lease" }, previousLeaseId: 101,
      currentHealth: { lease_id: 101, lease_refreshing: true },
    })).toBe(false);
    expect(shouldKeepBridgeAfterInactiveGatewayCheck({
      gwCheck: { state: "inactive", reason: "no_active_lease" }, previousLeaseId: 101,
      currentHealth: { lease_id: 101, lease_refreshing: true, lease_refresh_started_at: staleTs },
    })).toBe(false);
    expect(shouldKeepBridgeAfterInactiveGatewayCheck({
      gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 }, previousLeaseId: 101,
      currentHealth: { lease_id: 101, lease_refreshing: true, lease_refresh_started_at: freshTs },
    })).toBe(true);
    expect(shouldKeepBridgeAfterInactiveGatewayCheck({
      gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 }, previousLeaseId: 101,
      currentHealth: { lease_id: 101, lease_refreshing: true },
    })).toBe(false);
    expect(shouldKeepBridgeAfterInactiveGatewayCheck({
      gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 }, previousLeaseId: 101,
      currentHealth: { lease_id: 101, lease_refreshing: false },
    })).toBe(false);

    let nowMs = 1_700_000_000_000;
    let leaseId = 101;
    let verifyCalls = 0;
    const reacquireReasons: string[] = [];
    const guard = createOnDemandLeaseGuard({
      gatewayUrl: "http://127.0.0.1:9999",
      token: "sk-guard-test",
      initialExpiresAt: new Date(nowMs - 1_000).toISOString(),
      getCurrentLeaseId: () => leaseId,
      isUnavailable: () => false,
      getReacquireInFlight: () => null,
      verifyLease: async () => {
        verifyCalls++;
        return verifyCalls === 1
          ? { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 999 }
          : { state: "unknown", reason: "HTTP_503" };
      },
      triggerReacquire: async (reason) => {
        reacquireReasons.push(reason);
        leaseId = 102;
        guard.resetExpiry(new Date(nowMs + 60_000).toISOString());
        return true;
      },
      now: () => nowMs,
      fallbackRecheckMs: 30_000,
    });

    expect(await guard.beforeForward()).toBe(true);
    expect(verifyCalls).toBe(1);
    expect(reacquireReasons).toEqual(["lease_id_mismatch"]);
    expect(guard.beforeForward()).toBe(true);
    expect(verifyCalls).toBe(1);

    nowMs += 61_000;
    expect(await guard.beforeForward()).toBe(true);
    expect(verifyCalls).toBe(2);
    expect(guard.beforeForward()).toBe(true);
    expect(verifyCalls).toBe(2);
  });
});
