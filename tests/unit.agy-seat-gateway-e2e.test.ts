import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SeatGatewayError,
  acquireSeat,
  buildSeatChildEnv,
  buildSeatReceipt,
  classifyUpstreamStatus,
  formatSeatError,
  getCarpoolHall,
  getMySeat,
  readSeatReceipt,
  releaseSeat,
  releaseSeatByReceipt,
  resolveSeatCredentials,
  switchSeat,
  verifySwitchReceipt,
  writePlaceholderTokens,
  writeSeatReceipt,
} from "../src/clients/agy-seat";
import { httpsViaConnectProxy } from "./helpers/agy-seat-proxy-helper";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("agy-seat classification, credentials, env stripping, and v1.0.1 gateway client", () => {
  test("classifyUpstreamStatus distinguishes switchable 429 quota exhaustion from protective gateway throttles & 403 codes", () => {
    expect(classifyUpstreamStatus({ host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 401, headers: {} }))
      .toEqual({ event: "reauth_required", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 403,
      headers: { "x-tako-seat-error-code": "SEAT_ACCESS_DENIED" },
    })).toEqual({ event: "access_denied", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:connectInstance", statusCode: 403,
      headers: { "x-tako-seat-error-code": "TAKO_SEAT_CLOUD_ISOLATED" },
    })).toEqual({ event: "cloud_isolated", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:streamGenerateContent", statusCode: 403,
      headers: { "x-tako-seat-error-code": "TAKO_QUOTA_EXHAUSTED" },
    })).toEqual({ event: "subscription_required", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:streamGenerateContent", statusCode: 403,
      headers: {}, body: JSON.stringify({ error: { code: 403, message: "TAKO_SEAT_SUBSCRIPTION_REQUIRED" } }),
    })).toEqual({ event: "subscription_required", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "aicode.googleapis.com", path: "/v1alpha:fetchConfig", statusCode: 403,
      headers: { "x-tako-seat-error-code": "UPSTREAM_FORBIDDEN" },
      body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "Caller does not have permission" } }),
    })).toEqual({ event: "", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "aicode.googleapis.com", path: "/v1alpha:fetchConfig", statusCode: 403, headers: {},
      body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "Caller does not have permission" } }),
    })).toEqual({ event: "", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 429,
      headers: { "x-tako-seat-switchable": "false", "x-tako-seat-error-code": "TAKO_CARPOOL_FAIR_SHARE_CAP" },
    })).toEqual({ event: "rate_limited", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 429,
      headers: { "x-tako-seat-switched": "true" },
    })).toEqual({ event: "quota_exhausted", canSwitch: false });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 429, headers: {},
      body: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } }),
    })).toEqual({ event: "quota_exhausted", canSwitch: true });
    expect(classifyUpstreamStatus({
      host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 429, headers: {},
      body: JSON.stringify({ error: { type: "tako_seat_error", message: "TAKO_EMPLOYEE_LOOP_COOLDOWN" } }),
    })).toEqual({ event: "rate_limited", canSwitch: false });
  });

  test("resolves Tako credentials, strips conflicting & raw Tako keys from child env, and formats v1.0.1 errors", () => {
    const dir = makeTempDir("tako-seat-cfg-");
    const takoHome = join(dir, ".tako");
    mkdirSync(takoHome, { recursive: true });
    writeFileSync(
      join(takoHome, "config.json"),
      JSON.stringify({ apiKey: "sk-main-key", agySeatGatewayUrl: "https://custom-seat.example.com/" }),
    );

    const c1 = resolveSeatCredentials({ env: { HOME: dir, TAKO_HOME: takoHome } });
    expect(c1.token).toBe("sk-main-key");
    expect(c1.gatewayUrl).toBe("https://custom-seat.example.com");

    const { env } = buildSeatChildEnv(
      {
        PATH: "/usr/bin",
        AGY_LLM_GATEWAY_URL: "http://127.0.0.1:18419",
        GOOGLE_GEMINI_BASE_URL: "https://tako.shiroha.tech",
        GEMINI_API_KEY: "old-key",
        TAKO_API_KEY: "sk-should-not-leak",
        TAKO_SEAT_API_KEY: "sk-seat-should-not-leak",
      },
      "http://127.0.0.1:54321",
      "/tmp/ca.crt",
    );
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:54321");
    expect(env.AGY_LLM_GATEWAY_URL).toBeUndefined();
    expect(env.TAKO_API_KEY).toBeUndefined();
    expect(env.TAKO_SEAT_API_KEY).toBeUndefined();

    expect(formatSeatError(new SeatGatewayError(403, "SEAT_ACCESS_DENIED", "denied"))).toContain("SEAT_ACCESS_DENIED");
    expect(formatSeatError(new SeatGatewayError(409, "SEAT_IN_USE", "busy"))).toContain("另一终端");
  });

  test("gateway client covers acquire, carpool hall, status, verified switch, release, and release-receipt", async () => {
    let lastReleaseBody = "";
    let lastReceiptBody = "";
    const mockSrv = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/v1/carpool/hall") {
          res.end(JSON.stringify({ access_policy: "hybrid", authenticated: false, plans: [], vehicles: [] }));
          return;
        }
        if (req.url === "/api/v1/leases/acquire") {
          res.end(JSON.stringify({
            lease_id: 9, provider: "gemini", lease_token: "ya29.tako-seat.abc",
            account_code: "ultra-3", account_email: "seat-u7@tako.local", max_seats: 3, auto_switch: true,
            slot_no: 1, expires_at: "2026-12-22T20:00:00Z", remain_quota: 500000, remain_cny: 1.0, reused_existing: false,
          }));
          return;
        }
        if (req.url?.startsWith("/api/v1/leases/me")) {
          res.end(JSON.stringify({ active: true, lease: { id: 9, slot_no: 1, account_code: "ultra-3" } }));
          return;
        }
        if (req.url === "/api/v1/leases/switch") {
          res.end(JSON.stringify({
            ok: true, switched: true, already_switched: false, account_code: "pro-02", remaining_pct: 95,
            lease: { id: 9, provider: "gemini", account_code: "pro-02", slot_no: 2 },
            switch_event: { lease_id: 9, from_account_code: "ultra-3", to_account_code: "pro-02", to_slot_no: 2 },
          }));
          return;
        }
        if (req.url === "/api/v1/leases/release") {
          lastReleaseBody = body;
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }
        if (req.url === "/api/v1/leases/release-receipt") {
          lastReceiptBody = body;
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((r) => mockSrv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(mockSrv.address() as AddressInfo).port}`;
    try {
      expect((await getCarpoolHall(base)).access_policy).toBe("hybrid");
      const acq = await acquireSeat(base, "sk-test", { client_kind: "agy-cli", client_os: "darwin", device_fingerprint: "fp-1" });
      expect(acq.lease_id).toBe(9);
      expect((await getMySeat(base, "sk-test", "gemini")).active).toBe(true);

      const sw = await switchSeat(base, "sk-test", {
        provider: "gemini", account_code: "auto", client_kind: "agy-cli",
        device_fingerprint: "fp-1", lease_token: acq.lease_token, from_account_code: "ultra-3",
      });
      expect(verifySwitchReceipt(sw, {
        provider: "gemini", expectedLeaseId: 9, fromAccountCode: "ultra-3", requireActualSwitch: true,
      })).toEqual({ accountCode: "pro-02", switched: true, alreadySwitched: false });

      expect((await releaseSeat(base, "sk-test", acq.lease_token)).released).toBe(true);
      expect(JSON.parse(lastReleaseBody).lease_token).toBe("ya29.tako-seat.abc");

      const relReceipt = await releaseSeatByReceipt(base, "sk-test", {
        provider: "gemini", device_fingerprint: "fp-1", expected_token_hash: "a".repeat(64),
      });
      expect(relReceipt.released).toBe(true);
      expect(JSON.parse(lastReceiptBody).expected_token_hash).toBe("a".repeat(64));
    } finally {
      await new Promise<void>((r) => mockSrv.close(() => r()));
    }
  });

  test("blackbox CLI E2E: bridge auto-switches on 429, manual switch works concurrently, release-receipt recovers failed exit release", async () => {
    const homeDir = makeTempDir("tako-seat-e2e-home-");
    const takoHome = join(homeDir, ".tako");
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(takoHome, { recursive: true });
    mkdirSync(cliDir, { recursive: true });

    const personalTok = JSON.stringify({
      token: { access_token: "ya29.personal-e2e", refresh_token: "1//04personal-e2e" },
      id_token_email: "owner@gmail.com",
    });
    writeFileSync(join(cliDir, "antigravity-oauth-token"), personalTok);
    writeFileSync(join(cliDir, "installation_id"), "personal-e2e-iid");

    let currentAcc = "ultra-3";
    let failNextRelease = true;
    let releasedByReceipt = false;
    let switchCount = 0;
    const autoSwitchTargets = ["pro-backup-01", "pro-after-manual-03"];
    const switchFromHistory: string[] = [];

    const mockGw = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/api/v1/leases/acquire") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            lease_id: 77, provider: "gemini", lease_token: "ya29.tako-seat.e2e-lease-77",
            account_code: currentAcc, account_email: "seat-u7@tako.local", installation_id: "cloud-e2e-iid",
            max_seats: 3, auto_switch: true, slot_no: 1, expires_at: "2026-12-23T00:00:00Z",
            remain_quota: 1_500_000, remain_cny: 1.0, reused_existing: false,
          }));
          return;
        }
        if (req.url === "/api/v1/leases/switch") {
          const parsed = JSON.parse(body || "{}");
          const prevAcc = currentAcc;
          if (parsed.from_account_code) switchFromHistory.push(String(parsed.from_account_code));
          if (parsed.account_code === "auto" && parsed.from_account_code && parsed.from_account_code !== currentAcc) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              ok: true, switched: false, already_switched: true, account_code: currentAcc,
              remaining_pct: 92, lease: { id: 77, provider: "gemini", account_code: currentAcc, slot_no: 2 }, switch_event: null,
            }));
            return;
          }
          currentAcc = parsed.account_code && parsed.account_code !== "auto"
            ? parsed.account_code
            : (autoSwitchTargets.shift() ?? "pro-fallback-99");
          switchCount++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            ok: true, switched: true, already_switched: false, account_code: currentAcc, remaining_pct: 92,
            lease: { id: 77, provider: "gemini", account_code: currentAcc, slot_no: 2 },
            switch_event: { lease_id: 77, from_account_code: prevAcc, to_account_code: currentAcc, to_slot_no: 2 },
          }));
          return;
        }
        if (req.url?.startsWith("/proxy/daily-cloudcode-pa.googleapis.com/")) {
          if (req.url.includes("trigger429")) {
            res.writeHead(429, {
              "Content-Type": "application/json",
              "X-Tako-Seat-Account": currentAcc,
              "X-Tako-Seat-Switchable": "true",
              "X-Tako-Seat-Error-Code": "UPSTREAM_QUOTA_EXHAUSTED",
            });
            res.end(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "quota reached" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json", "X-Tako-Seat-Account": currentAcc });
          res.end(JSON.stringify({ ok: true, account: currentAcc }));
          return;
        }
        if (req.url === "/api/v1/leases/release") {
          if (failNextRelease) {
            failNextRelease = false;
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: "transient gateway timeout" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }
        if (req.url === "/api/v1/leases/release-receipt") {
          const parsed = JSON.parse(body || "{}");
          if (parsed.provider === "gemini" && typeof parsed.expected_token_hash === "string" && parsed.expected_token_hash.length === 64) {
            releasedByReceipt = true;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, released: true }));
            return;
          }
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad receipt" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((r) => mockGw.listen(0, "127.0.0.1", r));
    const gwUrl = `http://127.0.0.1:${(mockGw.address() as AddressInfo).port}`;
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const childEnv = {
      ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-e2e-admin", TAKO_SEAT_GATEWAY_URL: gwUrl, TAKO_DEV: "1",
    };

    try {
      const bridgeProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "bridge", "--client", "cli", "--json", "--release-on-exit", "--restore-on-exit"],
        { env: childEnv, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );

      const reader = bridgeProc.stdout.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      const readNextEvent = async (): Promise<Record<string, unknown>> => {
        while (true) {
          const nl = buf.indexOf("\n");
          if (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (line.startsWith("{")) return JSON.parse(line);
            continue;
          }
          const { value, done } = await reader.read();
          if (done) throw new Error("bridge stdout closed early");
          buf += decoder.decode(value, { stream: true });
        }
      };

      const ready = await readNextEvent();
      expect(ready.event).toBe("ready");
      expect(ready.account_code).toBe("ultra-3");
      expect(ready.auto_switch).toBe(true);
      const proxyPort = Number(new URL(String(ready.proxy_url)).port);
      const caPem = readFileSync(String(ready.ca_cert_path), "utf8");

      const r429 = await httpsViaConnectProxy({
        proxyPort, targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?trigger429=1", method: "POST", caPem,
      });
      expect(r429.status).toBe(429);

      const switchedEv = await readNextEvent();
      expect(switchedEv.event).toBe("seat_switched");
      expect(switchedEv.source).toBe("client");
      expect(switchedEv.from_account_code).toBe("ultra-3");
      expect(switchedEv.to_account_code).toBe("pro-backup-01");
      expect(switchCount).toBe(1);

      const manualSwProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "switch", "pro-manual-02", "--json"],
        { env: childEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(await manualSwProc.exited).toBe(0);
      expect(JSON.parse(await new Response(manualSwProc.stdout).text()).account_code).toBe("pro-manual-02");

      const r429AfterManual = await httpsViaConnectProxy({
        proxyPort, targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?trigger429=1", method: "POST", caPem,
      });
      expect(r429AfterManual.status).toBe(429);

      const switchedAfterManualEv = await readNextEvent();
      expect(switchedAfterManualEv.event).toBe("seat_switched");
      expect(switchedAfterManualEv.source).toBe("client");
      expect(switchedAfterManualEv.switched).toBe(true);
      expect(switchedAfterManualEv.from_account_code).toBe("pro-manual-02");
      expect(switchedAfterManualEv.to_account_code).toBe("pro-after-manual-03");
      expect(switchFromHistory).toContain("pro-manual-02");

      const rAfter = await httpsViaConnectProxy({
        proxyPort, targetHost: "daily-cloudcode-pa.googleapis.com", path: "/v1internal:loadCodeAssist", caPem,
      });
      expect(rAfter.status).toBe(200);
      expect(JSON.parse(rAfter.body).account).toBe("pro-after-manual-03");

      bridgeProc.stdin.end();
      await bridgeProc.exited;
      const stderrText = await new Response(bridgeProc.stderr).text();
      expect(stderrText).toContain("自动归还席位失败");
      expect(readFileSync(join(cliDir, "antigravity-oauth-token"), "utf8")).toBe(personalTok);
      expect(readFileSync(join(cliDir, "installation_id"), "utf8")).toBe("personal-e2e-iid");
      expect(readSeatReceipt(homeDir)).not.toBeNull();

      const retryRelProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "release", "--json"],
        { env: childEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(await retryRelProc.exited).toBe(0);
      expect(JSON.parse(await new Response(retryRelProc.stdout).text())).toEqual({ ok: true, released: true });
      expect(releasedByReceipt).toBe(true);
      expect(readSeatReceipt(homeDir)).toBeNull();

      const blindRelProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "release", "--json"],
        { env: childEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(await blindRelProc.exited).toBe(1);
      expect(JSON.parse(await new Response(blindRelProc.stdout).text()).ok).toBe(false);
    } finally {
      await new Promise<void>((r) => mockGw.close(() => r()));
    }
  });

  test("restore-personal --forget-lease refuses foreign TAKO_HOME receipt and never reports forgot_lease: true", async () => {
    const homeDir = makeTempDir("tako-seat-forget-foreign-");
    const takoHomeA = join(homeDir, "cfg-a");
    const takoHomeB = join(homeDir, "cfg-b");
    const stateA = join(takoHomeA, "agy-seat");
    const stateB = join(takoHomeB, "agy-seat");
    mkdirSync(takoHomeA, { recursive: true });
    mkdirSync(takoHomeB, { recursive: true });

    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA, gatewayUrl: "https://seat.shiroha.tech", leaseToken: "ya29.tako-seat.owner-a-tok",
        takoToken: "sk-owner-a", clientKind: "agy-cli", deviceFingerprint: "fp-a", leaseId: 91, accountCode: "ultra-3",
      }),
    );
    writePlaceholderTokens(homeDir, stateB, "ya29.tako-seat.owner-b-tok", "b@tako.local");

    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const proc = Bun.spawn(
      [process.execPath, entryPath, "agy", "seat", "restore-personal", "--forget-lease", "--json"],
      {
        env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, TAKO_HOME: takoHomeB, TAKO_DEV: "1" },
        stdout: "pipe", stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(1);
    const parsed = JSON.parse(await new Response(proc.stdout).text()) as { ok: boolean; forgot_lease?: boolean };
    expect(parsed.ok).toBe(false);
    expect(parsed.forgot_lease).toBeUndefined();
    expect(readSeatReceipt(homeDir)?.lease_id).toBe(91);
  });
});
