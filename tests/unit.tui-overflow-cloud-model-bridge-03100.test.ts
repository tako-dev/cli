import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agySeatMenuArgs,
  isUnsupportedNativeAgyBareModelId,
} from "../src/clients/agy";
import {
  acquireSeatLock,
  readSeatLockInfo,
  seatLockPath,
} from "../src/clients/agy-seat/session";
import {
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
} from "../src/clients/agy-seat/shared-bridge";
import { parseSeatArgs } from "../src/clients/agy-seat/cli-args";
import {
  currentBridgeCliVersion,
  isSharedBridgeVersionOutdated,
  persistSharedBridgeRecord,
  readHomeSharedBridgeRecord,
  type SharedBridgeRecord,
} from "../src/clients/agy-seat/shared-bridge-state";
import { canonicalizeSeatPath, computeSeatOwnerHash } from "../src/clients/agy-seat/ownership";
import { sha256Hex, writePlaceholderTokens } from "../src/clients/agy-seat/tokens";
import { isPidAlive } from "../src/clients/agy-seat/session";
import { enterAlternateScreen, leaveAlternateScreen } from "../src/terminal-control";
import {
  buildLauncherFooterItems,
  computeLauncherLayout,
  selectLauncherFooterItems,
  sliceVisibleProjects,
} from "../src/ui/ink/views/LauncherChrome";
import { getDisplayWidth } from "../src/utils/display-width";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

