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

  it("is idempotent on reinstall and never overwrites agy.real backup", () => {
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
    const posix = renderPosixShimScript("/tmp/my 'agy' dir/agy.real", "/tmp/my tako's bin/tako");
    expect(posix).toContain(AGY_SHIM_MARKER);
    expect(posix).toContain("REAL_BIN='/tmp/my '\\''agy'\\'' dir/agy.real'");
    expect(posix).toContain("TAKO_BIN='/tmp/my tako'\\''s bin/tako'");

    const winCmd = renderWindowsShimCmd(
      "C:\\Users\\demo\\bin\\agy.real.cmd",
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
      "C:\\Program Files (x86)\\Antigravity\\agy.real.cmd",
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
});
