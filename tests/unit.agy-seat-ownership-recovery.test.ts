import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  acquireSeatLock,
  attachOrStartSharedBridge,
  buildSeatReceipt,
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  ForeignSeatOwnerError,
  homeSharedBridgeRecordPath,
  inspectLocalSeatHealth,
  inspectSharedBridge,
  isSameSeatOwner,
  PendingSeatReceiptError,
  readHomeSharedBridgeRecord,
  readSeatReceipt,
  readSeatReceiptState,
  readSharedBridgeRecord,
  resolveSeatStateDir,
  restorePersonalOrClearPlaceholder,
  seatReceiptPath,
  sha256Hex,
  stopIdleSharedBridgeOrDescribeActive,
  validateSessionContinuity,
  writePlaceholderTokens,
  writeSeatReceipt,
  writeSharedBridgeRecord,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat";
import { installAgySeatShim } from "../src/clients/agy-seat/shim";
import { assertSeatReleaseConfirmed, buildSeatMenuItems } from "../src/ui/ink/views/SeatMenuView";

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
  await new Promise((r) => setTimeout(r, 60));
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore cleanup race
    }
  }
});

async function startSimpleSeatGateway() {
  let acquireCount = 0;
  let releaseCount = 0;
  let switchCount = 0;
  let currentToken = "";
  let currentAccount = "pool-alpha";
  const acquireBodies: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const url = req.url || "";
      const raw = Buffer.concat(chunks).toString("utf8");
      if (url === "/api/v1/leases/acquire") {
        acquireCount++;
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        acquireBodies.push(parsed);
        if (currentToken) {
          const priorHash = sha256Hex(currentToken);
          const gotHash =
            typeof parsed.expected_token_hash === "string"
              ? parsed.expected_token_hash
              : typeof parsed.lease_token === "string"
                ? sha256Hex(parsed.lease_token)
                : "";
          if (gotHash !== priorHash) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "SEAT_IN_USE", error: "missing holder proof" }));
            return;
          }
        }
        currentToken = `ya29.tako-seat.own-${acquireCount}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            lease_id: 200 + acquireCount,
            provider: "gemini",
            lease_token: currentToken,
            account_code: currentAccount,
            account_email: "seat-own@tako.local",
            slot_no: 1,
            max_seats: 20,
            auto_switch: true,
            billing_covered: true,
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
        const parsed = raw ? (JSON.parse(raw) as { account_code?: string }) : {};
        const prev = currentAccount;
        currentAccount = parsed.account_code && parsed.account_code !== "auto" ? parsed.account_code : "pool-beta";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            switched: true,
            already_switched: false,
            account_code: currentAccount,
            lease: { id: 200 + acquireCount, provider: "gemini", account_code: currentAccount, slot_no: 2 },
            switch_event: {
              lease_id: 200 + acquireCount,
              from_account_code: prev,
              to_account_code: currentAccount,
              to_slot_no: 2,
            },
          }),
        );
        return;
      }
      if (url === "/api/v1/leases/release" || url === "/api/v1/leases/release-receipt") {
        releaseCount++;
        currentToken = "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, released: true }));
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
    get releaseCount() {
      return releaseCount;
    },
    get switchCount() {
      return switchCount;
    },
    acquireBodies,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function writeStayMockAgy(dir: string): string {
  const scriptPath = join(dir, "mock-agy-own.ts");
  writeFileSync(
    scriptPath,
    `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ctrlDir = process.argv[2]!;
