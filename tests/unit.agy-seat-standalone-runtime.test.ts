import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive, normalizeClientKind, readHomeSharedBridgeRecord, resolveSeatDaemonCommand, seatLockPath } from "../src/clients/agy-seat";
import { startMockSeatGateway, waitForFileJson, waitUntil } from "./helpers/agy-seat-multiwindow-helper";

const repoRoot = join(import.meta.dir, "..");
const runtimePath = join(repoRoot, "dist", "agy-seat-runtime.mjs");
const nodeBin = Bun.which("node") ?? "node";

const tempDirs: string[] = [];
const spawnedProcs: Array<{ kill: (sig?: NodeJS.Signals | number) => boolean }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePlainNodeMockAgy(dir: string, filename = "mock-agy.mjs"): string {
  const scriptPath = join(dir, filename);
  const code = `#!/usr/bin/env node
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";

const args = process.argv.slice(2).filter((a, i, arr) => {
  if (a === "--dangerously-skip-permissions") return false;
  if (a === "--settings" || arr[i - 1] === "--settings") return false;
  if (a === "--subclient_type" || arr[i - 1] === "--subclient_type") return false;
  if (a === "--refresh-token" || arr[i - 1] === "--refresh-token" || a.startsWith("--refresh-token=")) return false;
  if (a === "--proxy-server" || arr[i - 1] === "--proxy-server" || a.startsWith("--proxy-server=")) return false;
  if (a === "--proxy-bypass-list" || arr[i - 1] === "--proxy-bypass-list" || a.startsWith("--proxy-bypass-list=")) return false;
  return true;
});
const [controlDir, name] = args;
const proxyUrl = process.env.HTTPS_PROXY || "";
const caCertPath = process.env.AGY_CA_CERT || "";
const caPem = caCertPath && existsSync(caCertPath) ? readFileSync(caCertPath, "utf8") : "";

function probeOnce(path) {
  const u = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const raw = net.connect(Number(u.port), u.hostname, () => {
      raw.write("CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\\r\\nHost: daily-cloudcode-pa.googleapis.com:443\\r\\n\\r\\n");
    });
    raw.on("error", reject);
    let buf = Buffer.alloc(0);
    const onHead = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\\r\\n\\r\\n");
      if (idx === -1) return;
      raw.off("data", onHead);
      const head = buf.subarray(0, idx).toString("utf8");
      if (!head.includes("200")) {
        raw.destroy();
        return reject(new Error("CONNECT failed: " + head));
      }
      const req = https.request(
        {
          hostname: "daily-cloudcode-pa.googleapis.com",
          port: 443,
          path,
          method: "GET",
          headers: { Authorization: "Bearer ya29.placeholder", Connection: "close" },
          createConnection: () =>
            tls.connect({ socket: raw, servername: "daily-cloudcode-pa.googleapis.com", ca: caPem, rejectUnauthorized: true }),
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          res.on("end", () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
        },
      );
      req.on("error", reject);
      req.end();
    };
    raw.on("data", onHead);
  });
}

const initial = await probeOnce("/v1internal:ping?win=" + encodeURIComponent(name));
writeFileSync(
  join(controlDir, name + ".ready.json"),
  JSON.stringify({ name, pid: process.pid, argv: process.argv.slice(2), isBun: typeof globalThis.Bun !== "undefined", proxyUrl, caCertPath, initialStatus: initial.status, initialBody: initial.body }),
  "utf8",
);

const stopFile = join(controlDir, name + ".stop");
const probeReqFile = join(controlDir, name + ".probe");
const probeResFile = join(controlDir, name + ".probe.json");

while (!existsSync(stopFile)) {
  if (existsSync(probeReqFile)) {
    const reqPath = readFileSync(probeReqFile, "utf8").trim() || "/v1internal:reprobe";
    unlinkSync(probeReqFile);
    try {
      const r = await probeOnce(reqPath);
      writeFileSync(probeResFile, JSON.stringify({ ok: true, ...r }), "utf8");
    } catch (err) {
      writeFileSync(probeResFile, JSON.stringify({ ok: false, error: String(err) }), "utf8");
    }
  }
  await new Promise((r) => setTimeout(r, 25));
}
process.exit(0);
`;
  writeFileSync(scriptPath, code, "utf8");
  chmodSync(scriptPath, 0o755);
  if (process.platform === "win32" && !filename.endsWith(".mjs")) {
    const cmdPath = `${scriptPath}.cmd`;
    writeFileSync(cmdPath, `@echo off\r\n"${nodeBin}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  return scriptPath;
}

async function runNodeRuntime(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(nodeBin, [runtimePath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c) => out.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.stderr.on("data", (c) => err.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    child.once("error", rejectRun);
    child.once("close", (code) =>
      resolveRun({ status: code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }),
    );
  });
}

beforeAll(() => {
  if (!existsSync(runtimePath)) {
    const built = spawnSync(process.execPath, ["run", "scripts/build.ts"], { cwd: repoRoot, encoding: "utf8" });
    expect(built.status).toBe(0);
  }
});

afterEach(async () => {
  while (spawnedProcs.length > 0) {
    try { spawnedProcs.pop()!.kill("SIGKILL"); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 80));
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("standalone dist/agy-seat-runtime.mjs bundle & plain Node.js lifecycle", () => {
  test("bundle exists, is < 350 KiB, has node shebang, zero TUI dependencies, and runs --version under plain node", async () => {
    expect(existsSync(runtimePath)).toBe(true);
    const size = statSync(runtimePath).size;
    expect(size).toBeGreaterThan(10 * 1024);
    expect(size).toBeLessThan(350 * 1024);

    const text = readFileSync(runtimePath, "utf8");
    expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(text).not.toContain("qrcode-terminal");
    expect(text).not.toContain("@inkjs/ui");

    const nodeProbe = spawnSync(nodeBin, ["-e", "process.stdout.write(String(typeof globalThis.Bun))"], { encoding: "utf8" });
    expect(nodeProbe.status).toBe(0);
    expect(nodeProbe.stdout.trim()).toBe("undefined");

    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    const root = makeTempDir("tako-seat-rt-ver-");
    const env = { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home"), TAKO_HOME: join(root, "tako") };

    const verRes = await runNodeRuntime(["--version"], env);
    expect(verRes.status).toBe(0);
    expect(verRes.stdout.trim()).toBe(`tako-agy-seat-runtime v${pkg.version}`);

    const prefixedVerRes = await runNodeRuntime(["agy", "seat", "-v"], env);
    expect(prefixedVerRes.status).toBe(0);
    expect(prefixedVerRes.stdout.trim()).toBe(`tako-agy-seat-runtime v${pkg.version}`);

    expect(resolveSeatDaemonCommand({}, [nodeBin, runtimePath, "start", "cli"], nodeBin)).toEqual([
      nodeBin,
      runtimePath,
      "_bridge-daemon",
    ]);
    expect(normalizeClientKind("desktop")).toBe("ide");
    expect(normalizeClientKind("hub")).toBe("hub");
    expect(normalizeClientKind("cli")).toBe("cli");
  });

  test("plain node executes full start -> proxy 200 -> hot switch -> reap & personal OAuth restore lifecycle", async () => {
    const root = makeTempDir("tako-seat-rt-e2e-");
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako-home");
    const ctrlDir = join(root, "ctrl");
    mkdirSync(ctrlDir, { recursive: true });

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
    const personalToken = JSON.stringify({
      token: { access_token: "ya29.personal-node-rt", refresh_token: "1//node-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "owner@personal.example",
      unified: true,
    });
    const personalSession = "personal-session-standalone-runtime-v1";
    writeFileSync(unifiedPath, personalToken, "utf8");
    writeFileSync(unifiedSessionPath, personalSession, "utf8");

    const mockAgyScript = writePlainNodeMockAgy(root, "mock-agy.mjs");
    const mockHubExecutable =
      process.platform === "win32"
        ? (() => {
            const mjs = writePlainNodeMockAgy(root, "mock-antigravity-hub.mjs");
            const cmd = join(root, "mock-antigravity-hub.cmd");
            writeFileSync(cmd, `@echo off\r\n"${nodeBin}" "${mjs}" %*\r\n`, "utf8");
            return cmd;
          })()
        : writePlainNodeMockAgy(root, "mock-antigravity-hub.mjs");
    const gw = await startMockSeatGateway();
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-standalone-node-user", TAKO_SEAT_GATEWAY_URL: gw.url, TAKO_NO_PAUSE_ON_ERROR: "1",
    };

    try {
      const child = spawn(
        nodeBin,
        [runtimePath, "agy", "seat", "start", "cli", "--restore-on-exit", "--bin", nodeBin, "--", mockAgyScript, ctrlDir, "win1"],
        { env: baseEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      spawnedProcs.push(child);
      const childExit = new Promise<number | null>((res) => child.once("exit", (code) => res(code)));

      const ready1 = await waitForFileJson<{ isBun: boolean; proxyUrl: string; initialStatus: number; initialBody: string }>(
        join(ctrlDir, "win1.ready.json"),
      );
      expect(ready1.isBun).toBe(false);
      expect(ready1.initialStatus).toBe(200);
      expect(JSON.parse(ready1.initialBody).account).toBe("seat-pool-a");
      expect(gw.acquireCount).toBe(1);

      const bridgeRec = readHomeSharedBridgeRecord(homeDir);
      expect(bridgeRec).not.toBeNull();
      expect(bridgeRec!.proxy_url).toBe(ready1.proxyUrl);
      const daemonPid = bridgeRec!.pid;
      expect(isPidAlive(daemonPid)).toBe(true);
      expect(readFileSync(unifiedPath, "utf8")).not.toBe(personalToken);

      // Prefix-less `start hub` reuses the exact same shared bridge daemon & lease under plain node
      const hubChild = spawn(
        nodeBin,
        [runtimePath, "start", "hub", "--restore-on-exit", "--bin", mockHubExecutable, "--", ctrlDir, "hub1"],
        { env: baseEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      spawnedProcs.push(hubChild);
      const hubExit = new Promise<number | null>((res) => hubChild.once("exit", (code) => res(code)));
      const hubReady = await waitForFileJson<{ argv: string[]; proxyUrl: string; initialStatus: number }>(
        join(ctrlDir, "hub1.ready.json"),
      );
      expect(hubReady.initialStatus).toBe(200);
      expect(hubReady.proxyUrl).toBe(ready1.proxyUrl);
      expect(hubReady.argv.slice(0, 2)).toEqual(["--subclient_type", "hub"]);
      expect(gw.acquireCount).toBe(1);

      // Hot-switch in-place under plain node
      const swRes = await runNodeRuntime(["agy", "seat", "switch", "seat-pool-b", "--json"], baseEnv);
      expect(swRes.status).toBe(0);
      expect(JSON.parse(swRes.stdout).account_code).toBe("seat-pool-b");
      expect(gw.switchCount).toBe(1);

      writeFileSync(join(ctrlDir, "win1.probe"), "/v1internal:after-switch", "utf8");
      const probeAfterSwitch = await waitForFileJson<{ ok: boolean; status: number; body: string }>(
        join(ctrlDir, "win1.probe.json"),
      );
      expect(probeAfterSwitch.ok).toBe(true);
      expect(probeAfterSwitch.status).toBe(200);
      expect(JSON.parse(probeAfterSwitch.body).account).toBe("seat-pool-b");

      // Close both windows -> daemon reaps cleanly and restores personal OAuth token & session files
      writeFileSync(join(ctrlDir, "hub1.stop"), "1", "utf8");
      expect(await hubExit).toBe(0);
      expect(isPidAlive(daemonPid)).toBe(true);

      writeFileSync(join(ctrlDir, "win1.stop"), "1", "utf8");
      expect(await childExit).toBe(0);

      await waitUntil(() => !isPidAlive(daemonPid), 5_000, "plain-node shared bridge daemon exit");
      expect(readHomeSharedBridgeRecord(homeDir)).toBeNull();
      expect(existsSync(seatLockPath(homeDir))).toBe(false);
      expect(readFileSync(unifiedPath, "utf8")).toBe(personalToken);
      expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);

      const restoreRes = await runNodeRuntime(["restore-personal", "--json"], baseEnv);
      expect(restoreRes.status).toBe(0);
      expect(JSON.parse(restoreRes.stdout).ok).toBe(true);
    } finally {
      await gw.close();
    }
  }, 20_000);
});
