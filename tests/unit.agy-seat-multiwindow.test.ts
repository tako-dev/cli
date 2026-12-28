import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSeatCliLaunchArgs,
  formatSeatError,
  isAgyExecutablePath,
  isPidAlive,
  readSharedBridgeRecord,
  seatLockPath,
  SeatGatewayError,
  sha256Hex,
  shouldPauseOnSeatError,
  waitForSeatErrorAck,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import { postHandshake } from "../src/clients/agy-seat/shared-bridge-protocol";
import { seatCoordLockPath, withSeatCoordLock } from "../src/clients/agy-seat/shared-bridge-state";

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
      // ignore on Windows locked cleanup race
    }
  }
});

/**
 * Writes a tiny Bun script used as a cross-platform mock `agy` binary via
 * `tako agy seat start cli --bin <bun> -- <script> <controlDir> <name>`.
 * The script writes `<name>.ready.json` with its proxy/CA env and PID, performs an HTTPS
 * request through `HTTPS_PROXY` on demand when `<name>.probe` appears (writing `<name>.probe.json`),
 * and exits cleanly when `<name>.stop` appears.
 */
function writeMockAgyScript(dir: string): string {
  const scriptPath = join(dir, "mock-agy.ts");
  const code = `
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";

const controlDir = process.argv[2]!;
const name = process.argv[3]!;
const mode = process.argv[4] || "stay";

if (mode === "fast-fail") {
  console.error("mock agy immediate crash");
  process.exit(2);
}

const proxyUrl = process.env.HTTPS_PROXY || "";
const caCertPath = process.env.AGY_CA_CERT || "";
const caPem = caCertPath && existsSync(caCertPath) ? readFileSync(caCertPath, "utf8") : "";

async function probeOnce(path: string): Promise<{ status: number; body: string }> {
  const u = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const raw = net.connect(Number(u.port), u.hostname, () => {
      raw.write("CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\\r\\nHost: daily-cloudcode-pa.googleapis.com:443\\r\\n\\r\\n");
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
        servername: "daily-cloudcode-pa.googleapis.com",
        ca: caPem,
        rejectUnauthorized: true,
      });
      sock.on("error", reject);
      sock.once("secureConnect", () => {
        sock.write(
          \`GET \${path} HTTP/1.1\\r\\nHost: daily-cloudcode-pa.googleapis.com\\r\\nAuthorization: Bearer ya29.placeholder\\r\\nConnection: close\\r\\n\\r\\n\`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      sock.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const sep = text.indexOf("\\r\\n\\r\\n");
        const statusLine = text.slice(0, sep).split("\\r\\n")[0] || "";
        const status = Number(statusLine.split(" ")[1] || 0);
        resolve({ status, body: text.slice(sep + 4) });
      });
    };
    raw.on("data", onHead);
  });
}

const initial = await probeOnce("/v1internal:ping?win=" + encodeURIComponent(name));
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
    const reqPath = readFileSync(probeReqFile, "utf8").trim() || "/v1internal:reprobe";
    unlinkSync(probeReqFile);
    try {
      const r = await probeOnce(reqPath);
      writeFileSync(probeResFile, JSON.stringify({ ok: true, ...r }), "utf8");
    } catch (err) {
      writeFileSync(probeResFile, JSON.stringify({ ok: false, error: String(err) }), "utf8");
    }
  }
  await new Promise((r) => setTimeout(r, 30));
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
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface MockGatewayOptions {
  acquireMode?: "ok" | "seat_in_use" | "device_limit";
}

async function startMockSeatGateway(opts: MockGatewayOptions = {}) {
  let acquireCount = 0;
  let proxyCount = 0;
  let releaseCount = 0;
  let switchCount = 0;
  let currentToken = "";
  let currentAccount = "seat-pool-a";
  const acquireBodies: Array<Record<string, unknown>> = [];
  const seenProxyWindows: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const url = req.url || "";
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (url === "/api/v1/leases/acquire") {
        acquireCount++;
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        } catch {
          parsedBody = {};
        }
        acquireBodies.push(parsedBody);
        if (opts.acquireMode === "seat_in_use") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              code: "SEAT_IN_USE",
              error: "该账号已在另一终端占用活跃席位，请先在原终端归还后再领席",
            }),
          );
          return;
        }
        if (opts.acquireMode === "device_limit") {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              code: "MONTHLY_DEVICE_LIMIT_REACHED",
              error: "本月已达设备上限（4/4 台，30 天滚动计算）；解绑不立即返还当月名额，请勿频繁换设备或加购席位扩容",
            }),
          );
          return;
        }
        // Mirror real agy-seat-gateway: subsequent acquire without valid prior hash -> 409 SEAT_IN_USE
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
        // Mirror real agy-seat-gateway: each acquire rotates lease_token, invalidating any prior token!
        currentToken = `ya29.tako-seat.lease-${acquireCount}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            lease_id: 100 + acquireCount,
            provider: "gemini",
            lease_token: currentToken,
            account_code: currentAccount,
            account_email: "seat-user@tako.local",
            slot_no: 4,
            max_seats: 20,
            auto_switch: true,
            billing_covered: true,
            installation_id: "cloud-iid-multiwindow",
            expires_at: "2099-01-01T00:00:00Z",
            remain_quota: 500_000,
            remain_cny: 100,
            reused_existing: acquireCount > 1,
          }),
        );
        return;
      }

      if (url === "/api/v1/leases/switch") {
        switchCount++;
        const parsed = rawBody ? (JSON.parse(rawBody) as { account_code?: string }) : {};
        const prevAcc = currentAccount;
        currentAccount = parsed.account_code && parsed.account_code !== "auto" ? parsed.account_code : "seat-pool-b";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            switched: true,
            already_switched: false,
            account_code: currentAccount,
            remaining_pct: 95,
            lease: { id: 100 + acquireCount, provider: "gemini", account_code: currentAccount, slot_no: 2 },
            switch_event: {
              lease_id: 100 + acquireCount,
              from_account_code: prevAcc,
              to_account_code: currentAccount,
              to_slot_no: 2,
            },
          }),
        );
        return;
      }

      if (url === "/api/v1/leases/release") {
        releaseCount++;
        currentToken = "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, released: true }));
        return;
      }

      if (url.startsWith("/proxy/daily-cloudcode-pa.googleapis.com/")) {
        proxyCount++;
        const auth = String(req.headers.authorization || "");
        if (auth !== `Bearer ${currentToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_LEASE_EXPIRED_OR_REVOKED" } }));
          return;
        }
        seenProxyWindows.push(url);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-Tako-Seat-Account": currentAccount,
        });
        res.end(JSON.stringify({ ok: true, lease: currentToken, account: currentAccount, url }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get acquireCount() {
      return acquireCount;
    },
    get proxyCount() {
      return proxyCount;
    },
    get releaseCount() {
      return releaseCount;
    },
    get switchCount() {
      return switchCount;
    },
    acquireBodies,
    seenProxyWindows,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("agy-seat multi-window shared bridge reuse & no-silent-exit UX", () => {
  test("same-machine 3 windows reuse 1 lease & 1 shared bridge, survive out-of-order close, protect release, and restore personal login on last exit", async () => {
    const root = makeTempDir("tako-seat-mw-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-original", refresh_token: "1//personal-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "owner@personal.example",
      unified: true,
    });
    const personalSession = "personal-unified-session-bytes-v1";
    writeFileSync(unifiedPath, personalToken, "utf8");
    writeFileSync(unifiedSessionPath, personalSession, "utf8");

    const mockAgy = writeMockAgyScript(root);
    const gw = await startMockSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-seat-user-a",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const launchWindow = (winName: string) => {
        const proc = Bun.spawn(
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
            winName,
          ],
          { env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        spawnedProcs.push(proc);
        return proc;
      };

      // Window 1 boots the local shared bridge & acquires the single lease
      const win1 = launchWindow("win1");
      const ready1 = await waitForFileJson<{ proxyUrl: string; caCertPath: string; initialStatus: number }>(
        join(ctrlDir, "win1.ready.json"),
      );
      expect(ready1.initialStatus).toBe(200);
      expect(gw.acquireCount).toBe(1);

      const bridgeRec = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(bridgeRec).not.toBeNull();
      expect(bridgeRec!.proxy_url).toBe(ready1.proxyUrl);
      const daemonPid = bridgeRec!.pid;
      expect(isPidAlive(daemonPid)).toBe(true);

      // Windows 2 and 3 reuse the exact same shared bridge without re-acquiring or rotating lease
      const win2 = launchWindow("win2");
      const ready2 = await waitForFileJson<{ proxyUrl: string; caCertPath: string; initialStatus: number }>(
        join(ctrlDir, "win2.ready.json"),
      );
      const win3 = launchWindow("win3");
      const ready3 = await waitForFileJson<{ proxyUrl: string; caCertPath: string; initialStatus: number }>(
        join(ctrlDir, "win3.ready.json"),
      );

      expect(ready2.initialStatus).toBe(200);
      expect(ready3.initialStatus).toBe(200);
      expect(ready2.proxyUrl).toBe(ready1.proxyUrl);
      expect(ready3.proxyUrl).toBe(ready1.proxyUrl);
      expect(ready2.caCertPath).toBe(ready1.caCertPath);
      expect(gw.acquireCount).toBe(1);

      // While 3 windows are active, `tako agy seat switch` hot-switches cleanly without restarting windows
      const swProc = Bun.spawn([process.execPath, entryPath, "agy", "seat", "switch", "seat-pool-b", "--json"], {
        env: baseEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await swProc.exited).toBe(0);
      expect(JSON.parse(await new Response(swProc.stdout).text()).account_code).toBe("seat-pool-b");
      expect(gw.switchCount).toBe(1);

      // While 3 windows are active, `release` & `restore-personal` must refuse safely with active window count
      const relBlocked = Bun.spawn([process.execPath, entryPath, "agy", "seat", "release"], {
        env: baseEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await relBlocked.exited).toBe(1);
      const relErr = await new Response(relBlocked.stderr).text();
      expect(relErr).toContain("3 个 Antigravity 云端坐席窗口正在运行");

      // Different Tako account on same machine/TAKO_HOME must NOT reuse user A's shared bridge
      const otherUserProc = Bun.spawn(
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
          "other-user",
        ],
        {
          env: { ...baseEnv, TAKO_API_KEY: "sk-different-user-99" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await otherUserProc.exited).toBe(1);
      const otherUserErr = await new Response(otherUserProc.stderr).text();
      expect(otherUserErr).toContain("另一 Tako 账号");

      // Same Tako account + same gateway from a different TAKO_HOME (e.g. Taco Switch / custom TAKO_HOME)
      // MUST seamlessly share and reuse the active shared bridge without ForeignSeatOwnerError!
      const otherConfigProc = Bun.spawn(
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
          "other-cfg",
        ],
        {
          env: { ...baseEnv, TAKO_HOME: join(root, "tako-home-b") },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      spawnedProcs.push(otherConfigProc);
      const readyOtherCfg = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "other-cfg.ready.json"),
      );
      expect(readyOtherCfg.initialStatus).toBe(200);
      expect(readyOtherCfg.proxyUrl).toBe(ready1.proxyUrl);
      expect(gw.acquireCount).toBe(1);
      writeFileSync(join(ctrlDir, "other-cfg.stop"), "1", "utf8");
      expect(await otherConfigProc.exited).toBe(0);

      // Different Tako account AND different TAKO_HOME must still be isolated and rejected!
      const otherUserAndConfigProc = Bun.spawn(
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
          "other-user-cfg",
        ],
        {
          env: { ...baseEnv, TAKO_HOME: join(root, "tako-home-c"), TAKO_API_KEY: "sk-different-user-99" },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await otherUserAndConfigProc.exited).toBe(1);
      const otherUserAndConfigErr = await new Response(otherUserAndConfigProc.stderr).text();
      expect(otherUserAndConfigErr).toContain("另一 Tako 账号");

      // Close Window 1 FIRST — shared bridge MUST stay alive for Windows 2 and 3!
      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(readFileSync(unifiedPath, "utf8")).not.toBe(personalToken);

      // Windows 2 and 3 continue proxying through the shared bridge seamlessly after Window 1 exited
      writeFileSync(join(ctrlDir, "win2.probe"), "/v1internal:after-win1-closed", "utf8");
      const probe2 = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win2.probe.json"));
      expect(probe2.ok).toBe(true);
      expect(probe2.status).toBe(200);

      writeFileSync(join(ctrlDir, "win2.stop"), "1", "utf8");
      expect(await win2.exited).toBe(0);
      const win2Out = await new Response(win2.stdout).text();
      expect(win2Out).toContain("共享第 2 窗口");

      // Window 3 still alive and proxying!
      writeFileSync(join(ctrlDir, "win3.probe"), "/v1internal:after-win2-closed", "utf8");
      const probe3 = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win3.probe.json"));
      expect(probe3.ok).toBe(true);
      expect(probe3.status).toBe(200);

      // Close last Window 3 -> shared bridge exits cleanly & restores personal unified token + session losslessly!
      writeFileSync(join(ctrlDir, "win3.stop"), "1", "utf8");
      expect(await win3.exited).toBe(0);
      const win3Out = await new Response(win3.stdout).text();
      expect(win3Out).toContain("共享第 3 窗口");

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "shared bridge daemon exit");
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
      expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);
      expect(gw.acquireCount).toBe(1);

      // Next cycle: after all windows exited and restored personal login, opening 2 new windows
      // seamlessly renews via receipt expected_token_hash (no 409 SEAT_IN_USE) and reuses 1 fresh shared bridge
      const round2Win1 = launchWindow("r2-win1");
      const r2Ready1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "r2-win1.ready.json"),
      );
      const round2Win2 = launchWindow("r2-win2");
      const r2Ready2 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "r2-win2.ready.json"),
      );
      expect(r2Ready1.initialStatus).toBe(200);
      expect(r2Ready2.initialStatus).toBe(200);
      expect(r2Ready2.proxyUrl).toBe(r2Ready1.proxyUrl);
      expect(gw.acquireCount).toBe(2);
      expect(gw.acquireBodies[1]?.expected_token_hash).toBe(sha256Hex("ya29.tako-seat.lease-1"));

      const r2Rec = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(r2Rec).not.toBeNull();
      const r2DaemonPid = r2Rec!.pid;
      writeFileSync(join(ctrlDir, "r2-win1.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "r2-win2.stop"), "1", "utf8");
      expect(await round2Win1.exited).toBe(0);
      expect(await round2Win2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(r2DaemonPid), 5_000, "round 2 shared bridge exit");
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      await gw.close();
    }
  });

  test("simultaneous concurrent launches serialize via coord lock and merge into 1 shared bridge (1 acquire)", async () => {
    const root = makeTempDir("tako-seat-race-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });
    const mockAgy = writeMockAgyScript(root);
    const gw = await startMockSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-race-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const spawnWin = (name: string) => {
        const proc = Bun.spawn(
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
            name,
          ],
          { env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        spawnedProcs.push(proc);
        return proc;
      };

      const p1 = spawnWin("race1");
      const p2 = spawnWin("race2");
      const [r1, r2] = await Promise.all([
        waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "race1.ready.json")),
        waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "race2.ready.json")),
      ]);

      expect(r1.initialStatus).toBe(200);
      expect(r2.initialStatus).toBe(200);
      expect(r1.proxyUrl).toBe(r2.proxyUrl);
      expect(gw.acquireCount).toBe(1);

      const rec = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec).not.toBeNull();
      const daemonPid = rec!.pid;

      writeFileSync(join(ctrlDir, "race1.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "race2.stop"), "1", "utf8");
      expect(await p1.exited).toBe(0);
      expect(await p2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "race shared bridge daemon exit");
    } finally {
      await gw.close();
    }
  });

  test("reaps forcibly killed windows and automatically cleans up shared bridge & restores personal login", async () => {
    const root = makeTempDir("tako-seat-reap-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-reap", refresh_token: "1//reap-rt", token_type: "Bearer" },
      auth_method: "consumer",
      unified: true,
    });
    writeFileSync(unifiedPath, personalToken, "utf8");

    const mockAgy = writeMockAgyScript(root);
    const gw = await startMockSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");

    try {
      const proc = Bun.spawn(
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
          "killed",
        ],
        {
          env: {
            ...process.env,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: takoHome,
            TAKO_API_KEY: "sk-reap-user",
            TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_SEAT_REAP_INTERVAL_MS: "60",
            TAKO_DEV: "1",
            TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      spawnedProcs.push(proc);

      const ready = await waitForFileJson<{ pid: number; initialStatus: number }>(join(ctrlDir, "killed.ready.json"));
      expect(ready.initialStatus).toBe(200);
      const rec = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec).not.toBeNull();
      const daemonPid = rec!.pid;

      // Simulate hard terminal close (SIGKILL both wrapper and mock child without calling /detach)
      try {
        process.kill(ready.pid, "SIGKILL");
      } catch {
        // ignore
      }
      proc.kill("SIGKILL");
      await proc.exited;

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "reaper stops daemon after window hard-kill");
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      await gw.close();
    }
  });

  test("preserves cross-device 409 SEAT_IN_USE and 403 MONTHLY_DEVICE_LIMIT_REACHED with clear Chinese messages and zero leftover state", async () => {
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");

    for (const scenario of [
      {
        mode: "seat_in_use" as const,
        expectedSnippets: ["SEAT_IN_USE", "另一终端", "tako agy seat release", "https://tako.shiroha.tech/seats"],
      },
      {
        mode: "device_limit" as const,
        expectedSnippets: ["本月已达设备上限", "4/4 台", "https://tako.shiroha.tech/seats"],
      },
    ]) {
      const root = makeTempDir(`tako-seat-${scenario.mode}-`);
      const homeDir = join(root, "home");
      const takoHome = join(root, "tako-home");
      const mockAgy = writeMockAgyScript(root);
      const gw = await startMockSeatGateway({ acquireMode: scenario.mode });

      try {
        const proc = Bun.spawn(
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
            root,
            "err",
          ],
          {
            env: {
              ...process.env,
              HOME: homeDir,
              USERPROFILE: homeDir,
              TAKO_HOME: takoHome,
              TAKO_API_KEY: "sk-err-user",
              TAKO_SEAT_GATEWAY_URL: gw.url,
              TAKO_DEV: "1",
              TAKO_NO_PAUSE_ON_ERROR: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expect(await proc.exited).toBe(1);
        const stderr = await new Response(proc.stderr).text();
        for (const snippet of scenario.expectedSnippets) {
          expect(stderr).toContain(snippet);
        }
        expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))).toBeNull();
        expect(existsSync(seatLockPath(homeDir))).toBe(false);
      } finally {
        await gw.close();
      }
    }
  });

  test("fast child crash prints clear Chinese exit warning and cleans up shared bridge", async () => {
    const root = makeTempDir("tako-seat-fastfail-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const mockAgy = writeMockAgyScript(root);
    const gw = await startMockSeatGateway();
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");

    try {
      const proc = Bun.spawn(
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
          root,
          "crash",
          "fast-fail",
        ],
        {
          env: {
            ...process.env,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: takoHome,
            TAKO_API_KEY: "sk-fastfail",
            TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_DEV: "1",
            TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(await proc.exited).toBe(2);
      const stderr = await new Response(proc.stderr).text();
      expect(stderr).toContain("迅速异常退出");
      expect(stderr).toContain("退出码 2");
      expect(readSharedBridgeRecord(join(takoHome, "agy-seat"))).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
    } finally {
      await gw.close();
    }
  });

  test("error pause matrix & waitForSeatErrorAck prevent silent flash-exit in interactive TUI and Windows consoles without blocking CI/JSON", async () => {
    const ttyIn = { isTTY: true };
    const ttyOut = { isTTY: true };
    const nonTty = { isTTY: false };

    // Launcher TUI pauses on error across all platforms
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "darwin", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "linux", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);

    // Standalone CLI pauses on Windows TTY (prevents console window flash-close), never hangs Unix pipelines or CI/JSON
    expect(shouldPauseOnSeatError({ context: "standalone", platform: "win32", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "standalone", platform: "darwin", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "standalone", platform: "darwin", env: { TAKO_PAUSE_ON_ERROR: "1" }, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", json: true, env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: { CI: "true" }, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: { TAKO_NO_PAUSE_ON_ERROR: "1" }, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: {}, stdin: nonTty, stdout: ttyOut })).toBe(false);

    // formatSeatError includes clear Chinese messages for 409 & device limit
    expect(formatSeatError(new SeatGatewayError(409, "SEAT_IN_USE", "in use"))).toContain("https://tako.shiroha.tech/seats");
    expect(formatSeatError(new SeatGatewayError(403, "MONTHLY_DEVICE_LIMIT_REACHED", "本月已达设备上限（2/2 台）"))).toContain("本月已达设备上限");

    // waitForSeatErrorAck displays prompt, waits for keypress, and restores rawMode/paused state cleanly
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      rawHistory: [] as boolean[],
      resumed: false,
      paused: false,
      setRawMode(v: boolean) {
        this.rawHistory.push(v);
      },
      resume() {
        this.resumed = true;
      },
      pause() {
        this.paused = true;
      },
    });
    const written: string[] = [];
    const fakeStdout = {
      isTTY: true,
      write(chunk: string) {
        written.push(chunk);
        return true;
      },
    };

    let resolved = false;
    const ackPromise = waitForSeatErrorAck({
      context: "launcher",
      platform: "darwin",
      env: {},
      stdin: fakeStdin,
      stdout: fakeStdout,
    }).then((v) => {
      resolved = true;
      return v;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    expect(written.join("")).toContain("按回车键或任意键返回 Tako 菜单");
    expect(fakeStdin.rawHistory).toEqual([true]);

    fakeStdin.emit("data", Buffer.from("\r"));
    expect(await ackPromise).toBe(true);
    expect(fakeStdin.rawHistory).toEqual([true, false]);
    expect(fakeStdin.paused).toBe(true);
  });

  test("built dist/index.js bundle supports same-machine multi-window shared bridge reuse when dist exists", async () => {
    const distEntry = join(import.meta.dir, "..", "dist", "index.js");
    if (!existsSync(distEntry)) return;

    const root = makeTempDir("tako-seat-dist-mw-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });
    const mockAgy = writeMockAgyScript(root);
    const gw = await startMockSeatGateway();
    const baseEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-dist-user",
      TAKO_SEAT_GATEWAY_URL: gw.url,
      TAKO_DEV: "1",
      TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const launch = (name: string) => {
        const proc = Bun.spawn(
          [
            process.execPath,
            distEntry,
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
            name,
          ],
          { env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        spawnedProcs.push(proc);
        return proc;
      };

      const w1 = launch("dist1");
      const r1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "dist1.ready.json"),
      );
      const w2 = launch("dist2");
      const r2 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "dist2.ready.json"),
      );

      expect(r1.initialStatus).toBe(200);
      expect(r2.initialStatus).toBe(200);
      expect(r2.proxyUrl).toBe(r1.proxyUrl);
      expect(gw.acquireCount).toBe(1);

      const rec = readSharedBridgeRecord(join(takoHome, "agy-seat"));
      expect(rec).not.toBeNull();
      const daemonPid = rec!.pid;

      writeFileSync(join(ctrlDir, "dist1.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "dist2.stop"), "1", "utf8");
      expect(await w1.exited).toBe(0);
      expect(await w2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "dist shared bridge exit");
    } finally {
      await gw.close();
    }
  });

  test("waitForSeatErrorAck uses ref()+readable+read() for Readable TTY streams (Bun removeAllListeners regression)", async () => {
    const emitter = new EventEmitter();
    const pendingChunks: Buffer[] = [];
    let refCalled = 0;
    const rawHistory: boolean[] = [];
    let paused = false;
    let resumeCalled = 0;

    const fakeReadableTty = Object.assign(emitter, {
      isTTY: true,
      setRawMode(v: boolean) {
        rawHistory.push(v);
      },
      ref() {
        refCalled += 1;
      },
      read() {
        return pendingChunks.length > 0 ? pendingChunks.shift()! : null;
      },
      resume() {
        resumeCalled += 1;
      },
      pause() {
        paused = true;
      },
    });

    const written: string[] = [];
    const ackPromise = waitForSeatErrorAck({
      context: "launcher",
      platform: "darwin",
      env: {},
      stdin: fakeReadableTty,
      stdout: { isTTY: true, write: (c: string) => { written.push(c); return true; } },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(refCalled).toBe(1);
    expect(resumeCalled).toBe(0);
    expect(rawHistory).toEqual([true]);
    expect(emitter.listenerCount("readable")).toBe(1);

    // Null readable event should not resolve prematurely
    emitter.emit("readable");
    await new Promise((r) => setTimeout(r, 10));

    // Ctrl+C / Enter byte resolves and cleans up all listeners
    pendingChunks.push(Buffer.from("\x03"));
    emitter.emit("readable");
    expect(await ackPromise).toBe(true);
    expect(rawHistory).toEqual([true, false]);
    expect(paused).toBe(true);
    expect(emitter.listenerCount("readable")).toBe(0);
    expect(emitter.listenerCount("end")).toBe(0);
    expect(emitter.listenerCount("close")).toBe(0);
    expect(written.join("")).toContain("按回车键或任意键返回 Tako 菜单");
  });

  test("seat CLI launch args default to --dangerously-skip-permissions + --settings for agy and respect --no-skip-permissions", () => {
    expect(isAgyExecutablePath("/usr/local/bin/agy")).toBe(true);
    expect(isAgyExecutablePath("C:\\Users\\dev\\agy.exe")).toBe(true);
    expect(isAgyExecutablePath("C:\\Users\\dev\\agy.cmd")).toBe(true);
    expect(isAgyExecutablePath("/usr/local/bin/bun")).toBe(false);

    const parsedDefault = parseSeatArgs(["start", "cli"]);
    expect(parsedDefault.noSkipPermissions).toBe(false);
    const builtDefault = buildSeatCliLaunchArgs("/usr/local/bin/agy", parsedDefault, "/tmp/session-settings.json");
    expect(builtDefault.shouldInjectSettings).toBe(true);
    expect(builtDefault.childArgs).toEqual([
      "--settings",
      "/tmp/session-settings.json",
      "--dangerously-skip-permissions",
    ]);

    const parsedOptOut = parseSeatArgs(["start", "cli", "--no-skip-permissions", "--", "--continue"]);
    expect(parsedOptOut.noSkipPermissions).toBe(true);
    const builtOptOut = buildSeatCliLaunchArgs("/usr/local/bin/agy", parsedOptOut, "/tmp/session-settings.json");
    expect(builtOptOut.shouldInjectSettings).toBe(false);
    expect(builtOptOut.childArgs).toEqual(["--continue"]);

    const parsedExplicitSettings = parseSeatArgs(["start", "cli", "--", "--settings=/custom.json"]);
    const builtExplicitSettings = buildSeatCliLaunchArgs("/usr/local/bin/agy", parsedExplicitSettings, "/tmp/session-settings.json");
    expect(builtExplicitSettings.shouldInjectSettings).toBe(false);
    expect(builtExplicitSettings.childArgs).toEqual(["--dangerously-skip-permissions", "--settings=/custom.json"]);

    const parsedDirectFlag = parseSeatArgs(["start", "cli", "--dangerously-skip-permissions"]);
    expect(parsedDirectFlag.extraArgs).toContain("--dangerously-skip-permissions");

    // Non-agy binary (e.g. test runner --bin bun) does not auto-inject agy flags unless explicitly passed
    const builtNonAgy = buildSeatCliLaunchArgs("/usr/local/bin/bun", parsedDefault, "/tmp/session-settings.json");
    expect(builtNonAgy.shouldInjectSettings).toBe(false);
    expect(builtNonAgy.childArgs).toEqual([]);
  });

  test("withSeatCoordLock reclaims corrupt stale lock JSON and postHandshake returns false when undelivered", async () => {
    const homeDir = makeTempDir("tako-seat-corrupt-lock-");
    const lockFile = seatCoordLockPath(homeDir);
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });
    writeFileSync(lockFile, "{corrupt-json", "utf8");
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockFile, oldTime, oldTime);

    const ran = await withSeatCoordLock(homeDir, async () => "reclaimed", { timeoutMs: 2_000, pollMs: 20 });
    expect(ran).toBe("reclaimed");
    expect(existsSync(lockFile)).toBe(false);

    // Closed port returns false instead of silently pretending delivery succeeded
    const closedSrv = http.createServer((_req, res) => res.end());
    await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", () => r()));
    const closedPort = (closedSrv.address() as AddressInfo).port;
    await new Promise<void>((r) => closedSrv.close(() => r()));

    const delivered = await postHandshake(`http://127.0.0.1:${closedPort}/ready`, "tok", { ok: true });
    expect(delivered).toBe(false);
  });
});
