import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPidAlive,
  readHomeSharedBridgeRecord,
  seatLockPath,
  sha256Hex,
} from "../src/clients/agy-seat";
import {
  startMockSeatGateway,
  waitForFileJson,
  waitUntil,
  writeMockAgyScript,
} from "./helpers/agy-seat-multiwindow-helper";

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

describe("agy-seat multi-window shared bridge reuse, concurrency & reaping", () => {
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
            process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
            "--bin", process.execPath, "--", mockAgy, ctrlDir, winName,
          ],
          { env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        spawnedProcs.push(proc);
        return proc;
      };

      const win1 = launchWindow("win1");
      const ready1 = await waitForFileJson<{ proxyUrl: string; caCertPath: string; initialStatus: number }>(
        join(ctrlDir, "win1.ready.json"),
      );
      expect(ready1.initialStatus).toBe(200);
      expect(gw.acquireCount).toBe(1);

      const bridgeRec = readHomeSharedBridgeRecord(homeDir);
      expect(bridgeRec).not.toBeNull();
      expect(bridgeRec!.proxy_url).toBe(ready1.proxyUrl);
      const daemonPid = bridgeRec!.pid;
      expect(isPidAlive(daemonPid)).toBe(true);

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

      const swProc = Bun.spawn([process.execPath, entryPath, "agy", "seat", "switch", "seat-pool-b", "--json"], {
        env: baseEnv, stdout: "pipe", stderr: "pipe",
      });
      expect(await swProc.exited).toBe(0);
      expect(JSON.parse(await new Response(swProc.stdout).text()).account_code).toBe("seat-pool-b");
      expect(gw.switchCount).toBe(1);

      const relBlocked = Bun.spawn([process.execPath, entryPath, "agy", "seat", "release"], {
        env: baseEnv, stdout: "pipe", stderr: "pipe",
      });
      expect(await relBlocked.exited).toBe(1);
      expect(await new Response(relBlocked.stderr).text()).toContain("3 个 Antigravity 云端坐席窗口正在运行");

      const otherUserProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "start", "cli", "--bin", process.execPath, "--", mockAgy, ctrlDir, "other-user"],
        { env: { ...baseEnv, TAKO_API_KEY: "sk-different-user-99" }, stdout: "pipe", stderr: "pipe" },
      );
      expect(await otherUserProc.exited).toBe(1);
      expect(await new Response(otherUserProc.stderr).text()).toContain("另一 Tako 账号");

      const otherConfigProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "start", "cli", "--bin", process.execPath, "--", mockAgy, ctrlDir, "other-cfg"],
        { env: { ...baseEnv, TAKO_HOME: join(root, "tako-home-b") }, stdout: "pipe", stderr: "pipe" },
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

      const otherUserAndConfigProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "start", "cli", "--bin", process.execPath, "--", mockAgy, ctrlDir, "other-user-cfg"],
        { env: { ...baseEnv, TAKO_HOME: join(root, "tako-home-c"), TAKO_API_KEY: "sk-different-user-99" }, stdout: "pipe", stderr: "pipe" },
      );
      expect(await otherUserAndConfigProc.exited).toBe(1);
      expect(await new Response(otherUserAndConfigProc.stderr).text()).toContain("另一 Tako 账号");

      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      expect(await win1.exited).toBe(0);
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(readFileSync(unifiedPath, "utf8")).not.toBe(personalToken);

      writeFileSync(join(ctrlDir, "win2.probe"), "/v1internal:after-win1-closed", "utf8");
      const probe2 = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win2.probe.json"));
      expect(probe2.ok).toBe(true);
      expect(probe2.status).toBe(200);

      writeFileSync(join(ctrlDir, "win2.stop"), "1", "utf8");
      expect(await win2.exited).toBe(0);
      expect(await new Response(win2.stdout).text()).toContain("共享第 2 窗口");

      writeFileSync(join(ctrlDir, "win3.probe"), "/v1internal:after-win2-closed", "utf8");
      const probe3 = await waitForFileJson<{ ok: boolean; status: number }>(join(ctrlDir, "win3.probe.json"));
      expect(probe3.ok).toBe(true);
      expect(probe3.status).toBe(200);

      writeFileSync(join(ctrlDir, "win3.stop"), "1", "utf8");
      expect(await win3.exited).toBe(0);
      expect(await new Response(win3.stdout).text()).toContain("共享第 3 窗口");

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "shared bridge daemon exit");
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
      expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);
      expect(gw.acquireCount).toBe(1);

      const round2Win1 = launchWindow("r2-win1");
      const r2Ready1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "r2-win1.ready.json"));
      const round2Win2 = launchWindow("r2-win2");
      const r2Ready2 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "r2-win2.ready.json"));
      expect(r2Ready1.initialStatus).toBe(200);
      expect(r2Ready2.initialStatus).toBe(200);
      expect(r2Ready2.proxyUrl).toBe(r2Ready1.proxyUrl);
      expect(gw.acquireCount).toBe(2);
      expect(gw.acquireBodies[1]?.expected_token_hash).toBe(sha256Hex("ya29.tako-seat.lease-1"));

      const r2Rec = readHomeSharedBridgeRecord(homeDir);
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
  }, 20_000);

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
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-race-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const spawnWin = (name: string) => {
        const proc = Bun.spawn(
          [
            process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
            "--bin", process.execPath, "--", mockAgy, ctrlDir, name,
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

      const rec = readHomeSharedBridgeRecord(homeDir);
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
  }, 20_000);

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
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgy, ctrlDir, "killed",
        ],
        {
          env: {
            ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
            TAKO_API_KEY: "sk-reap-user", TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_SEAT_REAP_INTERVAL_MS: "60", TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe", stderr: "pipe",
        },
      );
      spawnedProcs.push(proc);

      const ready = await waitForFileJson<{ pid: number; initialStatus: number }>(join(ctrlDir, "killed.ready.json"));
      expect(ready.initialStatus).toBe(200);
      const rec = readHomeSharedBridgeRecord(homeDir);
      expect(rec).not.toBeNull();
      const daemonPid = rec!.pid;

      try { process.kill(ready.pid, "SIGKILL"); } catch { /* ignore */ }
      proc.kill("SIGKILL");
      await proc.exited;

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "reaper stops daemon after window hard-kill");
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      await gw.close();
    }
  }, 20_000);
});
