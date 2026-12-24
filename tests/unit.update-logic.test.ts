import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTakoDir, getTakoCliDir, getBunBin, isWindows } from "./_helpers/paths";
import { expectInTakoDir } from "./_helpers/assertions";
import {
  extractNoUpdateFlag,
  isOfficialCliEntry,
  resolveQuickLaunchClient,
  shouldRunStartupUpdate,
} from "../src/app";
import {
  _setUpdateCachePathForTest,
  buildCliUpdateCommand,
  checkAndUpdate,
  compareVersions,
  isEntryInsideCliDir,
  isRepeatedSameVersionUpdate,
  parseCliVersionOutput,
  performUpdate,
  readInstalledCliVersion,
  readUpdateCheckCache,
  refreshUpdateCheckInBackground,
  runUpdateCommand,
  UPDATE_CHECK_TTL_MS,
  verifyInstalledCliVersion,
  writeUpdateCheckCache,
} from "../src/updater";

describe("Update Logic - path configuration", () => {
  const takoDir = getTakoDir();
  const cliDir = getTakoCliDir();

  it("Tako CLI directory should be under Tako directory", () => {
    expectInTakoDir(cliDir, takoDir);
  });

  it("update command should not contain -g flag", () => {
    const command = buildCliUpdateCommand();
    expect(command).not.toContain("-g");
  });

  it("working directory should be set to Tako CLI directory", () => {
    const cwd = cliDir;
    expectInTakoDir(cwd, takoDir);
  });

  it("Bun executable path should be correct for platform", () => {
    const bunBin = getBunBin();

    if (isWindows()) {
      expect(bunBin).toEndWith(".exe");
    } else {
      expect(bunBin).not.toEndWith(".exe");
    }
  });

  it("update command should pin exact target version with --no-cache and optional flags", () => {
    const defaultCmd = buildCliUpdateCommand();
    expect(defaultCmd).toContain("add");
    expect(defaultCmd).toContain("tako-cli@latest");
    expect(defaultCmd).toContain("--exact");
    expect(defaultCmd).toContain("--no-cache");

    const pinnedCmd = buildCliUpdateCommand("0.3.83", {
      registry: "https://registry.npmjs.org",
      configPath: "/tmp/bunfig.toml",
      cacheDir: "/tmp/cache",
    });
    expect(pinnedCmd).toContain("add");
    expect(pinnedCmd).toContain("tako-cli@0.3.83");
    expect(pinnedCmd).toContain("--exact");
    expect(pinnedCmd).toContain("--no-cache");
    expect(pinnedCmd).toContain("--registry=https://registry.npmjs.org");
    expect(pinnedCmd).toContain("--config=/tmp/bunfig.toml");
    expect(pinnedCmd).toContain("--cache-dir=/tmp/cache");
  });

  it("update command should not omit dependencies", () => {
    expect(buildCliUpdateCommand("0.3.83")).not.toContain("--omit");
    expect(buildCliUpdateCommand("0.3.83")).not.toContain("optional");
  });

  it("startup auto update runs in production mode and respects opt-out env vars", () => {
    expect(shouldRunStartupUpdate(false, {})).toBe(true);
    expect(shouldRunStartupUpdate(true, {})).toBe(false);
    expect(shouldRunStartupUpdate(false, { TAKO_NO_UPDATE: "1" })).toBe(false);
    expect(shouldRunStartupUpdate(false, { TAKO_NO_UPDATE: "true" })).toBe(false);
    expect(shouldRunStartupUpdate(false, { TAKO_SKIP_UPDATE: "1" })).toBe(false);
    expect(shouldRunStartupUpdate(false, { TAKO_SKIP_UPDATE: "true" })).toBe(false);
  });

  it("treats the local ~/.tako/cli install as official", () => {
    expect(isOfficialCliEntry("/home/u/.tako/cli/node_modules/tako-cli/dist/index.js")).toBe(true);
    expect(isOfficialCliEntry("C:\\Users\\u\\.tako\\cli\\node_modules\\tako-cli\\dist\\index.js")).toBe(true);
  });

  it("does not treat sidecar tako2 or source trees as official", () => {
    expect(isOfficialCliEntry("/home/u/.tako/tako2/dist/index.js")).toBe(false);
    expect(isOfficialCliEntry("/home/u/develop/tako-cli/dist/index.js")).toBe(false);
  });

  it("extractNoUpdateFlag honors and strips --no-update across bare and quick-launch invocations", () => {
    expect(extractNoUpdateFlag(["--no-update"])).toEqual({ skipUpdate: true, args: [] });

    const beforeSubcmd = extractNoUpdateFlag(["--no-update", "claude", "--model", "opus"]);
    expect(beforeSubcmd).toEqual({ skipUpdate: true, args: ["claude", "--model", "opus"] });
    expect(resolveQuickLaunchClient(beforeSubcmd.args)?.clientId).toBe("claude-code");

    const afterSubcmd = extractNoUpdateFlag(["claude", "--no-update", "--model", "opus"]);
    expect(afterSubcmd).toEqual({ skipUpdate: true, args: ["claude", "--model", "opus"] });
    expect(resolveQuickLaunchClient(afterSubcmd.args)?.clientId).toBe("claude-code");

    const withFlagClient = extractNoUpdateFlag(["--claude", "--no-update"]);
    expect(withFlagClient).toEqual({ skipUpdate: true, args: ["--claude"] });
    expect(resolveQuickLaunchClient(withFlagClient.args)?.clientId).toBe("claude-code");

    const afterSeparator = extractNoUpdateFlag(["claude", "--", "--no-update"]);
    expect(afterSeparator).toEqual({ skipUpdate: false, args: ["claude", "--", "--no-update"] });
  });

  it("compareVersions and parseCliVersionOutput handle standard and noisy outputs", () => {
    expect(compareVersions("0.3.82", "0.3.81")).toBe(1);
    expect(compareVersions("v0.3.82", "0.3.82")).toBe(0);
    expect(compareVersions("0.3.81", "0.3.82")).toBe(-1);

    expect(parseCliVersionOutput("Tako CLI v0.3.82\n")).toBe("0.3.82");
    expect(parseCliVersionOutput("bun v1.3.14 notice\nTako CLI v0.3.83\n")).toBe("0.3.83");
    expect(parseCliVersionOutput("v0.3.83\n")).toBe("0.3.83");
    expect(parseCliVersionOutput("Tako CLI vdev\n")).toBeNull();
    expect(parseCliVersionOutput("bun v1.3.14 warning only\n")).toBeNull();
  });
});

