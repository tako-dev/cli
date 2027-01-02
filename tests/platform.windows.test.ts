import { describe, it, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "path";
import { writeWindowsHandoffScript } from "../src/windows-handoff";
import { getTakoDir, getBunBin, isWindows, getLauncherScriptName } from "./_helpers/paths";

describe("Platform - Windows compatibility", () => {
  it("path handling should use correct separator", () => {
    const testPath = join("a", "b", "c");
    expect(testPath).toContain("a");
    expect(testPath).toContain("c");
  });

  it("executable should use correct extension for platform", () => {
    const bunBin = getBunBin();

    if (isWindows()) {
      expect(bunBin).toEndWith(".exe");
    } else {
      expect(bunBin).not.toEndWith(".exe");
    }
  });

  it("launcher script name should be correct for platform", () => {
    const scriptName = getLauncherScriptName();

    expect(scriptName).toBeDefined();
    if (isWindows()) {
      expect(scriptName).toEndWith(".cmd");
    } else {
      expect(scriptName).not.toContain(".");
    }
  });

  it("Tako directory should be platform-independent", () => {
    const takoDir = getTakoDir();
    expect(takoDir).toContain(".tako");
  });

  it("Bun binary path should be under Tako directory", () => {
    const takoDir = getTakoDir();
    const bunBin = getBunBin();
    expect(bunBin.startsWith(takoDir)).toBe(true);
  });
});

describe("Platform - Path handling", () => {
  it("join should work correctly", () => {
    const result = join("foo", "bar", "baz");
    expect(result).toBeTruthy();
    expect(result.length).toBeGreaterThan(0);
  });

  it("homedir-based paths should be absolute", () => {
    const takoDir = getTakoDir();
    // Unix: starts with /, Windows: starts with drive letter
    const isAbsolute = takoDir.startsWith("/") || /^[A-Z]:/i.test(takoDir);
    expect(isAbsolute).toBe(true);
  });

  it("executes seatBridge PowerShell 5.1 handoff end-to-end on Windows (update-child, proxy bypass, detach, cleanup, env restore)", async () => {
    if (!isWindows()) return;

    const dir = mkdtempSync(join(tmpdir(), "tako-win-seat-ps51-"));
    const handoffPath = join(dir, "tako-handoff.ps1");
    const ephemeralPath = join(dir, "ephemeral-settings.json");
    writeFileSync(ephemeralPath, "{}", "utf8");

    const calls: Array<{ path: string; secret: string; body: Record<string, unknown> }> = [];
    const srv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer | string) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        calls.push({
          path: req.url ?? "",
          secret: String(req.headers["x-tako-bridge-secret"] ?? ""),
          body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        });
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;

    try {
      await writeWindowsHandoffScript(handoffPath, {
        command: [
          process.execPath,
          "-e",
          "console.log('CHILD_ENV:' + (process.env.TAKO_SEAT_ACTIVE ?? 'UNSET') + ':' + (process.env.TAKO_AGY_SHIM_BYPASS ?? 'UNSET') + ':' + (process.env.TAKO_API_KEY ?? 'UNSET'))",
        ],
        cwd: dir,
        env: {
          // Point HTTP(S)_PROXY at an unreachable loopback port to prove Invoke-TakoSeatControl ($req.Proxy = $null) bypasses proxy.
          HTTPS_PROXY: "http://127.0.0.1:1",
          HTTP_PROXY: "http://127.0.0.1:1",
          TAKO_SEAT_ACTIVE: "1",
          TAKO_AGY_SHIM_BYPASS: "1",
        },
        unsetEnv: ["TAKO_API_KEY"],
        cleanupFiles: [ephemeralPath],
        clearScreen: "none",
        relaunchCommand: [
          process.execPath,
          "-e",
          "console.log('RELAUNCH_ENV:' + (process.env.HTTPS_PROXY ?? 'UNSET') + ':' + (process.env.TAKO_API_KEY ?? 'UNSET') + ':' + (process.env.TAKO_SEAT_ACTIVE ?? 'UNSET'))",
        ],
        seatBridge: {
          controlPort: port,
          bridgeSecret: "win-ps51-sec'ret",
          sessionId: "sess-win-ps51-e2e",
        },
      });

      const proc = Bun.spawn(
        ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", handoffPath],
        {
          env: {
            ...process.env,
            TAKO_API_KEY: "orig-user-key",
            HTTPS_PROXY: "http://orig-proxy.local:8080",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(stdout).toContain("CHILD_ENV:1:1:UNSET");
      expect(stdout).toContain("RELAUNCH_ENV:http://orig-proxy.local:8080:orig-user-key:UNSET");
      expect(existsSync(handoffPath)).toBe(false);
      expect(existsSync(ephemeralPath)).toBe(false);

      expect(calls.length).toBe(2);
      expect(calls[0]!.path).toBe("/update-child");
      expect(calls[0]!.secret).toBe("win-ps51-sec'ret");
      expect(calls[0]!.body.session_id).toBe("sess-win-ps51-e2e");
      expect(typeof calls[0]!.body.child_pid).toBe("number");
      expect(Number(calls[0]!.body.child_pid)).toBeGreaterThan(0);

      expect(calls[1]!.path).toBe("/detach");
      expect(calls[1]!.secret).toBe("win-ps51-sec'ret");
      expect(calls[1]!.body).toEqual({
        session_id: "sess-win-ps51-e2e",
        force_restore: false,
        force_release: false,
      });
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
