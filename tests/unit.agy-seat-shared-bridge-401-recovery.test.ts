import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPidAlive,
  readHomeSharedBridgeRecord,
  readLivePlaceholderTokens,
  readSeatReceipt,
  sha256Hex,
} from "../src/clients/agy-seat";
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

describe("agy-seat shared bridge in-place 401 recovery & concurrent attach waits", () => {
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
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-inplace-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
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
      const rec1 = readHomeSharedBridgeRecord(homeDir);
      expect(rec1).not.toBeNull();
      expect(rec1!.lease_id).toBe(101);
      const daemonPid = rec1!.pid;

      gw.revokeCurrentLease();
      writeFileSync(
        join(ctrlDir, "win1.probe"),
        JSON.stringify({ host: "oauth2.googleapis.com", method: "POST", path: "/token", body: "grant_type=refresh_token&refresh_token=stale" }),
        "utf8",
      );
      const probe1 = await waitForFileJson<{ ok: boolean; status: number; body: string }>(join(ctrlDir, "win1.probe.json"));
      expect(probe1.ok).toBe(true);
      expect(probe1.status).toBe(401);
      expect(JSON.parse(probe1.body)).toEqual({ error: "invalid_grant", error_description: "TAKO_SEAT_EXPIRED" });
      rmSync(join(ctrlDir, "win1.probe.json"), { force: true });

      writeFileSync(
        join(ctrlDir, "win1.probe"),
        JSON.stringify({ host: "oauth2.googleapis.com", method: "POST", path: "/token", body: "grant_type=refresh_token&refresh_token=stale" }),
        "utf8",
      );
      const probe2 = await waitForFileJson<{ ok: boolean; status: number; body: string }>(join(ctrlDir, "win1.probe.json"));
      expect(probe2.ok).toBe(true);
      expect(probe2.status).toBe(200);
      expect(JSON.parse(probe2.body).lease_id).toBe(102);

      expect(isPidAlive(daemonPid)).toBe(true);
      expect(gw.acquireCount).toBe(2);
      const rec2 = readHomeSharedBridgeRecord(homeDir);
      expect(rec2?.pid).toBe(daemonPid);
      expect(rec2?.lease_id).toBe(102);
      expect(rec2?.lease_token_hash).toBe(sha256Hex("ya29.tako-seat.lease-2"));
      expect(readSeatReceipt(homeDir)?.lease_id).toBe(102);
      expect(readSeatReceipt(homeDir)?.token_hash).toBe(sha256Hex("ya29.tako-seat.lease-2"));
      const livePlaceholders = readLivePlaceholderTokens(homeDir);
      expect(livePlaceholders.hasMismatch).toBe(false);
      expect(livePlaceholders.hashes).toEqual([sha256Hex("ya29.tako-seat.lease-2")]);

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
      const pid = readHomeSharedBridgeRecord(homeDir)!.pid;
      gw.revokeCurrentLease();
      resume = gw.holdNextAcquire();
      writeFileSync(join(root, "win1.probe"), JSON.stringify({
        host: "oauth2.googleapis.com", method: "POST", path: "/token", body: "grant_type=refresh_token",
      }));
      await waitUntil(() => gw.acquireCount === 2);
      const second = start("win2");
      await waitUntil(() => gw.leasesMeCount > 0);
      await Bun.sleep(100);
      resume();
      const next = await waitForFileJson<Ready>(join(root, "win2.ready.json"), 4000);
      expect(next.proxyUrl).toBe(ready.proxyUrl);
      expect(next.initialStatus).toBe(200);
      expect(JSON.parse(next.initialBody).lease_id).toBe(102);
      expect(readHomeSharedBridgeRecord(homeDir)?.pid).toBe(pid);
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
    try {
      const win1 = start("win1");
      const ready1 = await waitForFileJson<Ready>(join(root, "win1.ready.json"));
      expect(ready1.initialStatus).toBe(200);
      const daemonPid = readHomeSharedBridgeRecord(homeDir)!.pid;

      gw.revokeCurrentLease();
      gw.setAcquireDelayMs(9_500);
      writeFileSync(join(root, "win1.probe"), JSON.stringify({
        host: "oauth2.googleapis.com", method: "POST", path: "/token", body: "grant_type=refresh_token",
      }));
      await waitUntil(() => gw.acquireCount === 2, 5_000, "slow refresh acquire started");

      const win2 = start("win2");
      const ready2 = await waitForFileJson<Ready>(join(root, "win2.ready.json"), 20_000);
      expect(ready2.proxyUrl).toBe(ready1.proxyUrl);
      expect(ready2.initialStatus).toBe(200);
      expect(JSON.parse(ready2.initialBody).lease_id).toBe(102);
      expect(readHomeSharedBridgeRecord(homeDir)?.pid).toBe(daemonPid);
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(gw.acquireCount).toBe(2);

      writeFileSync(join(root, "win1.stop"), "1");
      writeFileSync(join(root, "win2.stop"), "1");
      expect(await win1.exited).toBe(0);
      expect(await win2.exited).toBe(0);
      await waitUntil(() => !isPidAlive(daemonPid), 6_000, "bridge exit");
      expect(gw.releaseCount).toBeGreaterThanOrEqual(1);
    } finally {
      await gw.close();
    }
  }, 40_000);
});
