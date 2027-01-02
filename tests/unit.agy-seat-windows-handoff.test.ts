import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armSharedBridgeHandoff,
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
  isPidAlive,
  readHomeSharedBridgeRecord,
  updateSharedBridgeChildPid,
} from "../src/clients/agy-seat";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import {
  isSessionAlive,
  requestSharedBridgeControl,
  type AttachedSessionEntry,
} from "../src/clients/agy-seat/shared-bridge-protocol";
import { runStartWithSharedBridge } from "../src/clients/agy-seat/start-runner";
import { WINDOWS_HANDOFF_ENV } from "../src/windows-handoff";
import { startMockSeatGateway, waitUntil } from "./helpers/agy-seat-multiwindow-helper";

const tempDirs: string[] = [];
const cleanupPids: number[] = [];
const cleanupFiles: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCreds(homeDir: string, stateDir: string, gatewayUrl: string, token = "sk-seat-win-test") {
  return {
    homeDir,
    stateDir,
    gatewayUrl,
    token,
    tokenSource: "env" as const,
  };
}

afterEach(async () => {
  while (cleanupPids.length > 0) {
    const pid = cleanupPids.pop()!;
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  while (cleanupFiles.length > 0) {
    try { rmSync(cleanupFiles.pop()!, { force: true }); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 60));
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("agy-seat Windows handoff & shared-bridge grace lifecycle", () => {
  test("isSessionAlive respects handoffUntil window and clears once childPid claims ownership", () => {
    const deadPid = 999_999_991;
    const base: AttachedSessionEntry = {
      sessionId: "sess-1",
      pid: deadPid,
      clientKind: "cli",
      restoreOnExit: false,
      releaseOnExit: false,
      attachedAt: 1_000,
    };

    expect(isSessionAlive(base, 2_000)).toBe(false);
    expect(isSessionAlive({ ...base, handoffUntil: 10_000 }, 5_000)).toBe(true);
    expect(isSessionAlive({ ...base, handoffUntil: 10_000 }, 10_000)).toBe(false);
    expect(isSessionAlive({ ...base, childPid: process.pid }, 20_000)).toBe(true);
    expect(isSessionAlive({ ...base, childPid: deadPid }, 20_000)).toBe(false);
  });

  test("shared-bridge daemon keeps session alive during armed handoff grace, clears grace on child_pid claim, and reaps immediately when child dies", async () => {
    const root = makeTempDir("tako-seat-win-grace-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const gw = await startMockSeatGateway();
    const prevReap = process.env.TAKO_SEAT_REAP_INTERVAL_MS;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevTakoHome = process.env.TAKO_HOME;
    process.env.TAKO_SEAT_REAP_INTERVAL_MS = "50";
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.TAKO_HOME = join(root, "tako-home");

    const sleeper1 = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const sleeper2 = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    cleanupPids.push(sleeper1.pid, sleeper2.pid);

    try {
      const creds = makeCreds(homeDir, stateDir, gw.url);
      const flags = parseSeatArgs(["cli"]);
      const firstHandle = await attachOrStartSharedBridge(creds, flags, "cli");
      cleanupPids.push(firstHandle.bridge.pid);

      // Attach a second session belonging to sleeper1 (simulating Bun PID exiting for handoff)
      const handoffSessionId = "sess-handoff-transfer";
      const attachResp = await requestSharedBridgeControl({
        port: firstHandle.bridge.control_port,
        secret: firstHandle.bridge.bridge_secret,
        method: "POST",
        path: "/attach",
        body: {
          session_id: handoffSessionId,
          pid: sleeper1.pid,
          client_kind: "cli",
          restore_on_exit: false,
          release_on_exit: false,
        },
      });
      expect(attachResp.status).toBe(200);

      // Detach the current test process session so ONLY handoffSessionId keeps the daemon alive
      const detachFirst = await detachSharedBridgeSession(firstHandle);
      expect(detachFirst?.remaining_sessions).toBe(1);
      expect(detachFirst?.shutting_down).toBe(false);

      // Arm a 10s handoff grace before sleeper1 exits
      const handoffHandle = { ...firstHandle, sessionId: handoffSessionId };
      const armed = await armSharedBridgeHandoff(handoffHandle, 10_000);
      expect(armed).toBe(true);

      // Kill sleeper1 (Bun exits for outer-wrapper handoff)
      sleeper1.kill("SIGKILL");
      await sleeper1.exited;

      // Wait across multiple 50ms reap ticks — daemon MUST remain alive during grace window
      await new Promise((r) => setTimeout(r, 280));
      const healthDuringGrace = await requestSharedBridgeControl<{ active_sessions: number; ok: boolean }>({
        port: firstHandle.bridge.control_port,
        secret: firstHandle.bridge.bridge_secret,
        method: "GET",
        path: "/health",
      });
      expect(healthDuringGrace.status).toBe(200);
      expect(healthDuringGrace.data?.ok).toBe(true);
      expect(healthDuringGrace.data?.active_sessions).toBe(1);

      // Simulate PowerShell handoff claiming ownership with its own $PID (sleeper2)
      await updateSharedBridgeChildPid(handoffHandle, sleeper2.pid);

      // Now kill sleeper2 — because child_pid cleared handoffUntil, daemon must reap immediately (<< 10s!)
      const killAt = Date.now();
      sleeper2.kill("SIGKILL");
      await sleeper2.exited;
      await waitUntil(() => !isPidAlive(firstHandle.bridge.pid), 3_000, 30);
      expect(Date.now() - killAt).toBeLessThan(3_000);
    } finally {
      if (prevReap === undefined) delete process.env.TAKO_SEAT_REAP_INTERVAL_MS;
      else process.env.TAKO_SEAT_REAP_INTERVAL_MS = prevReap;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevTakoHome === undefined) delete process.env.TAKO_HOME;
      else process.env.TAKO_HOME = prevTakoHome;
      await gw.close();
    }
  });

  test("shared-bridge daemon reaps abandoned handoff after grace window expires", async () => {
    const root = makeTempDir("tako-seat-win-abandoned-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const gw = await startMockSeatGateway();
    const prevReap = process.env.TAKO_SEAT_REAP_INTERVAL_MS;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevTakoHome = process.env.TAKO_HOME;
    process.env.TAKO_SEAT_REAP_INTERVAL_MS = "50";
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.TAKO_HOME = join(root, "tako-home");

    const sleeper = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    cleanupPids.push(sleeper.pid);

    try {
      const creds = makeCreds(homeDir, stateDir, gw.url);
      const handle = await attachOrStartSharedBridge(creds, parseSeatArgs(["cli"]), "cli");
      cleanupPids.push(handle.bridge.pid);

      const abandonedSessionId = "sess-handoff-abandoned";
      await requestSharedBridgeControl({
        port: handle.bridge.control_port,
        secret: handle.bridge.bridge_secret,
        method: "POST",
        path: "/attach",
        body: {
          session_id: abandonedSessionId,
          pid: sleeper.pid,
          client_kind: "cli",
          restore_on_exit: false,
          release_on_exit: false,
        },
      });
      await detachSharedBridgeSession(handle);

      const armed = await armSharedBridgeHandoff({ ...handle, sessionId: abandonedSessionId }, 1_000);
      expect(armed).toBe(true);
      sleeper.kill("SIGKILL");
      await sleeper.exited;

      // Still alive mid-grace
      await new Promise((r) => setTimeout(r, 250));
      expect(isPidAlive(handle.bridge.pid)).toBe(true);

      // Reaped shortly after the 1s grace expires
      await waitUntil(() => !isPidAlive(handle.bridge.pid), 4_000, 40);
      expect(isPidAlive(handle.bridge.pid)).toBe(false);
    } finally {
      if (prevReap === undefined) delete process.env.TAKO_SEAT_REAP_INTERVAL_MS;
      else process.env.TAKO_SEAT_REAP_INTERVAL_MS = prevReap;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevTakoHome === undefined) delete process.env.TAKO_HOME;
      else process.env.TAKO_HOME = prevTakoHome;
      await gw.close();
    }
  });

  test("runStartWithSharedBridge on win32 with TAKO_WINDOWS_HANDOFF_FILE writes handoff script, preserves daemon & settings, and supports /detach restore", async () => {
    const root = makeTempDir("tako-seat-win-runner-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    const handoffFile = join(root, "tako-handoff.ps1");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    // Seed a personal unified OAuth token so --restore-on-exit restores it on /detach
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-win", refresh_token: "1//personal-win", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "win@personal.example",
      unified: true,
    });
    writeFileSync(unifiedPath, personalToken, "utf8");

    const gw = await startMockSeatGateway();
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevTakoHome = process.env.TAKO_HOME;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.TAKO_HOME = join(root, "tako-home");

    try {
      const creds = makeCreds(homeDir, stateDir, gw.url);
      const flags = parseSeatArgs([
        "cli",
        "--restore-on-exit",
        "--bin",
        "C:\\Tools\\agy.exe",
        "--",
        "--model",
        "gemini-2.5-pro",
      ]);
      let handoffNotified = false;
      let settled = false;

      const exitCode = await runStartWithSharedBridge("cli", flags, creds, {
        interactiveLauncher: true,
        platform: "win32",
        isTty: true,
        env: {
          ...process.env,
          [WINDOWS_HANDOFF_ENV]: handoffFile,
          TAKO_WINDOWS_RELAUNCH_COMMAND: "C:\\Tako\\bin\\tako.cmd",
        },
        settleTerminal: async () => { settled = true; },
        onWindowsHandoffWritten: () => { handoffNotified = true; },
      });

      expect(exitCode).toBe(0);
      expect(settled).toBe(true);
      expect(handoffNotified).toBe(true);
      expect(existsSync(handoffFile)).toBe(true);

      const rawBytes = readFileSync(handoffFile);
      expect(Array.from(rawBytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const script = rawBytes.subarray(3).toString("utf8");

      const rec = readHomeSharedBridgeRecord(homeDir);
      expect(rec).not.toBeNull();
      cleanupPids.push(rec!.pid);
      expect(isPidAlive(rec!.pid)).toBe(true);

      expect(script).toContain(`$script:__takoSeatControlPort = ${rec!.control_port}`);
      expect(script).toContain(`$script:__takoSeatBridgeSecret = '${rec!.bridge_secret}'`);
      expect(script).toContain("$req.Proxy = $null");
      expect(script).toContain(`$env:HTTPS_PROXY = '${rec!.proxy_url}'`);
      expect(script).toContain("$env:TAKO_SEAT_ACTIVE = '1'");
      expect(script).toContain("$env:TAKO_AGY_SHIM_BYPASS = '1'");
      expect(script).toContain("Remove-Item -Path Env:TAKO_API_KEY -ErrorAction SilentlyContinue");
      expect(script).toContain("& 'C:\\Tools\\agy.exe' @argv");
      expect(script).toContain("Invoke-TakoSeatControl '/update-child'");
      expect(script).toContain("Invoke-TakoSeatControl '/detach'");
      expect(script).toContain("& 'C:\\Tako\\bin\\tako.cmd' @relaunchArgv");
      expect(script).not.toContain("$esc[3J");

      // Ephemeral settings file created for agy must still exist on disk until handoff.ps1 finishes
      const settingsMatch = script.match(/'--settings', '([^']+)'/);
      expect(settingsMatch?.[1]).toBeTruthy();
      const settingsPath = settingsMatch![1]!;
      cleanupFiles.push(settingsPath);
      expect(existsSync(settingsPath)).toBe(true);
      expect(script).toContain(`Remove-Item -LiteralPath '${settingsPath}' -Force`);

      // Simulate handoff.ps1 finally block calling /detach
      const sessionMatch = script.match(/"session_id":"([^"]+)"/);
      expect(sessionMatch?.[1]).toBeTruthy();
      const detachResp = await requestSharedBridgeControl<{ ok: boolean; shutting_down: boolean }>({
        port: rec!.control_port,
        secret: rec!.bridge_secret,
        method: "POST",
        path: "/detach",
        body: {
          session_id: sessionMatch![1]!,
          force_restore: false,
          force_release: false,
        },
      });
      expect(detachResp.status).toBe(200);
      expect(detachResp.data?.shutting_down).toBe(true);

      await waitUntil(() => !isPidAlive(rec!.pid), 4_000, 40);
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevTakoHome === undefined) delete process.env.TAKO_HOME;
      else process.env.TAKO_HOME = prevTakoHome;
      await gw.close();
    }
  });

  test("runStartWithSharedBridge on win32 without TAKO_WINDOWS_HANDOFF_FILE runs PowerShell fallback without swallowing SIGINT and cleans up", async () => {
    const root = makeTempDir("tako-seat-win-fallback-");
    const homeDir = join(root, "home");
    const stateDir = join(root, "state");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const gw = await startMockSeatGateway();
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevTakoHome = process.env.TAKO_HOME;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.TAKO_HOME = join(root, "tako-home");

    try {
      const creds = makeCreds(homeDir, stateDir, gw.url);
      const flags = parseSeatArgs(["cli", "--no-skip-permissions", "--bin", "C:\\Tools\\agy.exe"]);
      let capturedPath = "";
      let capturedScript = "";
      let sigintCountDuringRun = -1;
      let handoffNotified = false;
      let daemonPid = 0;

      const envWithoutHandoff = { ...process.env };
      delete envWithoutHandoff[WINDOWS_HANDOFF_ENV];

      const exitCode = await runStartWithSharedBridge("cli", flags, creds, {
        platform: "win32",
        isTty: true,
        env: envWithoutHandoff,
        settleTerminal: async () => {},
        onWindowsHandoffWritten: () => { handoffNotified = true; },
        runFallbackPowerShell: (handoffPath, childEnv) => {
          capturedPath = handoffPath;
          capturedScript = readFileSync(handoffPath).subarray(3).toString("utf8");
          sigintCountDuringRun = process.listeners("SIGINT").length;
          expect(childEnv.TAKO_SEAT_ACTIVE).toBe("1");
          expect(childEnv.TAKO_AGY_SHIM_BYPASS).toBe("1");
          daemonPid = readHomeSharedBridgeRecord(homeDir)?.pid ?? 0;
          return { exitCode: 0, signaled: false };
        },
      });

      expect(exitCode).toBe(0);
      expect(handoffNotified).toBe(false);
      expect(sigintCountDuringRun).toBe(0);
      expect(capturedScript).toContain("& 'C:\\Tools\\agy.exe' @argv");
      expect(capturedScript).not.toContain("__takoSeatBridgeSecret");
      expect(capturedScript).not.toContain("$env:");
      expect(capturedScript).not.toContain("$esc[3J");
      expect(existsSync(capturedPath)).toBe(false);
      expect(daemonPid).toBeGreaterThan(0);
      await waitUntil(() => !isPidAlive(daemonPid), 4_000, 40);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevTakoHome === undefined) delete process.env.TAKO_HOME;
      else process.env.TAKO_HOME = prevTakoHome;
      await gw.close();
    }
  });

  test("app.ts and ui/index.ts wire Windows wrapper repair and clean exit on seat handoff", () => {
    const repoRoot = join(import.meta.dir, "..");
    const uiIndexSrc = readFileSync(join(repoRoot, "src", "ui", "index.ts"), "utf8");
    const appSrc = readFileSync(join(repoRoot, "src", "app.ts"), "utf8");

    expect(uiIndexSrc).toContain("onWindowsHandoffWritten");
    expect(uiIndexSrc).toContain("if (seatHandoffWritten) process.exit(0);");
    expect(appSrc).toContain("if (subLower !== \"_bridge-daemon\" && subLower !== \"daemon\" && !seatArgs.includes(\"--json\"))");
    expect(appSrc).toContain("await repairWindowsWrapperIfStale();");
    expect(appSrc).toContain("if (seatHandoffWritten) process.exit(0);");
  });
});
