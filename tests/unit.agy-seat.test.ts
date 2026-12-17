import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  SeatLocalCA,
  applyCloudInstallationId,
  buildSeatChildEnv,
  inspectPersonalGoogleAuth,
  isPlaceholderTokenContent,
  restorePersonalOrClearPlaceholder,
  resolveSeatCredentials,
  startSeatLocalBridge,
  writePlaceholderTokens,
  acquireSeat,
  getMySeat,
  releaseSeat,
  PLACEHOLDER_REFRESH_TOKEN,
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
    rmSync(d, { recursive: true, force: true });
  }
});

async function httpsViaConnectProxy(opts: {
  proxyPort: number;
  targetHost: string;
  path: string;
  method?: string;
  caPem: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const raw = net.connect(opts.proxyPort, "127.0.0.1", () => {
      raw.write(`CONNECT ${opts.targetHost}:443 HTTP/1.1\r\nHost: ${opts.targetHost}:443\r\n\r\n`);
    });
    raw.on("error", reject);

    let connectBuf = Buffer.alloc(0);
    const onConnectData = (chunk: Buffer) => {
      connectBuf = Buffer.concat([connectBuf, chunk]);
      const idx = connectBuf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      raw.off("data", onConnectData);
      const head = connectBuf.subarray(0, idx).toString("utf8");
      if (!head.includes("200")) {
        raw.destroy();
        reject(new Error(`CONNECT failed: ${head}`));
        return;
      }
      const leftover = connectBuf.subarray(idx + 4);
      if (leftover.length > 0) raw.unshift(leftover);

      const tlsSock = tls.connect({
        socket: raw,
        servername: opts.targetHost,
        ca: opts.caPem,
        rejectUnauthorized: true,
      });
      tlsSock.on("error", reject);
      tlsSock.once("secureConnect", () => {
        const method = opts.method || "GET";
        const hdrLines = [`Host: ${opts.targetHost}`, "Connection: close"];
        for (const [k, v] of Object.entries(opts.headers || {})) {
          hdrLines.push(`${k}: ${v}`);
        }
        tlsSock.write(`${method} ${opts.path} HTTP/1.1\r\n${hdrLines.join("\r\n")}\r\n\r\n`);
      });

      const chunks: Buffer[] = [];
      tlsSock.on("data", (c) => chunks.push(Buffer.from(c)));
      tlsSock.on("end", () => {
        const respRaw = Buffer.concat(chunks).toString("utf8");
        const sep = respRaw.indexOf("\r\n\r\n");
        if (sep === -1) {
          reject(new Error(`Invalid HTTP response: ${respRaw}`));
          return;
        }
        const statusLine = respRaw.slice(0, respRaw.indexOf("\r\n"));
        const status = Number(statusLine.split(" ")[1] || 0);
        let body = respRaw.slice(sep + 4);
        const hdrs = respRaw.slice(0, sep).toLowerCase();
        if (hdrs.includes("transfer-encoding: chunked")) {
          // Decode simple HTTP/1.1 chunked body
          let decoded = "";
          let pos = 0;
          while (pos < body.length) {
            const crlf = body.indexOf("\r\n", pos);
            if (crlf === -1) break;
            const size = parseInt(body.slice(pos, crlf).trim(), 16);
            if (!size) break;
            decoded += body.slice(crlf + 2, crlf + 2 + size);
            pos = crlf + 2 + size + 2;
          }
          body = decoded;
        }
        resolve({ status, body });
      });
    };
    raw.on("data", onConnectData);
  });
}

