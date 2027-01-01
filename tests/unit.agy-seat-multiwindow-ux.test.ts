import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildSeatCliLaunchArgs,
  formatSeatError,
  isAgyExecutablePath,
  isPidAlive,
  readHomeSharedBridgeRecord,
  seatCoordLockPath,
  seatLockPath,
  SeatGatewayError,
  shouldPauseOnSeatError,
  waitForSeatErrorAck,
  withSeatCoordLock,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import { postHandshake } from "../src/clients/agy-seat/shared-bridge-protocol";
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

describe("agy-seat multi-window UX, error pauses, dist bundle & coord lock", () => {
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
          [process.execPath, entryPath, "agy", "seat", "start", "cli", "--bin", process.execPath, "--", mockAgy, root, "err"],
          {
            env: {
              ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
              TAKO_API_KEY: "sk-err-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
            },
            stdout: "pipe", stderr: "pipe",
          },
        );
        expect(await proc.exited).toBe(1);
        const stderr = await new Response(proc.stderr).text();
        for (const snippet of scenario.expectedSnippets) expect(stderr).toContain(snippet);
        expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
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
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgy, root, "crash", "fast-fail",
        ],
        {
          env: {
            ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
            TAKO_API_KEY: "sk-fastfail", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe", stderr: "pipe",
        },
      );
      expect(await proc.exited).toBe(2);
      const stderr = await new Response(proc.stderr).text();
      expect(stderr).toContain("迅速异常退出");
      expect(stderr).toContain("退出码 2");
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
    } finally {
      await gw.close();
    }
  });

  test("error pause matrix & waitForSeatErrorAck prevent silent flash-exit in interactive TUI and Windows consoles without blocking CI/JSON", async () => {
    const ttyIn = { isTTY: true };
    const ttyOut = { isTTY: true };
    const nonTty = { isTTY: false };

    expect(shouldPauseOnSeatError({ context: "launcher", platform: "darwin", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "linux", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "standalone", platform: "win32", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "standalone", platform: "darwin", env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "standalone", platform: "darwin", env: { TAKO_PAUSE_ON_ERROR: "1" }, stdin: ttyIn, stdout: ttyOut })).toBe(true);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", json: true, env: {}, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: { CI: "true" }, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: { TAKO_NO_PAUSE_ON_ERROR: "1" }, stdin: ttyIn, stdout: ttyOut })).toBe(false);
    expect(shouldPauseOnSeatError({ context: "launcher", platform: "win32", env: {}, stdin: nonTty, stdout: ttyOut })).toBe(false);

    expect(formatSeatError(new SeatGatewayError(409, "SEAT_IN_USE", "in use"))).toContain("https://tako.shiroha.tech/seats");
    expect(formatSeatError(new SeatGatewayError(403, "MONTHLY_DEVICE_LIMIT_REACHED", "本月已达设备上限（2/2 台）"))).toContain("本月已达设备上限");
    const noSeatMsg = formatSeatError(new SeatGatewayError(429, "NO_SEAT_AVAILABLE", "no seat available"));
    expect(noSeatMsg).toContain("https://tako.shiroha.tech/seats");
    expect(noSeatMsg).not.toContain("3 人拼车");
    expect(noSeatMsg).not.toContain("单号最多 3 人");

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      rawHistory: [] as boolean[],
      resumed: false,
      paused: false,
      setRawMode(v: boolean) { this.rawHistory.push(v); },
      resume() { this.resumed = true; },
      pause() { this.paused = true; },
    });
    const written: string[] = [];
    const fakeStdout = { isTTY: true, write(chunk: string) { written.push(chunk); return true; } };

    let resolved = false;
    const ackPromise = waitForSeatErrorAck({
      context: "launcher", platform: "darwin", env: {}, stdin: fakeStdin, stdout: fakeStdout,
    }).then((v) => { resolved = true; return v; });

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
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-dist-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_DEV: "1", TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const launch = (name: string) => {
        const proc = Bun.spawn(
          [
            process.execPath, distEntry, "agy", "seat", "start", "cli", "--restore-on-exit",
            "--bin", process.execPath, "--", mockAgy, ctrlDir, name,
          ],
          { env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        spawnedProcs.push(proc);
        return proc;
      };

      const w1 = launch("dist1");
      const r1 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "dist1.ready.json"));
      const w2 = launch("dist2");
      const r2 = await waitForFileJson<{ proxyUrl: string; initialStatus: number }>(join(ctrlDir, "dist2.ready.json"));

      expect(r1.initialStatus).toBe(200);
      expect(r2.initialStatus).toBe(200);
      expect(r2.proxyUrl).toBe(r1.proxyUrl);
      expect(gw.acquireCount).toBe(1);

      const rec = readHomeSharedBridgeRecord(homeDir);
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
      setRawMode(v: boolean) { rawHistory.push(v); },
      ref() { refCalled += 1; },
      read() { return pendingChunks.length > 0 ? pendingChunks.shift()! : null; },
      resume() { resumeCalled += 1; },
      pause() { paused = true; },
    });

    const written: string[] = [];
    const ackPromise = waitForSeatErrorAck({
      context: "launcher", platform: "darwin", env: {}, stdin: fakeReadableTty,
      stdout: { isTTY: true, write: (c: string) => { written.push(c); return true; } },
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(refCalled).toBe(1);
    expect(resumeCalled).toBe(0);
    expect(rawHistory).toEqual([true]);
    expect(emitter.listenerCount("readable")).toBe(1);

    emitter.emit("readable");
    await new Promise((r) => setTimeout(r, 10));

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
    expect(builtDefault.childArgs).toEqual(["--settings", "/tmp/session-settings.json", "--dangerously-skip-permissions"]);

    const parsedOptOut = parseSeatArgs(["start", "cli", "--no-skip-permissions", "--", "--continue"]);
    expect(parsedOptOut.noSkipPermissions).toBe(true);
    const builtOptOut = buildSeatCliLaunchArgs("/usr/local/bin/agy", parsedOptOut, "/tmp/session-settings.json");
    expect(builtOptOut.shouldInjectSettings).toBe(false);
    expect(builtOptOut.childArgs).toEqual(["--continue"]);

    const parsedExplicitSettings = parseSeatArgs(["start", "cli", "--", "--settings=/custom.json"]);
    const builtExplicitSettings = buildSeatCliLaunchArgs("/usr/local/bin/agy", parsedExplicitSettings, "/tmp/session-settings.json");
    expect(builtExplicitSettings.shouldInjectSettings).toBe(false);
    expect(builtExplicitSettings.childArgs).toEqual(["--dangerously-skip-permissions", "--settings=/custom.json"]);

    expect(parseSeatArgs(["start", "cli", "--dangerously-skip-permissions"]).extraArgs).toContain("--dangerously-skip-permissions");

    const builtNonAgy = buildSeatCliLaunchArgs("/usr/local/bin/bun", parsedDefault, "/tmp/session-settings.json");
    expect(builtNonAgy.shouldInjectSettings).toBe(false);
    expect(builtNonAgy.childArgs).toEqual([]);
  });

  test("withSeatCoordLock reclaims corrupt stale lock JSON and postHandshake returns false when undelivered", async () => {
    const homeDir = makeTempDir("tako-seat-corrupt-lock-");
    const lockFile = seatCoordLockPath(homeDir);
    mkdirSync(dirname(lockFile), { recursive: true });
    writeFileSync(lockFile, "{corrupt-json", "utf8");
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockFile, oldTime, oldTime);

    const ran = await withSeatCoordLock(homeDir, async () => "reclaimed", { timeoutMs: 2_000, pollMs: 20 });
    expect(ran).toBe("reclaimed");
    expect(existsSync(lockFile)).toBe(false);

    const closedSrv = http.createServer((_req, res) => res.end());
    await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", () => r()));
    const closedPort = (closedSrv.address() as AddressInfo).port;
    await new Promise<void>((r) => closedSrv.close(() => r()));

    expect(await postHandshake(`http://127.0.0.1:${closedPort}/ready`, "tok", { ok: true })).toBe(false);
  });
});
