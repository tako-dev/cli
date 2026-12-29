import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireSeatLock,
  attachOrStartSharedBridge,
  canAttemptBridgeReacquire,
  classifySharedBridgeHealth,
  computeSeatOwnerHash,
  detachSharedBridgeSession,
  evaluateGatewayLeaseStatus,
  inspectSharedBridge,
  isPidAlive,
  persistSharedBridgeRecord,
  readHomeSharedBridgeRecord,
  readSeatReceipt,
  readSharedBridgeRecord,
  seatLockPath,
  sha256Hex,
  verifyBridgeLeaseWithGateway,
  type SharedBridgeHealth,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import { canonicalizeSeatPath } from "../src/clients/agy-seat/ownership";
import {
  createOnDemandLeaseGuard,
  shouldKeepBridgeAfterInactiveGatewayCheck,
  shouldReacquireOnDemandLeaseStatus,
} from "../src/clients/agy-seat/shared-bridge-lease";
import { requestSharedBridgeControl } from "../src/clients/agy-seat/shared-bridge-state";
import { readLivePlaceholderTokens } from "../src/clients/agy-seat/storage";

const tempDirs: string[] = [];
const spawnedProcs: Array<{ kill: (sig?: number | NodeJS.Signals) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    const p = spawnedProcs.pop()!;
    try {
      p.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  await new Promise((r) => setTimeout(r, 80));
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup race
    }
  }
});