describe("Update Logic - local TTL cache and 0ms startup check", () => {
  const tempDirs: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalRegion = process.env.TAKO_REGION;

  afterEach(() => {
    _setUpdateCachePathForTest(null);
    globalThis.fetch = originalFetch;
    if (originalRegion === undefined) delete process.env.TAKO_REGION;
    else process.env.TAKO_REGION = originalRegion;
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix = "tako-update-cache-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function makeTempCachePath(): string {
    const dir = makeTempDir();
    const cachePath = join(dir, "nested", "update-check.json");
    _setUpdateCachePathForTest(cachePath);
    return cachePath;
  }

  function writeFakeInstalledCli(cliDir: string, pkgVersion: string, printedVersion: string, exitCode = 0): string {
    const pkgDir = join(cliDir, "node_modules", "tako-cli");
    const distDir = join(pkgDir, "dist");
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "tako-cli", version: pkgVersion }));
    const entryPath = join(distDir, "index.js");
    writeFileSync(
      entryPath,
      exitCode === 0
        ? `console.log("Tako CLI v${printedVersion}");\n`
        : `console.error("broken"); process.exit(${exitCode});\n`,
    );
    return entryPath;
  }

  it("exports 6h UPDATE_CHECK_TTL_MS and reads/writes UpdateCheckCache safely", () => {
    expect(UPDATE_CHECK_TTL_MS).toBe(6 * 60 * 60 * 1000);
    const cachePath = makeTempCachePath();
    expect(readUpdateCheckCache()).toBeNull();

    writeUpdateCheckCache({
      checkedAt: 123456,
      latestVersion: "0.3.55",
      lastFailedVersion: "0.3.56",
      lastFailedAt: 123400,
    });
    expect(readUpdateCheckCache()).toEqual({
      checkedAt: 123456,
      latestVersion: "0.3.55",
      lastFailedVersion: "0.3.56",
      lastFailedAt: 123400,
    });

    writeFileSync(cachePath, "{not-valid-json", "utf8");
    expect(readUpdateCheckCache()).toBeNull();
  });

  it("refreshUpdateCheckInBackground writes latestVersion and preserves backoff/attempt for same version", async () => {
    makeTempCachePath();
    process.env.TAKO_REGION = "global";
    writeUpdateCheckCache({
      checkedAt: 1000,
      latestVersion: "9.9.9",
      lastFailedVersion: "9.9.9",
      lastFailedAt: 2000,
      lastAttemptedVersion: "9.9.9",
      lastAttemptedFromVersion: "9.9.8",
      lastAttemptedAt: 1500,
    });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 })) as unknown as typeof fetch;

    const refreshed = await refreshUpdateCheckInBackground();
    expect(refreshed?.latestVersion).toBe("9.9.9");
    expect(refreshed?.lastFailedVersion).toBe("9.9.9");
    expect(refreshed?.lastFailedAt).toBe(2000);
    expect(refreshed?.lastAttemptedVersion).toBe("9.9.9");
    expect(refreshed?.lastAttemptedFromVersion).toBe("9.9.8");
    expect(refreshed?.lastAttemptedAt).toBe(1500);

    // When a newer version appears, stale backoff and attempt fields are cleared
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ version: "9.9.10" }), { status: 200 })) as unknown as typeof fetch;
    const newer = await refreshUpdateCheckInBackground();
    expect(newer?.latestVersion).toBe("9.9.10");
    expect(newer?.lastFailedVersion).toBeUndefined();
    expect(newer?.lastFailedAt).toBeUndefined();
    expect(newer?.lastAttemptedVersion).toBeUndefined();
    expect(newer?.lastAttemptedFromVersion).toBeUndefined();
    expect(newer?.lastAttemptedAt).toBeUndefined();

    // Non-200 and network failures return null without throwing
    globalThis.fetch = (async () => new Response("err", { status: 503 })) as unknown as typeof fetch;
    expect(await refreshUpdateCheckInBackground()).toBeNull();

    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await refreshUpdateCheckInBackground()).toBeNull();
  });

  it("checkAndUpdate never awaits network on cold/expired cache and respects spawnBackgroundRefresh: false", async () => {
    makeTempCachePath();
    process.env.TAKO_REGION = "global";
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 250));
      return new Response(JSON.stringify({ version: "0.0.0" }), { status: 200 });
    }) as unknown as typeof fetch;

    const t0 = performance.now();
    await checkAndUpdate({ spawnBackgroundRefresh: false });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(fetchCount).toBe(0);

    // Default spawnBackgroundRefresh triggers fire-and-forget without awaiting the 250ms response
    const t1 = performance.now();
    await checkAndUpdate();
    expect(performance.now() - t1).toBeLessThan(80);
    await new Promise((r) => setTimeout(r, 300));
    expect(fetchCount).toBe(1);
    expect(readUpdateCheckCache()?.latestVersion).toBe("0.0.0");

    // Fresh cache within TTL does not trigger another fetch
    await checkAndUpdate();
    expect(fetchCount).toBe(1);
  });

  it("checkAndUpdate skips performUpdate during failure backoff window", async () => {
    makeTempCachePath();
    process.env.TAKO_REGION = "global";
    const now = Date.now();
    writeUpdateCheckCache({
      checkedAt: now - 1000,
      latestVersion: "99.0.0",
      lastFailedVersion: "99.0.0",
      lastFailedAt: now - 1000,
    });
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response(JSON.stringify({ version: "99.0.0" }), { status: 200 });
    }) as unknown as typeof fetch;

    await checkAndUpdate();
    expect(fetchCount).toBe(0);
    expect(readUpdateCheckCache()?.lastFailedVersion).toBe("99.0.0");
  });

  it("verifyInstalledCliVersion checks both package.json and real --version output", async () => {
    const root = makeTempDir("tako-verify-");
    const cliDir = join(root, "cli");

    // Missing package.json
    const missing = await verifyInstalledCliVersion({
      expectedVersion: "0.3.82",
      currentVersion: "0.3.81",
      cliDir,
      bunBin: process.execPath,
    });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toBe("missing_package_json");

    // Disk version unchanged (still 0.3.81)
    writeFakeInstalledCli(cliDir, "0.3.81", "0.3.81");
    expect(readInstalledCliVersion(cliDir)).toBe("0.3.81");
    const unchanged = await verifyInstalledCliVersion({
      expectedVersion: "0.3.82",
      currentVersion: "0.3.81",
      cliDir,
      bunBin: process.execPath,
    });
    expect(unchanged.ok).toBe(false);
    expect(unchanged.reason).toBe("disk_version_mismatch");

    // Disk says 0.3.82, but binary still prints 0.3.81 (stale bundle)
    writeFakeInstalledCli(cliDir, "0.3.82", "0.3.81");
    const staleBin = await verifyInstalledCliVersion({
      expectedVersion: "0.3.82",
      currentVersion: "0.3.81",
      cliDir,
      bunBin: process.execPath,
    });
    expect(staleBin.ok).toBe(false);
    expect(staleBin.reason).toBe("binary_version_mismatch");

    // Broken binary (non-zero exit)
    writeFakeInstalledCli(cliDir, "0.3.82", "0.3.82", 1);
    const broken = await verifyInstalledCliVersion({
      expectedVersion: "0.3.82",
      currentVersion: "0.3.81",
      cliDir,
      bunBin: process.execPath,
    });
    expect(broken.ok).toBe(false);
    expect(broken.reason).toBe("binary_probe_failed");

    // Genuine upgrade: both disk and binary report 0.3.82
    writeFakeInstalledCli(cliDir, "0.3.82", "0.3.82");
    const ok = await verifyInstalledCliVersion({
      expectedVersion: "0.3.82",
      currentVersion: "0.3.81",
      cliDir,
      bunBin: process.execPath,
    });
    expect(ok).toEqual({ ok: true, diskVersion: "0.3.82", binaryVersion: "0.3.82" });
  });

  it("checkAndUpdate breaks repeated same-version update loops and degrades without exiting", async () => {
    makeTempCachePath();
    const root = makeTempDir("tako-loop-");
    const cliDir = join(root, "cli");
    const entryPath = writeFakeInstalledCli(cliDir, "0.3.81", "0.3.81");
    const now = 1_800_000_000_000;

    writeUpdateCheckCache({
      checkedAt: now - 1000,
      latestVersion: "0.3.82",
    });

    let updateCalls = 0;
    const exitCodes: number[] = [];

    // Launch 1: update claims success -> records lastAttempted* and exits 0
    await checkAndUpdate({
      spawnBackgroundRefresh: false,
      currentVersion: "0.3.81",
      cliDir,
      entryPath,
      now,
      performUpdateImpl: async () => {
        updateCalls++;
        return true;
      },
      exitImpl: (code) => exitCodes.push(code),
    });
    expect(updateCalls).toBe(1);
    expect(exitCodes).toEqual([0]);
    const afterFirst = readUpdateCheckCache();
    expect(afterFirst?.lastAttemptedVersion).toBe("0.3.82");
    expect(afterFirst?.lastAttemptedFromVersion).toBe("0.3.81");
    expect(isRepeatedSameVersionUpdate(afterFirst, "0.3.82", "0.3.81", now + 2000)).toBe(true);

    // Launch 2: user somehow still runs 0.3.81 -> circuit breaker trips, NO update, NO exit!
    await checkAndUpdate({
      spawnBackgroundRefresh: false,
      currentVersion: "0.3.81",
      cliDir,
      entryPath,
      now: now + 2000,
      performUpdateImpl: async () => {
        updateCalls++;
        return true;
      },
      exitImpl: (code) => exitCodes.push(code),
    });
    expect(updateCalls).toBe(1);
    expect(exitCodes).toEqual([0]);
    expect(readUpdateCheckCache()?.lastFailedVersion).toBe("0.3.82");

    // Launch 3 (happy path): if user actually restarted into 0.3.82 -> no update, no exit
    await checkAndUpdate({
      spawnBackgroundRefresh: false,
      currentVersion: "0.3.82",
      cliDir,
      entryPath,
      now: now + 3000,
      performUpdateImpl: async () => {
        updateCalls++;
        return true;
      },
      exitImpl: (code) => exitCodes.push(code),
    });
    expect(updateCalls).toBe(1);
    expect(exitCodes).toEqual([0]);
  });

  it("checkAndUpdate degrades cleanly when update fails verification and skips mismatched install paths", async () => {
    makeTempCachePath();
    const root = makeTempDir("tako-mismatch-");
    const cliDir = join(root, "target", "cli");
    const otherCliDir = join(root, "other", "cli");
    const targetEntry = writeFakeInstalledCli(cliDir, "0.3.81", "0.3.81");
    const otherEntry = writeFakeInstalledCli(otherCliDir, "0.3.81", "0.3.81");

    expect(isEntryInsideCliDir(targetEntry, cliDir)).toBe(true);
    expect(isEntryInsideCliDir(otherEntry, cliDir)).toBe(false);

    const now = 1_800_000_000_000;
    writeUpdateCheckCache({ checkedAt: now - 1000, latestVersion: "0.3.82" });

    let updateCalls = 0;
    let exitCalls = 0;

    // Mismatched official entry path -> skip auto-update, record failure backoff, never exit
    await checkAndUpdate({
      spawnBackgroundRefresh: false,
      currentVersion: "0.3.81",
      cliDir,
      entryPath: otherEntry,
      now,
      performUpdateImpl: async () => {
        updateCalls++;
        return true;
      },
      exitImpl: () => {
        exitCalls++;
      },
    });
    expect(updateCalls).toBe(0);
    expect(exitCalls).toBe(0);
    expect(readUpdateCheckCache()?.lastFailedVersion).toBe("0.3.82");

    // Reset cache: matched path, but performUpdate returns false (e.g. verification failed)
    writeUpdateCheckCache({ checkedAt: now - 1000, latestVersion: "0.3.82" });
    await checkAndUpdate({
      spawnBackgroundRefresh: false,
      currentVersion: "0.3.81",
      cliDir,
      entryPath: targetEntry,
      now,
      performUpdateImpl: async () => {
        updateCalls++;
        return false;
      },
      exitImpl: () => {
        exitCalls++;
      },
    });
    expect(updateCalls).toBe(1);
    expect(exitCalls).toBe(0);
    expect(readUpdateCheckCache()?.lastFailedVersion).toBe("0.3.82");
  });

  it("checkAndUpdate refreshes expired failed pinned version so hotfix releases are discovered", async () => {
    makeTempCachePath();
    process.env.TAKO_REGION = "global";
    const root = makeTempDir("tako-starve-");
    const cliDir = join(root, "cli");
    const entryPath = writeFakeInstalledCli(cliDir, "0.3.81", "0.3.81");
    const t0 = 1_800_000_000_000;

    writeUpdateCheckCache({ checkedAt: t0 - 1000, latestVersion: "0.3.82" });

    const attemptedTargets: string[] = [];
    const exitCodes: number[] = [];
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ version: "0.3.83" }), { status: 200 });
    }) as unknown as typeof fetch;

    // T0: 0.3.82 fails verification -> records lastFailedVersion while preserving checkedAt
    await checkAndUpdate({
      currentVersion: "0.3.81",
      cliDir,
      entryPath,
      now: t0,
      performUpdateImpl: async (v) => {
        attemptedTargets.push(v);
        return false;
      },
      exitImpl: (c) => exitCodes.push(c),
    });
    expect(attemptedTargets).toEqual(["0.3.82"]);
    expect(exitCodes).toEqual([]);
    expect(readUpdateCheckCache()?.checkedAt).toBe(t0 - 1000);
    expect(readUpdateCheckCache()?.lastFailedVersion).toBe("0.3.82");

    // T0 + 7h: backoff & cache TTL both expired -> MUST NOT blindly retry 0.3.82; triggers background refresh
    await checkAndUpdate({
      currentVersion: "0.3.81",
      cliDir,
      entryPath,
      now: t0 + UPDATE_CHECK_TTL_MS + 60_000,
      performUpdateImpl: async (v) => {
        attemptedTargets.push(v);
        return false;
      },
      exitImpl: (c) => exitCodes.push(c),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(attemptedTargets).toEqual(["0.3.82"]);
    expect(fetchCalls).toBe(1);
    const refreshed = readUpdateCheckCache();
    expect(refreshed?.latestVersion).toBe("0.3.83");
    expect(refreshed?.lastFailedVersion).toBeUndefined();

    // Next launch immediately upgrades to hotfix 0.3.83
    await checkAndUpdate({
      spawnBackgroundRefresh: false,
      currentVersion: "0.3.81",
      cliDir,
      entryPath,
      now: (refreshed?.checkedAt ?? Date.now()) + 1000,
      performUpdateImpl: async (v) => {
        attemptedTargets.push(v);
        return true;
      },
      exitImpl: (c) => exitCodes.push(c),
    });
    expect(attemptedTargets).toEqual(["0.3.82", "0.3.83"]);
    expect(exitCodes).toEqual([0]);
  });

  it("performUpdate installs exact version bypassing global bunfig install guards and rejects stale binaries", async () => {
    const root = makeTempDir("tako-e2e-update-");
    const cliDir = join(root, "cli");
    const cacheDir = join(root, "bun-cache");
    const fakeHome = join(root, "home");
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });

    // Simulate user having restrictive global ~/.bunfig.toml install flags
    writeFileSync(
      join(fakeHome, ".bunfig.toml"),
      `[install]\nminimumReleaseAge = 604800\ndryRun = true\nfrozenLockfile = true\n`,
    );

    const makeTarball = (pkgVersion: string, printedVersion: string): Uint8Array => {
      const stage = join(root, `stage-${pkgVersion}-${printedVersion}`);
      mkdirSync(join(stage, "package", "dist"), { recursive: true });
      writeFileSync(
        join(stage, "package", "package.json"),
        JSON.stringify({ name: "tako-cli", version: pkgVersion, bin: { tako: "dist/index.js" } }),
      );
      writeFileSync(
        join(stage, "package", "dist", "index.js"),
        `#!/usr/bin/env bun\nconsole.log("Tako CLI v${printedVersion}");\n`,
      );
      const tgzName = `tako-cli-${pkgVersion}-${printedVersion}.tgz`;
      const tarRes = Bun.spawnSync(["tar", "-czf", tgzName, "package"], { cwd: stage });
      expect(tarRes.exitCode).toBe(0);
      return new Uint8Array(readFileSync(join(stage, tgzName)));
    };

    const tgz81 = makeTarball("0.3.81", "0.3.81");
    const tgz82Good = makeTarball("0.3.82", "0.3.82");
    const tgz83Poisoned = makeTarball("0.3.83", "0.3.81");

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/tako-cli") {
          return Response.json({
            name: "tako-cli",
            "dist-tags": { latest: "0.3.82" },
            versions: {
              "0.3.81": { name: "tako-cli", version: "0.3.81", dist: { tarball: `${url.origin}/tako-cli-0.3.81.tgz` } },
              "0.3.82": { name: "tako-cli", version: "0.3.82", dist: { tarball: `${url.origin}/tako-cli-0.3.82.tgz` } },
              "0.3.83": { name: "tako-cli", version: "0.3.83", dist: { tarball: `${url.origin}/tako-cli-0.3.83.tgz` } },
            },
            time: {
              "0.3.81": "2026-12-20T00:00:00.000Z",
              "0.3.82": new Date().toISOString(),
              "0.3.83": new Date().toISOString(),
            },
          });
        }
        if (url.pathname === "/tako-cli-0.3.81.tgz") return new Response(tgz81);
        if (url.pathname === "/tako-cli-0.3.82.tgz") return new Response(tgz82Good);
        if (url.pathname === "/tako-cli-0.3.83.tgz") return new Response(tgz83Poisoned);
        return new Response("not found", { status: 404 });
      },
    });

    const savedHome = process.env.HOME;
    const savedUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = fakeHome;
      process.env.USERPROFILE = fakeHome;
      // Seed initial 0.3.81 install
      writeFakeInstalledCli(cliDir, "0.3.81", "0.3.81");
      writeFileSync(
        join(cliDir, "package.json"),
        JSON.stringify({ name: "tako-local", private: true, dependencies: { "tako-cli": "0.3.81" } }),
      );

      // Genuine 0.3.81 -> 0.3.82 upgrade succeeds despite 7d minimumReleaseAge
      const ok = await performUpdate("0.3.82", {
        cliDir,
        bunBin: process.execPath,
        cacheDir,
        currentVersion: "0.3.81",
        registry: server.url.origin,
        skipWrapperUpdate: true,
      });
      expect(ok).toBe(true);
      expect(readInstalledCliVersion(cliDir)).toBe("0.3.82");

      // Poisoned 0.3.83 tarball whose binary still prints 0.3.81 MUST be rejected
      const rejected = await performUpdate("0.3.83", {
        cliDir,
        bunBin: process.execPath,
        cacheDir,
        currentVersion: "0.3.82",
        registry: server.url.origin,
        skipWrapperUpdate: true,
      });
      expect(rejected).toBe(false);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedUserProfile;
      server.stop();
    }
  });

  it("runUpdateCommand queries registry in real time and updates cache", async () => {
    makeTempCachePath();
    process.env.TAKO_REGION = "global";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ version: "0.0.0" }), { status: 200 })) as unknown as typeof fetch;

    await runUpdateCommand();
    expect(readUpdateCheckCache()?.latestVersion).toBe("0.0.0");
  });
});
