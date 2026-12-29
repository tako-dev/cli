import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import { canonicalizeSeatPath, computeSeatOwnerHash } from "../src/clients/agy-seat/ownership";
import { isPidAlive } from "../src/clients/agy-seat/session";
import {
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
} from "../src/clients/agy-seat/shared-bridge";
import {
  BRIDGE_LEASE_REFRESH_GRACE_MS,
  shouldKeepBridgeAfterInactiveGatewayCheck,
} from "../src/clients/agy-seat/shared-bridge-lease";
import {
  persistSharedBridgeRecord,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat/shared-bridge-state";
import { sha256Hex, writePlaceholderTokens } from "../src/clients/agy-seat/tokens";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];
const childPids: number[] = [];

afterEach(async () => {
  for (const pid of childPids.splice(0)) {
    if (isPidAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
  }
  for (const srv of activeServers.splice(0)) {
    try { srv.closeAllConnections?.(); } catch {}
    await new Promise<void>((r) => srv.close(() => r()));
  }
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function startMockGateway(opts?: { inactiveOnMe?: boolean }) {
  let nextLeaseId = 700;
  let acquireCount = 0;
  const server = http.createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    res.setHeader("Content-Type", "application/json");
    if (url === "/api/v1/leases/me") {
      if (opts?.inactiveOnMe) {
        res.end(JSON.stringify({ active: false }));
        return;
      }
      res.end(
        JSON.stringify({
          active: true,
          lease: { id: nextLeaseId, provider: "gemini", status: "active", account_code: "acct-z", expires_at: "2030-01-01T00:00:00Z" },
        }),
      );
      return;
    }
    if (url === "/api/v1/leases/acquire") {
      acquireCount += 1;
      nextLeaseId += 1;
      res.end(
        JSON.stringify({
          lease_id: nextLeaseId,
          lease_token: `ya29.tako-seat.lease-${nextLeaseId}`,
          account_code: "acct-z",
          account_email: "acct@example.com",
          slot_no: 1,
          max_seats: 4,
          auto_switch: true,
          remain_cny: 100,
          expires_at: "2030-01-01T00:00:00Z",
        }),
      );
      return;
    }
    if (url === "/api/v1/leases/release") {
      res.end(JSON.stringify({ ok: true, released: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not found" }));
  });
  activeServers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, gatewayUrl, getAcquireCount: () => acquireCount, getLeaseId: () => nextLeaseId };
}

function setupTempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(root);
  const homeDir = join(root, "home");
  const takoHome = join(root, "tako");
  const stateDir = canonicalizeSeatPath(join(takoHome, "agy-seat"), homeDir);
  mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, homeDir, takoHome, stateDir };
}

async function waitForPidDead(pid: number, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise<void>((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

describe("v0.3.101 zombie bridge recovery (stale refresh & hung /attach)", () => {
  test("P0-3a: zombie bridge reporting stale or missing lease_refresh_started_at is killed and replaced", async () => {
    expect(BRIDGE_LEASE_REFRESH_GRACE_MS).toBe(12_000);
    const now = Date.parse("2026-12-29T05:00:00.000Z");
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "no_active_lease" },
        previousLeaseId: 100,
        currentHealth: { lease_id: 100, lease_refreshing: true },
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "no_active_lease" },
        previousLeaseId: 100,
        currentHealth: { lease_id: 100, lease_refreshing: true, lease_refresh_started_at: new Date(now - 12_500).toISOString() },
        nowMs: now,
      }),
    ).toBe(false);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 200 },
        previousLeaseId: 100,
        currentHealth: { lease_id: 100, lease_refreshing: true, lease_refresh_started_at: new Date(now - 2_000).toISOString() },
        nowMs: now,
      }),
    ).toBe(true);

    const { homeDir, takoHome, stateDir } = setupTempEnv("tako-z03101-refresh-");
    const gw = await startMockGateway({ inactiveOnMe: true });
    const oldToken = "ya29.tako-seat.zombie-700";
    const oldHash = sha256Hex(oldToken);
    const owner = computeSeatOwnerHash(stateDir, homeDir);
    writePlaceholderTokens(homeDir, stateDir, oldToken, "acct@example.com");

    let shutdownCalls = 0;
    const zombieSrv = http.createServer((req, res) => {
      const url = (req.url ?? "/").split("?")[0];
      res.setHeader("Content-Type", "application/json");
      if (url === "/health") {
        res.end(
          JSON.stringify({
            ok: true, ready: true, lease_valid: true, lease_refreshing: true,
            instance_id: "zombie-refresh-inst", pid: process.pid, owner, state_dir: stateDir,
            gateway: sha256Hex(gw.gatewayUrl), identity: sha256Hex("sk-z-user"),
            proxy_url: "http://127.0.0.1:19991", control_port: (zombieSrv.address() as AddressInfo).port,
            ca_cert_path: "", ca_bundle_path: "", lease_id: 700, lease_token_hash: oldHash,
            account_code: "acct-z", account_email: "acct@example.com", slot_no: 1,
            auto_switch: true, remain_cny: 100, personal_backed_up: false, active_sessions: 0,
          }),
        );
        return;
      }
      if (url === "/shutdown") {
        shutdownCalls += 1;
        res.end(JSON.stringify({ ok: true, active_sessions: 0, shutting_down: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    activeServers.push(zombieSrv);
    await new Promise<void>((r) => zombieSrv.listen(0, "127.0.0.1", () => r()));

    const zombieRec: SharedBridgeRecord = {
      version: 1, instance_id: "zombie-refresh-inst", pid: process.pid, owner, state_dir: stateDir,
      gateway: sha256Hex(gw.gatewayUrl), identity: sha256Hex("sk-z-user"), device_fingerprint: "fp-z",
      proxy_url: "http://127.0.0.1:19991", control_port: (zombieSrv.address() as AddressInfo).port,
      bridge_secret: "sec-zombie", ca_cert_path: "", ca_bundle_path: "", lease_id: 700, lease_token_hash: oldHash,
      account_code: "acct-z", account_email: "acct@example.com", slot_no: 1, auto_switch: true,
      remain_cny: 100, personal_backed_up: false, started_at: new Date().toISOString(),
    };
    persistSharedBridgeRecord(homeDir, stateDir, zombieRec);

    const stages: string[] = [];
    const handle = await attachOrStartSharedBridge(
      { token: "sk-z-user", tokenSource: "test", gatewayUrl: gw.gatewayUrl, takoDir: takoHome, homeDir, stateDir },
      parseSeatArgs(["start", "cli", "--restore-on-exit"]),
      "cli",
      { onProgress: (s) => stages.push(s) },
    );
    try {
      expect(shutdownCalls).toBe(1);
      expect(handle.reusedSharedBridge).toBe(false);
      expect(gw.getAcquireCount()).toBe(1);
      expect(stages).toEqual(["verifying_existing", "restarting_bridge", "acquiring_lease"]);
    } finally {
      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitForPidDead(handle.bridge.pid);
    }
  }, 20_000);

  test("P0-3b: hung /attach on live zombie bridge times out, kills zombie, and spawns fresh bridge", async () => {
    const { root, homeDir, takoHome, stateDir } = setupTempEnv("tako-z03101-attach-");
    const gw = await startMockGateway();
    const oldToken = "ya29.tako-seat.zombie-700";
    const oldHash = sha256Hex(oldToken);
    const owner = computeSeatOwnerHash(stateDir, homeDir);
    writePlaceholderTokens(homeDir, stateDir, oldToken, "acct@example.com");

    const fakeScript = join(root, "hung-bridge.ts");
    writeFileSync(
      fakeScript,
      `import http from "node:http";
import type { AddressInfo } from "node:net";
const srv = http.createServer((req, res) => {
  const url = (req.url ?? "/").split("?")[0];
  if (url === "/health") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      ok: true, ready: true, lease_valid: true,
      instance_id: "hung-attach-inst", pid: process.pid,
      owner: ${JSON.stringify(owner)},
      state_dir: ${JSON.stringify(stateDir)},
      gateway: ${JSON.stringify(sha256Hex(gw.gatewayUrl))},
      identity: ${JSON.stringify(sha256Hex("sk-z-user"))},
      proxy_url: "http://127.0.0.1:19992",
      control_port: (srv.address() as AddressInfo).port,
      ca_cert_path: "", ca_bundle_path: "",
      lease_id: 700, lease_token_hash: ${JSON.stringify(oldHash)},
      account_code: "acct-z", account_email: "acct@example.com",
      slot_no: 1, auto_switch: true, remain_cny: 100,
      personal_backed_up: false, active_sessions: 1,
    }));
    return;
  }
});
srv.listen(0, "127.0.0.1", () => {
  process.stdout.write(String((srv.address() as AddressInfo).port) + "\\n");
});
`,
      "utf8",
    );
    const fakeProc = spawn(process.execPath, [fakeScript], { stdio: ["ignore", "pipe", "ignore"] });
    const fakePid = fakeProc.pid!;
    childPids.push(fakePid);

    const fakePort = await new Promise<number>((resolvePort, rejectPort) => {
      let buf = "";
      fakeProc.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl >= 0) resolvePort(Number(buf.slice(0, nl).trim()));
      });
      fakeProc.once("error", rejectPort);
    });

    const zombieRec: SharedBridgeRecord = {
      version: 1, instance_id: "hung-attach-inst", pid: fakePid, owner, state_dir: stateDir,
      gateway: sha256Hex(gw.gatewayUrl), identity: sha256Hex("sk-z-user"), device_fingerprint: "fp-z",
      proxy_url: "http://127.0.0.1:19992", control_port: fakePort, bridge_secret: "sec-hung",
      ca_cert_path: "", ca_bundle_path: "", lease_id: 700, lease_token_hash: oldHash,
      account_code: "acct-z", account_email: "acct@example.com", slot_no: 1, auto_switch: true,
      remain_cny: 100, personal_backed_up: false, started_at: new Date().toISOString(),
    };
    persistSharedBridgeRecord(homeDir, stateDir, zombieRec);

    const stages: string[] = [];
    const start = Date.now();
    const handle = await attachOrStartSharedBridge(
      { token: "sk-z-user", tokenSource: "test", gatewayUrl: gw.gatewayUrl, takoDir: takoHome, homeDir, stateDir },
      parseSeatArgs(["start", "cli", "--restore-on-exit"]),
      "cli",
      { onProgress: (s) => stages.push(s) },
    );
    const elapsed = Date.now() - start;
    try {
      expect(elapsed).toBeLessThan(28_000);
      expect(isPidAlive(fakePid)).toBe(false);
      expect(handle.reusedSharedBridge).toBe(false);
      expect(handle.bridge.pid).not.toBe(fakePid);
      expect(stages).toContain("restarting_bridge");
      expect(stages).toContain("acquiring_lease");
    } finally {
      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitForPidDead(handle.bridge.pid);
    }
  }, 40_000);
});