function writeMockAgyScript(dir: string): string {
  const scriptPath = join(dir, "mock-agy-401.ts");
  const code = `
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";

const controlDir = process.argv[2]!;
const name = process.argv[3]!;
const proxyUrl = process.env.HTTPS_PROXY || "";
const caCertPath = process.env.AGY_CA_CERT || "";
const caPem = caCertPath && existsSync(caCertPath) ? readFileSync(caCertPath, "utf8") : "";

async function probeOnce(spec: { host?: string; method?: string; path: string; body?: string }): Promise<{ status: number; body: string }> {
  const targetHost = spec.host || "daily-cloudcode-pa.googleapis.com";
  const method = (spec.method || "GET").toUpperCase();
  const bodyStr = spec.body || "";
  const u = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const raw = net.connect(Number(u.port), u.hostname, () => {
      raw.write(\`CONNECT \${targetHost}:443 HTTP/1.1\\r\\nHost: \${targetHost}:443\\r\\n\\r\\n\`);
    });
    raw.on("error", reject);
    let buf = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\\r\\n\\r\\n");
      if (idx === -1) return;
      raw.off("data", onHead);
      const head = buf.subarray(0, idx).toString("utf8");
      if (!head.includes("200")) {
        raw.destroy();
        reject(new Error("CONNECT failed: " + head));
        return;
      }
      const sock = tls.connect({
        socket: raw,
        servername: targetHost,
        ca: caPem,
        rejectUnauthorized: true,
      });
      sock.on("error", reject);
      sock.once("secureConnect", () => {
        const extra = bodyStr
          ? \`Content-Type: application/x-www-form-urlencoded\\r\\nContent-Length: \${Buffer.byteLength(bodyStr)}\\r\\n\`
          : "";
        sock.write(
          \`\${method} \${spec.path} HTTP/1.1\\r\\nHost: \${targetHost}\\r\\nAuthorization: Bearer ya29.placeholder\\r\\n\${extra}Connection: close\\r\\n\\r\\n\${bodyStr}\`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      sock.on("end", () => {
        const rawBuf = Buffer.concat(chunks);
        const sep = rawBuf.indexOf("\\r\\n\\r\\n");
        const headText = (sep === -1 ? rawBuf : rawBuf.subarray(0, sep)).toString("latin1");
        const statusLine = headText.split("\\r\\n")[0] || "";
        const status = Number(statusLine.split(" ")[1] || 0);
        let bodyBuf = sep === -1 ? Buffer.alloc(0) : rawBuf.subarray(sep + 4);
        if (/^transfer-encoding:\\s*chunked/im.test(headText)) {
          const out: Buffer[] = [];
          let pos = 0;
          while (pos < bodyBuf.length) {
            const lineEnd = bodyBuf.indexOf("\\r\\n", pos);
            if (lineEnd === -1) break;
            const size = Number.parseInt(bodyBuf.subarray(pos, lineEnd).toString("latin1").split(";")[0]!.trim(), 16);
            if (!Number.isFinite(size) || size <= 0) break;
            out.push(bodyBuf.subarray(lineEnd + 2, lineEnd + 2 + size));
            pos = lineEnd + 2 + size + 2;
          }
          bodyBuf = Buffer.concat(out);
        }
        resolve({ status, body: bodyBuf.toString("utf8") });
      });
    };
    raw.on("data", onHead);
  });
}

const initial = await probeOnce({ path: "/v1internal:ping?win=" + encodeURIComponent(name) });
writeFileSync(
  join(controlDir, name + ".ready.json"),
  JSON.stringify({
    name,
    pid: process.pid,
    proxyUrl,
    caCertPath,
    initialStatus: initial.status,
    initialBody: initial.body,
  }),
  "utf8",
);

const stopFile = join(controlDir, name + ".stop");
const probeReqFile = join(controlDir, name + ".probe");
const probeResFile = join(controlDir, name + ".probe.json");

while (!existsSync(stopFile)) {
  if (existsSync(probeReqFile)) {
    const raw = readFileSync(probeReqFile, "utf8").trim();
    unlinkSync(probeReqFile);
    let spec: { host?: string; method?: string; path: string; body?: string };
    try {
      spec = raw.startsWith("{") ? JSON.parse(raw) : { path: raw || "/v1internal:reprobe" };
    } catch {
      spec = { path: "/v1internal:reprobe" };
    }
    try {
      const r = await probeOnce(spec);
      writeFileSync(probeResFile, JSON.stringify({ ok: true, ...r }), "utf8");
    } catch (err) {
      writeFileSync(probeResFile, JSON.stringify({ ok: false, error: String(err) }), "utf8");
    }
  }
  await new Promise((r) => setTimeout(r, 25));
}
process.exit(0);
`;
  writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        return JSON.parse(readFileSync(filePath, "utf8")) as T;
      } catch {
        // partial write race
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startRevocableSeatGateway() {
  let acquireCount = 0;
  let leasesMeCount = 0;
  let proxyCount = 0;
  let releaseCount = 0;
  let currentLeaseId = 0;
  let currentToken = "";
  let currentAccount = "seat-pool-a";
  let leasesMeMode: "normal" | "inactive" | "other_lease" | "401" | "404" = "normal";
  let acquireFailNext: { status: number; code: string; error: string } | null = null;
  let forceProxy401ForAll = false;
  let acquireDelayMs = 0;
  let acquireBarrier: Promise<void> | undefined;
  let firstExpiry = "2099-01-01T00:00:00Z";
  const proxyTokensSeen: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      void (async () => {
        const url = req.url || "";
        const rawBody = Buffer.concat(chunks).toString("utf8");

        if (url.startsWith("/api/v1/leases/me")) {
          leasesMeCount++;
          if (leasesMeMode === "404") {
            res.writeHead(404);
            res.end();
            return;
          }
          if (leasesMeMode === "401") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "TAKO_SEAT_EXPIRED", error: "lease expired" }));
            return;
          }
          if (leasesMeMode === "inactive" || !currentToken || currentLeaseId <= 0) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ active: false, lease: null, active_leases: [] }));
            return;
          }
          if (leasesMeMode === "other_lease") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                active: true,
                lease: {
                  id: currentLeaseId + 500,
                  provider: "gemini",
                  account_id: 2,
                  account_code: "seat-pool-other",
                  slot_no: 2,
                  client_kind: "agy-cli",
                  client_os: "darwin",
                  status: "active",
                  expires_at: "2099-01-01T00:00:00Z",
                  last_active_at: new Date().toISOString(),
                },
              }),
            );
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              active: true,
              lease: {
                id: currentLeaseId,
                provider: "gemini",
                account_id: 1,
                account_code: currentAccount,
                slot_no: 4,
                client_kind: "agy-cli",
                client_os: "darwin",
                status: "active",
                expires_at: "2099-01-01T00:00:00Z",
                last_active_at: new Date().toISOString(),
              },
            }),
          );
          return;
        }

        if (url === "/api/v1/leases/acquire") {
          acquireCount++;
          if (acquireBarrier) {
            const pending = acquireBarrier;
            acquireBarrier = undefined;
            await pending;
          }
          if (acquireDelayMs > 0) {
            await new Promise((r) => setTimeout(r, acquireDelayMs));
          }
          if (acquireFailNext) {
            const fail = acquireFailNext;
            res.writeHead(fail.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: fail.code, error: fail.error }));
            return;
          }
          let parsedBody: Record<string, unknown> = {};
          try {
            parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
          } catch {
            parsedBody = {};
          }
          if (currentToken) {
            const priorHash = sha256Hex(currentToken);
            const gotHash =
              typeof parsedBody.expected_token_hash === "string"
                ? parsedBody.expected_token_hash
                : typeof parsedBody.lease_token === "string"
                  ? sha256Hex(parsedBody.lease_token)
                  : "";
            if (gotHash !== priorHash) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ code: "SEAT_IN_USE", error: "missing holder proof" }));
              return;
            }
          }
          currentLeaseId = 100 + acquireCount;
          currentToken = `ya29.tako-seat.lease-${acquireCount}`;
          leasesMeMode = "normal";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              lease_id: currentLeaseId,
              provider: "gemini",
              lease_token: currentToken,
              account_code: currentAccount,
              account_email: "seat-user@tako.local",
              slot_no: 4,
              max_seats: 20,
              auto_switch: true,
              billing_covered: true,
              installation_id: "cloud-iid-401",
              expires_at: acquireCount === 1 ? firstExpiry : "2099-01-01T00:00:00Z",
              remain_quota: 500_000,
              remain_cny: 100,
              reused_existing: false,
            }),
          );
          return;
        }

        if (url === "/api/v1/leases/release") {
          releaseCount++;
          currentToken = "";
          currentLeaseId = 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }

        if (url.startsWith("/proxy/")) {
          proxyCount++;
          const auth = String(req.headers.authorization || "");
          proxyTokensSeen.push(auth);
          if (forceProxy401ForAll || !currentToken || auth !== `Bearer ${currentToken}`) {
            if (url === "/proxy/oauth2.googleapis.com/token") {
              res.writeHead(401, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_grant", error_description: "TAKO_SEAT_EXPIRED" }));
              return;
            }
            res.writeHead(401, {
              "Content-Type": "application/json",
              "X-Tako-Seat-Error-Code": "TAKO_SEAT_EXPIRED",
            });
            res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_EXPIRED" } }));
            return;
          }
          const payload = JSON.stringify({ ok: true, lease_id: currentLeaseId, lease: currentToken, url });
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload)),
            "X-Tako-Seat-Account": currentAccount,
          });
          res.end(payload);
          return;
        }

        res.writeHead(404);
        res.end();
      })();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    revokeCurrentLease() {
      currentToken = "";
      currentLeaseId = 0;
    },
    setLeasesMeMode(mode: typeof leasesMeMode) {
      leasesMeMode = mode;
    },
    setAcquireFail(fail: typeof acquireFailNext) {
      acquireFailNext = fail;
    },
    setForceProxy401ForAll(v: boolean) {
      forceProxy401ForAll = v;
    },
    setFirstExpiry(value: string) {
      firstExpiry = value;
    },
    holdNextAcquire() {
      let release!: () => void;
      acquireBarrier = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
    setAcquireDelayMs(ms: number) {
      acquireDelayMs = ms;
    },
    get acquireCount() {
      return acquireCount;
    },
    get leasesMeCount() {
      return leasesMeCount;
    },
    get proxyCount() {
      return proxyCount;
    },
    get releaseCount() {
      return releaseCount;
    },
    get currentLeaseId() {
      return currentLeaseId;
    },
    get currentToken() {
      return currentToken;
    },
    proxyTokensSeen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("agy-seat shared bridge 401 self-healing & zombie lease eviction", () => {
  test("evaluateGatewayLeaseStatus, classifySharedBridgeHealth, canAttemptBridgeReacquire, and verifyBridgeLeaseWithGateway cover all edge cases", async () => {
    // 1. evaluateGatewayLeaseStatus matrix
    expect(evaluateGatewayLeaseStatus({ active: false }, 101)).toEqual({
      state: "inactive",
      reason: "no_active_lease",
    });
    expect(
      evaluateGatewayLeaseStatus(
        {
          active: true,
          lease: {
            id: 101,
            account_id: 1,
            slot_no: 1,
            client_kind: "agy-cli",
            client_os: "darwin",
            status: "active",
            expires_at: "2099-01-01T00:00:00Z",
            last_active_at: "2026-12-28T00:00:00Z",
          },
        },
        101,
      ),
    ).toEqual({ state: "active", activeLeaseId: 101 });

    expect(
      evaluateGatewayLeaseStatus(
        {
          active: true,
          lease: {
            id: 101,
            account_id: 1,
            slot_no: 1,
            client_kind: "agy-cli",
            client_os: "darwin",
            status: "revoked",
            expires_at: "2099-01-01T00:00:00Z",
            last_active_at: "2026-12-28T00:00:00Z",
          },
        },
        101,
      ),
    ).toEqual({ state: "inactive", reason: "lease_status_revoked", activeLeaseId: undefined });

    expect(
      evaluateGatewayLeaseStatus(
        {
          active: true,
          lease: {
            id: 202,
            account_id: 1,
            slot_no: 1,
            client_kind: "agy-cli",
            client_os: "darwin",
            status: "active",
            expires_at: "2099-01-01T00:00:00Z",
            last_active_at: "2026-12-28T00:00:00Z",
          },
        },
        101,
      ),
    ).toEqual({ state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 });

    // Multi-provider active_leases only matches active gemini lease
    expect(
      evaluateGatewayLeaseStatus(
        {
          active: true,
          active_leases: [
            {
              id: 101,
              provider: "gpt",
              account_id: 9,
              slot_no: 1,
              client_kind: "codex",
              client_os: "darwin",
              status: "active",
              expires_at: "2099-01-01T00:00:00Z",
              last_active_at: "2026-12-28T00:00:00Z",
            },
          ],
        },
        101,
      ).state,
    ).toBe("inactive");

    expect(
      evaluateGatewayLeaseStatus(
        {
          active: true,
          active_leases: [
            {
              id: 101,
              provider: "gemini",
              account_id: 1,
              slot_no: 1,
              client_kind: "agy-cli",
              client_os: "darwin",
              status: "active",
              expires_at: "2099-01-01T00:00:00Z",
              last_active_at: "2026-12-28T00:00:00Z",
            },
          ],
        },
        101,
      ),
    ).toEqual({ state: "active", activeLeaseId: 101 });

    // 2. classifySharedBridgeHealth matrix
    const baseHealth = {
      ok: true,
      ready: true,
      shutting_down: false,
      lease_valid: true,
      reauth_required: false,
      instance_id: "inst-1",
      pid: 123,
      owner: "o",
      gateway: "g",
      identity: "i",
      proxy_url: "http://127.0.0.1:9999",
      control_port: 9998,
      ca_cert_path: "/tmp/ca.pem",
      ca_bundle_path: "/tmp/bundle.pem",
      lease_id: 101,
      lease_token_hash: "h",
      account_code: "acc",
      account_email: "a@b.c",
      slot_no: 1,
      auto_switch: true,
      remain_cny: 10,
      personal_backed_up: false,
      active_sessions: 1,
    } as SharedBridgeHealth;
    expect(classifySharedBridgeHealth(baseHealth)).toEqual({ healthy: true });
    expect(classifySharedBridgeHealth({ ...baseHealth, reauth_required: true })).toEqual({
      healthy: false,
      reason: "reauth_required",
    });
    expect(classifySharedBridgeHealth({ ...baseHealth, lease_valid: false })).toEqual({
      healthy: false,
      reason: "lease_invalid",
    });
    expect(classifySharedBridgeHealth({ ...baseHealth, shutting_down: true })).toEqual({
      healthy: false,
      reason: "shutting_down",
    });

    // 3. canAttemptBridgeReacquire loop-breaker
    const g1 = canAttemptBridgeReacquire({ timestamps: [], now: 1_000, leaseSawSuccess: true });
    expect(g1.allowed).toBe(true);
    const g2 = canAttemptBridgeReacquire({
      timestamps: g1.nextTimestamps,
      now: 1_500,
      leaseSawSuccess: false,
    });
    expect(g2.allowed).toBe(false);
    expect(g2.reason).toBe("reacquire_no_progress");
    const g3 = canAttemptBridgeReacquire({
      timestamps: [1_000, 2_000, 3_000],
      now: 4_000,
      leaseSawSuccess: true,
    });
    expect(g3.allowed).toBe(false);
    expect(g3.reason).toBe("reacquire_rate_limited");

    // 4. verifyBridgeLeaseWithGateway HTTP status behavior (401 -> inactive, 404/500 -> unknown)
    const gw = await startRevocableSeatGateway();
    try {
      gw.setLeasesMeMode("401");
      const r401 = await verifyBridgeLeaseWithGateway({ gatewayUrl: gw.url, token: "sk-x", leaseId: 101 });
      expect(r401.state).toBe("inactive");

      gw.setLeasesMeMode("404");
      const r404 = await verifyBridgeLeaseWithGateway({ gatewayUrl: gw.url, token: "sk-x", leaseId: 101 });
      expect(r404.state).toBe("unknown");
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
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-evict-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--restore-on-exit",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win1",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "win1.ready.json"),
      );
      expect(ready1.initialStatus).toBe(200);
      expect(gw.acquireCount).toBe(1);

      const oldRec = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(oldRec).not.toBeNull();
      expect(oldRec!.lease_id).toBe(101);
      const oldDaemonPid = oldRec!.pid;
      expect(isPidAlive(oldDaemonPid)).toBe(true);

      // Server revokes the lease while Window 1 (and the shared bridge) is still alive and idle
      gw.revokeCurrentLease();

      // New window calls attachOrStartSharedBridge directly — must NOT reuse zombie bridge!
      const prevEnv = {
        TAKO_SEAT_GATEWAY_URL: process.env.TAKO_SEAT_GATEWAY_URL,
        HOME: process.env.HOME,
      };
      const handle = await attachOrStartSharedBridge(
        {
          token: "sk-evict-user",
          tokenSource: "test",
          gatewayUrl: gw.url,
          takoDir: takoHome,
          homeDir,
          stateDir: join(takoHome, "agy-seat"),
        },
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
      void prevEnv;

      expect(gw.leasesMeCount).toBeGreaterThanOrEqual(1);
      expect(handle.reusedSharedBridge).toBe(false);
      expect(gw.acquireCount).toBe(2);
      expect(handle.bridge.lease_id).toBe(102);
      expect(handle.bridge.pid).not.toBe(oldDaemonPid);
      expect(handle.bridge.proxy_url).not.toBe(ready1.proxyUrl);
      await waitUntil(() => !isPidAlive(oldDaemonPid), 5_000, "old zombie bridge terminated");

      // Opening another CLI window now reuses the healthy NEW bridge & gets 200 on OAuth + API proxy
      const win2 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--restore-on-exit",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win2",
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

      // Clean up all windows & direct attach handle -> personal login restored losslessly!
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

  test("in-place 401 recovery: shared bridge refreshes lease & placeholder tokens seamlessly on TAKO_SEAT_EXPIRED and serves next OAuth/API requests with 200", async () => {
    const root = makeTempDir("tako-seat-inplace-401-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-inplace", refresh_token: "1//inplace-rt", token_type: "Bearer" },
      auth_method: "consumer",
      unified: true,
    });
    writeFileSync(unifiedPath, personalToken, "utf8");

    const mockAgy = writeMockAgyScript(root);
    const gw = await startRevocableSeatGateway();
    gw.setAcquireDelayMs(60);
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-inplace-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--restore-on-exit",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win1",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "win1.ready.json"),
      );
      expect(ready1.initialStatus).toBe(200);
      const rec1 = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec1).not.toBeNull();
      expect(rec1!.lease_id).toBe(101);
      const daemonPid = rec1!.pid;

      // Server revokes lease 101; next proxied call hits 401 TAKO_SEAT_EXPIRED
      gw.revokeCurrentLease();
      writeFileSync(
        join(ctrlDir, "win1.probe"),
        JSON.stringify({
          host: "oauth2.googleapis.com",
          method: "POST",
          path: "/token",
          body: "grant_type=refresh_token&refresh_token=stale",
        }),
        "utf8",
      );
      const probe1 = await waitForFileJson<{ ok: boolean; status: number; body: string }>(join(ctrlDir, "win1.probe.json"));
      expect(probe1.ok).toBe(true);
      expect(probe1.status).toBe(401);
      expect(JSON.parse(probe1.body)).toEqual({ error: "invalid_grant", error_description: "TAKO_SEAT_EXPIRED" });
      rmSync(join(ctrlDir, "win1.probe.json"), { force: true });

      // Immediately issue a follow-up OAuth refresh request: beforeForward waits for the in-flight
      // in-place acquireSeat and forwards seamlessly with the new lease token -> 200!
      writeFileSync(
        join(ctrlDir, "win1.probe"),
        JSON.stringify({
          host: "oauth2.googleapis.com",
          method: "POST",
          path: "/token",
          body: "grant_type=refresh_token&refresh_token=stale",
        }),
        "utf8",
      );
      const probe2 = await waitForFileJson<{ ok: boolean; status: number; body: string }>(
        join(ctrlDir, "win1.probe.json"),
      );
      expect(probe2.ok).toBe(true);
      expect(probe2.status).toBe(200);
      expect(JSON.parse(probe2.body).lease_id).toBe(102);

      // Same shared bridge PID stayed alive and updated record, receipt, and placeholder tokens atomically!
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(gw.acquireCount).toBe(2);
      const rec2 = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec2?.pid).toBe(daemonPid);
      expect(rec2?.lease_id).toBe(102);
      expect(rec2?.lease_token_hash).toBe(sha256Hex("ya29.tako-seat.lease-2"));
      expect(readHomeSharedBridgeRecord(homeDir)?.lease_id).toBe(102);
      expect(readSeatReceipt(homeDir)?.lease_id).toBe(102);
      expect(readSeatReceipt(homeDir)?.token_hash).toBe(sha256Hex("ya29.tako-seat.lease-2"));
      const livePlaceholders = readLivePlaceholderTokens(homeDir);
      expect(livePlaceholders.hasMismatch).toBe(false);
      expect(livePlaceholders.hashes).toEqual([sha256Hex("ya29.tako-seat.lease-2")]);

      // A newly opened second window verifies lease 102 with /api/v1/leases/me and seamlessly reuses the refreshed bridge
      const win2 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--restore-on-exit",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win2",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win2);
      const ready2 = await waitForFileJson<{ proxyUrl: string; initialStatus: number; initialBody: string }>(
        join(ctrlDir, "win2.ready.json"),
      );
      expect(ready2.initialStatus).toBe(200);
      expect(ready2.proxyUrl).toBe(ready1.proxyUrl);
      expect(JSON.parse(ready2.initialBody).lease_id).toBe(102);
      expect(gw.acquireCount).toBe(2);

      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "win2.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
      expect(await win2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "refreshed bridge exit");
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      await gw.close();
    }
  });

  test("a window opened during OAuth lease recovery waits for the existing daemon", async () => {
    const root = makeTempDir("tako-seat-attach-refresh-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const gw = await startRevocableSeatGateway();
    const env = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-attach-test", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1",
    };
    const mock = writeMockAgyScript(root);
    const start = (name: string) => {
      const proc = Bun.spawn([
        process.execPath, join(import.meta.dir, "../src/index.ts"), "agy", "seat", "start", "cli",
        "--restore-on-exit", "--bin", process.execPath, "--", mock, root, name,
      ], { env, stdout: "pipe", stderr: "pipe" });
      spawnedProcs.push(proc);
      return proc;
    };
    type Ready = { proxyUrl: string; initialStatus: number; initialBody: string };
    let resume: (() => void) | undefined;
    try {
      const first = start("win1");
      const ready = await waitForFileJson<Ready>(join(root, "win1.ready.json"));
      expect(ready.initialStatus).toBe(200);
      const pid = readSharedBridgeRecord(join(takoHome, "agy-seat"))!.pid;
      gw.revokeCurrentLease();
      resume = gw.holdNextAcquire();
      writeFileSync(join(root, "win1.probe"), JSON.stringify({
        host: "oauth2.googleapis.com", method: "POST", path: "/token", body: "grant_type=refresh_token",
      }));
      await waitUntil(() => gw.acquireCount === 2);
      const second = start("win2");
      await waitUntil(() => gw.leasesMeCount > 0);
      // The status endpoint still reports no active lease until acquire completes.
      await Bun.sleep(100);
      resume();
      const next = await waitForFileJson<Ready>(join(root, "win2.ready.json"), 4000);
      expect(next.proxyUrl).toBe(ready.proxyUrl);
      expect(next.initialStatus).toBe(200);
      expect(JSON.parse(next.initialBody).lease_id).toBe(102);
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))?.pid).toBe(pid);
      expect(gw.acquireCount).toBe(2);
      writeFileSync(join(root, "win1.stop"), "1");
      writeFileSync(join(root, "win2.stop"), "1");
      expect(await first.exited).toBe(0);
      expect(await second.exited).toBe(0);
      await waitUntil(() => !isPidAlive(pid));
    } finally {
      resume?.();
      await gw.close();
    }
  });

  test("refresh that succeeds in 9-11s is not killed by a late window and exit still releases the seat", async () => {
    const root = makeTempDir("tako-seat-slow-refresh-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const gw = await startRevocableSeatGateway();
    const env = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-slow-refresh-test", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1",
    };
    const mock = writeMockAgyScript(root);
    const start = (name: string) => {
      const proc = Bun.spawn([
        process.execPath, join(import.meta.dir, "../src/index.ts"), "agy", "seat", "start", "cli",
        "--restore-on-exit", "--release-on-exit", "--bin", process.execPath, "--", mock, root, name,
      ], { env, stdout: "pipe", stderr: "pipe" });
      spawnedProcs.push(proc);
      return proc;
    };
    type Ready = { proxyUrl: string; initialStatus: number; initialBody: string };
    let win1: ReturnType<typeof start> | undefined;
    let win2: ReturnType<typeof start> | undefined;
    try {
      win1 = start("win1");
      const ready1 = await waitForFileJson<Ready>(join(root, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);
      const daemonPid = readSharedBridgeRecord(join(takoHome, "agy-seat"))!.pid;

      // Revoke lease 101 and make the in-place refresh take ~9.5s (inside the 12s grace/budget,
      // but well past the old 8s /attach timeout that used to tear down the live bridge).
      gw.revokeCurrentLease();
      gw.setAcquireDelayMs(9_500);
      writeFileSync(join(root, "win1.probe"), JSON.stringify({
        host: "oauth2.googleapis.com", method: "POST", path: "/token", body: "grant_type=refresh_token",
      }));
      await waitUntil(() => gw.acquireCount === 2, 5_000, "slow refresh acquire started");

      // A second window opens while the refresh is still in flight.
      win2 = start("win2");
      const ready2 = await waitForFileJson<Ready>(join(root, "win2.ready.json"), 20_000);
      expect(ready2.proxyUrl).toBe(ready1.proxyUrl);
      expect(ready2.initialStatus).toBe(200);
      expect(JSON.parse(ready2.initialBody).lease_id).toBe(102);
      // The original bridge survived: same PID, no extra lease acquire, no teardown.
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))?.pid).toBe(daemonPid);
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(gw.acquireCount).toBe(2);

      writeFileSync(join(root, "win1.stop"), "1");
      writeFileSync(join(root, "win2.stop"), "1");
      expect(await win1.exited).toBe(0);
      expect(await win2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(daemonPid), 6_000, "bridge exit");
      // release_on_exit still returns the seat when the bridge exits normally.
      expect(gw.releaseCount).toBeGreaterThanOrEqual(1);
    } finally {
      await gw.close();
    }
  }, 40_000);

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
      const rec = readSharedBridgeRecord(join(takoHome, "agy-seat"))!;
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
      // Closing a hung bridge must not mark the lease invalid: release_on_exit still returns the seat.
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
    expect(
      shouldReacquireOnDemandLeaseStatus({ state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 }),
    ).toBe("lease_id_mismatch");
    expect(shouldReacquireOnDemandLeaseStatus({ state: "inactive", reason: "HTTP_401" })).toBeNull();
    expect(shouldReacquireOnDemandLeaseStatus({ state: "active", activeLeaseId: 101 })).toBeNull();

    const freshTs = new Date().toISOString();
    const staleTs = new Date(Date.now() - 15_000).toISOString();
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "no_active_lease" },
        previousLeaseId: 101,
        currentHealth: { lease_id: 101, lease_refreshing: true, lease_refresh_started_at: freshTs },
      }),
    ).toBe(true);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "no_active_lease" },
        previousLeaseId: 101,
        currentHealth: { lease_id: 101, lease_refreshing: true },
      }),
    ).toBe(false);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "no_active_lease" },
        previousLeaseId: 101,
        currentHealth: { lease_id: 101, lease_refreshing: true, lease_refresh_started_at: staleTs },
      }),
    ).toBe(false);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 },
        previousLeaseId: 101,
        currentHealth: { lease_id: 101, lease_refreshing: true, lease_refresh_started_at: freshTs },
      }),
    ).toBe(true);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 },
        previousLeaseId: 101,
        currentHealth: { lease_id: 101, lease_refreshing: true },
      }),
    ).toBe(false);
    expect(
      shouldKeepBridgeAfterInactiveGatewayCheck({
        gwCheck: { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 202 },
        previousLeaseId: 101,
        currentHealth: { lease_id: 101, lease_refreshing: false },
      }),
    ).toBe(false);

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
        if (verifyCalls === 1) {
          return { state: "inactive", reason: "lease_id_mismatch", activeLeaseId: 999 };
        }
        return { state: "unknown", reason: "HTTP_503" };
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

    // Advance past refreshed deadline; transient unknown response must back off without looping
    nowMs += 61_000;
    expect(await guard.beforeForward()).toBe(true);
    expect(verifyCalls).toBe(2);
    expect(guard.beforeForward()).toBe(true);
    expect(verifyCalls).toBe(2);
  });

  test("401 with unrecoverable acquire failure invalidates & exits shared bridge, cleans shared-bridge.json, and lets next window re-acquire cleanly", async () => {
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
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-fail-exit-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win1",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ initialStatus: number }>(join(ctrlDir, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);
      const rec1 = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec1).not.toBeNull();
      const oldDaemonPid = rec1!.pid;

      // Revoke lease AND fail in-place acquireSeat temporarily (e.g. 403 subscription paused)
      gw.revokeCurrentLease();
      gw.setAcquireFail({
        status: 403,
        code: "TAKO_SEAT_SUBSCRIPTION_REQUIRED",
        error: "subscription paused",
      });

      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:trigger-401", "utf8");
      const probe = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win1.probe.json"));
      expect(probe.ok).toBe(true);
      expect(probe.status).toBe(401);

      // Bridge must immediately self-invalidate, clean shared-bridge.json + lock + receipt, restore personal token, and exit!
      await waitUntil(() => !isPidAlive(oldDaemonPid), 5_000, "invalidated bridge self-exit");
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))).toBeNull();
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readSeatReceipt(homeDir)).toBeNull();
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);

      // Gateway recovers; opening a new window acquires a brand-new lease without deadlocking on any zombie bridge
      gw.setAcquireFail(null);
      const win2 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--restore-on-exit",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win2",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win2);
      const ready2 = await waitForFileJson<{ initialStatus: number; initialBody: string }>(
        join(ctrlDir, "win2.ready.json"),
      );
      expect(ready2.initialStatus).toBe(200);
      expect(JSON.parse(ready2.initialBody).lease_id).toBe(103); // 1st acquire=101, failed in-place=2, fresh=103

      const rec2 = readSharedBridgeRecord(join(takoHome, "agy-seat"));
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
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-loopbreak-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const win1 = Bun.spawn(
        [
          process.execPath,
          entryPath,
          "agy",
          "seat",
          "start",
          "cli",
          "--bin",
          process.execPath,
          "--",
          mockAgy,
          ctrlDir,
          "win1",
        ],
        { env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      spawnedProcs.push(win1);

      const ready1 = await waitForFileJson<{ initialStatus: number }>(join(ctrlDir, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);
      const rec1 = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec1).not.toBeNull();
      const daemonPid = rec1!.pid;

      // Force ALL proxy requests to return 401 even after acquiring a refreshed lease
      gw.setForceProxy401ForAll(true);

      // 1st 401 -> attempts 1 in-place acquireSeat (acquireCount becomes 2)
      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:first-401", "utf8");
      const p1 = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win1.probe.json"));
      expect(p1.status).toBe(401);
      rmSync(join(ctrlDir, "win1.probe.json"), { force: true });
      await waitUntil(() => gw.acquireCount === 2, 5_000, "single in-place re-acquire");

      // 2nd 401 on refreshed lease with zero 2xx progress -> loop breaker invalidates & exits, NO 3rd acquireSeat!
      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:second-401", "utf8");
      const p2 = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win1.probe.json"));
      expect(p2.status).toBe(401);

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "loop-broken bridge exit");
      expect(gw.acquireCount).toBe(2);
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))).toBeNull();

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

    // Spawn a real detached mock zombie daemon process whose /health reports reauth_required=true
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
    const body = JSON.stringify({
      ok: false,
      ready: false,
      shutting_down: false,
      lease_valid: false,
      reauth_required: true,
      reauth_reason: "TAKO_SEAT_EXPIRED",
      instance_id: ${JSON.stringify(zombieInstanceId)},
      pid: process.pid,
      owner: ${JSON.stringify(ownerHash)},
      state_dir: ${JSON.stringify(canonicalState)},
      gateway: ${JSON.stringify(gatewayHash)},
      identity: ${JSON.stringify(identityHash)},
      proxy_url: "http://127.0.0.1:19999",
      control_port: (srv.address() as AddressInfo).port,
      ca_cert_path: "/tmp/zombie-ca.pem",
      ca_bundle_path: "/tmp/zombie-bundle.pem",
      lease_id: 77,
      lease_token_hash: ${JSON.stringify(sha256Hex("ya29.tako-seat.zombie-old"))},
      account_code: "seat-old",
      account_email: "old@tako.local",
      slot_no: 1,
      auto_switch: true,
      remain_cny: 10,
      personal_backed_up: false,
      active_sessions: 1,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(body);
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
  const port = (srv.address() as AddressInfo).port;
  writeFileSync(readyPath, JSON.stringify({ pid: process.pid, port }), "utf8");
});
`,
      "utf8",
    );

    const zombieProc = Bun.spawn([process.execPath, zombieScript, zombieReadyFile], {
      stdout: "ignore",
      stderr: "ignore",
    });
    spawnedProcs.push(zombieProc);

    try {
      const zombieInfo = await waitForFileJson<{ pid: number; port: number }>(zombieReadyFile);
      const zombieRecord: SharedBridgeRecord = {
        version: 1,
        instance_id: zombieInstanceId,
        pid: zombieInfo.pid,
        owner: ownerHash,
        state_dir: canonicalState,
        gateway: gatewayHash,
        identity: identityHash,
        device_fingerprint: "fp-zombie",
        proxy_url: "http://127.0.0.1:19999",
        control_port: zombieInfo.port,
        bridge_secret: zombieSecret,
        ca_cert_path: "/tmp/zombie-ca.pem",
        ca_bundle_path: "/tmp/zombie-bundle.pem",
        lease_id: 77,
        lease_token_hash: sha256Hex("ya29.tako-seat.zombie-old"),
        account_code: "seat-old",
        account_email: "old@tako.local",
        slot_no: 1,
        auto_switch: true,
        remain_cny: 10,
        personal_backed_up: false,
        started_at: new Date().toISOString(),
      };
      persistSharedBridgeRecord(homeDir, canonicalState, zombieRecord);

      // Different Tako account MUST see mismatch (identity), never cross-account evict!
      const otherInsp = await inspectSharedBridge(homeDir, {
        stateDir,
        gatewayUrl: gw.url,
        token: "sk-other-account",
      });
      expect(otherInsp.status).toBe("mismatch");
      expect(otherInsp.mismatchReason).toBe("identity");

      // Same Tako account sees status="invalidated" with reason="reauth_required"
      const sameInsp = await inspectSharedBridge(homeDir, {
        stateDir,
        gatewayUrl: gw.url,
        token: "sk-zombie-owner",
      });
      expect(sameInsp.status).toBe("invalidated");
      expect(sameInsp.invalidationReason).toBe("reauth_required");

      // attachOrStartSharedBridge evicts the zombie process and launches a fresh bridge with a new acquireSeat!
      const handle = await attachOrStartSharedBridge(
        {
          token: "sk-zombie-owner",
          tokenSource: "test",
          gatewayUrl: gw.url,
          takoDir: takoHome,
          homeDir,
          stateDir,
        },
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
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });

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
setTimeout(() => {
  lock.release();
  process.exit(0);
}, 250);
`,
      "utf8",
    );

    const orphanProc = Bun.spawn([process.execPath, lockScript], { stdout: "ignore", stderr: "ignore" });
    spawnedProcs.push(orphanProc);

    try {
      await waitUntil(() => existsSync(lockReady), 5_000, "orphan shared-bridge lock acquired");
      // Make sure acquireSeatLock actually wrote the lock before calling attachOrStartSharedBridge
      expect(existsSync(seatLockPath(homeDir))).toBe(true);

      const handle = await attachOrStartSharedBridge(
        {
          token: "sk-orphan-user",
          tokenSource: "test",
          gatewayUrl: gw.url,
          takoDir: takoHome,
          homeDir,
          stateDir,
        },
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
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });

    const gw = await startRevocableSeatGateway();
    const creds = {
      token: "sk-drift-user",
      tokenSource: "test",
      gatewayUrl: gw.url,
      takoDir: takoHome,
      homeDir,
      stateDir,
    };

    try {
      const h1 = await attachOrStartSharedBridge(
        creds,
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
      expect(h1.reusedSharedBridge).toBe(false);
      expect(h1.bridge.lease_id).toBe(101);
      const oldPid = h1.bridge.pid;

      // Gateway now reports a DIFFERENT active lease_id (e.g. lease rotated server-side)
      gw.revokeCurrentLease();
      gw.setLeasesMeMode("other_lease");

      const h2 = await attachOrStartSharedBridge(
        creds,
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
      );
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
