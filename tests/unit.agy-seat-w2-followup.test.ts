import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  PendingSeatReceiptError,
  SeatBridgeEngine,
  attachOrStartSharedBridge,
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  detachSharedBridgeSession,
  isPidAlive,
  persistSharedBridgeRecord,
  readHomeSharedBridgeRecord,
  readSeatLockInfo,
  seatLockPath,
  sha256Hex,
  writePlaceholderTokens,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import { isStaleUnverifiedSharedBridgeLock } from "../src/clients/agy-seat/shared-bridge-ops";
import { httpsViaConnectProxy } from "./helpers/agy-seat-proxy-helper";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];
const activeEngines: SeatBridgeEngine[] = [];
const childProcs: Array<{ kill: (sig?: number | NodeJS.Signals) => void; exited: Promise<number> }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitForPidDead(pid: number, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise<void>((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(async () => {
  for (const eng of activeEngines.splice(0)) {
    await eng.shutdown().catch(() => {});
  }
  for (const proc of childProcs.splice(0)) {
    try { proc.kill("SIGKILL"); } catch { /* ignore */ }
  }
  for (const srv of activeServers.splice(0)) {
    try { srv.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise<void>((r) => srv.close(() => r()));
  }
  for (const dir of tempDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

async function startMockGateway() {
  let nextLeaseId = 700;
  let acquireCount = 0;
  const server = http.createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    res.setHeader("Content-Type", "application/json");
    if (url === "/api/v1/leases/me") {
      res.end(JSON.stringify({
        active: true,
        lease: { id: nextLeaseId, provider: "gemini", status: "active", account_code: "acct-z", expires_at: "2030-01-01T00:00:00Z" },
      }));
      return;
    }
    if (url === "/api/v1/leases/acquire") {
      acquireCount += 1;
      nextLeaseId += 1;
      res.end(JSON.stringify({
        lease_id: nextLeaseId,
        lease_token: `ya29.tako-seat.lease-${nextLeaseId}`,
        account_code: "acct-z",
        account_email: "acct@example.com",
        slot_no: 1,
        max_seats: 4,
        auto_switch: true,
        remain_cny: 100,
        expires_at: "2030-01-01T00:00:00Z",
      }));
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
  return { server, gatewayUrl, getAcquireCount: () => acquireCount };
}

function spawnDummyLockHolder(markerPath: string, lockPath: string): number {
  const script = `
    const fs = await import("node:fs");
    const marker = process.env.MARKER;
    const lockPath = process.env.LOCK_PATH;
    process.on("SIGTERM", () => {
      try {
        fs.writeFileSync(marker, JSON.stringify({ lockExistsAtSigterm: fs.existsSync(lockPath) }));
      } catch {}
      process.exit(0);
    });
    setInterval(() => {}, 1000);
  `;
  const proc = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, MARKER: markerPath, LOCK_PATH: lockPath },
    stdout: "ignore",
    stderr: "ignore",
  });
  childProcs.push({ kill: (sig) => proc.kill(sig), exited: proc.exited });
  return proc.pid;
}

function setupEnv(prefix: string) {
  const root = makeTempDir(prefix);
  const homeDir = join(root, "home");
  const takoHome = join(root, "tako");
  const stateDir = canonicalizeSeatPath(join(takoHome, "agy-seat"), homeDir);
  mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, homeDir, takoHome, stateDir };
}

function writeLockJson(
  homeDir: string,
  opts: { pid: number; gateway: string; identity: string; stateDir: string; instanceId: string; ageMs: number },
): void {
  const lockPath = seatLockPath(homeDir);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, JSON.stringify({
    pid: opts.pid,
    created_at: new Date(Date.now() - opts.ageMs).toISOString(),
    mode: "shared-bridge",
    owner: computeSeatOwnerHash(opts.stateDir, homeDir),
    state_dir: opts.stateDir,
    gateway: opts.gateway,
    identity: opts.identity,
    instance_id: opts.instanceId,
  }) + "\n", "utf8");
}

function makeBridgeRecord(opts: {
  homeDir: string;
  stateDir: string;
  pid: number;
  controlPort: number;
  gatewayUrl: string;
  token: string;
  instanceId: string;
}): SharedBridgeRecord {
  return {
    version: 1,
    instance_id: opts.instanceId,
    pid: opts.pid,
    owner: computeSeatOwnerHash(opts.stateDir, opts.homeDir),
    state_dir: opts.stateDir,
    gateway: sha256Hex(opts.gatewayUrl),
    identity: sha256Hex(opts.token),
    device_fingerprint: "tako-cli-0123456789abcdef",
    proxy_url: "http://127.0.0.1:19991",
    control_port: opts.controlPort,
    bridge_secret: "sec-live",
    ca_cert_path: "",
    ca_bundle_path: "",
    lease_id: 700,
    lease_token_hash: sha256Hex("ya29.tako-seat.old"),
    account_code: "acct-z",
    account_email: "acct@example.com",
    slot_no: 1,
    auto_switch: true,
    remain_cny: 100,
    personal_backed_up: false,
    started_at: new Date(Date.now() - 60_000).toISOString(),
  };
}

async function startStallingHealthServer(opts: {
  record: () => SharedBridgeRecord;
  stallFirstCalls: number;
}): Promise<{ port: number; getCalls: () => number }> {
  let calls = 0;
  let stalls = opts.stallFirstCalls;
  const server = http.createServer((req, res) => {
    const url = (req.url ?? "/").split("?")[0];
    if (url !== "/health") {
      res.statusCode = 404;
      res.end();
      return;
    }
    calls += 1;
    const payload = JSON.stringify({
      ok: true, ready: true, shutting_down: false, lease_valid: true, reauth_required: false,
      instance_id: opts.record().instance_id, pid: opts.record().pid, owner: opts.record().owner,
      state_dir: opts.record().state_dir, gateway: opts.record().gateway, identity: opts.record().identity,
      proxy_url: opts.record().proxy_url, control_port: opts.record().control_port,
      ca_cert_path: "", ca_bundle_path: "", lease_id: opts.record().lease_id,
      lease_token_hash: opts.record().lease_token_hash, account_code: opts.record().account_code,
      account_email: opts.record().account_email, slot_no: 1, auto_switch: true,
      remain_cny: 100, personal_backed_up: false, active_sessions: 1,
    });
    if (stalls > 0) {
      stalls -= 1;
      const timer = setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(payload);
        }
      }, 1_700);
      timer.unref?.();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(payload);
  });
  activeServers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as AddressInfo).port, getCalls: () => calls };
}

