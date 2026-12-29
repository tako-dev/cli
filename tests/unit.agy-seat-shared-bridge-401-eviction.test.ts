import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attachOrStartSharedBridge,
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  detachSharedBridgeSession,
  inspectSharedBridge,
  isPidAlive,
  persistSharedBridgeRecord,
  readHomeSharedBridgeRecord,
  readSeatReceipt,
  seatLockPath,
  sha256Hex,
  type SharedBridgeRecord,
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

describe("agy-seat shared bridge 401 failure exit, loop breaker & zombie eviction", () => {
  test("401 with unrecoverable acquire failure invalidates & exits shared bridge, cleans state, and lets next window re-acquire cleanly", async () => {
    const root = makeTempDir("tako-seat-401-fail-exit-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-fail-exit", refresh_token: "1//fe-rt", token_type: "Bearer" },
      auth_method: "consumer",
      unified: true,
    });
    writeFileSync(unifiedPath, personalToken, "utf8");

    const mockAgy = writeMockAgyScript(root);
    const gw = await startRevocableSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-fail-exit-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "start", "cli", "--bin", process.execPath, "--", mockAgy, ctrlDir, "win1"],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ initialStatus: number }>(join(ctrlDir, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);
      const rec1 = readHomeSharedBridgeRecord(homeDir);
      expect(rec1).not.toBeNull();
      const oldDaemonPid = rec1!.pid;

      gw.revokeCurrentLease();
      gw.setAcquireFail({ status: 403, code: "TAKO_SEAT_SUBSCRIPTION_REQUIRED", error: "subscription paused" });

      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:trigger-401", "utf8");
      const probe = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win1.probe.json"));
      expect(probe.ok).toBe(true);
      expect(probe.status).toBe(401);

      await waitUntil(() => !isPidAlive(oldDaemonPid), 5_000, "invalidated bridge self-exit");
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readSeatReceipt(homeDir)).toBeNull();
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);

      gw.setAcquireFail(null);
      const win2 = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgy, ctrlDir, "win2",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win2);
      const ready2 = await waitForFileJson<{ initialStatus: number; initialBody: string }>(join(ctrlDir, "win2.ready.json"));
      expect(ready2.initialStatus).toBe(200);
      expect(JSON.parse(ready2.initialBody).lease_id).toBe(103);

      const rec2 = readHomeSharedBridgeRecord(homeDir);
      expect(rec2).not.toBeNull();
      const newDaemonPid = rec2!.pid;
      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "win2.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
      expect(await win2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(newDaemonPid), 5_000, "win2 bridge exit");
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      await gw.close();
    }
  });

  test("loop breaker: if refreshed lease immediately returns 401 without any 2xx progress, bridge stops re-acquiring and exits cleanly", async () => {
    const root = makeTempDir("tako-seat-401-loopbreak-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });
    const mockAgy = writeMockAgyScript(root);
    const gw = await startRevocableSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-loopbreak-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "start", "cli", "--bin", process.execPath, "--", mockAgy, ctrlDir, "win1"],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ initialStatus: number }>(join(ctrlDir, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);
      const rec1 = readHomeSharedBridgeRecord(homeDir);
      expect(rec1).not.toBeNull();
      const daemonPid = rec1!.pid;

      gw.setForceProxy401ForAll(true);

      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:first-401", "utf8");
      expect((await waitForFileJson<{ status: number }>(join(ctrlDir, "win1.probe.json"))).status).toBe(401);
      rmSync(join(ctrlDir, "win1.probe.json"), { force: true });
      await waitUntil(() => gw.acquireCount === 2, 5_000, "single in-place re-acquire");

      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:second-401", "utf8");
      expect((await waitForFileJson<{ status: number }>(join(ctrlDir, "win1.probe.json"))).status).toBe(401);

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "loop-broken bridge exit");
      expect(gw.acquireCount).toBe(2);
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();

      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
    } finally {
      await gw.close();
    }
  });

  test("zombie bridge stuck in reauth_required state is evicted by attachOrStartSharedBridge while preserving cross-account isolation", async () => {
    const root = makeTempDir("tako-seat-stuck-zombie-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const stateDir = join(takoHome, "agy-seat");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });

    const gw = await startRevocableSeatGateway();
    const zombieSecret = "zombie-control-secret-123";
    const zombieInstanceId = "zombie-inst-001";
    const gatewayHash = sha256Hex(gw.url);
    const identityHash = sha256Hex("sk-zombie-owner");
    const canonicalState = canonicalizeSeatPath(stateDir, homeDir);
    const ownerHash = computeSeatOwnerHash(canonicalState, homeDir);

    const zombieScript = join(root, "zombie-daemon.ts");
    const zombieReadyFile = join(root, "zombie.port.json");
    writeFileSync(
      zombieScript,
      `
import http from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
const readyPath = process.argv[2]!;
const srv = http.createServer((req, res) => {
  const url = (req.url || "/").split("?")[0];
  if (req.method === "GET" && url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: false, ready: false, shutting_down: false, lease_valid: false,
      reauth_required: true, reauth_reason: "TAKO_SEAT_EXPIRED",
      instance_id: ${JSON.stringify(zombieInstanceId)}, pid: process.pid,
      owner: ${JSON.stringify(ownerHash)}, state_dir: ${JSON.stringify(canonicalState)},
      gateway: ${JSON.stringify(gatewayHash)}, identity: ${JSON.stringify(identityHash)},
      proxy_url: "http://127.0.0.1:19999", control_port: (srv.address() as AddressInfo).port,
      ca_cert_path: "/tmp/zombie-ca.pem", ca_bundle_path: "/tmp/zombie-bundle.pem",
      lease_id: 77, lease_token_hash: ${JSON.stringify(sha256Hex("ya29.tako-seat.zombie-old"))},
      account_code: "seat-old", account_email: "old@tako.local",
      slot_no: 1, auto_switch: true, remain_cny: 10, personal_backed_up: false, active_sessions: 1,
    }));
    return;
  }
  if (req.method === "POST" && url === "/shutdown") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, shutting_down: true }));
    setTimeout(() => process.exit(0), 20);
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(0, "127.0.0.1", () => {
  writeFileSync(readyPath, JSON.stringify({ pid: process.pid, port: (srv.address() as AddressInfo).port }), "utf8");
});
`,
      "utf8",
    );

    const zombieProc = Bun.spawn([process.execPath, zombieScript, zombieReadyFile], { stdout: "ignore", stderr: "ignore" });
    spawnedProcs.push(zombieProc);

    try {
      const zombieInfo = await waitForFileJson<{ pid: number; port: number }>(zombieReadyFile);
      const zombieRecord: SharedBridgeRecord = {
        version: 1, instance_id: zombieInstanceId, pid: zombieInfo.pid, owner: ownerHash,
        state_dir: canonicalState, gateway: gatewayHash, identity: identityHash, device_fingerprint: "fp-zombie",
        proxy_url: "http://127.0.0.1:19999", control_port: zombieInfo.port, bridge_secret: zombieSecret,
        ca_cert_path: "/tmp/zombie-ca.pem", ca_bundle_path: "/tmp/zombie-bundle.pem",
        lease_id: 77, lease_token_hash: sha256Hex("ya29.tako-seat.zombie-old"),
        account_code: "seat-old", account_email: "old@tako.local", slot_no: 1,
        auto_switch: true, remain_cny: 10, personal_backed_up: false, started_at: new Date().toISOString(),
      };
      persistSharedBridgeRecord(homeDir, canonicalState, zombieRecord);

      const otherInsp = await inspectSharedBridge(homeDir, { stateDir, gatewayUrl: gw.url, token: "sk-other-account" });
      expect(otherInsp.status).toBe("mismatch");
      expect(otherInsp.mismatchReason).toBe("identity");

      const sameInsp = await inspectSharedBridge(homeDir, { stateDir, gatewayUrl: gw.url, token: "sk-zombie-owner" });
      expect(sameInsp.status).toBe("invalidated");
      expect(sameInsp.invalidationReason).toBe("reauth_required");

      const handle = await attachOrStartSharedBridge(
        { token: "sk-zombie-owner", tokenSource: "test", gatewayUrl: gw.url, takoDir: takoHome, homeDir, stateDir },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );

      expect(handle.reusedSharedBridge).toBe(false);
      expect(gw.acquireCount).toBe(1);
      expect(handle.bridge.lease_id).toBe(101);
      expect(handle.bridge.pid).not.toBe(zombieInfo.pid);
      await waitUntil(() => !isPidAlive(zombieInfo.pid), 5_000, "stuck zombie daemon terminated");

      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitUntil(() => !isPidAlive(handle.bridge.pid), 5_000, "fresh bridge exit");
    } finally {
      await gw.close();
    }
  });

  test("orphaned same-account shared-bridge lock (no record) is reclaimed instead of throwing foreground-lock error", async () => {
    const root = makeTempDir("tako-seat-orphan-sb-lock-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const stateDir = join(takoHome, "agy-seat");
    mkdirSync(stateDir, { recursive: true });

    const gw = await startRevocableSeatGateway();
    const canonicalState = canonicalizeSeatPath(stateDir, homeDir);
    const lockScript = join(root, "dying-bridge.ts");
    const lockReady = join(root, "dying-bridge.ready");
    writeFileSync(
      lockScript,
      `
import { writeFileSync } from "node:fs";
import { acquireSeatLock } from ${JSON.stringify(join(import.meta.dir, "..", "src", "clients", "agy-seat", "session.ts"))};
const lock = acquireSeatLock(${JSON.stringify(homeDir)}, {
  mode: "shared-bridge",
  owner: ${JSON.stringify(computeSeatOwnerHash(canonicalState, homeDir))},
  state_dir: ${JSON.stringify(canonicalState)},
  gateway: ${JSON.stringify(sha256Hex(gw.url))},
  identity: ${JSON.stringify(sha256Hex("sk-orphan-user"))},
  instance_id: "orphan-inst-1",
});
writeFileSync(${JSON.stringify(lockReady)}, String(process.pid), "utf8");
setTimeout(() => { lock.release(); process.exit(0); }, 250);
`,
      "utf8",
    );

    const orphanProc = Bun.spawn([process.execPath, lockScript], { stdout: "ignore", stderr: "ignore" });
    spawnedProcs.push(orphanProc);

    try {
      await waitUntil(() => existsSync(lockReady), 5_000, "orphan shared-bridge lock acquired");
      expect(existsSync(seatLockPath(homeDir))).toBe(true);

      const handle = await attachOrStartSharedBridge(
        { token: "sk-orphan-user", tokenSource: "test", gatewayUrl: gw.url, takoDir: takoHome, homeDir, stateDir },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
      expect(handle.reusedSharedBridge).toBe(false);
      expect(gw.acquireCount).toBe(1);
      expect(handle.bridge.lease_id).toBe(101);

      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitUntil(() => !isPidAlive(handle.bridge.pid), 5_000, "fresh bridge exit");
    } finally {
      await gw.close();
    }
  });

  test("gateway /api/v1/leases/me reporting a different active lease_id evicts old bridge and re-acquires", async () => {
    const root = makeTempDir("tako-seat-lease-id-drift-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const stateDir = join(takoHome, "agy-seat");
    mkdirSync(stateDir, { recursive: true });

    const gw = await startRevocableSeatGateway();
    const creds = { token: "sk-drift-user", tokenSource: "test", gatewayUrl: gw.url, takoDir: takoHome, homeDir, stateDir };

    try {
      const h1 = await attachOrStartSharedBridge(creds, parseSeatArgs(["start", "cli", "--restore-on-exit"]), "cli");
      expect(h1.reusedSharedBridge).toBe(false);
      expect(h1.bridge.lease_id).toBe(101);
      const oldPid = h1.bridge.pid;

      gw.revokeCurrentLease();
      gw.setLeasesMeMode("other_lease");

      const h2 = await attachOrStartSharedBridge(creds, parseSeatArgs(["start", "cli", "--restore-on-exit"]), "cli");
      expect(h2.reusedSharedBridge).toBe(false);
      expect(h2.bridge.pid).not.toBe(oldPid);
      expect(h2.bridge.lease_id).toBe(102);
      expect(gw.acquireCount).toBe(2);
      await waitUntil(() => !isPidAlive(oldPid), 5_000, "drifted old bridge terminated");

      await detachSharedBridgeSession(h2, { forceRestore: true });
      await waitUntil(() => !isPidAlive(h2.bridge.pid), 5_000, "replacement bridge exit");
    } finally {
      await gw.close();
    }
  });
});