afterEach(async () => {
  for (const srv of activeServers.splice(0)) {
    await new Promise<void>((r) => srv.close(() => r()));
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("v0.3.100 TUI overflow, footer width, layout & alternate screen", () => {
  test("selectLauncherFooterItems always fits within columns across 60/72/80/120 for zh/en and all focus modes", () => {
    for (const columns of [60, 72, 80, 120]) {
      for (const zh of [true, false]) {
        for (const focus of ["projects", "options", "search"] as const) {
          const items = buildLauncherFooterItems({
            focus,
            resumeUnsupported: false,
            agyModeActive: true,
            showProvider: true,
            seatAllowed: true,
            seatCloudActive: true,
            zh,
          });
          const { selected, separator } = selectLauncherFooterItems(items, columns);
          expect(selected.length).toBeGreaterThanOrEqual(2);
          const rendered = selected.map((i) => `${i.key} ${i.label}`).join(separator);
          expect(getDisplayWidth(rendered)).toBeLessThanOrEqual(Math.max(20, columns - 4));
          // Primary exit / back key stays present
          if (focus === "search") {
            expect(selected.some((i) => i.key === "Esc")).toBe(true);
          } else {
            expect(selected.some((i) => i.key === "Enter")).toBe(true);
            expect(selected.some((i) => i.key === "q")).toBe(true);
          }
        }
      }
    }
  });

  test("computeLauncherLayout compacts tabs and caps visible projects on short terminals", () => {
    const short80x18 = computeLauncherLayout({
      rows: 18,
      columns: 80,
      optionRowCount: 4,
      hasProviders: true,
      showInstallBanner: false,
      hasSeatNotice: false,
    });
    expect(short80x18.compactTabs).toBe(true);
    expect(short80x18.searchBoxVisible).toBe(true);
    // border(2) + header(1) + compactTabs(2) + search(1) + divider(1) + opts(4) + footer(1) + maxProjects <= 17
    const est80x18 = 2 + 1 + 2 + 1 + 1 + 4 + 1 + short80x18.maxProjects;
    expect(est80x18).toBeLessThanOrEqual(17);

    const short72x16 = computeLauncherLayout({
      rows: 16,
      columns: 72,
      optionRowCount: 4,
      hasProviders: true,
      showInstallBanner: false,
      hasSeatNotice: false,
    });
    expect(short72x16.compactTabs).toBe(true);
    const est72x16 = 2 + 1 + 2 + 1 + 1 + 4 + 1 + short72x16.maxProjects;
    expect(est72x16).toBeLessThanOrEqual(15);

    const tall = computeLauncherLayout({
      rows: 30,
      columns: 120,
      optionRowCount: 3,
      hasProviders: true,
      showInstallBanner: false,
      hasSeatNotice: false,
    });
    expect(tall.compactTabs).toBe(false);
    expect(tall.maxProjects).toBeGreaterThan(8);
  });

  test("sliceVisibleProjects keeps focused project inside visible window", () => {
    const items = ["p0", "p1", "p2", "p3", "p4", "p5"];
    expect(sliceVisibleProjects(items, 0, 2)).toEqual({ start: 0, items: ["p0", "p1"] });
    expect(sliceVisibleProjects(items, 4, 2)).toEqual({ start: 3, items: ["p3", "p4"] });
    expect(sliceVisibleProjects(items, 5, 2)).toEqual({ start: 4, items: ["p4", "p5"] });
    expect(sliceVisibleProjects(items, 1, 10)).toEqual({ start: 0, items });
  });

  test("alternate screen helpers emit sequences only for TTY streams", () => {
    const nonTtyWrites: string[] = [];
    const nonTty = { isTTY: false, write: (s: string) => nonTtyWrites.push(s) };
    expect(enterAlternateScreen(nonTty)).toBe(false);
    leaveAlternateScreen(nonTty);
    expect(nonTtyWrites).toEqual([]);

    const ttyWrites: string[] = [];
    const tty = { isTTY: true, write: (s: string) => ttyWrites.push(s) };
    expect(enterAlternateScreen(tty)).toBe(true);
    leaveAlternateScreen(tty);
    expect(ttyWrites[0]).toContain("\x1b[?1049h");
    expect(ttyWrites[1]).toContain("\x1b[?1049l");
  });
});

describe("v0.3.100 native agy bare model filtering", () => {
  test("recognizes unsupported bare proxy IDs and keeps suffixed native / custom IDs", () => {
    for (const bad of [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-argon",
      "gemini-helium",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]) {
      expect(isUnsupportedNativeAgyBareModelId(bad)).toBe(true);
      expect(agySeatMenuArgs(["--continue", "--model", bad, "--settings", "/tmp/x.json"])).toEqual([
        "--continue",
        "--settings",
        "/tmp/x.json",
      ]);
      expect(agySeatMenuArgs([`--model=${bad}`, "--sandbox"])).toEqual(["--sandbox"]);
    }

    for (const good of [
      "gemini-4-neon-xhigh",
      "gemini-4-neon-high",
      "gemini-4-carbon-medium",
      "gemini-helium-low",
      "claude-opus-5-5-high",
      "gemini-pro-orchestrator-neon",
      "my-custom-model",
    ]) {
      expect(isUnsupportedNativeAgyBareModelId(good)).toBe(false);
      expect(agySeatMenuArgs(["--model", good])).toEqual(["--model", good]);
    }
  });
});

describe("v0.3.100 shared bridge cli_version upgrade & stale lock cleanup", () => {
  test("isSharedBridgeVersionOutdated compares semantic versions cleanly", () => {
    expect(currentBridgeCliVersion({ VERSION: "dev" })).toBeUndefined();
    expect(currentBridgeCliVersion({ VERSION: "0.3.100" })).toBe("0.3.100");
    expect(isSharedBridgeVersionOutdated(undefined, "0.3.100")).toBe(true);
    expect(isSharedBridgeVersionOutdated("0.3.91", "0.3.100")).toBe(true);
    expect(isSharedBridgeVersionOutdated("0.3.99", "0.3.100")).toBe(true);
    expect(isSharedBridgeVersionOutdated("0.3.100", "0.3.100")).toBe(false);
    expect(isSharedBridgeVersionOutdated("0.3.101", "0.3.100")).toBe(false);
    expect(isSharedBridgeVersionOutdated("0.3.91", "dev")).toBe(false);
    expect(isSharedBridgeVersionOutdated(undefined, undefined)).toBe(false);
  });

  test("acquireSeatLock cleans corrupt/invalid-PID stale locks automatically", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "tako-stale-lock-"));
    tempDirs.push(homeDir);
    const lockPath = seatLockPath(homeDir);
    mkdirSync(dirname(lockPath), { recursive: true });

    // Corrupt lock older than 5s
    writeFileSync(lockPath, "{truncated", "utf8");
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockPath, oldTime, oldTime);
    const lock1 = acquireSeatLock(homeDir, { mode: "bridge" });
    expect(readSeatLockInfo(homeDir)?.pid).toBe(process.pid);
    lock1.release();

    // Dead PID lock
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, mode: "bridge" }), "utf8");
    const lock2 = acquireSeatLock(homeDir, { mode: "bridge" });
    expect(readSeatLockInfo(homeDir)?.pid).toBe(process.pid);
    lock2.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("attachOrStartSharedBridge upgrades idle legacy bridge without cli_version and preserves active bridge with valid lease", async () => {
    const root = mkdtempSync(join(tmpdir(), "tako-bridge-upgrade-"));
    tempDirs.push(root);
    const homeDir = join(root, "home");
    const takoHome = join(root, "tako");
    const stateDir = join(takoHome, "agy-seat");
    mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    let nextLeaseId = 500;
    const gw = http.createServer((req, res) => {
      const url = (req.url ?? "/").split("?")[0];
      res.setHeader("Content-Type", "application/json");
      if (url === "/api/v1/leases/me") {
        res.end(
          JSON.stringify({
            active: true,
            lease: {
              id: nextLeaseId,
              provider: "gemini",
              status: "active",
              account_code: "acct-up",
              expires_at: "2030-01-01T00:00:00Z",
            },
          }),
        );
        return;
      }
      if (url === "/api/v1/leases/acquire") {
        nextLeaseId += 1;
        res.end(
          JSON.stringify({
            lease_id: nextLeaseId,
            lease_token: `ya29.tako-seat.lease-${nextLeaseId}`,
            account_code: "acct-up",
            account_email: "acct@example.com",
            slot_no: 1,
            max_seats: 4,
            auto_switch: true,
            remain_cny: 100,
            expires_at: "2030-01-01T00:00:00Z",
          }),
        );
        return;
      }
      if (url === "/api/v1/leases/release") {
        res.end(JSON.stringify({ ok: true, released: true }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
    activeServers.push(gw);
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", () => r()));
    const gwUrl = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;

    // Write matching placeholder token via real helper so inspectSharedBridge sees healthy legacy bridge
    const legacyToken = `ya29.tako-seat.lease-${nextLeaseId}`;
    const legacyHash = sha256Hex(legacyToken);
    writePlaceholderTokens(homeDir, canonicalizeSeatPath(stateDir, homeDir), legacyToken, "acct@example.com");

    // 1. Mock an active (active_sessions = 1) old bridge -> must REUSE, not kill
    let forceShutdownCalls = 0;
    let attachCalls = 0;
    let activeSessions = 1;
    const legacyBridge = http.createServer((req, res) => {
      const url = (req.url ?? "/").split("?")[0];
      res.setHeader("Content-Type", "application/json");
      if (url === "/health") {
        res.end(
          JSON.stringify({
            ok: true,
            ready: true,
            instance_id: "legacy-inst",
            pid: process.pid,
            owner: computeSeatOwnerHash(canonicalizeSeatPath(stateDir, homeDir), homeDir),
            state_dir: canonicalizeSeatPath(stateDir, homeDir),
            gateway: sha256Hex(gwUrl),
            identity: sha256Hex("sk-up-user"),
            proxy_url: "http://127.0.0.1:19999",
            control_port: (legacyBridge.address() as AddressInfo).port,
            ca_cert_path: "",
            ca_bundle_path: "",
            lease_id: nextLeaseId,
            lease_token_hash: legacyHash,
            account_code: "acct-up",
            account_email: "acct@example.com",
            slot_no: 1,
            auto_switch: true,
            remain_cny: 100,
            personal_backed_up: false,
            active_sessions: activeSessions,
          }),
        );
        return;
      }
      if (url === "/attach") {
        attachCalls += 1;
        res.end(
          JSON.stringify({
            ok: true,
            session_id: "sess-1",
            active_window_count: 2,
            bridge: legacyRecord,
          }),
        );
        return;
      }
      if (url === "/shutdown") {
        forceShutdownCalls += 1;
        res.end(JSON.stringify({ ok: true, active_sessions: 0, shutting_down: true }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    activeServers.push(legacyBridge);
    await new Promise<void>((r) => legacyBridge.listen(0, "127.0.0.1", () => r()));

    const legacyRecord: SharedBridgeRecord = {
      version: 1,
      instance_id: "legacy-inst",
      pid: process.pid,
      owner: computeSeatOwnerHash(canonicalizeSeatPath(stateDir, homeDir), homeDir),
      state_dir: canonicalizeSeatPath(stateDir, homeDir),
      gateway: sha256Hex(gwUrl),
      identity: sha256Hex("sk-up-user"),
      device_fingerprint: "dev-fp-1",
      proxy_url: "http://127.0.0.1:19999",
      control_port: (legacyBridge.address() as AddressInfo).port,
      bridge_secret: "secret-legacy",
      ca_cert_path: "",
      ca_bundle_path: "",
      lease_id: nextLeaseId,
      lease_token_hash: legacyHash,
      account_code: "acct-up",
      account_email: "acct@example.com",
      slot_no: 1,
      auto_switch: true,
      remain_cny: 100,
      personal_backed_up: false,
      started_at: "2026-12-01T00:00:00Z",
    };
    persistSharedBridgeRecord(homeDir, canonicalizeSeatPath(stateDir, homeDir), legacyRecord);

    const creds = {
      token: "sk-up-user",
      tokenSource: "test",
      gatewayUrl: gwUrl,
      takoDir: takoHome,
      homeDir,
      stateDir,
    };

    const reused = await attachOrStartSharedBridge(
      creds,
      parseSeatArgs(["start", "cli", "--restore-on-exit"]),
      "cli",
      { currentCliVersion: "0.3.100" },
    );
    expect(reused.reusedSharedBridge).toBe(true);
    expect(attachCalls).toBe(1);
    expect(forceShutdownCalls).toBe(0);

    // 2. Legacy bridge with active_sessions = undefined must NOT be killed either
    let omitActiveSessions = true;
    activeSessions = 0;
    const origHealthEnd = legacyBridge.listeners("request")[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
    legacyBridge.removeAllListeners("request");
    legacyBridge.on("request", (req, res) => {
      if ((req.url ?? "/").split("?")[0] === "/health" && omitActiveSessions) {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            ready: true,
            instance_id: "legacy-inst",
            pid: process.pid,
            owner: computeSeatOwnerHash(canonicalizeSeatPath(stateDir, homeDir), homeDir),
            state_dir: canonicalizeSeatPath(stateDir, homeDir),
            gateway: sha256Hex(gwUrl),
            identity: sha256Hex("sk-up-user"),
            proxy_url: "http://127.0.0.1:19999",
            control_port: (legacyBridge.address() as AddressInfo).port,
            ca_cert_path: "",
            ca_bundle_path: "",
            lease_id: nextLeaseId,
            lease_token_hash: legacyHash,
            account_code: "acct-up",
            account_email: "acct@example.com",
            slot_no: 1,
            auto_switch: true,
            remain_cny: 100,
            personal_backed_up: false,
          }),
        );
        return;
      }
      origHealthEnd(req, res);
    });
    const reusedUnknownSessions = await attachOrStartSharedBridge(
      creds,
      parseSeatArgs(["start", "cli", "--restore-on-exit"]),
      "cli",
      { currentCliVersion: "0.3.100" },
    );
    expect(reusedUnknownSessions.reusedSharedBridge).toBe(true);
    expect(forceShutdownCalls).toBe(0);
    expect(attachCalls).toBe(2);

    // 3. Now make old bridge explicitly idle (active_sessions = 0) -> must force-shutdown and spawn fresh bridge
    omitActiveSessions = false;
    activeSessions = 0;
    const prevEnvVersion = process.env.VERSION;
    process.env.VERSION = "0.3.100";
    try {
      const upgraded = await attachOrStartSharedBridge(
        creds,
        parseSeatArgs(["start", "cli", "--restore-on-exit"]),
        "cli",
        { currentCliVersion: "0.3.100" },
      );
      expect(forceShutdownCalls).toBe(1);
      expect(upgraded.reusedSharedBridge).toBe(false);
      expect(upgraded.bridge.cli_version).toBe("0.3.100");
      expect(readHomeSharedBridgeRecord(homeDir)?.cli_version).toBe("0.3.100");
      await detachSharedBridgeSession(upgraded, { forceRestore: true });
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && isPidAlive(upgraded.bridge.pid)) {
        await new Promise<void>((r) => setTimeout(r, 40));
      }
    } finally {
      if (prevEnvVersion === undefined) delete process.env.VERSION;
      else process.env.VERSION = prevEnvVersion;
    }
  });

  test("built bundle statically inlines package.json version for currentBridgeCliVersion", async () => {
    const repoRoot = join(import.meta.dir, "..");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    const result = await Bun.build({
      entrypoints: [join(repoRoot, "src", "clients", "agy-seat", "shared-bridge-state.ts")],
      target: "bun",
      minify: true,
      define: {
        "process.env.VERSION": JSON.stringify(pkg.version),
      },
    });
    expect(result.success).toBe(true);
    const bundled = await Promise.all(result.outputs.map((o) => o.text()));
    const combined = bundled.join("\n");
    expect(combined).toContain(JSON.stringify(pkg.version));
    expect(combined).not.toMatch(/function\s+\w+\([^)]*=\s*process\.env\)\s*\{[^}]*\.VERSION/);
  });

  test("start-runner does not wipe terminal scrollback with \\x1b[3J", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "clients", "agy-seat", "start-runner.ts"), "utf8");
    expect(src).not.toContain("\\x1b[3J");
    expect(src).toContain("正在连接 tako 云端坐席并核验租约");
  });
});

describe("v0.3.100 install.ps1 PowerShell 5.1 safety", () => {
  test("install.ps1 contains only ASCII characters and enforces TLS 1.2+", () => {
    const content = readFileSync(join(import.meta.dir, "..", "install.ps1"), "utf8");
    const nonAscii = [...content].filter((ch) => ch.charCodeAt(0) > 127);
    expect(nonAscii).toEqual([]);
    expect(content).toContain("SecurityProtocolType]::Tls12");
    expect(content).toContain("registry.npmmirror.com");
  });
});
