import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import tls from "node:tls";
import { startSeatLocalBridge } from "../src/clients/agy-seat/bridge";
import { SeatLocalCA } from "../src/clients/agy-seat/ca";
import { parseSeatArgs, printSeatHelp } from "../src/clients/agy-seat/cli-args";
import type { ResolvedSeatCredentials } from "../src/clients/agy-seat/gateway-client";
import { buildResidentDeviceFingerprint, startResidentSeatDaemon, type ResidentSeatDaemonHandle } from "../src/clients/agy-seat/resident-daemon";
import { acquireSeatLock } from "../src/clients/agy-seat/session";
import { PLACEHOLDER_ACCESS_PREFIX, tokenPaths } from "../src/clients/agy-seat/storage";

const tempDirs: string[] = [];
const handles: ResidentSeatDaemonHandle[] = [];
const servers: http.Server[] = [];

function makeTempDir(prefix = "tako-daemon-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return new Promise<number>((res, rej) => {
    const srv = net.createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as net.AddressInfo;
      srv.close(() => res(addr.port));
    });
  });
}

async function httpGetJson(port: number, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((res, rej) => {
    const req = http.get({ hostname: "127.0.0.1", port, path, headers: { Connection: "close" } }, (resp) => {
      const chunks: Buffer[] = [];
      resp.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      resp.on("end", () => res({ status: resp.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }));
    });
    req.on("error", rej);
  });
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 4_000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error("Timed out waiting for condition");
}

function makeCreds(homeDir: string, gatewayUrl: string, token = ""): ResolvedSeatCredentials {
  return { token, tokenSource: token ? "flag:--token" : "none", gatewayUrl, takoDir: join(homeDir, ".tako"), homeDir, stateDir: join(homeDir, ".tako", "agy-seat") };
}

function makeLeaseResp(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    lease_id: 101,
    provider: "gemini",
    lease_token: `${PLACEHOLDER_ACCESS_PREFIX}lease-token-secret-1`,
    account_code: "acct-alpha",
    account_email: "alpha@example.com",
    account_tier: "ultra",
    remaining_quota_pct: 96.1,
    slot_no: 1,
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    remain_quota: 100000,
    remain_cny: 12.5,
    reused_existing: false,
    ...overrides,
  };
}

async function sendViaBridge(port: number, caCertPath: string): Promise<number> {
  return new Promise<number>((res, rej) => {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write("CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com:443\r\n\r\n");
    });
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (!buf.includes("\r\n\r\n")) return;
      sock.removeAllListeners("data");
      const tlsSock = tls.connect({ socket: sock, ca: readFileSync(caCertPath), servername: "daily-cloudcode-pa.googleapis.com" }, () => {
        tlsSock.write("GET /v1/models HTTP/1.1\r\nHost: daily-cloudcode-pa.googleapis.com\r\nConnection: close\r\n\r\n");
      });
      let respText = "";
      tlsSock.on("data", (c) => { respText += c.toString("utf8"); });
      tlsSock.on("end", () => res(Number(respText.match(/^HTTP\/1\.\d (\d+)/)?.[1] ?? 0)));
      tlsSock.on("error", rej);
    });
    sock.on("error", rej);
  });
}

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.shutdown("test-cleanup").catch(() => {});
  while (servers.length > 0) await new Promise<void>((r) => servers.pop()!.close(() => r()));
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("agy-seat resident daemon CLI args & help", () => {
  it("parses all resident daemon flags, validates bounds, and prints help", () => {
    const parsed = parseSeatArgs([
      "--profile", "hq-agy", "--port", "18795", "--state-dir", "/tmp/s", "--status-file", "/tmp/s/st.json",
      "--token-file", "/tmp/tok", "--invite-file", "/tmp/inv", "--placeholder-home", "/tmp/home",
      "--placeholder-email", "bot@shiroha.tech", "--no-placeholders", "--keep-alive", "--daemon",
      "--renew-interval-ms", "60000", "--retry-interval-ms", "5000", "--heartbeat-ms", "2000",
    ]);
    expect(parsed).toMatchObject({
      profile: "hq-agy", port: 18795, stateDir: "/tmp/s", statusFile: "/tmp/s/st.json",
      tokenFile: "/tmp/tok", inviteFile: "/tmp/inv", placeholderHome: "/tmp/home",
      placeholderEmail: "bot@shiroha.tech", noPlaceholders: true, keepAlive: true, daemon: true,
      renewIntervalMs: 60000, retryIntervalMs: 5000, heartbeatMs: 2000,
    });
    expect(parseSeatArgs(["--port", "0"]).port).toBe(0);
    expect(parseSeatArgs(["--port", "65535"]).port).toBe(65535);
    for (const bad of [["--port", "65536"], ["--port", "-1"], ["--port", "abc"], ["--port"], ["--renew-interval-ms", "0"], ["--retry-interval-ms", "-5"], ["--heartbeat-ms", "xyz"]]) {
      expect(() => parseSeatArgs(bad)).toThrow();
    }
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
    try { printSeatHelp(); } finally { console.log = origLog; }
    const help = lines.join("\n");
    for (const flag of ["--profile", "--port", "--state-dir", "--token-file", "--invite-file", "--no-placeholders", "--keep-alive", "--daemon"]) {
      expect(help).toContain(flag);
    }
  });
});

