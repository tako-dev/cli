import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachOrStartSharedBridge,
  canAttemptBridgeReacquire,
  classifySharedBridgeHealth,
  detachSharedBridgeSession,
  evaluateGatewayLeaseStatus,
  isPidAlive,
  readHomeSharedBridgeRecord,
  verifyBridgeLeaseWithGateway,
  type SharedBridgeHealth,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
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

describe("agy-seat shared bridge 401 policy helpers & revoked-lease eviction", () => {
  test("evaluateGatewayLeaseStatus, classifySharedBridgeHealth, canAttemptBridgeReacquire, and verifyBridgeLeaseWithGateway cover all edge cases", async () => {
    expect(evaluateGatewayLeaseStatus({ active: false }, 101)).toEqual({ state: "inactive", reason: "no_active_lease" });
    expect(
      evaluateGatewayLeaseStatus({
        active: true,
        lease: {
          id: 101, account_id: 1, slot_no: 1, client_kind: "agy-cli", client_os: "darwin",
          status: "active", expires_at: "2099-01-01T00:00:00Z", last_active_at: "2026-12-28T00:00:00Z",
        },
      }, 101),
    ).toEqual({ state: "active", activeLeaseId: 101 });

    expect(
      evaluateGatewayLeaseStatus({
        active: true,
        lease: {
          id: 101, account_id: 1, slot_no: 1, client_kind: "agy-cli", client_os: "darwin",
          status: "revoked", expires_at: "2099-01-01T00:00:00Z", last_active_at: "2026-12-28T00:00:00Z",
        },
      }, 101),
    ).toEqual({ state: "inactive", reason: "lease_status_revoked", activeLeaseId: undefined });

    expect(
      evaluateGatewayLeaseStatus({
        active: true,
        lease: {
          id: 202, account_id: 1, slot_no: 1, client_kind: "agy-cli", client_os: "darwin",
          status: "active", expires_at: "2099-01-01T00:00:00Z", last_active_at: "2026-12-28T00:00:00Z",
        },
      }, 101),
    ).toEqual({ state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 });

    expect(
      evaluateGatewayLeaseStatus({
        active: true,
        active_leases: [{
          id: 101, provider: "gpt", account_id: 9, slot_no: 1, client_kind: "codex", client_os: "darwin",
          status: "active", expires_at: "2099-01-01T00:00:00Z", last_active_at: "2026-12-28T00:00:00Z",
        }],
      }, 101).state,
    ).toBe("inactive");

    expect(
      evaluateGatewayLeaseStatus({
        active: true,
        active_leases: [{
          id: 101, provider: "gemini", account_id: 1, slot_no: 1, client_kind: "agy-cli", client_os: "darwin",
          status: "active", expires_at: "2099-01-01T00:00:00Z", last_active_at: "2026-12-28T00:00:00Z",
        }],
      }, 101),
    ).toEqual({ state: "active", activeLeaseId: 101 });

    const baseHealth = {
      ok: true, ready: true, shutting_down: false, lease_valid: true, reauth_required: false,
      instance_id: "inst-1", pid: 123, owner: "o", gateway: "g", identity: "i",
      proxy_url: "http://127.0.0.1:9999", control_port: 9998, ca_cert_path: "/tmp/ca.pem",
      ca_bundle_path: "/tmp/bundle.pem", lease_id: 101, lease_token_hash: "h",
      account_code: "acc", account_email: "a@b.c", slot_no: 1, auto_switch: true,
      remain_cny: 10, personal_backed_up: false, active_sessions: 1,
    } as SharedBridgeHealth;
    expect(classifySharedBridgeHealth(baseHealth)).toEqual({ healthy: true });
    expect(classifySharedBridgeHealth({ ...baseHealth, reauth_required: true })).toEqual({ healthy: false, reason: "reauth_required" });
    expect(classifySharedBridgeHealth({ ...baseHealth, lease_valid: false })).toEqual({ healthy: false, reason: "lease_invalid" });
    expect(classifySharedBridgeHealth({ ...baseHealth, shutting_down: true })).toEqual({ healthy: false, reason: "shutting_down" });

    const g1 = canAttemptBridgeReacquire({ timestamps: [], now: 1_000, leaseSawSuccess: true });
    expect(g1.allowed).toBe(true);
    const g2 = canAttemptBridgeReacquire({ timestamps: g1.nextTimestamps, now: 1_500, leaseSawSuccess: false });
    expect(g2.allowed).toBe(false);
    expect(g2.reason).toBe("reacquire_no_progress");
    const g3 = canAttemptBridgeReacquire({ timestamps: [1_000, 2_000, 3_000], now: 4_000, leaseSawSuccess: true });
    expect(g3.allowed).toBe(false);
    expect(g3.reason).toBe("reacquire_rate_limited");

    const gw = await startRevocableSeatGateway();
    try {
      gw.setLeasesMeMode("401");
      expect((await verifyBridgeLeaseWithGateway({ gatewayUrl: gw.url, token: "sk-x", leaseId: 101 })).state).toBe("inactive");
      gw.setLeasesMeMode("404");
      expect((await verifyBridgeLeaseWithGateway({ gatewayUrl: gw.url, token: "sk-x", leaseId: 101 })).state).toBe("unknown");
    } finally {
      await gw.close();
    }
  });

  test("server-revoked lease: new window attachOrStartSharedBridge evicts zombie bridge via /api/v1/leases/me and re-acquires fresh lease", async () => {
    const root = makeTempDir("tako-seat-revoke-evict-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-evict", refresh_token: "1//evict-rt", token_type: "Bearer" },
      auth_method: "consumer",
      unified: true,
    });
    writeFileSync(unifiedPath, personalToken, "utf8");

    const mockAgy = writeMockAgyScript(root);
    const gw = await startRevocableSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-evict-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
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
      expect(gw.acquireCount).toBe(1);

      const oldRec = readHomeSharedBridgeRecord(homeDir);
      expect(oldRec).not.toBeNull();
      expect(oldRec!.lease_id).toBe(101);
      const oldDaemonPid = oldRec!.pid;
      expect(isPidAlive(oldDaemonPid)).toBe(true);

      gw.revokeCurrentLease();

      const handle = await attachOrStartSharedBridge(
        { token: "sk-evict-user", tokenSource: "test", gatewayUrl: gw.url, takoDir: takoHome, homeDir, stateDir: join(takoHome, "agy-seat") },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );

      expect(gw.leasesMeCount).toBeGreaterThanOrEqual(1);
      expect(handle.reusedSharedBridge).toBe(true);
      expect(gw.acquireCount).toBe(2);
      expect(handle.bridge.lease_id).toBe(102);
      expect(handle.bridge.pid).toBe(oldDaemonPid);
      expect(handle.bridge.proxy_url).toBe(ready1.proxyUrl);

      // Existing win1 survives on the exact same proxy_url with refreshed lease 102!
      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:after-attach-refresh", "utf8");
      const win1After = await waitForFileJson<{ ok: boolean; status: number; body: string }>(
        join(ctrlDir, "win1.probe.json"),
      );
      expect(win1After.ok).toBe(true);
      expect(win1After.status).toBe(200);
      expect(JSON.parse(win1After.body).lease_id).toBe(102);

      const win2 = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgy, ctrlDir, "win2",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win2);
      const ready2 = await waitForFileJson<{ proxyUrl: string; initialStatus: number; initialBody: string }>(
        join(ctrlDir, "win2.ready.json"),
      );
      expect(ready2.initialStatus).toBe(200);
      expect(ready2.proxyUrl).toBe(handle.bridge.proxy_url);
      expect(JSON.parse(ready2.initialBody).lease_id).toBe(102);
      expect(gw.acquireCount).toBe(2);

      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "win2.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
      expect(await win2.exited).toBe(0);
      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitUntil(() => !isPidAlive(handle.bridge.pid), 5_000, "new bridge clean exit");
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      await gw.close();
    }
  });
});
