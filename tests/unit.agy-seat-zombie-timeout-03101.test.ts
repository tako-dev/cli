import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { seatLockPath, terminateInvalidatedSharedBridge } from "../src/clients/agy-seat";
import { startSeatLocalBridge } from "../src/clients/agy-seat/bridge";
import { SeatLocalCA } from "../src/clients/agy-seat/ca";
import {
  acquireSeat,
  getCarpoolHall,
  getMySeat,
  releaseSeat,
  releaseSeatByReceipt,
  SEAT_ACQUIRE_TIMEOUT_MS,
  SEAT_HALL_TIMEOUT_MS,
  SEAT_RELEASE_TIMEOUT_MS,
  SEAT_STATUS_TIMEOUT_MS,
  SEAT_SWITCH_TIMEOUT_MS,
  SeatGatewayError,
  switchSeat,
} from "../src/clients/agy-seat/gateway-client";
import { canonicalizeSeatPath } from "../src/clients/agy-seat/ownership";
import { isPidAlive } from "../src/clients/agy-seat/session";
import { sanitizeDaemonStderr } from "../src/clients/agy-seat/shared-bridge";
import {
  postHandshake,
  requestSharedBridgeControl,
  seatCoordLockPath,
  withSeatCoordLock,
} from "../src/clients/agy-seat/shared-bridge-protocol";
import type { SharedBridgeRecord } from "../src/clients/agy-seat/shared-bridge-state";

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