const name = process.argv[3]!;
const extra = process.argv.slice(4);
writeFileSync(
  join(ctrlDir, name + ".ready.json"),
  JSON.stringify({
    name,
    pid: process.pid,
    proxyUrl: process.env.HTTPS_PROXY || "",
    args: extra,
  }),
  "utf8",
);
const stopFile = join(ctrlDir, name + ".stop");
while (!existsSync(stopFile)) {
  await new Promise((r) => setTimeout(r, 25));
}
process.exit(0);
`,
    "utf8",
  );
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

describe("agy-seat ownership canonicalization, cross-entry sharing & deadlock self-healing", () => {
  test("canonicalizes symlinks, trailing slashes, and ~ paths into one owner hash while matching legacy receipts", () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("tako-seat-canon-");
    const homeDir = join(root, "home");
    const realTako = join(homeDir, ".tako-real");
    const linkTako = join(homeDir, ".tako");
    mkdirSync(realTako, { recursive: true });
    symlinkSync(realTako, linkTako);

    const resolvedViaLink = resolveSeatStateDir({ HOME: homeDir, TAKO_HOME: `${linkTako}/` });
    const resolvedViaReal = resolveSeatStateDir({ HOME: homeDir, TAKO_HOME: realTako });
    const resolvedViaTilde = resolveSeatStateDir({ HOME: homeDir, TAKO_HOME: "~/.tako" });

    expect(resolvedViaLink.stateDir).toBe(resolvedViaReal.stateDir);
    expect(resolvedViaTilde.stateDir).toBe(resolvedViaReal.stateDir);
    expect(computeSeatOwnerHash(join(linkTako, "agy-seat"), homeDir)).toBe(
      computeSeatOwnerHash(join(realTako, "agy-seat"), homeDir),
    );

    // Legacy receipt hashed with uncanonicalized resolve(linkStateDir) still matches via isSameSeatOwner
    const legacyOwner = sha256Hex(resolve(join(linkTako, "agy-seat")));
    expect(isSameSeatOwner(legacyOwner, join(linkTako, "agy-seat"), homeDir)).toBe(true);
    expect(canonicalizeSeatPath("~/nested/agy-seat", homeDir)).toBe(
      join(canonicalizeSeatPath(homeDir), "nested", "agy-seat"),
    );
  });

  test("stale foreign or corrupt receipt with no active seat lock and zero live placeholders self-heals instead of deadlocking", () => {
    const homeDir = makeTempDir("tako-seat-stale-foreign-");
    const stateA = join(homeDir, "cfg-a", "agy-seat");
    const stateB = join(homeDir, "cfg-b", "agy-seat");

    // 1. Foreign user + foreign stateDir receipt, NO active lock, NO live placeholders -> self-heals!
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.stale-foreign-tok",
        takoToken: "sk-other-user",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 11,
      }),
    );

    const cont1 = validateSessionContinuity({
      homeDir,
      stateDir: stateB,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(cont1.receipt).toBeNull();
    expect(readSeatReceipt(homeDir)).toBeNull();

    // 2. Corrupt receipt JSON, NO active lock, NO live placeholders -> self-heals!
    mkdirSync(join(homeDir, ".gemini"), { recursive: true });
    writeFileSync(seatReceiptPath(homeDir), "{corrupted-json", "utf8");
    expect(readSeatReceiptState(homeDir).status).toBe("corrupt");

    const cont2 = validateSessionContinuity({
      homeDir,
      stateDir: stateB,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(cont2.receipt).toBeNull();
    expect(readSeatReceipt(homeDir)).toBeNull();

    // 3. Same Tako user + same gateway + different stateDir (CLI vs Taco Switch) reuses receipt continuity!
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.same-user-tok",
        takoToken: "sk-same-user",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 22,
      }),
    );
    const cont3 = validateSessionContinuity({
      homeDir,
      stateDir: stateB,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-same-user",
    });
    expect(cont3.receipt?.lease_id).toBe(22);
    expect(cont3.expectedTokenHash).toBe(sha256Hex("ya29.tako-seat.same-user-tok"));

    // 4. Foreign user + live foreign placeholder STILL blocks AND surfaces actionable stateDir + non-deadlocking command!
    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.live-foreign-tok", "other@tako.local");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.live-foreign-tok",
        takoToken: "sk-other-user",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 33,
      }),
    );
    let caught: Error | null = null;
    try {
      validateSessionContinuity({
        homeDir,
        stateDir: stateB,
        gatewayUrl: "https://seat.shiroha.tech",
        takoToken: "sk-my-user",
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeInstanceOf(ForeignSeatOwnerError);
    expect(caught!.message).toContain(canonicalizeSeatPath(stateA, homeDir));
    expect(caught!.message).toContain("tako agy seat restore-personal --forget-lease --claim-untraced");
  });

  test("same-user partial placeholder drift & crash-between-receipt-and-tokens self-heal without ForeignSeatOwnerError", () => {
    const homeDir = makeTempDir("tako-seat-drift-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    // Write valid placeholder tok1, then simulate stale legacy file containing tok0 while unified file has tok1
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.current-tok", "seat@tako.local");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.current-tok",
        takoToken: "sk-owner",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-1",
      }),
    );
    const legacyCliPath = join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    writeFileSync(
      legacyCliPath,
      JSON.stringify({ token: { access_token: "ya29.tako-seat.stale-old-tok", refresh_token: "tako-seat-placeholder-rt" } }),
      "utf8",
    );

    const contDrift = validateSessionContinuity({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-owner",
    });
    expect(contDrift.proofToken).toBe("ya29.tako-seat.current-tok");
    expect(contDrift.expectedTokenHash).toBe(sha256Hex("ya29.tako-seat.current-tok"));

    // Crash between writeSeatReceipt(tok2) and writePlaceholderTokens(tok2): live disk still has owned tok1
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.tok-before-crash", "seat@tako.local");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.tok-after-acquire",
        takoToken: "sk-owner",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-1",
      }),
    );
    const contCrash = validateSessionContinuity({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-owner",
    });
    expect(contCrash.expectedTokenHash).toBe(sha256Hex("ya29.tako-seat.tok-after-acquire"));
    expect(contCrash.proofToken).toBeUndefined();
  });

  test("restore-personal self-rescue breaks all foreign/legacy/corrupt receipt deadlocks cleanly", async () => {
    const root = makeTempDir("tako-seat-rescue-");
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

    // Case 1: Foreign receipt (different user, different TAKO_HOME) + NO live placeholders -> `--forget-lease` succeeds immediately!
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.orphaned-1",
        takoToken: "sk-user-a",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 501,
      }),
    );
    const r1 = await runCmd(["agy", "seat", "restore-personal", "--forget-lease", "--json"], {
      TAKO_HOME: takoHomeB,
      TAKO_API_KEY: "sk-user-b",
    });
    expect(r1.exitCode).toBe(0);
    expect(JSON.parse(r1.stdout).forgot_lease).toBe(true);
    expect(readSeatReceipt(homeDir)).toBeNull();

    // Case 2: Same user + legacy receipt (NO state_dir field!) + live placeholder -> `--forget-lease` succeeds cleanly!
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.legacy-same-user", "seat@tako.local");
    writeSeatReceipt(homeDir, {
      owner: sha256Hex("/nonexistent/legacy/tako-home/agy-seat"),
      gateway: sha256Hex("https://seat.shiroha.tech"),
      token_hash: sha256Hex("ya29.tako-seat.legacy-same-user"),
      identity: sha256Hex("sk-user-same"),
      client_kind: "agy-cli",
      device_fingerprint: "fp-legacy",
      lease_id: 502,
    });
    const r2 = await runCmd(["agy", "seat", "restore-personal", "--forget-lease", "--json"], {
      TAKO_HOME: takoHomeB,
      TAKO_API_KEY: "sk-user-same",
    });
    expect(r2.exitCode).toBe(0);
    const p2 = JSON.parse(r2.stdout);
    expect(p2.ok).toBe(true);
    expect(p2.forgot_lease).toBe(true);
    expect(p2.clearedPlaceholders).toBeGreaterThanOrEqual(3);
    expect(existsSync(unifiedPath)).toBe(false);
    expect(readSeatReceipt(homeDir)).toBeNull();

    // Case 3: Foreign user + live foreign placeholder -> `--forget-lease` prints exact command, then `--forget-lease --claim-untraced` succeeds!
    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.foreign-live", "other@tako.local");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        homeDir,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.foreign-live",
        takoToken: "sk-other-user",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 503,
      }),
    );
    const r3Denied = await runCmd(["agy", "seat", "restore-personal", "--forget-lease", "--json"], {
      TAKO_HOME: takoHomeB,
      TAKO_API_KEY: "sk-user-b",
    });
    expect(r3Denied.exitCode).toBe(1);
    const p3Denied = JSON.parse(r3Denied.stdout);
    expect(p3Denied.error).toContain("tako agy seat restore-personal --forget-lease --claim-untraced");

    const r3Rescued = await runCmd(
      ["agy", "seat", "restore-personal", "--forget-lease", "--claim-untraced", "--json"],
      { TAKO_HOME: takoHomeB, TAKO_API_KEY: "sk-user-b" },
    );
    expect(r3Rescued.exitCode).toBe(0);
    const p3Rescued = JSON.parse(r3Rescued.stdout);
    expect(p3Rescued.ok).toBe(true);
    expect(p3Rescued.forgot_lease).toBe(true);
    expect(p3Rescued.clearedPlaceholders).toBeGreaterThanOrEqual(3);
    expect(readSeatReceipt(homeDir)).toBeNull();

    // Case 4: Corrupt receipt + live placeholder -> `--forget-lease --claim-untraced` rescues cleanly!
    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.corrupt-live", "other@tako.local");
    writeFileSync(seatReceiptPath(homeDir), "not-json!!!", "utf8");
    const r4 = await runCmd(
      ["agy", "seat", "restore-personal", "--forget-lease", "--claim-untraced", "--json"],
      { TAKO_HOME: takoHomeB, TAKO_API_KEY: "sk-user-b" },
    );
    expect(r4.exitCode).toBe(0);
    expect(JSON.parse(r4.stdout).forgot_lease).toBe(true);
    expect(readSeatReceipt(homeDir)).toBeNull();
  });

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

    // Seed real personal Google login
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

    // Seed a stale foreign receipt (no active process, no placeholder) before launching!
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

    // Create real `agy` executable wrapper and `tako` executable wrapper, then install the agy shim!
    const agyBin = join(binDir, "agy");
    const takoBin = join(binDir, "tako");
    writeFileSync(
      agyBin,
      `#!/bin/sh\nexec "${process.execPath}" "${mockAgyTs}" "${ctrlDir}" "shim-win" "$@"\n`,
      { mode: 0o755 },
    );
    chmodSync(agyBin, 0o755);
    writeFileSync(
      takoBin,
      `#!/bin/sh\nexec "${process.execPath}" "${entryPath}" "$@"\n`,
      { mode: 0o755 },
    );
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

      // 1. Run `agy --conversation=conv-42 --dangerously-skip-permissions` through shim (no --restore-on-exit, cliTakoHome)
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

      // 2. Concurrently launch Taco Switch window from a DIFFERENT TAKO_HOME with TAKO_SEAT_API_KEY (same user + gateway!)
      const switchProc = Bun.spawn(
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
          mockAgyTs,
          ctrlDir,
          "switch-win",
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

      // 3. Hot-switch from Taco Switch's TAKO_HOME while shim window is open -> succeeds without ForeignSeatOwnerError!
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

      // 4. Close both windows -> personal Google login backed up under cliTakoHome is restored 100% losslessly!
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

      // 5. Release from Taco Switch's TAKO_HOME after windows exited succeeds via shared receipt!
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

      // 6. Sequential handoff: shim runs without --restore-on-exit and exits leaving placeholder + receipt,
      //    then Taco Switch (different TAKO_HOME, same user) starts with --restore-on-exit -> continues lease
      //    and restores personal login backed up in cliTakoHome losslessly on exit!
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
      // Wait briefly for daemon to exit (without restoring personal login since shim has no --restore-on-exit)
      await new Promise((r) => setTimeout(r, 250));
      expect(readFileSync(unifiedPath, "utf8")).not.toBe(personalUnified);
      expect(readSeatReceipt(homeDir)?.state_dir).toBe(canonicalizeSeatPath(join(cliTakoHome, "agy-seat"), homeDir));

      const seqSwitch = Bun.spawn(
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
          mockAgyTs,
          ctrlDir,
          "seq-switch",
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
  });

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

    // 1. Corrupt receipt + live foreign placeholder on disk
    writePlaceholderTokens(homeDir, foreignStateDir, "ya29.tako-seat.foreign-tok", "other@tako.local");
    writeFileSync(seatReceiptPath(homeDir), "{not-valid-json", "utf8");

    const corruptHealth = inspectLocalSeatHealth({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(corruptHealth.status).toBe("corrupt_receipt");
    expect(corruptHealth.recoveryCommand).toBe("tako agy seat restore-personal --forget-lease --claim-untraced");

    // Bare `tako` (no args) MUST NOT crash with ForeignSeatOwnerError!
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

    // SeatMenuView includes `restore-local` self-heal action even when remote status has no active lease
    const items = buildSeatMenuItems({ active: false }, null, "cloud", true, corruptHealth);
    expect(items.some((i) => i.id === "restore-local")).toBe(true);

    // 2. Foreign receipt with live foreign placeholder -> inspectLocalSeatHealth reports foreign_conflict cleanly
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

    // 3. Stale foreign receipt with NO placeholders -> stale_cleanable (auto-heals, no alarm!)
    restorePersonalOrClearPlaceholder(homeDir, foreignStateDir);
    const staleHealth = inspectLocalSeatHealth({
      homeDir,
      stateDir,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-my-user",
    });
    expect(staleHealth.status).toBe("stale_cleanable");
    expect(staleHealth.message).toBeUndefined();

    // 4. Same user + same gateway + active lock -> PendingSeatReceiptError still enforced for different user on same stateDir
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
  });

  test("stale local/home shared-bridge record with live reused PID never shadows healthy bridge or active count", async () => {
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
    // Dummy non-bridge HTTP server simulating an unrelated process listening on a stale bridge's old port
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

      // 1. Start healthy shared bridge from takoHomeA
      const winA = Bun.spawn(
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
          mockAgyTs,
          ctrlDir,
          "win-a",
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

      const makePoisonedRec = (instanceId: string, stateDir: string): SharedBridgeRecord => ({
        ...liveHomeRec!,
        instance_id: instanceId,
        pid: process.pid, // live unrelated PID (simulates OS PID reuse)
        state_dir: stateDir,
        owner: computeSeatOwnerHash(stateDir, homeDir),
        control_port: dummyPort,
        bridge_secret: "stale-secret",
      });

      // 2. Poison stateB/shared-bridge.json -> inspectSharedBridge(stateB) MUST probe homeRec, return healthy, & clean stale localRec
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

      // 3. Re-poison stateB/shared-bridge.json -> stopIdleSharedBridgeOrDescribeActive MUST report activeSessions=1 (not 0!)
      writeSharedBridgeRecord(stateB, makePoisonedRec("stale-local-2", stateB));
      const stopCheck = await stopIdleSharedBridgeOrDescribeActive(stateB, homeDir);
      expect(stopCheck.activeSessions).toBe(1);
      expect(readSharedBridgeRecord(stateB)).toBeNull();

      // 4. Re-poison stateB/shared-bridge.json -> starting second window from takoHomeB MUST reuse stateA bridge (no ForeignSeatOwnerError)
      writeSharedBridgeRecord(stateB, makePoisonedRec("stale-local-3", stateB));
      const winB = Bun.spawn(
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
          mockAgyTs,
          ctrlDir,
          "win-b",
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

      // 5. Reverse direction: poison ~/.gemini/.tako-seat-gemini-bridge.json while stateA/shared-bridge.json is healthy -> falls back to localRec & cleans stale homeRec
      writeFileSync(
        homeSharedBridgeRecordPath(homeDir),
        JSON.stringify(makePoisonedRec("stale-home-1", stateB), null, 2) + "\n",
        "utf8",
      );
      const inspRev = await inspectSharedBridge(homeDir, {
        stateDir: stateA,
        gatewayUrl: gw.url,
        token: "sk-dual-user",
      });
      expect(inspRev.status).toBe("healthy");
      expect(inspRev.record?.instance_id).toBe(liveHomeRec!.instance_id);
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(readSharedBridgeRecord(stateA)?.instance_id).toBe(liveHomeRec!.instance_id);

      // Clean shutdown both windows
      writeFileSync(join(ctrlDir, "win-a.stop"), "1", "utf8");
      writeFileSync(join(ctrlDir, "win-b.stop"), "1", "utf8");
      expect(await winA.exited).toBe(0);
      expect(await winB.exited).toBe(0);
      await new Promise((r) => setTimeout(r, 150));

      // 6. Both homeRec and localRec stale (distinct instance_ids) -> inspectSharedBridge returns both in staleRecords
      writeFileSync(
        homeSharedBridgeRecordPath(homeDir),
        JSON.stringify(makePoisonedRec("stale-both-home", stateA), null, 2) + "\n",
        "utf8",
      );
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
      json: false,
      noAutoSwitch: false,
      restoreOnExit: false,
      releaseOnExit: false,
      forgetLease: false,
      claimUntraced: false,
      dryRun: false,
      keepPersonal: false,
      extraArgs: [],
    };
    const gwA = "https://seat-a.shiroha.tech";
    const gwB = "https://seat-b.shiroha.tech";

    // 1. Same user + same gateway holding foreground bridge lock from stateA -> stateB gets plain foreground lock Error (NOT ForeignSeatOwnerError!)
    const lock1 = acquireSeatLock(homeDir, {
      mode: "bridge",
      owner: computeSeatOwnerHash(stateA, homeDir),
      state_dir: canonicalizeSeatPath(stateA, homeDir),
      gateway: sha256Hex(gwA),
      identity: sha256Hex("sk-user-a"),
    });
    try {
      let errSame: Error | null = null;
      try {
        await attachOrStartSharedBridge(
          { homeDir, stateDir: stateB, gatewayUrl: gwA, token: "sk-user-a" },
          baseFlags,
          "agy-cli",
        );
      } catch (e) {
        errSame = e as Error;
      }
      expect(errSame).not.toBeNull();
      expect(errSame).not.toBeInstanceOf(ForeignSeatOwnerError);
      expect(errSame!.message).toContain("前台坐席进程占用");

      // 2. Different gateway -> gateway mismatch Error (NOT ForeignSeatOwnerError!)
      let errGw: Error | null = null;
      try {
        await attachOrStartSharedBridge(
          { homeDir, stateDir: stateB, gatewayUrl: gwB, token: "sk-user-a" },
          baseFlags,
          "agy-cli",
        );
      } catch (e) {
        errGw = e as Error;
      }
      expect(errGw).not.toBeNull();
      expect(errGw).not.toBeInstanceOf(ForeignSeatOwnerError);
      expect(errGw!.message).toContain("另一坐席网关地址");

      // 3. Different user + same gateway -> PendingSeatReceiptError
      let errAcct: Error | null = null;
      try {
        await attachOrStartSharedBridge(
          { homeDir, stateDir: stateB, gatewayUrl: gwA, token: "sk-user-b" },
          baseFlags,
          "agy-cli",
        );
      } catch (e) {
        errAcct = e as Error;
      }
      expect(errAcct).toBeInstanceOf(PendingSeatReceiptError);
    } finally {
      lock1.release();
    }

    // 4. Legacy foreign lock (owner only, no identity/gateway) -> ForeignSeatOwnerError with stateA + active PID
    const lockLegacy = acquireSeatLock(homeDir, {
      mode: "bridge",
      owner: computeSeatOwnerHash(stateA, homeDir),
      state_dir: canonicalizeSeatPath(stateA, homeDir),
    });
    try {
      let errForeign: Error | null = null;
      try {
        await attachOrStartSharedBridge(
          { homeDir, stateDir: stateB, gatewayUrl: gwA, token: "sk-user-a" },
          baseFlags,
          "agy-cli",
        );
      } catch (e) {
        errForeign = e as Error;
      }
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

    // 3a. Corrupt receipt + live foreign placeholder + `--forget-lease` (WITHOUT `--claim-untraced`)
    //     MUST emit corrupt-receipt ForeignSeatOwnerError with exact rescue command (NOT generic UntracedSeatPlaceholderError)
    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.corrupt-3a", "other@tako.local");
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

    // 3b. Real personal Google login backed up under stateA (with old API key);
    //     user rotates API key & invokes `--forget-lease --claim-untraced` from takoHomeB (!canManageReceipt)
    //     -> MUST losslessly restore original personal Google login & unified session from stateA/backup!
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

    // P2: assertSeatReleaseConfirmed rejects unconfirmed gateway responses before clearing local receipt
    expect(() => assertSeatReleaseConfirmed({ ok: true, released: true }, true)).not.toThrow();
    expect(() => assertSeatReleaseConfirmed(null, true)).not.toThrow();
    expect(() => assertSeatReleaseConfirmed({ ok: true, released: false }, true)).toThrow("网关未确认归还原租约");
    expect(() => assertSeatReleaseConfirmed({ ok: false, released: false }, false)).toThrow("did not confirm");
  });
});
