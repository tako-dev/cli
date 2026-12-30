import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  acquireSeatLock,
  buildSeatReceipt,
  canonicalizeSeatPath,
  inspectLocalSeatHealth,
  installAgySeatShim,
  PendingSeatReceiptError,
  readSeatReceipt,
  restorePersonalOrClearPlaceholder,
  seatReceiptPath,
  validateSessionContinuity,
  writePlaceholderTokens,
  writeSeatReceipt,
} from "../src/clients/agy-seat";
import { buildSeatMenuItems } from "../src/ui/ink/views/SeatMenuView";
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

describe("agy-seat cross-entry sharing & bare-tako self-heal UX", () => {
  test("CLI + agy shim + Taco Switch cross-TAKO_HOME handoff shares 1 bridge & restores personal backup losslessly", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("tako-seat-cross-entry-");
    const homeDir = join(root, "home");
    const cliTakoHome = join(root, "tako-cli-home");
    const switchTakoHome = join(root, "tako-switch-home");
    const ctrlDir = join(root, "ctrl");
    const binDir = join(root, "bin");
    mkdirSync(cliTakoHome, { recursive: true });
    mkdirSync(switchTakoHome, { recursive: true });
    mkdirSync(ctrlDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
    const personalUnified = JSON.stringify({
      token: { access_token: "ya29.real-shiroha", refresh_token: "1//real-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "shiroha@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, personalUnified, "utf8");
    writeFileSync(unifiedSessionPath, "real-session-bytes", "utf8");

    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: join(root, "old-dead-tako", "agy-seat"),
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.old-dead-lease",
        takoToken: "sk-old-dead-user",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-dead",
        leaseId: 999,
      }),
    );

    const gw = await startSimpleSeatGateway();
    const mockAgyTs = writeStayMockAgy(root);
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");

    const agyBin = join(binDir, "agy");
    const takoBin = join(binDir, "tako");
    writeFileSync(
      agyBin,
      `#!/bin/sh\nexec "${process.execPath}" "${mockAgyTs}" "${ctrlDir}" "shim-win" "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(agyBin, 0o755);
    writeFileSync(takoBin, `#!/bin/sh\nexec "${process.execPath}" "${entryPath}" "$@"\n`, { mode: 0o755 });
    chmodSync(takoBin, 0o755);
    expect(installAgySeatShim({ targetPath: agyBin, takoBin, platform: "darwin" }).ok).toBe(true);

    try {
      const cleanTestEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanTestEnv.TAKO_AGY_SHIM_BYPASS;
      delete cleanTestEnv.TAKO_AGY_SEAT_ACTIVE;
      delete cleanTestEnv.TAKO_SEAT_ACTIVE;
      delete cleanTestEnv.HTTPS_PROXY;
      delete cleanTestEnv.https_proxy;
      delete cleanTestEnv.HTTP_PROXY;
      delete cleanTestEnv.http_proxy;

      const shimProc = Bun.spawn([agyBin, "--conversation=conv-42", "--dangerously-skip-permissions"], {
        env: {
          ...cleanTestEnv,
          HOME: homeDir,
          USERPROFILE: homeDir,
          TAKO_HOME: cliTakoHome,
          TAKO_API_KEY: "sk-shiroha-main",
          TAKO_SEAT_GATEWAY_URL: gw.url,
          TAKO_DEV: "1",
          TAKO_NO_PAUSE_ON_ERROR: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      spawnedProcs.push(shimProc);

      const shimReady = await waitForFileJson<{ proxyUrl: string; args: string[] }>(
        join(ctrlDir, "shim-win.ready.json"),
      );
      expect(shimReady.proxyUrl).toContain("http://127.0.0.1:");
      expect(shimReady.args).toContain("--conversation=conv-42");
      expect(shimReady.args).toContain("--dangerously-skip-permissions");
      expect(gw.acquireCount).toBe(1);

      const switchProc = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgyTs, ctrlDir, "switch-win",
        ],
        {
          env: {
            ...process.env,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: switchTakoHome,
            TAKO_SEAT_API_KEY: "sk-shiroha-main",
            TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_DEV: "1",
            TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      spawnedProcs.push(switchProc);

      const switchReady = await waitForFileJson<{ proxyUrl: string }>(join(ctrlDir, "switch-win.ready.json"));
      expect(switchReady.proxyUrl).toBe(shimReady.proxyUrl);
      expect(gw.acquireCount).toBe(1);

      const swProc = Bun.spawn([process.execPath, entryPath, "agy", "seat", "switch", "pool-gamma", "--json"], {
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          TAKO_HOME: switchTakoHome,
          TAKO_SEAT_API_KEY: "sk-shiroha-main",
          TAKO_SEAT_GATEWAY_URL: gw.url,
          TAKO_DEV: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await swProc.exited).toBe(0);
      expect(JSON.parse(await new Response(swProc.stdout).text()).account_code).toBe("pool-gamma");

      writeFileSync(join(ctrlDir, "shim-win.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "switch-win.stop"), "1", "utf8");
      expect(await shimProc.exited).toBe(0);
      expect(await switchProc.exited).toBe(0);

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && readFileSync(unifiedPath, "utf8") !== personalUnified) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
      expect(readFileSync(unifiedSessionPath, "utf8")).toBe("real-session-bytes");

      const relProc = Bun.spawn([process.execPath, entryPath, "agy", "seat", "release", "--json"], {
        env: {
          ...cleanTestEnv,
          HOME: homeDir,
          USERPROFILE: homeDir,
          TAKO_HOME: switchTakoHome,
          TAKO_SEAT_API_KEY: "sk-shiroha-main",
          TAKO_SEAT_GATEWAY_URL: gw.url,
          TAKO_DEV: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await relProc.exited).toBe(0);
      expect(gw.releaseCount).toBe(1);
      expect(readSeatReceipt(homeDir)).toBeNull();

      rmSync(join(ctrlDir, "shim-win.ready.json"), { force: true });
      rmSync(join(ctrlDir, "shim-win.stop"), { force: true });
      const seqShim = Bun.spawn([agyBin, "--conversation=seq-2"], {
        env: {
          ...cleanTestEnv,
          HOME: homeDir,
          USERPROFILE: homeDir,
          TAKO_HOME: cliTakoHome,
          TAKO_API_KEY: "sk-shiroha-main",
          TAKO_SEAT_GATEWAY_URL: gw.url,
          TAKO_DEV: "1",
          TAKO_NO_PAUSE_ON_ERROR: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      spawnedProcs.push(seqShim);
      await waitForFileJson<{ proxyUrl: string }>(join(ctrlDir, "shim-win.ready.json"));
      writeFileSync(join(ctrlDir, "shim-win.stop"), "1", "utf8");
      expect(await seqShim.exited).toBe(0);
      await new Promise((r) => setTimeout(r, 250));
      expect(readFileSync(unifiedPath, "utf8")).not.toBe(personalUnified);
      expect(readSeatReceipt(homeDir)?.state_dir).toBe(canonicalizeSeatPath(join(cliTakoHome, "agy-seat"), homeDir));

      const seqSwitch = Bun.spawn(
        [
          process.execPath, entryPath, "agy", "seat", "start", "cli", "--restore-on-exit",
          "--bin", process.execPath, "--", mockAgyTs, ctrlDir, "seq-switch",
        ],
        {
          env: {
            ...cleanTestEnv,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: switchTakoHome,
            TAKO_SEAT_API_KEY: "sk-shiroha-main",
            TAKO_SEAT_GATEWAY_URL: gw.url,
            TAKO_DEV: "1",
            TAKO_NO_PAUSE_ON_ERROR: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      spawnedProcs.push(seqSwitch);
      const seqSwitchReady = await waitForFileJson<{ proxyUrl: string }>(join(ctrlDir, "seq-switch.ready.json"));
      expect(seqSwitchReady.proxyUrl).toContain("http://127.0.0.1:");
      writeFileSync(join(ctrlDir, "seq-switch.stop"), "1", "utf8");
      expect(await seqSwitch.exited).toBe(0);
      const deadline2 = Date.now() + 5_000;
      while (Date.now() < deadline2 && readFileSync(unifiedPath, "utf8") !== personalUnified) {
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
      expect(readFileSync(unifiedSessionPath, "utf8")).toBe("real-session-bytes");
    } finally {
      await gw.close();
    }
  }, 20_000);

  test("bare `tako` and SeatMenuView never crash on foreign or corrupt seat receipts and surface local self-heal menu", async () => {
    const root = makeTempDir("tako-seat-bare-tako-");
    const homeDir = join(root, "home");
    const takoHome = join(homeDir, ".tako");
    const stateDir = join(takoHome, "agy-seat");
    const foreignStateDir = join(root, "foreign-tako", "agy-seat");
    mkdirSync(takoHome, { recursive: true });
    writeFileSync(
      join(takoHome, "config.json"),
      JSON.stringify({ apiKey: "sk-my-user", agySeatMode: "cloud", installedClients: {} }),
      "utf8",
    );

    writePlaceholderTokens(homeDir, foreignStateDir, "ya29.tako-seat.foreign-tok", "other@tako.local");
    mkdirSync(dirname(seatReceiptPath(homeDir)), { recursive: true });
    writeFileSync(seatReceiptPath(homeDir), "{not-valid-json", "utf8");

    const corruptHealth = inspectLocalSeatHealth({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(corruptHealth.status).toBe("corrupt_receipt");
    expect(corruptHealth.recoveryCommand).toBe("tako agy seat restore-personal --forget-lease --claim-untraced");

    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const bareProc = Bun.spawn([process.execPath, entryPath], {
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        TAKO_HOME: takoHome,
        TAKO_DEV: "1",
        TAKO_SKIP_UPDATE: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const bareExit = await bareProc.exited;
    const bareStdout = await new Response(bareProc.stdout).text();
    const bareStderr = await new Response(bareProc.stderr).text();
    expect(bareExit).toBe(0);
    expect(bareStderr).not.toContain("当前登录文件属于本机另一坐席配置");
    expect(bareStdout).toContain("Tako CLI");

    const items = buildSeatMenuItems({ active: false }, null, "cloud", true, corruptHealth);
    expect(items.some((i) => i.id === "restore-local")).toBe(true);

    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: foreignStateDir,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.foreign-tok",
        takoToken: "sk-other-user",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-foreign",
      }),
    );
    const foreignHealth = inspectLocalSeatHealth({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(foreignHealth.status).toBe("foreign_conflict");
    expect(foreignHealth.message).toContain("restore-personal --forget-lease --claim-untraced");

    restorePersonalOrClearPlaceholder(homeDir, foreignStateDir);
    const staleHealth = inspectLocalSeatHealth({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(staleHealth.status).toBe("stale_cleanable");
    expect(staleHealth.message).toBeUndefined();

    const lock = acquireSeatLock(homeDir);
    try {
      writeSeatReceipt(
        homeDir,
        buildSeatReceipt({
          stateDir,
          homeDir,
          gatewayUrl: "https://seat.shiroha.tech",
          leaseToken: "ya29.tako-seat.mine",
          takoToken: "sk-user-1",
          clientKind: "agy-cli",
          deviceFingerprint: "fp-1",
        }),
      );
      expect(() =>
        validateSessionContinuity({
          homeDir,
          stateDir,
          gatewayUrl: "https://seat.shiroha.tech",
          takoToken: "sk-user-2",
        }),
      ).toThrow(PendingSeatReceiptError);
    } finally {
      lock.release();
    }
  }, 15_000);
});