describe("agy-seat Local CA + MITM Bridge", () => {
  test("generates reusable X.509v3 CA and signs valid SAN leaf certs verified by TLS", async () => {
    const dir = makeTempDir("tako-seat-ca-");
    const ca1 = SeatLocalCA.loadOrCreate(dir);
    expect(existsSync(ca1.certPath)).toBe(true);
    expect(existsSync(ca1.keyPath)).toBe(true);
    expect(ca1.certPem).toContain("BEGIN CERTIFICATE");

    const ca2 = SeatLocalCA.loadOrCreate(dir);
    expect(ca2.certPem).toBe(ca1.certPem);

    const leaf = ca2.issueLeaf("daily-cloudcode-pa.googleapis.com");
    expect(leaf.certPem).toContain("BEGIN CERTIFICATE");
    expect(leaf.keyPem).toContain("BEGIN PRIVATE KEY");
    // Same host hits cache
    expect(ca2.issueLeaf("daily-cloudcode-pa.googleapis.com")).toBe(leaf);
  });

  test("forwards intercepted Google domains to gateway, stubs lh3, and fires quota hook on 403", async () => {
    const dir = makeTempDir("tako-seat-bridge-");
    const ca = SeatLocalCA.loadOrCreate(join(dir, "ca"));

    const seenPaths: string[] = [];
    const seenAuths: string[] = [];
    const mockGateway = http.createServer((req, res) => {
      seenPaths.push(req.url || "");
      seenAuths.push(String(req.headers.authorization || ""));
      if ((req.url || "").includes("/oauth2/v3/tokeninfo")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ email: "seat@example.com", expires_in: 3599 }));
        return;
      }
      if ((req.url || "").includes("/proxy/oauth2.googleapis.com/token")) {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "ya29.tako-seat.active", seen_body: body }));
        });
        return;
      }
      if ((req.url || "").includes("exhausted")) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: 403, message: "TAKO_QUOTA_EXHAUSTED" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"response":{"text":"OK"}}\n\n');
      res.end();
    });

    await new Promise<void>((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = (mockGateway.address() as AddressInfo).port;

    const statusEvents: Array<{ host: string; path: string; statusCode: number }> = [];
    const bridge = await startSeatLocalBridge({
      gatewayUrl: `http://127.0.0.1:${gwPort}`,
      leaseToken: "ya29.tako-seat.active",
      ca,
      onStatus: (ev) => statusEvents.push(ev),
    });

    try {
      // 1. Desktop Hub tokeninfo?access_token=<stale personal keychain token> must rewrite to active leaseToken!
      const r1 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "www.googleapis.com",
        path: "/oauth2/v3/tokeninfo?access_token=ya29.personal_from_keychain",
        caPem: ca.certPem,
        headers: { Authorization: "Bearer ya29.personal_from_keychain" },
      });
      expect(r1.status).toBe(200);
      expect(JSON.parse(r1.body).email).toBe("seat@example.com");
      expect(seenPaths[0]).toContain("access_token=ya29.tako-seat.active");
      expect(seenPaths[0]).not.toContain("personal_from_keychain");
      expect(seenAuths[0]).toBe("Bearer ya29.tako-seat.active");
      expect(readFileSync(ca.bundlePath, "utf8").split("BEGIN CERTIFICATE").length - 1).toBeGreaterThanOrEqual(2);

      // 2. Cloud Code streaming endpoint
      const r2 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?alt=sse",
        method: "POST",
        caPem: ca.certPem,
        headers: { Authorization: "Bearer ya29.tako-seat.demo" },
      });
      expect(r2.status).toBe(200);
      expect(r2.body).toContain('"text":"OK"');

      // 3. Quota exhausted 403 triggers status hook
      const r3 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?exhausted=1",
        method: "POST",
        caPem: ca.certPem,
      });
      expect(r3.status).toBe(403);
      expect(statusEvents.length).toBe(1);
      expect(statusEvents[0]!.statusCode).toBe(403);

      // 4. lh3 avatar fast 204 stub (never hits gateway)
      const r4 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "lh3.googleusercontent.com",
        path: "/a/avatar-photo",
        caPem: ca.certPem,
      });
      expect(r4.status).toBe(204);
      expect(seenPaths.some((p) => p.includes("lh3"))).toBe(false);

      // 5. Antigravity auto-updater blocked locally with 403 (never hits Google)
      const r5 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "antigravity-hub-auto-updater-974169037036.us-central1.run.app",
        path: "/manifest/latest-mac.yml",
        caPem: ca.certPem,
      });
      expect(r5.status).toBe(403);
      expect(r5.body).toContain("TAKO_SEAT_AUTO_UPDATE_DISABLED");
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockGateway.close(() => r()));
    }
  });
});

