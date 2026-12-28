import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGY_SHIM_MARKER,
  AGY_SHIM_PASSTHROUGH_ARGS,
  AGY_SHIM_WIN_MARKER,
  getAgyShimPaths,
  inspectAgySeatShim,
  installAgySeatShim,
  isAgySeatShimFile,
  locateAgyTargetPath,
  readAgyShimMetadata,
  renderPosixShimScript,
  renderWindowsShimCmd,
  resolveRealAgyBinary,
  resolveTakoCommandForShim,
  restoreAgySeatShim,
  syncAgySeatShimForMode,
} from "../src/clients/agy-seat/shim";
import { resolveSeatShimSyncFeedback } from "../src/ui/ink/views/SeatMenuView";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "tako-agy-shim-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeExec(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(filePath, 0o755);
}

describe("agy-seat bin shim", () => {
  it("installs shim atomically over a real binary, preserves backup, and restores losslessly", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const agyPath = join(binDir, "agy");
      const takoPath = join(binDir, "tako");
      const realScript = "#!/bin/sh\necho \"REAL_AGY:$*\"\n";
      const takoScript = "#!/bin/sh\necho \"TAKO_SEAT:$AGY_PATH:$TAKO_AGY_SHIM_BYPASS:$*\"\n";
      writeExec(agyPath, realScript);
      writeExec(takoPath, takoScript);

      const installRes = installAgySeatShim({
        targetPath: agyPath,
        takoBin: takoPath,
        platform: "darwin",
      });
      expect(installRes.ok).toBe(true);
      expect(installRes.status).toBe("installed");
      expect(installRes.originalType).toBe("file");

      const paths = getAgyShimPaths(agyPath, "darwin");
      expect(paths.backupPath).toBe(`${agyPath}.tako-orig`);
      expect(isAgySeatShimFile(agyPath)).toBe(true);
      expect(readFileSync(agyPath, "utf8")).toContain(AGY_SHIM_MARKER);
      expect(readFileSync(paths.backupPath, "utf8")).toBe(realScript);
      expect(resolveRealAgyBinary(agyPath, "darwin")).toBe(paths.backupPath);

      const meta = readAgyShimMetadata(paths.metadataPath);
      expect(meta?.originalType).toBe("file");
      expect(meta?.backupPath).toBe(paths.backupPath);

      const info = inspectAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(info.isShim).toBe(true);
      expect(info.backupExists).toBe(true);

      const restoreRes = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.status).toBe("restored");
      expect(isAgySeatShimFile(agyPath)).toBe(false);
      expect(readFileSync(agyPath, "utf8")).toBe(realScript);
      expect(existsSync(paths.backupPath)).toBe(false);
      expect(existsSync(paths.metadataPath)).toBe(false);
    });
  });

  it("handles symlink targets without breaking relative link targets and restores symlink exactly", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const realDir = join(dir, "opt", "agy");
      const binDir = join(dir, "local", "bin");
      mkdirSync(realDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      const actualBin = join(realDir, "agy-bin");
      const agyLink = join(binDir, "agy");
      const takoBin = join(binDir, "tako");
      writeExec(actualBin, "#!/bin/sh\necho \"LINK_REAL:$*\"\n");
      writeExec(takoBin, "#!/bin/sh\necho \"TAKO:$*\"\n");

      const relTarget = "../../opt/agy/agy-bin";
      symlinkSync(relTarget, agyLink);

      const installRes = installAgySeatShim({
        targetPath: agyLink,
        takoBin,
        platform: "linux",
      });
      expect(installRes.ok).toBe(true);
      expect(installRes.status).toBe("installed");
      expect(installRes.originalType).toBe("symlink");

      const paths = getAgyShimPaths(agyLink, "linux");
      expect(lstatSync(agyLink).isFile()).toBe(true);
      expect(isAgySeatShimFile(agyLink)).toBe(true);
      expect(lstatSync(paths.backupPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(paths.backupPath)).toBe(relTarget);

      const meta = readAgyShimMetadata(paths.metadataPath);
      expect(meta?.originalType).toBe("symlink");
      expect(meta?.originalSymlinkTarget).toBe(relTarget);

      // Runtime execution via passthrough hits the original symlink target cleanly
      const ver = spawnSync(agyLink, ["--version"], { encoding: "utf8" });
      expect(ver.status).toBe(0);
      expect(ver.stdout.trim()).toBe("LINK_REAL:--version");

      const restoreRes = restoreAgySeatShim({ targetPath: agyLink, platform: "linux" });
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.status).toBe("restored");
      expect(lstatSync(agyLink).isSymbolicLink()).toBe(true);
      expect(readlinkSync(agyLink)).toBe(relTarget);
      expect(existsSync(paths.backupPath)).toBe(false);
      expect(existsSync(paths.metadataPath)).toBe(false);
    });
  });

  it("is idempotent on reinstall and never overwrites original .tako-orig backup", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const takoV1 = join(dir, "tako-v1");
      const takoV2 = join(dir, "tako-v2");
      const originalBytes = "#!/bin/sh\necho ORIGINAL_V0\n";
      writeExec(agyPath, originalBytes);
      writeExec(takoV1, "#!/bin/sh\necho V1\n");
      writeExec(takoV2, "#!/bin/sh\necho V2\n");

      const first = installAgySeatShim({ targetPath: agyPath, takoBin: takoV1, platform: "darwin" });
      expect(first.status).toBe("installed");

      const same = installAgySeatShim({ targetPath: agyPath, takoBin: takoV1, platform: "darwin" });
      expect(same.ok).toBe(true);
      expect(same.status).toBe("unchanged");

      const updated = installAgySeatShim({ targetPath: agyPath, takoBin: takoV2, platform: "darwin" });
      expect(updated.ok).toBe(true);
      expect(updated.status).toBe("updated");

      const paths = getAgyShimPaths(agyPath, "darwin");
      expect(readFileSync(paths.backupPath, "utf8")).toBe(originalBytes);
      expect(readFileSync(agyPath, "utf8")).toContain(takoV2);

      const restored = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(restored.ok).toBe(true);
      expect(readFileSync(agyPath, "utf8")).toBe(originalBytes);
    });
  });

  it("bypasses recursion when bypass/seat env vars are set and passes through probe subcommands", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const takoPath = join(dir, "tako");
      writeExec(agyPath, "#!/bin/sh\necho \"REAL:$*\"\n");
      writeExec(
        takoPath,
        "#!/bin/sh\necho \"SEAT:AGY_PATH=${AGY_PATH}:BYPASS=${TAKO_AGY_SHIM_BYPASS}:ARGS=$*\"\n",
      );

      expect(installAgySeatShim({ targetPath: agyPath, takoBin: takoPath, platform: "darwin" }).ok).toBe(true);
      const paths = getAgyShimPaths(agyPath, "darwin");

      for (const envKey of ["TAKO_AGY_SHIM_BYPASS", "TAKO_AGY_SEAT_ACTIVE", "TAKO_SEAT_ACTIVE"]) {
        const res = spawnSync(agyPath, ["chat", "hello"], {
          encoding: "utf8",
          env: { ...process.env, [envKey]: "1" },
        });
        expect(res.status).toBe(0);
        expect(res.stdout.trim()).toBe("REAL:chat hello");
      }

      const cleanEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanEnv.TAKO_AGY_SHIM_BYPASS;
      delete cleanEnv.TAKO_AGY_SEAT_ACTIVE;
      delete cleanEnv.TAKO_SEAT_ACTIVE;

      for (const sub of AGY_SHIM_PASSTHROUGH_ARGS) {
        const res = spawnSync(agyPath, [sub, "--extra"], { encoding: "utf8", env: cleanEnv });
        expect(res.status).toBe(0);
        expect(res.stdout.trim()).toBe(`REAL:${sub} --extra`);
      }

      // Normal launch routes through tako agy --seat -- <args> with AGY_PATH and bypass exported
      const seatLaunch = spawnSync(agyPath, ["-p", "hi there"], { encoding: "utf8", env: cleanEnv });
      expect(seatLaunch.status).toBe(0);
      expect(seatLaunch.stdout.trim()).toBe(
        `SEAT:AGY_PATH=${paths.backupPath}:BYPASS=1:ARGS=agy --seat -- -p hi there`,
      );
    });
  });

  it("refuses to delete externally overwritten agy binary during restore", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const takoPath = join(dir, "tako");
      const oldBytes = "#!/bin/sh\necho OLD_REAL\n";
      const upgradedBytes = "#!/bin/sh\necho UPGRADED_REAL\n";
      writeExec(agyPath, oldBytes);
      writeExec(takoPath, "#!/bin/sh\necho TAKO\n");

      expect(installAgySeatShim({ targetPath: agyPath, takoBin: takoPath, platform: "darwin" }).ok).toBe(true);
      const paths = getAgyShimPaths(agyPath, "darwin");

      // Simulate user upgrading agy externally, overwriting the shim file
      writeExec(agyPath, upgradedBytes);

      const res = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(res.ok).toBe(false);
      expect(res.status).toBe("overwritten_externally");
      expect(res.backupExists).toBe(true);
      expect(readFileSync(agyPath, "utf8")).toBe(upgradedBytes);
      expect(readFileSync(paths.backupPath, "utf8")).toBe(oldBytes);
    });
  });

  it("refuses to overwrite shim when backup is missing and supports safe mode sync", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const takoPath = join(dir, "tako");
      writeExec(agyPath, "#!/bin/sh\necho REAL\n");
      writeExec(takoPath, "#!/bin/sh\necho TAKO\n");

      // Mode sync: proxy -> no-op, cloud -> install, local -> restore
      expect(syncAgySeatShimForMode("proxy", { targetPath: agyPath, takoBin: takoPath }).status).toBe(
        "not_installed",
      );
      expect(syncAgySeatShimForMode("cloud", { targetPath: agyPath, takoBin: takoPath }).status).toBe(
        "installed",
      );
      const paths = getAgyShimPaths(agyPath, "darwin");

      // Simulate missing backup guard on both reinstall and restore
      rmSync(paths.backupPath);
      expect(installAgySeatShim({ targetPath: agyPath, takoBin: takoPath }).status).toBe("missing_backup");
      expect(restoreAgySeatShim({ targetPath: agyPath }).status).toBe("missing_backup");
    });
  });

  it("safely quotes POSIX paths with spaces/quotes and rejects unsafe Windows cmd chars", () => {
    expect(getAgyShimPaths("/tmp/bin/agy", "darwin").backupPath).toBe("/tmp/bin/agy.tako-orig");
    expect(getAgyShimPaths("C:\\Users\\demo\\bin\\agy.cmd", "win32").backupPath).toBe(
      "C:\\Users\\demo\\bin\\agy.tako-orig.cmd",
    );

    const posix = renderPosixShimScript("/tmp/my 'agy' dir/agy.tako-orig", "/tmp/my tako's bin/tako");
    expect(posix).toContain(AGY_SHIM_MARKER);
    expect(posix).toContain("REAL_BIN='/tmp/my '\\''agy'\\'' dir/agy.tako-orig'");
    expect(posix).toContain("TAKO_BIN='/tmp/my tako'\\''s bin/tako'");

    const winCmd = renderWindowsShimCmd(
      "C:\\Users\\demo\\bin\\agy.tako-orig.cmd",
      "C:\\Users\\demo\\.tako\\bin\\tako.cmd",
    );
    expect(winCmd).toContain(AGY_SHIM_WIN_MARKER);
    expect(winCmd).toContain("TAKO_AGY_SHIM_BYPASS");
    expect(winCmd).toContain("TAKO_SEAT_ACTIVE");
    expect(winCmd).toContain('"%TAKO_BIN%" agy --seat -- %*');

    expect(() => renderWindowsShimCmd("C:\\bad&calc\\agy.cmd", "tako")).toThrow();
    expect(() => renderWindowsShimCmd("C:\\good\\agy.cmd", "tako%PATH%")).toThrow();

    withTempDir((dir) => {
      const exePath = join(dir, "agy.exe");
      writeFileSync(exePath, "binary", "utf8");
      const res = installAgySeatShim({ targetPath: exePath, platform: "win32" });
      expect(res.ok).toBe(false);
      expect(res.status).toBe("unsupported");
    });
  });

  it("degrades gracefully to real agy when tako binary is unavailable", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const missingTako = join(dir, "does-not-exist-tako");
      writeExec(agyPath, "#!/bin/sh\necho \"FALLBACK_REAL:$*\"\n");

      expect(
        installAgySeatShim({ targetPath: agyPath, takoBin: missingTako, platform: "darwin" }).ok,
      ).toBe(true);

      const res = spawnSync(agyPath, ["--continue"], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
      });
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe("FALLBACK_REAL:--continue");
    });
  });

  it("ignores dangling symlinks and non-executable targets during agy/tako discovery", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const home = join(dir, "home");
      const localBin = join(home, ".local", "bin");
      const goodBin = join(dir, "good-bin");
      mkdirSync(localBin, { recursive: true });
      mkdirSync(goodBin, { recursive: true });

      // Dangling symlink in highest-priority ~/.local/bin/agy
      symlinkSync(join(dir, "nonexistent-target"), join(localBin, "agy"));
      const realAgy = join(goodBin, "agy");
      writeExec(realAgy, "#!/bin/sh\necho REAL\n");

      // Dangling symlink earlier in PATH for tako
      symlinkSync(join(dir, "missing-tako"), join(localBin, "tako"));
      const realTako = join(goodBin, "tako");
      writeExec(realTako, "#!/bin/sh\necho TAKO\n");

      const opts = { homeDir: home, platform: "darwin" as const, env: { PATH: `${localBin}:${goodBin}` } };
      expect(locateAgyTargetPath(opts)).toBe(realAgy);
      expect(resolveTakoCommandForShim(opts)).toBe(realTako);
    });
  });

  it("renders Windows shim safely for paths with parentheses and avoids unquoted %~1/echo blocks", () => {
    const winCmd = renderWindowsShimCmd(
      "C:\\Program Files (x86)\\Antigravity\\agy.tako-orig.cmd",
      "C:\\Program Files (x86)\\Tako\\tako.cmd",
    );
    expect(winCmd).toContain(AGY_SHIM_WIN_MARKER);
    expect(winCmd).toContain("setlocal DisableDelayedExpansion");
    expect(winCmd).toContain('if not exist "%REAL_BIN%" goto :missing_real');
    expect(winCmd).toContain('echo Tako agy shim error: real agy binary not found: "%REAL_BIN%" 1>&2');
    expect(winCmd).not.toContain('"%~1"');
    expect(winCmd).toContain("for %%F in (");
    expect(winCmd).toContain("if /i %1==%%F goto :passthrough");
    expect(winCmd).toContain('if /i %1=="%%F" goto :passthrough');
    // Must not place echo %REAL_BIN% inside a parenthesized if (...) block
    expect(winCmd).not.toMatch(/if not exist "%REAL_BIN%"\s*\(/i);
  });

  it("verifies mode.ts toggleMode computes nextMode synchronously without React updater closure race", () => {
    const modeSrc = readFileSync(join(import.meta.dir, "..", "src", "clients", "agy-seat", "mode.ts"), "utf8");
    expect(modeSrc).toContain("rawModeRef");
    expect(modeSrc).toContain("const nextMode = nextAgySeatMode(cur, seatAllowed);");
    expect(modeSrc).not.toMatch(/setRawMode\(\(prev\)\s*=>\s*\{[\s\S]*nextMode\s*=/);
  });

  it("coexists cleanly with a custom proxy-wrapper agy + pre-existing agy.real binary", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const agyPath = join(binDir, "agy");
      const userRealPath = join(binDir, "agy.real");
      const takoPath = join(binDir, "tako");

      const customWrapper = [
        "#!/bin/bash",
        'dir="$(cd "$(dirname "$0")" && pwd)"',
        'if [ -z "${HTTPS_PROXY:-}" ]; then',
        '  export HTTPS_PROXY="http://127.0.0.1:18080"',
        "fi",
        'exec "$dir/agy.real" "$@"',
        "",
      ].join("\n");
      const userRealBinary = '#!/bin/sh\necho "USER_REAL:PROXY=${HTTPS_PROXY:-none}:ARGS=$*"\n';
      const takoScript = '#!/bin/sh\necho "TAKO_SEAT:AGY_PATH=${AGY_PATH}:ARGS=$*"\n';

      writeExec(agyPath, customWrapper);
      writeExec(userRealPath, userRealBinary);
      writeExec(takoPath, takoScript);

      // Before shim installation, restore must report not_installed and touch neither file.
      const preRestore = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(preRestore.ok).toBe(true);
      expect(preRestore.status).toBe("not_installed");
      expect(readFileSync(agyPath, "utf8")).toBe(customWrapper);
      expect(readFileSync(userRealPath, "utf8")).toBe(userRealBinary);

      // Install backs up customWrapper to agy.tako-orig and leaves user's agy.real untouched.
      const installRes = installAgySeatShim({ targetPath: agyPath, takoBin: takoPath, platform: "darwin" });
      expect(installRes.ok).toBe(true);
      expect(installRes.status).toBe("installed");

      const paths = getAgyShimPaths(agyPath, "darwin");
      expect(paths.backupPath).toBe(join(binDir, "agy.tako-orig"));
      expect(installRes.backupPath).toBe(paths.backupPath);
      expect(readFileSync(paths.backupPath, "utf8")).toBe(customWrapper);
      expect(readFileSync(userRealPath, "utf8")).toBe(userRealBinary);

      const info = inspectAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(info.isShim).toBe(true);
      expect(info.backupExists).toBe(true);
      expect(info.backupPath).toBe(paths.backupPath);
      expect(resolveRealAgyBinary(agyPath, "darwin")).toBe(paths.backupPath);

      // Bypass with empty HTTPS_PROXY delegates through custom wrapper -> agy.real with default proxy.
      const bypassDefaultProxy = spawnSync(agyPath, ["chat", "hello"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TAKO_AGY_SHIM_BYPASS: "1" },
      });
      expect(bypassDefaultProxy.status).toBe(0);
      expect(bypassDefaultProxy.stdout.trim()).toBe(
        "USER_REAL:PROXY=http://127.0.0.1:18080:ARGS=chat hello",
      );

      // Bypass with preset HTTPS_PROXY preserves the caller's proxy without overriding.
      const bypassPresetProxy = spawnSync(agyPath, ["chat", "seat"], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          TAKO_AGY_SHIM_BYPASS: "1",
          HTTPS_PROXY: "http://127.0.0.1:19999",
        },
      });
      expect(bypassPresetProxy.status).toBe(0);
      expect(bypassPresetProxy.stdout.trim()).toBe(
        "USER_REAL:PROXY=http://127.0.0.1:19999:ARGS=chat seat",
      );

      // Normal invocation routes to tako with AGY_PATH pointing to agy.tako-orig.
      const cleanEnv: Record<string, string | undefined> = { ...process.env };
      delete cleanEnv.TAKO_AGY_SHIM_BYPASS;
      delete cleanEnv.TAKO_AGY_SEAT_ACTIVE;
      delete cleanEnv.TAKO_SEAT_ACTIVE;
      const seatRes = spawnSync(agyPath, ["-p", "hi"], { encoding: "utf8", env: cleanEnv });
      expect(seatRes.status).toBe(0);
      expect(seatRes.stdout.trim()).toBe(`TAKO_SEAT:AGY_PATH=${paths.backupPath}:ARGS=agy --seat -- -p hi`);

      // Restore restores customWrapper byte-for-byte, preserves agy.real, and cleans shim artifacts.
      const restoreRes = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.status).toBe("restored");
      expect(readFileSync(agyPath, "utf8")).toBe(customWrapper);
      expect(readFileSync(userRealPath, "utf8")).toBe(userRealBinary);
      expect(existsSync(paths.backupPath)).toBe(false);
      expect(existsSync(paths.metadataPath)).toBe(false);
    });
  });

  it("never reports overwritten_externally without metadata even when unmanaged backup file exists", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const unmanagedOrig = `${agyPath}.tako-orig`;
      const unmanagedReal = `${agyPath}.real`;
      writeExec(agyPath, "#!/bin/sh\necho WRAPPER\n");
      writeExec(unmanagedOrig, "#!/bin/sh\necho UNMANAGED_ORIG\n");
      writeExec(unmanagedReal, "#!/bin/sh\necho UNMANAGED_REAL\n");

      const res = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(res.ok).toBe(true);
      expect(res.status).toBe("not_installed");
      expect(existsSync(unmanagedOrig)).toBe(true);
      expect(existsSync(unmanagedReal)).toBe(true);
    });
  });

  it("returns not_installed when metadata exists for an overwritten target whose backup is missing", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const takoPath = join(dir, "tako");
      writeExec(agyPath, "#!/bin/sh\necho OLD\n");
      writeExec(takoPath, "#!/bin/sh\necho TAKO\n");

      expect(installAgySeatShim({ targetPath: agyPath, takoBin: takoPath, platform: "darwin" }).ok).toBe(true);
      const paths = getAgyShimPaths(agyPath, "darwin");
      rmSync(paths.backupPath);
      writeExec(agyPath, "#!/bin/sh\necho NEW_EXTERNAL\n");

      const res = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(res.ok).toBe(true);
      expect(res.status).toBe("not_installed");
      expect(readFileSync(agyPath, "utf8")).toBe("#!/bin/sh\necho NEW_EXTERNAL\n");
    });
  });

  it("respects legacy metadata backupPath across inspect, resolve, reinstall, and restore", () => {
    if (process.platform === "win32") return;
    withTempDir((dir) => {
      const agyPath = join(dir, "agy");
      const takoV1 = join(dir, "tako-v1");
      const takoV2 = join(dir, "tako-v2");
      const legacyBackup = join(dir, "agy.real");
      const metadataPath = join(dir, "agy.tako-shim.json");
      const originalBytes = "#!/bin/sh\necho LEGACY_ORIGINAL\n";

      writeExec(legacyBackup, originalBytes);
      writeExec(takoV1, "#!/bin/sh\necho V1\n");
      writeExec(takoV2, "#!/bin/sh\necho V2\n");
      writeExec(agyPath, renderPosixShimScript(legacyBackup, takoV1));
      writeFileSync(
        metadataPath,
        JSON.stringify(
          {
            version: 1,
            marker: AGY_SHIM_MARKER,
            targetPath: agyPath,
            backupPath: legacyBackup,
            originalType: "file",
            takoCommand: takoV1,
            installedAt: "2026-01-01T00:00:00.000Z",
          },
          null,
          2,
        ) + "\n",
        { encoding: "utf8", mode: 0o600 },
      );

      expect(resolveRealAgyBinary(agyPath, "darwin")).toBe(legacyBackup);

      const info = inspectAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(info.isShim).toBe(true);
      expect(info.backupPath).toBe(legacyBackup);
      expect(info.backupExists).toBe(true);

      const updateRes = installAgySeatShim({ targetPath: agyPath, takoBin: takoV2, platform: "darwin" });
      expect(updateRes.ok).toBe(true);
      expect(updateRes.status).toBe("updated");
      expect(updateRes.backupPath).toBe(legacyBackup);
      expect(readFileSync(legacyBackup, "utf8")).toBe(originalBytes);
      expect(readAgyShimMetadata(metadataPath)?.backupPath).toBe(legacyBackup);

      const restoreRes = restoreAgySeatShim({ targetPath: agyPath, platform: "darwin" });
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.status).toBe("restored");
      expect(readFileSync(agyPath, "utf8")).toBe(originalBytes);
      expect(existsSync(legacyBackup)).toBe(false);
      expect(existsSync(metadataPath)).toBe(false);
    });
  });

  it("surfaces shim sync errors (including status=error) in SeatMenuView feedback", () => {
    const errRes = resolveSeatShimSyncFeedback(
      { ok: false, status: "error", message: "backup collision detected" },
      true,
    );
    expect(errRes).toEqual({ noticeSuffix: "", error: "backup collision detected" });

    const overwrittenRes = resolveSeatShimSyncFeedback(
      { ok: false, status: "overwritten_externally", message: "externally overwritten" },
      true,
    );
    expect(overwrittenRes).toEqual({ noticeSuffix: "", error: "externally overwritten" });

    const missingRes = resolveSeatShimSyncFeedback(
      { ok: false, status: "missing_backup", message: "missing backup" },
      false,
    );
    expect(missingRes).toEqual({ noticeSuffix: "", error: "missing backup" });

    expect(
      resolveSeatShimSyncFeedback({ ok: true, status: "installed", message: "ok" }, true),
    ).toEqual({ noticeSuffix: "（已接管本机 agy）", error: null });
    expect(
      resolveSeatShimSyncFeedback({ ok: true, status: "restored", message: "ok" }, false),
    ).toEqual({ noticeSuffix: " (agy restored)", error: null });
  });
});
