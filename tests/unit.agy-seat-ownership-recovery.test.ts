import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildSeatReceipt,
  canonicalizeSeatPath,
  computeSeatOwnerHash,
  ForeignSeatOwnerError,
  isSameSeatOwner,
  readSeatReceipt,
  readSeatReceiptState,
  resolveSeatStateDir,
  seatReceiptPath,
  sha256Hex,
  validateSessionContinuity,
  writePlaceholderTokens,
  writeSeatReceipt,
} from "../src/clients/agy-seat";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("agy-seat ownership canonicalization, drift & self-rescue", () => {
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

    mkdirSync(dirname(seatReceiptPath(homeDir)), { recursive: true });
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
    expect(JSON.parse(r3Denied.stdout).error).toContain("tako agy seat restore-personal --forget-lease --claim-untraced");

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

    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.corrupt-live", "other@tako.local");
    mkdirSync(dirname(seatReceiptPath(homeDir)), { recursive: true });
    writeFileSync(seatReceiptPath(homeDir), "not-json!!!", "utf8");
    const r4 = await runCmd(
      ["agy", "seat", "restore-personal", "--forget-lease", "--claim-untraced", "--json"],
      { TAKO_HOME: takoHomeB, TAKO_API_KEY: "sk-user-b" },
    );
    expect(r4.exitCode).toBe(0);
    expect(JSON.parse(r4.stdout).forgot_lease).toBe(true);
    expect(readSeatReceipt(homeDir)).toBeNull();
  });
});