describe("agy-seat personal token backup, injection & lossless restore", () => {
  test("backs up personal Google login once, writes valid Desktop+CLI placeholders, and restores losslessly", () => {
    const homeDir = makeTempDir("tako-seat-home-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const personalCli = JSON.stringify({
      token: { access_token: "ya29.real-personal", refresh_token: "1//04real-rt" },
      id_token_email: "me@gmail.com",
    });
    writeFileSync(join(cliDir, "antigravity-oauth-token"), personalCli);
    writeFileSync(join(cliDir, "installation_id"), "personal-install-id-123");

    const before = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(before.hasLivePersonalCliToken).toBe(true);
    expect(before.hasLivePlaceholder).toBe(false);

    const w1 = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease1", "corp@gmail.com");
    expect(w1.personalBackedUp).toBe(true);
    applyCloudInstallationId(homeDir, stateDir, "cloud-install-id-999");

    // Re-writing a second lease MUST NOT overwrite the original personal backup!
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease2", "corp2@gmail.com");

    const liveCli = JSON.parse(readFileSync(w1.cliTokenPath, "utf8"));
    expect(liveCli.token.access_token).toBe("ya29.tako-seat.lease2");
    expect(liveCli.token.refresh_token).toBe(PLACEHOLDER_REFRESH_TOKEN);
    expect(liveCli.auth_method).toBe("consumer");
    expect(isPlaceholderTokenContent(readFileSync(w1.hubTokenPath, "utf8"))).toBe(true);
    expect(readFileSync(join(cliDir, "installation_id"), "utf8")).toBe("cloud-install-id-999");
    expect(readFileSync(join(homeDir, ".gemini", "antigravity", "installation_id"), "utf8")).toBe("cloud-install-id-999");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(restored.restoredInstallationId).toBe(true);
    expect(restored.clearedPlaceholders).toBe(1); // hub had no personal token -> placeholder cleanly removed
    expect(readFileSync(w1.cliTokenPath, "utf8")).toBe(personalCli);
    expect(existsSync(w1.hubTokenPath)).toBe(false);
    expect(readFileSync(join(cliDir, "installation_id"), "utf8")).toBe("personal-install-id-123");
  });
});

describe("agy-seat credentials, env stripping, and gateway client", () => {
  test("resolves Tako credentials from ~/.tako/config.json respecting TAKO_HOME priority", () => {
    const dir = makeTempDir("tako-seat-cfg-");
    const takoHome = join(dir, ".tako");
    mkdirSync(takoHome, { recursive: true });
    writeFileSync(
      join(takoHome, "config.json"),
      JSON.stringify({
        apiKey: "sk-main-key",
        agySeatGatewayUrl: "https://custom-seat.example.com/",
      }),
    );

    const c1 = resolveSeatCredentials({ env: { HOME: dir, TAKO_HOME: takoHome } });
    expect(c1.token).toBe("sk-main-key");
    expect(c1.gatewayUrl).toBe("https://custom-seat.example.com");

    const c2 = resolveSeatCredentials({
      env: { HOME: dir, TAKO_HOME: takoHome, TAKO_API_KEY: "sk-env-key" },
    });
    expect(c2.token).toBe("sk-env-key");
    expect(c2.tokenSource).toBe("env:TAKO_API_KEY");
  });

  test("buildSeatChildEnv sets proxy/CA env and strips conflicting gateway vars", () => {
    const { env } = buildSeatChildEnv(
      {
        PATH: "/usr/bin",
        AGY_LLM_GATEWAY_URL: "http://127.0.0.1:18419",
        GOOGLE_GEMINI_BASE_URL: "https://tako.shiroha.tech",
        GEMINI_API_KEY: "old-key",
      },
      "http://127.0.0.1:54321",
      "/tmp/ca.crt",
    );
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:54321");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/tmp/ca.crt");
    expect(env.SSL_CERT_FILE).toBe("/tmp/ca.crt");
    expect(env.AGY_LLM_GATEWAY_URL).toBeUndefined();
    expect(env.GOOGLE_GEMINI_BASE_URL).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
  });

  test("gateway client acquire/status/release with lease_token fallback", async () => {
    let lastReleaseBody = "";
    const mockSrv = http.createServer((req, res) => {
      if (req.url === "/api/v1/leases/acquire") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            lease_id: 9,
            lease_token: "ya29.tako-seat.abc",
            account_code: "ultra-3",
            account_email: "u3@gmail.com",
            slot_no: 1,
            expires_at: "2026-12-10T20:00:00Z",
            remain_quota: 500000,
            remain_cny: 1.0,
            reused_existing: false,
          }),
        );
        return;
      }
      if (req.url === "/api/v1/leases/me") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ active: true, lease: { id: 9, slot_no: 1 } }));
        return;
      }
      if (req.url === "/api/v1/leases/release") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          lastReleaseBody = Buffer.concat(chunks).toString("utf8");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockSrv.listen(0, "127.0.0.1", r));
    const port = (mockSrv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const acq = await acquireSeat(base, "sk-test", {
        client_kind: "agy-cli",
        client_os: "darwin",
        device_fingerprint: "fp-1",
      });
      expect(acq.lease_id).toBe(9);
      const st = await getMySeat(base, "sk-test");
      expect(st.active).toBe(true);
      const rel = await releaseSeat(base, "sk-test", acq.lease_token);
      expect(rel.released).toBe(true);
      expect(JSON.parse(lastReleaseBody).lease_token).toBe("ya29.tako-seat.abc");
    } finally {
      await new Promise<void>((r) => mockSrv.close(() => r()));
    }
  });
});