describe("v0.3.101 zombie bridge & timeout fixes (timeouts, teardown & bridge close)", () => {
  test("P0-1: gateway client methods enforce hard wall-clock timeouts with readable Chinese errors", async () => {
    expect(SEAT_ACQUIRE_TIMEOUT_MS).toBe(12_000);
    expect(SEAT_SWITCH_TIMEOUT_MS).toBe(12_000);
    expect(SEAT_RELEASE_TIMEOUT_MS).toBe(6_000);
    expect(SEAT_HALL_TIMEOUT_MS).toBe(8_000);
    expect(SEAT_STATUS_TIMEOUT_MS).toBe(8_000);

    const hangingFetch = ((_url: string | URL | Request, _init?: RequestInit) =>
      new Promise<Response>(() => {})) as typeof fetch;

    const assertTimeout = async (fn: () => Promise<unknown>, expectedMsgPart: string) => {
      const start = Date.now();
      let caught: unknown;
      try { await fn(); } catch (err) { caught = err; }
      expect(Date.now() - start).toBeLessThan(1_000);
      expect(caught).toBeInstanceOf(SeatGatewayError);
      const gwErr = caught as SeatGatewayError;
      expect(gwErr.status).toBe(504);
      expect(gwErr.code).toBe("GATEWAY_TIMEOUT");
      expect(gwErr.message).toContain(expectedMsgPart);
      expect(gwErr.message).toContain("超时");
    };

    await assertTimeout(
      () => acquireSeat("http://127.0.0.1:9999", "sk-test", {
        client_kind: "cli", client_os: "mac", device_fingerprint: "fp", device_hardware_id: "hw", device_name: "mac",
      }, hangingFetch, { timeoutMs: 80 }),
      "连接坐席网关超时",
    );
    await assertTimeout(
      () => switchSeat("http://127.0.0.1:9999", "sk-test", {
        provider: "gemini", account_code: "auto", client_kind: "cli", device_fingerprint: "fp", lease_token: "ya29.tako-seat.x",
      }, hangingFetch, { timeoutMs: 80 }),
      "换席网关请求超时",
    );
    await assertTimeout(
      () => releaseSeat("http://127.0.0.1:9999", "sk-test", "ya29.tako-seat.x", hangingFetch, { timeoutMs: 80 }),
      "归还坐席超时",
    );
    await assertTimeout(
      () => releaseSeatByReceipt("http://127.0.0.1:9999", "sk-test", {
        provider: "gemini", device_fingerprint: "fp", expected_token_hash: "abc",
      }, hangingFetch, { timeoutMs: 80 }),
      "归还坐席超时",
    );
    await assertTimeout(
      () => getCarpoolHall("http://127.0.0.1:9999", "sk-test", hangingFetch, { timeoutMs: 80 }),
      "查询坐席大厅超时",
    );
    await assertTimeout(
      () => getMySeat("http://127.0.0.1:9999", "sk-test", "gemini", hangingFetch, undefined, { timeoutMs: 80 }),
      "查询坐席状态超时",
    );
    const slowBodyFetch = (async () =>
      new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    await assertTimeout(
      () => getMySeat("http://127.0.0.1:9999", "sk-test", "gemini", slowBodyFetch, undefined, { timeoutMs: 80 }),
      "查询坐席状态超时",
    );
  });

  test("P0-2: requestSharedBridgeControl & postHandshake enforce explicit wall-clock timeouts", async () => {
    const hungSrv = http.createServer((_req, _res) => {});
    activeServers.push(hungSrv);
    await new Promise<void>((r) => hungSrv.listen(0, "127.0.0.1", () => r()));
    const port = (hungSrv.address() as AddressInfo).port;

    const t0 = Date.now();
    await expect(
      requestSharedBridgeControl({ port, secret: "sec", method: "POST", path: "/attach", body: { ok: true }, timeoutMs: 120 }),
    ).rejects.toThrow("shared bridge control request timeout");
    expect(Date.now() - t0).toBeLessThan(1_500);

    const t1 = Date.now();
    const ok = await postHandshake(`http://127.0.0.1:${port}/ready`, "tok", { ok: true }, 120);
    expect(ok).toBe(false);
    expect(Date.now() - t1).toBeLessThan(1_500);
  });

  test("P0-3c: timeout/network teardown never marks the lease invalid and re-verifies the PID before signaling", async () => {
    const { root, homeDir, stateDir } = setupTempEnv("tako-z03101-terminate-");
    const shutdownBodies: Array<Record<string, unknown>> = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on("end", () => {
        const url = (req.url ?? "/").split("?")[0];
        if (url === "/shutdown") {
          try { shutdownBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>); }
          catch { shutdownBodies.push({}); }
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: true, active_sessions: 0, shutting_down: true }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });
    activeServers.push(srv);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const controlPort = (srv.address() as AddressInfo).port;
    const selfRec: SharedBridgeRecord = {
      version: 1, instance_id: "term-inst", pid: process.pid, owner: "owner", state_dir: stateDir,
      gateway: "gw", identity: "ident", device_fingerprint: "fp", proxy_url: "http://127.0.0.1:19993",
      control_port: controlPort, bridge_secret: "sec-term", ca_cert_path: "", ca_bundle_path: "",
      lease_id: 1, lease_token_hash: "hash-term", account_code: "acct", account_email: "acct@example.com",
      slot_no: 1, auto_switch: true, remain_cny: 0, personal_backed_up: false, started_at: new Date().toISOString(),
    };

    await terminateInvalidatedSharedBridge({ homeDir, stateDir, record: selfRec, reason: "attach_unreachable_hang" });
    expect(shutdownBodies.length).toBe(1);
    expect(shutdownBodies[0]!.force).toBe(true);
    expect(shutdownBodies[0]!.lease_invalidated).toBe(false);

    await terminateInvalidatedSharedBridge({
      homeDir, stateDir, record: selfRec, reason: "attach_lease_invalidated", leaseInvalidated: true,
    });
    expect(shutdownBodies.length).toBe(2);
    expect(shutdownBodies[1]!.lease_invalidated).toBe(true);

    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const sleeperPid = sleeper.pid!;
    childPids.push(sleeperPid);
    const lockFile = seatLockPath(homeDir);
    mkdirSync(dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, mode: "shared-bridge", instance_id: "other-instance" }), "utf8");
    await terminateInvalidatedSharedBridge({
      homeDir, stateDir,
      record: { ...selfRec, instance_id: "stale-record-instance", pid: sleeperPid, control_port: 1 },
      reason: "attach_unreachable_hang",
    });
    expect(isPidAlive(sleeperPid)).toBe(true);
    rmSync(lockFile, { force: true });
    try { process.kill(sleeperPid, "SIGKILL"); } catch {}
    expect(root.length).toBeGreaterThan(0);
  }, 20_000);

  test("P1-1: bridge.close() converges within <= 2s even with active keep-alive socket, coord lock & stderr sanitization", async () => {
    const { homeDir, stateDir } = setupTempEnv("tako-z03101-close-");
    const gw = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("open");
    });
    activeServers.push(gw);
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", () => r()));
    const gwUrl = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;

    const ca = SeatLocalCA.loadOrCreate(join(stateDir, "ca"));
    const bridge = await startSeatLocalBridge({ gatewayUrl: gwUrl, leaseToken: "ya29.tako-seat.close-test", ca });

    const rawSock = net.connect(bridge.port, "127.0.0.1");
    await new Promise<void>((resolveConn, rejectConn) => {
      rawSock.once("error", rejectConn);
      rawSock.once("connect", () => {
        rawSock.write("CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com:443\r\n\r\n");
      });
      rawSock.once("data", () => resolveConn());
    });
    const req = https.request({
      createConnection: () => rawSock,
      servername: "daily-cloudcode-pa.googleapis.com",
      ca: readFileSync(ca.certPath),
      path: "/v1internal:keepalive",
      headers: { Connection: "keep-alive" },
    });
    req.on("error", () => {});
    req.end();
    await new Promise<void>((r) => setTimeout(r, 150));

    const closeStart = Date.now();
    await bridge.close();
    expect(Date.now() - closeStart).toBeLessThanOrEqual(2_400);
    req.destroy();

    const lockPath = seatCoordLockPath(homeDir);
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "active-live", created_at: new Date().toISOString() }));
    const activeTime = new Date(Date.now() - 25_000);
    utimesSync(lockPath, activeTime, activeTime);
    await expect(withSeatCoordLock(homeDir, async () => "stolen", { timeoutMs: 120, pollMs: 20 })).rejects.toThrow("协调锁超时");
    const staleTime = new Date(Date.now() - 40_000);
    utimesSync(lockPath, staleTime, staleTime);
    expect(await withSeatCoordLock(homeDir, async () => "reclaimed", { timeoutMs: 1_000 })).toBe("reclaimed");

    const scrubbed = sanitizeDaemonStderr(
      'Authorization: Bearer sk-abcdef123456 Authorization: Basic dXNlcjpwYXNz x-tako-bridge-secret: deadbeef1234 x-tako-handshake-token: cafebabe5678 x-api-key: my-key-999 https://alice:SuperSecretPass@proxy.corp.local:8080/path?key=AIzaSySecret12345&pass=p123 token=ya29.tako-seat.secret99 {"api_key":"topsecret","lease_token":"ya29.xyz","client_secret":"cs123","password":"pw456","key":"jk789"} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    );
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).toContain("[JWT_REDACTED]");
    for (const secret of [
      "sk-abcdef123456", "dXNlcjpwYXNz", "deadbeef1234", "cafebabe5678", "my-key-999",
      "SuperSecretPass", "AIzaSySecret12345", "p123", "ya29.tako-seat.secret99",
      "topsecret", "ya29.xyz", "cs123", "pw456", "jk789", "eyJhbGciOiJIUzI1NiJ9",
    ]) expect(scrubbed).not.toContain(secret);

    const epipeProc = spawn(
      process.execPath,
      [
        "-e",
        `import { installDaemonPipeErrorGuards } from ${JSON.stringify(join(import.meta.dir, "..", "src", "clients", "agy-seat", "shared-bridge-spawn.ts"))};
installDaemonPipeErrorGuards();
process.stdin.once("data", () => {
  process.stderr.write("after-pipe-destroyed\\n");
  setTimeout(() => process.exit(0), 60);
});`,
      ],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    childPids.push(epipeProc.pid!);
    epipeProc.stderr?.destroy();
    epipeProc.stdin?.write("go\n");
    const epipeExit = await new Promise<number | null>((res) => epipeProc.once("exit", (code) => res(code)));
    expect(epipeExit).toBe(0);
  });
});