describe("Wave 2 follow-up: shared-bridge lock/health retry safety (R2)", () => {
  test("cross-account attach against >15s live daemon with a transient /health stall rejects without deleting record or lock", async () => {
    if (process.platform === "win32") return;
    const { homeDir, takoHome, stateDir } = setupEnv("tako-w2f-cross-");
    const gw = await startMockGateway();
    const lockPath = seatLockPath(homeDir);
    const marker = join(homeDir, "sigterm-marker.json");
    const dummyPid = spawnDummyLockHolder(marker, lockPath);
    const identityA = sha256Hex("sk-account-a");
    const rec = makeBridgeRecord({
      homeDir, stateDir, pid: dummyPid, controlPort: 0, gatewayUrl: gw.gatewayUrl,
      token: "sk-account-a", instanceId: "live-inst-a",
    });
    const health = await startStallingHealthServer({ record: () => rec, stallFirstCalls: 1 });
    rec.control_port = health.port;
    persistSharedBridgeRecord(homeDir, stateDir, rec);
    writeLockJson(homeDir, {
      pid: dummyPid, gateway: sha256Hex(gw.gatewayUrl), identity: identityA,
      stateDir, instanceId: "live-inst-a", ageMs: 60_000,
    });

    let err: unknown = null;
    try {
      await attachOrStartSharedBridge(
        { token: "sk-account-b", tokenSource: "test", gatewayUrl: gw.gatewayUrl, takoDir: takoHome, homeDir, stateDir },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PendingSeatReceiptError);
    expect(isPidAlive(dummyPid)).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    expect(readSeatLockInfo(homeDir)?.pid).toBe(dummyPid);
    expect(readHomeSharedBridgeRecord(homeDir)?.instance_id).toBe("live-inst-a");
    expect(health.getCalls()).toBeGreaterThanOrEqual(2);
    expect(gw.getAcquireCount()).toBe(0);
  });

  test("same-account attach against >15s live daemon with a transient /health stall goes through graceful termination before spawning", async () => {
    if (process.platform === "win32") return;
    const { homeDir, takoHome, stateDir } = setupEnv("tako-w2f-same-");
    const gw = await startMockGateway();
    const lockPath = seatLockPath(homeDir);
    const marker = join(homeDir, "sigterm-marker.json");
    const dummyPid = spawnDummyLockHolder(marker, lockPath);
    const token = "sk-account-a";
    const identityA = sha256Hex(token);
    const oldLeaseToken = "ya29.tako-seat.old";
    writePlaceholderTokens(homeDir, stateDir, oldLeaseToken, "acct@example.com");
    const rec = makeBridgeRecord({
      homeDir, stateDir, pid: dummyPid, controlPort: 0, gatewayUrl: gw.gatewayUrl,
      token, instanceId: "live-inst-same",
    });
    const health = await startStallingHealthServer({ record: () => rec, stallFirstCalls: 1 });
    rec.control_port = health.port;
    persistSharedBridgeRecord(homeDir, stateDir, rec);
    writeLockJson(homeDir, {
      pid: dummyPid, gateway: sha256Hex(gw.gatewayUrl), identity: identityA,
      stateDir, instanceId: "live-inst-same", ageMs: 60_000,
    });

    const handle = await attachOrStartSharedBridge(
      { token, tokenSource: "test", gatewayUrl: gw.gatewayUrl, takoDir: takoHome, homeDir, stateDir },
      parseSeatArgs(["start", "cli", "--restore-on-exit"]),
      "cli",
    );
    try {
      expect(handle.reusedSharedBridge).toBe(false);
      expect(handle.bridge.instance_id).not.toBe("live-inst-same");
      expect(existsSync(marker)).toBe(true);
      expect(JSON.parse(readFileSync(marker, "utf8")).lockExistsAtSigterm).toBe(true);
      expect(health.getCalls()).toBeGreaterThanOrEqual(2);
      expect(gw.getAcquireCount()).toBe(1);
    } finally {
      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitForPidDead(handle.bridge.pid);
    }
  });

  test(">15s exiting daemon holding session.lock without a state.json bridge record is never unlinked while alive", async () => {
    if (process.platform === "win32") return;
    const { homeDir, takoHome, stateDir } = setupEnv("tako-w2f-lockonly-");
    const lockPath = seatLockPath(homeDir);
    const marker = join(homeDir, "sigterm-marker.json");
    const dummyPid = spawnDummyLockHolder(marker, lockPath);
    const gatewayHash = sha256Hex("https://seat.shiroha.tech");
    const identityA = sha256Hex("sk-lock-owner");
    writeLockJson(homeDir, {
      pid: dummyPid, gateway: gatewayHash, identity: identityA,
      stateDir, instanceId: "exiting-inst", ageMs: 60_000,
    });

    // Direct unit: alive shared-bridge lock without any matching record is NOT stale by age alone.
    const lockInfo = readSeatLockInfo(homeDir)!;
    expect(lockInfo.pid).toBe(dummyPid);
    expect(await isStaleUnverifiedSharedBridgeLock(homeDir, lockInfo)).toBe(false);

    // Cross-account attach must reject and leave the lock + dummy process untouched.
    let err: unknown = null;
    try {
      await attachOrStartSharedBridge(
        { token: "sk-other-account", tokenSource: "test", gatewayUrl: "https://seat.shiroha.tech", takoDir: takoHome, homeDir, stateDir },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PendingSeatReceiptError);
    expect(isPidAlive(dummyPid)).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
  });

  test("same-account exiting daemon holding session.lock without bridge record is terminated gracefully before spawning", async () => {
    if (process.platform === "win32") return;
    const { homeDir, takoHome, stateDir } = setupEnv("tako-w2f-lockonly-same-");
    const gw = await startMockGateway();
    const lockPath = seatLockPath(homeDir);
    const marker = join(homeDir, "sigterm-marker.json");
    const dummyPid = spawnDummyLockHolder(marker, lockPath);
    const token = "sk-lock-same";
    writeLockJson(homeDir, {
      pid: dummyPid, gateway: sha256Hex(gw.gatewayUrl), identity: sha256Hex(token),
      stateDir, instanceId: "exiting-same", ageMs: 60_000,
    });

    const handle = await attachOrStartSharedBridge(
      { token, tokenSource: "test", gatewayUrl: gw.gatewayUrl, takoDir: takoHome, homeDir, stateDir },
      parseSeatArgs(["start", "cli", "--restore-on-exit"]),
      "cli",
    );
    try {
      expect(existsSync(marker)).toBe(true);
      expect(JSON.parse(readFileSync(marker, "utf8")).lockExistsAtSigterm).toBe(true);
      expect(handle.reusedSharedBridge).toBe(false);
      expect(handle.bridge.instance_id).not.toBe("exiting-same");
    } finally {
      await detachSharedBridgeSession(handle, { forceRestore: true });
      await waitForPidDead(handle.bridge.pid);
    }
  });
});

describe("Wave 2 follow-up: SeatBridgeEngine invalidated latch (window mode)", () => {
  test("invalidated latch blocks concurrent reacquire/switch during the defer window and releases late acquires", async () => {
    const homeDir = makeTempDir("tako-w2f-engine-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    const gwSrv = http.createServer((req, res) => {
      if ((req.url ?? "").includes("trigger401")) {
        res.writeHead(401, {
          "Content-Type": "application/json",
          "X-Tako-Seat-Error-Code": "TAKO_SEAT_EXPIRED",
        });
        res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_EXPIRED" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    activeServers.push(gwSrv);
    await new Promise<void>((r) => gwSrv.listen(0, "127.0.0.1", () => r()));
    const gwUrl = `http://127.0.0.1:${(gwSrv.address() as AddressInfo).port}`;

    let acquireCalls = 0;
    let invalidatedCalls = 0;
    const eng = new SeatBridgeEngine({
      homeDir,
      stateDir,
      gatewayUrl: gwUrl,
      clientKind: "agy-cli",
      clientOs: "darwin",
      deviceFingerprint: "tako-cli-test",
      autoSwitch: true,
      readToken: () => "sk-test-401",
      reacquireMode: "window",
      onInvalidated: () => { invalidatedCalls += 1; },
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/api/v1/leases/acquire")) {
          acquireCalls += 1;
          // First acquire fails (invalidates); a second acquire would succeed — it must never run.
          if (acquireCalls === 1) {
            return new Response(JSON.stringify({ error: { code: 401, message: "lease expired" } }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({
            lease_id: 999,
            lease_token: "ya29.tako-seat.leaked",
            account_code: "u20-leak",
            account_email: "leak@tako",
            slot_no: 1,
            expires_at: "2099-01-01T00:00:00Z",
            remain_cny: 100,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch,
    });
    activeEngines.push(eng);
    eng.applyAcquireResponse({
      lease_id: 100,
      lease_token: "ya29.tako-seat.init",
      account_code: "u20-old",
      account_email: "seat@tako",
      slot_no: 1,
      expires_at: "2099-01-01T00:00:00Z",
      remain_cny: 100,
    });
    await eng.startBridge();

    // 200 first so `leaseSawSuccess` is true and the window loop-breaker allows one reacquire.
    expect((await httpsViaConnectProxy({
      proxyPort: eng.port, targetHost: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:ok", caPem: eng.ca.certPem,
    })).status).toBe(200);

    const first401 = httpsViaConnectProxy({
      proxyPort: eng.port, targetHost: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:trigger401", caPem: eng.ca.certPem,
    });
    expect((await first401).status).toBe(401);
    await waitFor(() => invalidatedCalls === 1 && eng.isInvalidated, 3_000);

    // During the 30ms defer window: a second 401, a forced reacquire, and switchAccount must all be blocked.
    const second401 = await httpsViaConnectProxy({
      proxyPort: eng.port, targetHost: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:trigger401", caPem: eng.ca.certPem,
    });
    expect(second401.status).toBe(401);
    expect(await eng.ensureLease({ force: true, invalidateCurrent: true, reason: "HTTP_401" })).toBe(false);
    await expect(eng.switchAccount({ targetAccount: "auto", requireActualSwitch: true })).rejects.toThrow("当前坐席租约已失效");
    await eng.drainInFlight(1_000);

    expect(invalidatedCalls).toBe(1);
    expect(acquireCalls).toBe(1);
    expect(eng.currentLease?.leaseId).toBe(100);
  });

  test("in-flight acquire that resolves after markInvalidated is released instead of applied", async () => {
    const homeDir = makeTempDir("tako-w2f-late-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    let releaseCalls = 0;
    let resolveAcquire: (() => void) | null = null;
    const eng = new SeatBridgeEngine({
      homeDir,
      stateDir,
      gatewayUrl: "http://127.0.0.1:9",
      clientKind: "agy-cli",
      clientOs: "darwin",
      deviceFingerprint: "tako-cli-test",
      autoSwitch: true,
      readToken: () => "sk-late",
      reacquireMode: "window",
      fetchFn: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/api/v1/leases/acquire")) {
          await new Promise<void>((r) => { resolveAcquire = r; });
          return new Response(JSON.stringify({
            lease_id: 555,
            lease_token: "ya29.tako-seat.late",
            account_code: "u20-late",
            account_email: "late@tako",
            slot_no: 1,
            expires_at: "2099-01-01T00:00:00Z",
            remain_cny: 100,
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (url.includes("/api/v1/leases/release")) {
          releaseCalls += 1;
          return new Response(JSON.stringify({ ok: true, released: true }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }) as typeof fetch,
    });
    activeEngines.push(eng);

    const pending = eng.ensureLease({ force: true, invalidateCurrent: true, reason: "HTTP_401" });
    await waitFor(() => resolveAcquire !== null, 2_000);
    eng.markInvalidated();
    resolveAcquire!();
    expect(await pending).toBe(false);
    expect(releaseCalls).toBe(1);
    expect(eng.currentLease).toBeNull();
    expect(eng.isInvalidated).toBe(true);
  });
});