describe("startSeatLocalBridge resident enhancements", () => {
  it("supports bindPort, health aliases ignoring query string, and open socket count", async () => {
    const ca = SeatLocalCA.loadOrCreate(join(makeTempDir(), "ca"));
    const port = await getFreePort();
    const bridge = await startSeatLocalBridge({
      gatewayUrl: "http://127.0.0.1:9",
      ca,
      bindPort: port,
      getHealthSnapshot: () => ({ ok: true, managed_by: "tako-cli", custom: 42 }),
    });
    try {
      expect(bridge.port).toBe(port);
      expect(typeof bridge.getOpenSocketsCount()).toBe("number");
      const r1 = await httpGetJson(port, "/__tako_seat_health?foo=bar");
      const r2 = await httpGetJson(port, "/__seat_bridge_health?ts=123");
      expect(r1.status).toBe(200);
      expect(r1.body.managed_by).toBe("tako-cli");
      expect(r2.status).toBe(200);
      expect(r2.body.custom).toBe(42);
    } finally {
      await bridge.close();
    }
  });
});

describe("startResidentSeatDaemon lifecycle & resilience", () => {
  it("binds fixed port, writes full status.json, exposes health, never leaks secrets, and keeps placeholders on shutdown", async () => {
    const home = makeTempDir();
    const stateDir = join(home, "state-hq");
    const tokenFile = join(home, "token.txt");
    const inviteFile = join(home, "invite.txt");
    const secretToken = "sk-super-secret-tako-api-key-123456";
    const secretInvite = "INV-SECRET-9999";
    const secretLease = `${PLACEHOLDER_ACCESS_PREFIX}ultra-secret-lease-xyz`;
    writeFileSync(tokenFile, `  ${secretToken}\n`, { mode: 0o600 });
    writeFileSync(inviteFile, `${secretInvite}\n`, { mode: 0o600 });

    let capturedAuth = "";
    let capturedInvite = "";
    let released = false;
    const logs: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/api/v1/leases/acquire")) {
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        capturedInvite = String((JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>).invite_code ?? "");
        return new Response(JSON.stringify(makeLeaseResp({ lease_token: secretLease })), { status: 200 });
      }
      if (url.endsWith("/api/v1/leases/release")) {
        released = true;
        return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const port = await getFreePort();
    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--profile", "hq-agy", "--port", String(port), "--state-dir", stateDir, "--token-file", tokenFile, "--invite-file", inviteFile, "--placeholder-email", "hq@shiroha.tech"]),
      makeCreds(home, "http://127.0.0.1:9"),
      { fetchFn: mockFetch, registerSignals: false, log: (m) => logs.push(m) },
    );
    handles.push(handle);

    expect(handle.port).toBe(port);
    expect(capturedAuth).toBe(`Bearer ${secretToken}`);
    expect(capturedInvite).toBe(secretInvite);

    const statusRaw = readFileSync(handle.statusFile, "utf8");
    const status = JSON.parse(statusRaw) as Record<string, unknown>;
    for (const key of [
      "ok", "ready", "pid", "cli_version", "managed_by", "profile", "proxy_url", "ca_cert", "ca_bundle",
      "account_code", "account_tier", "remaining_quota_pct", "expires_at", "switches_observed", "open_sockets", "last_error", "uptime_sec", "updated_at",
    ]) expect(status).toHaveProperty(key);
    expect(status).toMatchObject({ ok: true, ready: true, managed_by: "tako-cli", profile: "hq-agy", proxy_url: `http://127.0.0.1:${port}`, account_code: "acct-alpha", account_tier: "ultra", remaining_quota_pct: 96.1, last_error: "" });
    expect(existsSync(String(status.ca_cert))).toBe(true);
    expect(existsSync(String(status.ca_bundle))).toBe(true);

    const healthRaw = JSON.stringify((await httpGetJson(port, "/__seat_bridge_health?check=1")).body);
    for (const secret of [secretToken, secretInvite, secretLease]) {
      expect(statusRaw).not.toContain(secret);
      expect(healthRaw).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
    }
    if (process.platform !== "win32") {
      expect(statSync(handle.leaseFile).mode & 0o777).toBe(0o600);
    }

    const p = tokenPaths(home, stateDir);
    const cli = JSON.parse(readFileSync(p.cliTokenPath, "utf8")) as Record<string, any>;
    const unified = JSON.parse(readFileSync(p.cliUnifiedTokenPath, "utf8")) as Record<string, any>;
    const hub = JSON.parse(readFileSync(p.hubTokenPath, "utf8")) as Record<string, any>;
    expect(cli.id_token_email).toBe("hq@shiroha.tech");
    expect(cli.auth_method).toBe("consumer");
    expect(cli.token.expiry).toBe("2099-01-01T00:00:00Z");
    expect(cli.token.expires_in).toBe(3599);
    expect(unified.unified).toBe(true);
    expect(hub.token.access_token.startsWith(PLACEHOLDER_ACCESS_PREFIX)).toBe(true);

    await handle.shutdown("SIGTERM");
    handles.pop();
    expect(released).toBe(true);
    expect(existsSync(handle.leaseFile)).toBe(false);
    expect((JSON.parse(readFileSync(handle.statusFile, "utf8")) as Record<string, unknown>).ready).toBe(false);
    expect(existsSync(p.cliTokenPath)).toBe(true);
    expect(existsSync(p.cliUnifiedTokenPath)).toBe(true);
    expect(existsSync(p.hubTokenPath)).toBe(true);
  });

  it("handles missing token-file gracefully, retries on hot-written token, and redacts errors", async () => {
    const home = makeTempDir();
    const tokenFile = join(home, "dynamic-token");
    const hotToken = "sk-hot-rotated-token-987654";
    let calls = 0;
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/v1/leases/acquire")) {
        calls += 1;
        if (calls === 1) return new Response(JSON.stringify({ error: `bad key ${hotToken}` }), { status: 500 });
        expect(String((init?.headers as Record<string, string>)?.Authorization ?? "")).toBe(`Bearer ${hotToken}`);
        return new Response(JSON.stringify(makeLeaseResp()), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
    }) as typeof fetch;

    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--state-dir", join(home, "state"), "--token-file", tokenFile, "--retry-interval-ms", "80", "--heartbeat-ms", "100"]),
      makeCreds(home, "http://127.0.0.1:9"),
      { fetchFn: mockFetch, registerSignals: false, log: () => {} },
    );
    handles.push(handle);
    expect(handle.getStatusSnapshot()).toMatchObject({ ready: false, last_error: "MISSING_TAKO_TOKEN" });

    writeFileSync(tokenFile, hotToken, { mode: 0o600 });
    await waitFor(() => calls >= 1, 2_000);
    expect(handle.getStatusSnapshot().last_error).not.toContain(hotToken);
    await waitFor(() => handle.getStatusSnapshot().ready === true, 2_000);
    expect(handle.getStatusSnapshot().last_error).toBe("");
  });

  it("reuses persisted lease.json on restart, retries once on 409, and clears lease.json on 403", async () => {
    const home = makeTempDir();
    const stateDir = join(home, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const oldLeaseToken = `${PLACEHOLDER_ACCESS_PREFIX}persisted-old-lease`;
    writeFileSync(join(stateDir, "lease.json"), JSON.stringify({
      lease_token: oldLeaseToken, lease_id: 55, account_code: "acct-old",
      expires_at: new Date(Date.now() + 3600_000).toISOString(), updated_at: new Date().toISOString(),
    }), { mode: 0o600 });

    const seenLeaseTokens: Array<string | undefined> = [];
    let mode: "409-then-ok" | "403" = "409-then-ok";
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/v1/leases/acquire")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenLeaseTokens.push(typeof body.lease_token === "string" ? body.lease_token : undefined);
        if (mode === "409-then-ok" && seenLeaseTokens.length === 1) return new Response(JSON.stringify({ error: "SEAT_IN_USE", code: "SEAT_IN_USE" }), { status: 409 });
        if (mode === "403") return new Response(JSON.stringify({ error: "SEAT_ACCESS_DENIED", code: "SEAT_ACCESS_DENIED" }), { status: 403 });
        return new Response(JSON.stringify(makeLeaseResp({ lease_token: oldLeaseToken, account_code: "acct-reused" })), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
    }) as typeof fetch;

    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--state-dir", stateDir, "--no-placeholders"]),
      makeCreds(home, "http://127.0.0.1:9", "sk-test-token"),
      { fetchFn: mockFetch, registerSignals: false, log: () => {} },
    );
    handles.push(handle);
    expect(seenLeaseTokens).toEqual([oldLeaseToken, oldLeaseToken]);
    expect(handle.getStatusSnapshot()).toMatchObject({ ready: true, account_code: "acct-reused" });
    expect(existsSync(handle.leaseFile)).toBe(true);

    mode = "403";
    expect(await handle.ensureLease({ force: true })).toBe(false);
    expect(existsSync(handle.leaseFile)).toBe(false);
    expect(handle.getStatusSnapshot().ready).toBe(false);
  });

  it("normalizes placeholder files, protects personal OAuth tokens (even without email), and skips healthy ones", async () => {
    const home = makeTempDir();
    const stateDir = join(home, "state");
    const p = tokenPaths(home, stateDir);
    mkdirSync(dirname(p.cliTokenPath), { recursive: true, mode: 0o700 });
    writeFileSync(p.cliTokenPath, "{not-json", { mode: 0o600 });
    // Placeholder missing unified/expires_in -> must normalize
    writeFileSync(p.cliUnifiedTokenPath, JSON.stringify({ token: { access_token: `${PLACEHOLDER_ACCESS_PREFIX}old`, expiry: "2099-01-01T00:00:00Z" }, id_token_email: "old@shiroha.tech" }), { mode: 0o600 });
    // Real personal OAuth token without id_token_email -> must be protected and untouched
    const personalRaw = JSON.stringify({ token: { access_token: "ya29.personal-oauth-no-email" }, auth_method: "consumer" });
    writeFileSync(p.hubTokenPath, personalRaw, { mode: 0o600 });

    const mockFetch = (async (url: string | URL | Request) =>
      String(url).endsWith("/api/v1/leases/acquire")
        ? new Response(JSON.stringify(makeLeaseResp({ account_email: "lease@example.com" })), { status: 200 })
        : new Response(JSON.stringify({ ok: true, released: true }), { status: 200 })) as typeof fetch;

    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--state-dir", stateDir]),
      makeCreds(home, "http://127.0.0.1:9", "sk-test"),
      { fetchFn: mockFetch, env: { HQ_AGY_ALLOWED_EMAILS: "allow1@shiroha.tech, allow2@shiroha.tech" }, registerSignals: false, log: () => {} },
    );
    handles.push(handle);

    const cli = JSON.parse(readFileSync(p.cliTokenPath, "utf8")) as Record<string, any>;
    const unified = JSON.parse(readFileSync(p.cliUnifiedTokenPath, "utf8")) as Record<string, any>;
    expect(cli.id_token_email).toBe("allow1@shiroha.tech");
    expect("unified" in cli).toBe(false);
    expect(unified.unified).toBe(true);
    expect(unified.token.expires_in).toBe(3599);
    expect(unified.auth_method).toBe("consumer");
    expect(readFileSync(p.hubTokenPath, "utf8")).toBe(personalRaw);

    const past = new Date("2024-01-01T00:00:00Z");
    utimesSync(p.cliTokenPath, past, past);
    handle.ensurePlaceholders();
    expect(statSync(p.cliTokenPath).mtimeMs).toBe(past.getTime());
  });

  it("releases late in-flight acquire on shutdown without writing lease.json or ready=true", async () => {
    const home = makeTempDir();
    const stateDir = join(home, "state");
    let acquireCalls = 0;
    const releasedTokens: string[] = [];
    let releaseLateAcquire!: () => void;
    const lateAcquireGate = new Promise<void>((r) => { releaseLateAcquire = r; });

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/api/v1/leases/acquire")) {
        acquireCalls += 1;
        if (acquireCalls === 1) return new Response(JSON.stringify(makeLeaseResp({ lease_token: `${PLACEHOLDER_ACCESS_PREFIX}first` })), { status: 200 });
        await lateAcquireGate;
        return new Response(JSON.stringify(makeLeaseResp({ lease_token: `${PLACEHOLDER_ACCESS_PREFIX}late-second` })), { status: 200 });
      }
      if (String(url).endsWith("/api/v1/leases/release")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (typeof body.lease_token === "string") releasedTokens.push(body.lease_token);
        return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--state-dir", stateDir, "--no-placeholders"]),
      makeCreds(home, "http://127.0.0.1:9", "sk-test"),
      { fetchFn: mockFetch, registerSignals: false, reacquireCooldownMs: 0, log: () => {} },
    );
    handles.push(handle);

    const pending = handle.ensureLease({ force: true, invalidateCurrent: true });
    await waitFor(() => acquireCalls === 2, 1_000);
    const shuttingDown = handle.shutdown("SIGTERM");
    releaseLateAcquire();
    expect(await pending).toBe(false);
    await shuttingDown;
    handles.pop();

    expect(releasedTokens).toContain(`${PLACEHOLDER_ACCESS_PREFIX}late-second`);
    expect(existsSync(handle.leaseFile)).toBe(false);
    expect((JSON.parse(readFileSync(handle.statusFile, "utf8")) as Record<string, unknown>).ready).toBe(false);
  });

  it("reacquires singleflight on 401/503 lease-invalid markers and counts gateway seat switches", async () => {
    const home = makeTempDir();
    let mode: "ok" | "switch" | "503-expired" | "401-expired" = "ok";
    const upstreamAuths: string[] = [];
    const mockGateway = http.createServer((req, res) => {
      upstreamAuths.push(String(req.headers.authorization ?? ""));
      if (mode === "switch") {
        res.writeHead(200, { "Content-Type": "application/json", "X-Tako-Seat-Account": "acct-beta", "X-Tako-Seat-Switched": "true" });
        return res.end("{}");
      }
      if (mode === "503-expired") {
        res.writeHead(503, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "TAKO_ACCOUNT_NOT_ACTIVE_REACQUIRE_SEAT" }));
      }
      if (mode === "401-expired") {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "TAKO_SEAT_LEASE_EXPIRED_OR_REVOKED" }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    servers.push(mockGateway);
    await new Promise<void>((r) => mockGateway.listen(0, "127.0.0.1", () => r()));
    const gwPort = (mockGateway.address() as net.AddressInfo).port;

    let acquireCount = 0;
    let acquireCompleted = 0;
    const mockFetch = (async (url: string | URL | Request) => {
      if (String(url).endsWith("/api/v1/leases/acquire")) {
        acquireCount += 1;
        const seq = acquireCount;
        await new Promise((r) => setTimeout(r, 40));
        acquireCompleted = seq;
        return new Response(JSON.stringify(makeLeaseResp({ lease_id: 200 + seq, lease_token: `${PLACEHOLDER_ACCESS_PREFIX}tok-${seq}` })), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
    }) as typeof fetch;

    const handle = await startResidentSeatDaemon(
      parseSeatArgs(["--state-dir", join(home, "state"), "--no-placeholders"]),
      makeCreds(home, `http://127.0.0.1:${gwPort}`, "sk-test"),
      { fetchFn: mockFetch, registerSignals: false, reacquireCooldownMs: 500, log: () => {} },
    );
    handles.push(handle);

    mode = "switch";
    expect(await sendViaBridge(handle.port, handle.caCertPath)).toBe(200);
    expect(handle.getStatusSnapshot()).toMatchObject({ account_code: "acct-beta", switches_observed: 1 });

    mode = "503-expired";
    await Promise.all([sendViaBridge(handle.port, handle.caCertPath), sendViaBridge(handle.port, handle.caCertPath)]);
    await waitFor(() => acquireCompleted === 2 && handle.getStatusSnapshot().ready === true, 3_000);
    expect(acquireCount).toBe(2);

    // Immediate repeated 401 within cooldown must NOT storm /api/v1/leases/acquire
    mode = "401-expired";
    expect(await sendViaBridge(handle.port, handle.caCertPath)).toBe(401);
    expect(acquireCount).toBe(2);

    await new Promise((r) => setTimeout(r, 550));
    expect(await sendViaBridge(handle.port, handle.caCertPath)).toBe(401);
    await waitFor(() => acquireCompleted === 3 && handle.getStatusSnapshot().ready === true, 3_000);

    mode = "ok";
    expect(await sendViaBridge(handle.port, handle.caCertPath)).toBe(200);
    expect(upstreamAuths[upstreamAuths.length - 1]).toBe(`Bearer ${PLACEHOLDER_ACCESS_PREFIX}tok-3`);
  });

  it("does not acquire ~/.gemini/.tako-seat-gemini.lock and separates fingerprints by profile", async () => {
    const home = makeTempDir();
    const lock = acquireSeatLock(home);
    try {
      const fp1 = buildResidentDeviceFingerprint("hq-agy", home);
      const fp2 = buildResidentDeviceFingerprint("steward", home);
      expect(fp1).not.toBe(fp2);
      expect(fp1).toMatch(/^hw-[0-9a-f]{32}$/);
      expect(fp2).toMatch(/^hw-[0-9a-f]{32}$/);

      const mockFetch = (async (url: string | URL | Request) =>
        String(url).endsWith("/api/v1/leases/acquire")
          ? new Response(JSON.stringify(makeLeaseResp()), { status: 200 })
          : new Response(JSON.stringify({ ok: true, released: true }), { status: 200 })) as typeof fetch;

      const h1 = await startResidentSeatDaemon(parseSeatArgs(["--profile", "hq-agy", "--state-dir", join(home, "s1"), "--no-placeholders"]), makeCreds(home, "http://127.0.0.1:9", "sk-test"), { fetchFn: mockFetch, registerSignals: false, log: () => {} });
      const h2 = await startResidentSeatDaemon(parseSeatArgs(["--profile", "steward", "--state-dir", join(home, "s2"), "--no-placeholders"]), makeCreds(home, "http://127.0.0.1:9", "sk-test"), { fetchFn: mockFetch, registerSignals: false, log: () => {} });
      handles.push(h1, h2);
      expect(h1.port).not.toBe(h2.port);
      expect(h1.deviceFingerprint).toBe(fp1);
      expect(h2.deviceFingerprint).toBe(fp2);
    } finally {
      lock.release();
    }
  });

  it("stays alive after stdin EOF via daemon & bridge --daemon/--keep-alive without ~/.tako/config.json", async () => {
    const entry = join(resolve(import.meta.dir, ".."), "src", "index.ts");
    const gw = http.createServer((req, res) => {
      if (req.url?.endsWith("/api/v1/leases/acquire")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(makeLeaseResp()));
      }
      if (req.url?.endsWith("/api/v1/leases/release")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: true, released: true }));
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(gw);
    await new Promise<void>((r) => gw.listen(0, "127.0.0.1", () => r()));
    const gwPort = (gw.address() as net.AddressInfo).port;

    for (const subArgs of [["daemon"], ["bridge", "--daemon"], ["bridge", "--keep-alive"]]) {
      const home = makeTempDir();
      const tokenFile = join(home, "tok");
      writeFileSync(tokenFile, "sk-subproc-token", { mode: 0o600 });
      chmodSync(tokenFile, 0o600);
      const port = await getFreePort();
      const child = spawn(process.execPath, [
        entry, "agy", "seat", ...subArgs, "--profile", "smoke", "--port", String(port),
        "--state-dir", join(home, "state"), "--token-file", tokenFile,
        "--gateway", `http://127.0.0.1:${gwPort}`, "--no-placeholders",
      ], { env: { ...process.env, HOME: home, TAKO_HOME: join(home, ".tako") }, stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end();
      try {
        await waitFor(async () => {
          try {
            const h = await httpGetJson(port, "/__seat_bridge_health");
            return h.status === 200 && h.body.ready === true;
          } catch { return false; }
        }, 6_000);
        expect(child.exitCode).toBeNull();
      } finally {
        const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
        child.kill("SIGTERM");
        const exitCode = await exited;
        if (process.platform === "win32") {
          expect(exitCode === 0 || exitCode === null).toBe(true);
        } else {
          expect(exitCode).toBe(0);
        }
      }
    }
  });
});
