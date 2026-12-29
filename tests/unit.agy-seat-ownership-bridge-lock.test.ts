import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  acquireSeatLock,
  attachOrStartSharedBridge,
  buildSeatReceipt,
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  ForeignSeatOwnerError,
  inspectSharedBridge,
  PendingSeatReceiptError,
  persistSharedBridgeRecord,
  readHomeSharedBridgeRecord,
  readSeatReceipt,
  readSeatReceiptState,
  readSharedBridgeRecord,
  seatReceiptPath,
  sha256Hex,
  stopIdleSharedBridgeOrDescribeActive,
  writePlaceholderTokens,
  writeSeatReceipt,
  writeSharedBridgeRecord,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat";
import { assertSeatReleaseConfirmed } from "../src/ui/ink/views/SeatMenuView";
import { startSimpleSeatGateway, waitForFileJson, writeStayMockAgy } from "./helpers/agy-seat-ownership-helper";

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
  await new Promise((r) => setTimeout(r, 60));
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("agy-seat single-state bridge resilience, foreground locks & restore-personal edge cases", () => {
  test("stale legacy shared-bridge records with live reused PID never shadow healthy state.json bridge or active count", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("tako-seat-dual-bridge-");
    const homeDir = join(root, "home");
    const takoHomeA = join(root, "tako-a");
    const takoHomeB = join(root, "tako-b");
    const stateA = join(takoHomeA, "agy-seat");
    const stateB = join(takoHomeB, "agy-seat");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(takoHomeA, { recursive: true });
    mkdirSync(takoHomeB, { recursive: true });
    mkdirSync(ctrlDir, { recursive: true });

    const gw = await startSimpleSeatGateway();
    const dummySrv = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end("not a bridge");
    });
    await new Promise<void>((r) => dummySrv.listen(0, "127.0.0.1", r));
    const dummyPort = (dummySrv.address() as AddressInfo).port;

    const mockAgyTs = writeStayMockAgy(root);
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");

    try {
      const cleanEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanEnv.TAKO_AGY_SHIM_BYPASS;
      delete cleanEnv.TAKO_AGY_SEAT_ACTIVE;
      delete cleanEnv.TAKO_SEAT_ACTIVE;
      delete cleanEnv.HTTPS_PROXY;
      delete cleanEnv.https_proxy;
      delete cleanEnv.HTTP_PROXY;
      delete cleanEnv.http_proxy;

      const winA = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli",
          "--bin", process.execPath, "--", mockAgyTs, ctrlDir, "win-a",
        ],
        {
          env: {
            ...cleanEnv,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: takoHomeA,
            TAKO_API_KEY: "sk-dual-user",
            TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_DEV: "1",
            TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      spawnedProcs.push(winA);
      const readyA = await waitForFileJson<{ proxyUrl: string }>(join(ctrlDir, "win-a.ready.json"));
      const liveHomeRec = readHomeSharedBridgeRecord(homeDir);
      expect(liveHomeRec).not.toBeNull();
      // Single-directory convergence: no dual-write file in stateA/shared-bridge.json
      expect(existsSync(join(stateA, "shared-bridge.json"))).toBe(false);

      const makePoisonedRec = (instanceId: string, stateDir: string): SharedBridgeRecord => ({
        ...liveHomeRec!,
        instance_id: instanceId,
        pid: process.pid,
        state_dir: stateDir,
        owner: computeSeatOwnerHash(stateDir, homeDir),
        control_port: dummyPort,
        bridge_secret: "stale-secret",
      });

      // Poison legacy stateB/shared-bridge.json -> inspectSharedBridge(stateB) probes state.json, returns healthy, & cleans stale legacy file
      writeSharedBridgeRecord(stateB, makePoisonedRec("stale-local-1", stateB));
      const insp1 = await inspectSharedBridge(homeDir, {
        stateDir: stateB,
        gatewayUrl: gw.url,
        token: "sk-dual-user",
      });
      expect(insp1.status).toBe("healthy");
      expect(insp1.record?.instance_id).toBe(liveHomeRec!.instance_id);
      expect(readSharedBridgeRecord(stateB)).toBeNull();
      expect(readHomeSharedBridgeRecord(homeDir)?.instance_id).toBe(liveHomeRec!.instance_id);

      // Re-poison stateB/shared-bridge.json -> stopIdleSharedBridgeOrDescribeActive reports activeSessions=1
      writeSharedBridgeRecord(stateB, makePoisonedRec("stale-local-2", stateB));
      const stopCheck = await stopIdleSharedBridgeOrDescribeActive(stateB, homeDir);
      expect(stopCheck.activeSessions).toBe(1);
      expect(readSharedBridgeRecord(stateB)).toBeNull();

      // Re-poison stateB/shared-bridge.json -> starting second window from takoHomeB reuses stateA bridge
      writeSharedBridgeRecord(stateB, makePoisonedRec("stale-local-3", stateB));
      const winB = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli",
          "--bin", process.execPath, "--", mockAgyTs, ctrlDir, "win-b",
        ],
        {
          env: {
            ...cleanEnv,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: takoHomeB,
            TAKO_API_KEY: "sk-dual-user",
            TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_DEV: "1",
            TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      spawnedProcs.push(winB);
      const readyB = await waitForFileJson<{ proxyUrl: string }>(join(ctrlDir, "win-b.ready.json"));
      expect(readyB.proxyUrl).toBe(readyA.proxyUrl);
      expect(gw.acquireCount).toBe(1);

      // Stale legacy ~/.gemini/.tako-seat-gemini-bridge.json never shadows healthy ~/.tako/agy-seat/state.json and is cleaned up
      const legacyGeminiBridge = join(homeDir, ".gemini", ".tako-seat-gemini-bridge.json");
      mkdirSync(dirname(legacyGeminiBridge), { recursive: true });
      writeFileSync(legacyGeminiBridge, JSON.stringify(makePoisonedRec("stale-gemini-1", stateB), null, 2) + "\n", "utf8");
      const inspLegacy = await inspectSharedBridge(homeDir, {
        stateDir: stateA,
        gatewayUrl: gw.url,
        token: "sk-dual-user",
      });
      expect(inspLegacy.status).toBe("healthy");
      expect(inspLegacy.record?.instance_id).toBe(liveHomeRec!.instance_id);
      expect(existsSync(legacyGeminiBridge)).toBe(false);

      writeFileSync(join(ctrlDir, "win-a.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "win-b.stop"), "1", "utf8");
      expect(await winA.exited).toBe(0);
      expect(await winB.exited).toBe(0);
      await new Promise((r) => setTimeout(r, 150));

      // Both state.json and legacy stateB/shared-bridge.json stale -> inspectSharedBridge reports both in staleRecords
      persistSharedBridgeRecord(homeDir, stateA, makePoisonedRec("stale-both-home", stateA));
      writeSharedBridgeRecord(stateB, makePoisonedRec("stale-both-local", stateB));
      const inspBothStale = await inspectSharedBridge(homeDir, {
        stateDir: stateB,
        gatewayUrl: gw.url,
        token: "sk-dual-user",
      });
      expect(inspBothStale.status).toBe("stale");
      expect(inspBothStale.staleRecords?.map((r) => r.instance_id)).toEqual([
        "stale-both-home",
        "stale-both-local",
      ]);
    } finally {
      await new Promise<void>((r) => dummySrv.close(() => r()));
      await gw.close();
    }
  });

  test("active foreground seat lock distinguishes same-account cross-stateDir, gateway conflict, account conflict, and legacy foreign lock", async () => {
    const root = makeTempDir("tako-seat-lock-fallback-");
    const homeDir = join(root, "home");
    const stateA = join(root, "tako-a", "agy-seat");
    const stateB = join(root, "tako-b", "agy-seat");
    mkdirSync(homeDir, { recursive: true });

    const baseFlags = {
      json: false, noAutoSwitch: false, restoreOnExit: false, releaseOnExit: false,
      forgetLease: false, claimUntraced: false, dryRun: false, keepPersonal: false, extraArgs: [],
    };
    const gwA = "https://seat-a.shiroha.tech";
    const gwB = "https://seat-b.shiroha.tech";

    const lock1 = acquireSeatLock(homeDir, {
      mode: "bridge",
      owner: computeSeatOwnerHash(stateA, homeDir),
      state_dir: canonicalizeSeatPath(stateA, homeDir),
      gateway: sha256Hex(gwA),
      identity: sha256Hex("sk-user-a"),
    });
    try {
      let errSame: Error | null = null;
      try { await attachOrStartSharedBridge({ homeDir, stateDir: stateB, gatewayUrl: gwA, token: "sk-user-a" }, baseFlags, "agy-cli"); }
      catch (e) { errSame = e as Error; }
      expect(errSame).not.toBeNull();
      expect(errSame).not.toBeInstanceOf(ForeignSeatOwnerError);
      expect(errSame!.message).toContain("前台坐席进程占用");

      let errGw: Error | null = null;
      try { await attachOrStartSharedBridge({ homeDir, stateDir: stateB, gatewayUrl: gwB, token: "sk-user-a" }, baseFlags, "agy-cli"); }
      catch (e) { errGw = e as Error; }
      expect(errGw).not.toBeNull();
      expect(errGw).not.toBeInstanceOf(ForeignSeatOwnerError);
      expect(errGw!.message).toContain("另一坐席网关地址");

      let errAcct: Error | null = null;
      try { await attachOrStartSharedBridge({ homeDir, stateDir: stateB, gatewayUrl: gwA, token: "sk-user-b" }, baseFlags, "agy-cli"); }
      catch (e) { errAcct = e as Error; }
      expect(errAcct).toBeInstanceOf(PendingSeatReceiptError);
    } finally {
      lock1.release();
    }

    const lockLegacy = acquireSeatLock(homeDir, {
      mode: "bridge",
      owner: computeSeatOwnerHash(stateA, homeDir),
      state_dir: canonicalizeSeatPath(stateA, homeDir),
    });
    try {
      let errForeign: Error | null = null;
      try { await attachOrStartSharedBridge({ homeDir, stateDir: stateB, gatewayUrl: gwA, token: "sk-user-a" }, baseFlags, "agy-cli"); }
      catch (e) { errForeign = e as Error; }
      expect(errForeign).toBeInstanceOf(ForeignSeatOwnerError);
      expect(errForeign!.message).toContain(String(process.pid));
      expect(errForeign!.message).toContain(canonicalizeSeatPath(stateA, homeDir));
    } finally {
      lockLegacy.release();
    }
  });

  test("restore-personal preserves corrupt-receipt diagnostic on --forget-lease and losslessly restores foreign backup on --claim-untraced", async () => {
    const root = makeTempDir("tako-seat-restore-edge-");
    const homeDir = join(root, "home");
    const takoHomeA = join(root, "tako-a");
    const takoHomeB = join(root, "tako-b");
    const stateA = join(takoHomeA, "agy-seat");
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(takoHomeA, { recursive: true });
    mkdirSync(takoHomeB, { recursive: true });
    mkdirSync(cliDir, { recursive: true });

    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const runCmd = async (args: string[], extraEnv: Record<string, string>) => {
      const proc = Bun.spawn([process.execPath, entryPath, ...args], {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_DEV: "1", ...extraEnv },
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      return {
        exitCode,
        stdout: await new Response(proc.stdout).text(),
        stderr: await new Response(proc.stderr).text(),
      };
    };

    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.corrupt-3a", "other@tako.local");
    mkdirSync(dirname(seatReceiptPath(homeDir)), { recursive: true });
    writeFileSync(seatReceiptPath(homeDir), "{corrupted!!!", "utf8");

    const r3aDenied = await runCmd(["agy", "seat", "restore-personal", "--forget-lease", "--json"], {
      TAKO_HOME: takoHomeB,
      TAKO_API_KEY: "sk-user-b",
    });
    expect(r3aDenied.exitCode).toBe(1);
    const p3aDenied = JSON.parse(r3aDenied.stdout) as { ok: boolean; error: string };
    expect(p3aDenied.ok).toBe(false);
    expect(p3aDenied.error).toContain("已损坏");
    expect(p3aDenied.error).toContain("tako agy seat restore-personal --forget-lease --claim-untraced");
    expect(readSeatReceiptState(homeDir).status).toBe("corrupt");

    const r3aRescued = await runCmd(
      ["agy", "seat", "restore-personal", "--forget-lease", "--claim-untraced", "--json"],
      { TAKO_HOME: takoHomeB, TAKO_API_KEY: "sk-user-b" },
    );
    expect(r3aRescued.exitCode).toBe(0);
    expect(readSeatReceipt(homeDir)).toBeNull();

    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
    const personalUnified = JSON.stringify({
      token: { access_token: "ya29.real-shiroha-3b", refresh_token: "1//real-rt-3b", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "shiroha@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, personalUnified, "utf8");
    writeFileSync(unifiedSessionPath, "real-session-bytes-3b", "utf8");

    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.rotated-key-3b", "seat@tako.local");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.rotated-key-3b",
        takoToken: "sk-old-rotated-key",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 777,
      }),
    );
    expect(readFileSync(unifiedPath, "utf8")).not.toBe(personalUnified);

    const r3b = await runCmd(
      ["agy", "seat", "restore-personal", "--forget-lease", "--claim-untraced", "--json"],
      { TAKO_HOME: takoHomeB, TAKO_API_KEY: "sk-brand-new-key" },
    );
    expect(r3b.exitCode).toBe(0);
    const p3b = JSON.parse(r3b.stdout) as {
      ok: boolean;
      forgot_lease: boolean;
      restoredCli: boolean;
      unifiedSessionRestored: boolean;
    };
    expect(p3b.ok).toBe(true);
    expect(p3b.forgot_lease).toBe(true);
    expect(p3b.restoredCli).toBe(true);
    expect(p3b.unifiedSessionRestored).toBe(true);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("real-session-bytes-3b");
    expect(readSeatReceipt(homeDir)).toBeNull();

    expect(() => assertSeatReleaseConfirmed({ ok: true, released: true }, true)).not.toThrow();
    expect(() => assertSeatReleaseConfirmed(null, true)).not.toThrow();
    expect(() => assertSeatReleaseConfirmed({ ok: true, released: false }, true)).toThrow("网关未确认归还原租约");
    expect(() => assertSeatReleaseConfirmed({ ok: false, released: false }, false)).toThrow("did not confirm");
  });
});
