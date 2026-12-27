import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  PLACEHOLDER_REFRESH_TOKEN,
  ForeignSeatOwnerError,
  PendingSeatReceiptError,
  SeatLocalCA,
  UntracedSeatPlaceholderError,
  acquireSeat,
  acquireSeatLock,
  applyCloudInstallationId,
  buildSeatChildEnv,
  buildSeatReceipt,
  classifyUpstreamStatus,
  clearSeatReceipt,
  formatCanonicalHardwareId,
  formatSeatError,
  getCarpoolHall,
  getMySeat,
  inspectPersonalGoogleAuth,
  isPlaceholderTokenContent,
  prepareDesktopAppStorage,
  readSeatReceipt,
  readSwitchProof,
  releaseSeat,
  releaseSeatByReceipt,
  resolveDesktopAppStoragePath,
  resolveSeatCredentials,
  restorePersonalOrClearPlaceholder,
  SeatGatewayError,
  startSeatLocalBridge,
  formatRestorePersonalMessage,
  switchSeat,
  validateSessionContinuity,
  verifySwitchReceipt,
  writePlaceholderTokens,
  writeSeatReceipt,
  type BridgeStatusEvent,
} from "../src/clients/agy-seat";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePersonalUnifiedLogin(homeDir: string, sessionBody: string): {
  unifiedPath: string;
  unifiedSessionPath: string;
  personalUnified: string;
} {
  const cliDir = join(homeDir, ".gemini", "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
  const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
  const personalUnified = JSON.stringify({
    token: { access_token: "ya29.real-personal", refresh_token: "1//real-personal-rt", token_type: "Bearer" },
    auth_method: "consumer",
    id_token_email: "personal@example.com",
    unified: true,
  });
  writeFileSync(unifiedPath, personalUnified, "utf8");
  writeFileSync(unifiedSessionPath, sessionBody, "utf8");
  return { unifiedPath, unifiedSessionPath, personalUnified };
}

function readUnifiedSessionBackup(stateDir: string): { rel: string; raw: string } | null {
  const manifestPath = join(stateDir, "backup", "gemini-session-manifest.json");
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    files?: { cli_unified_session?: { backupRelPath?: string } };
  };
  const rel = manifest.files?.cli_unified_session?.backupRelPath;
  if (!rel) return null;
  const abs = join(stateDir, "backup", rel);
  if (!existsSync(abs)) return null;
  return { rel, raw: readFileSync(abs, "utf8") };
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
  body?: string;
}): Promise<{ status: number; body: string; headers: Record<string, string> }> {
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
        const bodyBuf = opts.body ? Buffer.from(opts.body, "utf8") : null;
        const hdrLines = [`Host: ${opts.targetHost}`, "Connection: close"];
        for (const [k, v] of Object.entries(opts.headers || {})) {
          hdrLines.push(`${k}: ${v}`);
        }
        if (bodyBuf) {
          hdrLines.push(`Content-Length: ${bodyBuf.length}`);
        }
        tlsSock.write(`${method} ${opts.path} HTTP/1.1\r\n${hdrLines.join("\r\n")}\r\n\r\n`);
        if (bodyBuf) tlsSock.write(bodyBuf);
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
        const rawHdrLines = respRaw.slice(0, sep).split("\r\n");
        const statusLine = rawHdrLines[0] || "";
        const status = Number(statusLine.split(" ")[1] || 0);
        const respHeaders: Record<string, string> = {};
        for (const line of rawHdrLines.slice(1)) {
          const colon = line.indexOf(":");
          if (colon > 0) {
            respHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }
        let body = respRaw.slice(sep + 4);
        if ((respHeaders["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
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
        resolve({ status, body, headers: respHeaders });
      });
    };
    raw.on("data", onConnectData);
  });
}

describe("agy-seat Local CA + MITM Bridge", () => {
  test("reloaded persisted CA preserves SKI/AKI match and completes strict TLS handshake through bridge", async () => {
    const dir = makeTempDir("tako-seat-ca-reload-");
    const caDir = join(dir, "ca");

    // Run 1: create fresh CA on disk
    const ca1 = SeatLocalCA.loadOrCreate(caDir);
    expect(existsSync(ca1.certPath)).toBe(true);
    expect(existsSync(ca1.keyPath)).toBe(true);

    // Run 2: reload persisted CA from disk (must derive SKI from SPKI, not whole cert DER!)
    const ca2 = SeatLocalCA.loadOrCreate(caDir);
    expect(ca2.certPem).toBe(ca1.certPem);

    const leaf = ca2.issueLeaf("daily-cloudcode-pa.googleapis.com");
    expect(leaf.certPem).toContain("BEGIN CERTIFICATE");
    expect(ca2.issueLeaf("daily-cloudcode-pa.googleapis.com")).toBe(leaf);

    // Verify with openssl when available on host
    const leafPath = join(dir, "leaf.crt");
    writeFileSync(leafPath, leaf.certPem);
    const opensslCheck = spawnSync("openssl", ["verify", "-CAfile", ca2.certPath, leafPath], {
      encoding: "utf8",
    });
    if (!opensslCheck.error) {
      expect(opensslCheck.status).toBe(0);
      expect(`${opensslCheck.stdout}${opensslCheck.stderr}`).toContain("OK");
    }

    // End-to-end strict TLS handshake through startSeatLocalBridge using the RELOADED CA
    const mockGateway = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ reloaded_ca_ok: true }));
    });
    await new Promise<void>((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = (mockGateway.address() as AddressInfo).port;
    const bridge = await startSeatLocalBridge({
      gatewayUrl: `http://127.0.0.1:${gwPort}`,
      leaseToken: "ya29.tako-seat.reload-test",
      ca: ca2,
    });
    try {
      const resp = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:loadCodeAssist",
        caPem: ca2.certPem,
      });
      expect(resp.status).toBe(200);
      expect(JSON.parse(resp.body).reloaded_ca_ok).toBe(true);
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockGateway.close(() => r()));
    }
  });

  test("forwards Google hosts, strips x-goog-api-key/key=, narrows OAuth refresh to POST /token, redacts status paths, and enforces privacy/telemetry/stub hosts", async () => {
    const dir = makeTempDir("tako-seat-bridge-");
    const ca = SeatLocalCA.loadOrCreate(join(dir, "ca"));

    const seen: Array<{ method: string; url: string; auth: string; apiKey: string | undefined; body: string }> = [];
    const mockGateway = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seen.push({
          method: req.method || "GET",
          url: req.url || "",
          auth: String(req.headers.authorization || ""),
          apiKey: req.headers["x-goog-api-key"] as string | undefined,
          body,
        });

        if ((req.url || "").includes("/oauth2/v3/tokeninfo")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ email: "seat@example.com", expires_in: 3599 }));
          return;
        }
        if ((req.url || "").includes("/proxy/oauth2.googleapis.com/token") && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_token: "ya29.tako-seat.active", seen_body: body }));
          return;
        }
        if ((req.url || "").includes("/proxy/oauth2.googleapis.com/tokeninfo")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ method: req.method, body_len: body.length }));
          return;
        }
        if ((req.url || "").includes("exhausted")) {
          res.writeHead(403, {
            "Content-Type": "application/json",
            "X-Tako-Seat-Error-Code": "TAKO_QUOTA_EXHAUSTED",
          });
          res.end(JSON.stringify({ error: { code: 403, message: "TAKO_QUOTA_EXHAUSTED" } }));
          return;
        }
        if ((req.url || "").includes("switch429")) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "X-Tako-Seat-Account": "ultra-3",
            "X-Tako-Seat-Switchable": "true",
            "X-Tako-Seat-Error-Code": "UPSTREAM_QUOTA_EXHAUSTED",
          });
          res.end(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota limit" } }));
          return;
        }
        if ((req.url || "").includes("migrated200")) {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "X-Tako-Seat-Account": "pro-02",
            "X-Tako-Seat-Switched": "true",
          });
          res.write('data: {"response":{"text":"OK"}}\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('data: {"response":{"text":"OK"}}\n\n');
        res.end();
      });
    });

    await new Promise<void>((r) => mockGateway.listen(0, "127.0.0.1", r));
    const gwPort = (mockGateway.address() as AddressInfo).port;

    const statusEvents: BridgeStatusEvent[] = [];
    const leaseTokenWithSpecials = "ya29.tako-seat.tok+a=b&c";
    const bridge = await startSeatLocalBridge({
      gatewayUrl: `http://127.0.0.1:${gwPort}`,
      leaseToken: leaseTokenWithSpecials,
      ca,
      onStatus: (ev) => statusEvents.push(ev),
    });

    try {
      // 1. Rewrites access_token with encodeURIComponent and strips x-goog-api-key + ?key=
      const r1 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "www.googleapis.com",
        path: "/oauth2/v3/tokeninfo?access_token=ya29.personal&key=AIzaPersonalSecret&alt=json",
        caPem: ca.certPem,
        headers: {
          Authorization: "Bearer ya29.personal",
          "x-goog-api-key": "AIzaHeaderSecret",
        },
      });
      expect(r1.status).toBe(200);
      expect(seen[0]!.url).toContain(`access_token=${encodeURIComponent(leaseTokenWithSpecials)}`);
      expect(seen[0]!.url).not.toContain("AIzaPersonalSecret");
      expect(seen[0]!.url).toContain("alt=json");
      expect(seen[0]!.apiKey).toBeUndefined();
      expect(seen[0]!.auth).toBe(`Bearer ${leaseTokenWithSpecials}`);

      // 2. oauth2 POST /token synthesizes URL-encoded refresh body; GET /tokeninfo does NOT synthesize POST body
      const rOauthPost = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "oauth2.googleapis.com",
        path: "/token",
        method: "POST",
        caPem: ca.certPem,
        body: "grant_type=refresh_token&refresh_token=personal-rt",
      });
      expect(rOauthPost.status).toBe(200);
      expect(JSON.parse(rOauthPost.body).seen_body).toBe(
        `grant_type=refresh_token&refresh_token=${encodeURIComponent(leaseTokenWithSpecials)}`,
      );

      const rOauthGet = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "oauth2.googleapis.com",
        path: "/tokeninfo?access_token=stale",
        method: "GET",
        caPem: ca.certPem,
      });
      expect(rOauthGet.status).toBe(200);
      expect(JSON.parse(rOauthGet.body)).toEqual({ method: "GET", body_len: 0 });

      // 3. 403 fires status hook with query string redacted (never leaks access_token)
      const r3 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?exhausted=1&access_token=secret",
        method: "POST",
        caPem: ca.certPem,
      });
      expect(r3.status).toBe(403);
      expect(statusEvents[0]!.statusCode).toBe(403);
      expect(statusEvents[0]!.path).toBe("/v1internal:streamGenerateContent");
      expect(statusEvents[0]!.headers["x-tako-seat-error-code"]).toBe("TAKO_QUOTA_EXHAUSTED");

      // 4. 429 captures body + X-Tako-Seat-Switchable header for auto-switch
      const r429 = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?switch429=1",
        method: "POST",
        caPem: ca.certPem,
      });
      expect(r429.status).toBe(429);
      const ev429 = statusEvents[1]!;
      expect(ev429.statusCode).toBe(429);
      expect(ev429.headers["x-tako-seat-switchable"]).toBe("true");
      expect(ev429.body).toContain("RESOURCE_EXHAUSTED");
      expect(classifyUpstreamStatus(ev429)).toEqual({ event: "quota_exhausted", canSwitch: true });

      // 5. 200 streaming response with X-Tako-Seat-Switched emits gateway migration event without buffering
      const rMig = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?migrated200=1",
        method: "POST",
        caPem: ca.certPem,
      });
      expect(rMig.status).toBe(200);
      expect(rMig.body).toContain('"text":"OK"');
      expect(statusEvents[2]!.headers["x-tako-seat-account"]).toBe("pro-02");
      expect(statusEvents[2]!.headers["x-tako-seat-switched"]).toBe("true");

      // 6. Stub / Telemetry / Privacy / Auto-update hosts handled locally without hitting gateway
      const gatewayCountBefore = seen.length;
      const rStub = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "lh3.googleusercontent.com",
        path: "/a/avatar-photo",
        caPem: ca.certPem,
      });
      expect(rStub.status).toBe(204);

      const rTel = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "play.googleapis.com",
        path: "/log",
        method: "POST",
        caPem: ca.certPem,
        body: "{}",
      });
      expect(rTel.status).toBe(200);
      // Clearcut play.googleapis.com expects binary protobuf; 0-byte body is valid protobuf (unlike "{}").
      expect(rTel.body).toBe("");

      const rPriv = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "drive.googleapis.com",
        path: "/drive/v3/files",
        caPem: ca.certPem,
      });
      expect(rPriv.status).toBe(403);
      expect(rPriv.body).toContain("TAKO_SEAT_CLOUD_ISOLATED");

      const rUpd = await httpsViaConnectProxy({
        proxyPort: bridge.port,
        targetHost: "antigravity-hub-auto-updater-974169037036.us-central1.run.app",
        path: "/manifest/latest-mac.yml",
        caPem: ca.certPem,
      });
      expect(rUpd.status).toBe(403);
      expect(rUpd.body).toContain("TAKO_SEAT_AUTO_UPDATE_DISABLED");
      expect(seen.length).toBe(gatewayCountBefore);
    } finally {
      await bridge.close();
      await new Promise<void>((r) => mockGateway.close(() => r()));
    }
  });
});

describe("agy-seat personal backup, fresh-machine isolation & lossless restore", () => {
  test("backs up personal login, preserves newer personal re-login between seat runs, and restores losslessly", () => {
    const homeDir = makeTempDir("tako-seat-home-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    const loginA = JSON.stringify({
      token: { access_token: "ya29.real-login-A", refresh_token: "1//04real-rt-A" },
      id_token_email: "alice@gmail.com",
    });
    const loginB = JSON.stringify({
      token: { access_token: "ya29.real-login-B", refresh_token: "1//04real-rt-B" },
      id_token_email: "bob@gmail.com",
    });

    writeFileSync(join(cliDir, "antigravity-oauth-token"), loginA);
    writeFileSync(join(cliDir, "installation_id"), "personal-install-id-123");

    const before = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(before.hasLivePersonalCliToken).toBe(true);
    expect(before.hasLivePlaceholder).toBe(false);

    // Seat run 1 backs up login A
    const w1 = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease1", "corp@tako");
    expect(w1.personalBackedUp).toBe(true);
    applyCloudInstallationId(homeDir, stateDir, "cloud-install-id-999");

    // Re-writing another lease while placeholder is live MUST NOT overwrite backup A
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease1b", "corp@tako");

    // User manually re-logs in personally as login B between seat runs!
    writeFileSync(join(cliDir, "antigravity-oauth-token"), loginB);

    // Seat run 2 sees real personal login B -> MUST snapshot B (never discard B!)
    const w2 = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.lease2", "corp2@tako");
    expect(w2.personalBackedUp).toBe(true);
    // Superseded session backup for login A should be pruned once B is safely committed
    const manifestRaw = JSON.parse(readFileSync(join(stateDir, "backup", "gemini-session-manifest.json"), "utf8"));
    const activeBakPath = join(stateDir, "backup", manifestRaw.files.cli_token.backupRelPath);
    expect(readFileSync(activeBakPath, "utf8")).toBe(loginB);

    const liveCli = JSON.parse(readFileSync(w2.cliTokenPath, "utf8"));
    expect(liveCli.token.access_token).toBe("ya29.tako-seat.lease2");
    expect(liveCli.token.refresh_token).toBe(PLACEHOLDER_REFRESH_TOKEN);
    expect(isPlaceholderTokenContent(readFileSync(w2.hubTokenPath, "utf8"))).toBe(true);

    // Restore MUST bring back newer login B (NOT stale login A!)
    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(restored.restoredInstallationId).toBe(true);
    expect(restored.clearedPlaceholders).toBe(2);
    expect(readFileSync(w2.cliTokenPath, "utf8")).toBe(loginB);
    expect(existsSync(w2.hubTokenPath)).toBe(false);
    expect(readFileSync(join(cliDir, "installation_id"), "utf8")).toBe("personal-install-id-123");
    // Fresh hub installation_id and fresh settings.json must be cleaned up with zero residue
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "installation_id"))).toBe(false);
    expect(existsSync(join(cliDir, "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "settings.json"))).toBe(false);
  });

  test("fresh machine leaves zero cloud installation_id, settings.json, or app_storage.json residue after restore", () => {
    const homeDir = makeTempDir("tako-seat-fresh-");
    const stateDir = join(homeDir, ".tako", "agy-seat");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.fresh1", "seat-u7@tako");
    applyCloudInstallationId(homeDir, stateDir, "cloud-pool-install-id-999");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako", true);

    const storagePath = resolveDesktopAppStoragePath(homeDir);
    expect(existsSync(storagePath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(storagePath).mode & 0o777).toBe(0o600);
    }

    const res = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(res.clearedPlaceholders).toBe(3);
    expect(res.clearedCloudInstallationIds).toBe(2);
    expect(res.clearedCloudSettings).toBe(2);
    expect(res.clearedAppStorage).toBe(true);

    expect(existsSync(join(homeDir, ".gemini", "antigravity-cli", "installation_id"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "installation_id"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);
    expect(existsSync(join(homeDir, ".gemini", "antigravity", "settings.json"))).toBe(false);
    expect(existsSync(storagePath)).toBe(false);
  });

  test("desktop app_storage.json restores all pre-seat keys losslessly and tracks newer personal re-login", () => {
    const homeDir = makeTempDir("tako-seat-appstorage-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const storagePath = resolveDesktopAppStoragePath(homeDir, "linux");
    mkdirSync(join(homeDir, ".config", "Antigravity"), { recursive: true });

    const personalAlice = {
      autoCheckForUpdates: "true",
      "agy.onboarding.welcomeModalSeen": "false",
      "agy.onboarding.lastLoginIsGcpTos": "true",
      "agy.onboarding.lastLoginUsername": "alice@gmail.com",
      userTheme: "dark",
    };
    writeFileSync(storagePath, JSON.stringify(personalAlice, null, 2) + "\n");

    // Seat run 1 mutates app_storage.json
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.s1", "seat@tako");
    prepareDesktopAppStorage(homeDir, stateDir, "seat@tako", true, "linux");
    const duringSeat = JSON.parse(readFileSync(storagePath, "utf8"));
    expect(duringSeat.autoCheckForUpdates).toBe("false");
    expect(duringSeat["agy.onboarding.welcomeModalSeen"]).toBe("true");
    expect(duringSeat["agy.onboarding.lastLoginUsername"]).toBe("seat@tako");

    // User personally switches desktop login to bob@gmail.com between seat runs
    const personalBob = {
      ...personalAlice,
      "agy.onboarding.lastLoginUsername": "bob@gmail.com",
    };
    writeFileSync(storagePath, JSON.stringify(personalBob, null, 2) + "\n");

    // Seat run 2 snapshots bob's app_storage.json
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.s2", "seat@tako");
    prepareDesktopAppStorage(homeDir, stateDir, "seat@tako", true, "linux");

    // Restore brings back bob's exact settings (autoCheckForUpdates=true, welcomeModalSeen=false, lastLoginIsGcpTos=true, bob)
    const res = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res.restoredAppStorage).toBe(true);
    const afterRestore = JSON.parse(readFileSync(storagePath, "utf8"));
    expect(afterRestore).toEqual(personalBob);
  });

  test("desktop app_storage.json preserves pre-seat backup across multi-session runtime UI mutations (existing user)", () => {
    const homeDir = makeTempDir("tako-seat-appstorage-multi-user-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const storagePath = resolveDesktopAppStoragePath(homeDir, "linux");
    mkdirSync(join(homeDir, ".config", "Antigravity"), { recursive: true });

    const personalAlice = {
      autoCheckForUpdates: "true",
      "agy.onboarding.welcomeModalSeen": "false",
      "agy.onboarding.lastLoginIsGcpTos": "true",
      "agy.onboarding.lastLoginUsername": "alice@gmail.com",
      userTheme: "dark",
    };
    writeFileSync(storagePath, JSON.stringify(personalAlice, null, 2) + "\n");

    // Seat Run 1 injects seat identity and backs up alice's pre-seat config
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu1", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");

    // Antigravity Desktop adds benign runtime UI keys while still in seat state (no --restore-on-exit)
    const mutatedDuringRun1 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mutatedDuringRun1.windowBounds = { x: 10, y: 20, width: 1280, height: 800 };
    mutatedDuringRun1.lastFocusTs = 1766400000;
    writeFileSync(storagePath, JSON.stringify(mutatedDuringRun1, null, 2) + "\n");

    // Seat Run 2 MUST recognize seat state despite runtime UI mutations and preserve alice's original backup
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu2", "seat-u8@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u8@tako.local", true, "linux");

    // Direct restore after Run 2 restores alice's exact pre-seat config with zero seat residue
    const res1 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res1.restoredAppStorage).toBe(true);
    const restoredDirect = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    expect(restoredDirect).toEqual(personalAlice);

    // Repeat with another runtime mutation AFTER Seat Run 2 (partial key restore path)
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu3", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");
    const run3Mut = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    run3Mut.windowBounds = { width: 1440, height: 900 };
    writeFileSync(storagePath, JSON.stringify(run3Mut, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mu4", "seat-u8@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u8@tako.local", true, "linux");
    const run4Mut = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    run4Mut.sidebarCollapsed = true;
    writeFileSync(storagePath, JSON.stringify(run4Mut, null, 2) + "\n");

    const res2 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res2.restoredAppStorage).toBe(true);
    const restoredMerged = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    expect(restoredMerged["agy.onboarding.lastLoginUsername"]).toBe("alice@gmail.com");
    expect(restoredMerged.autoCheckForUpdates).toBe("true");
    expect(restoredMerged["agy.onboarding.welcomeModalSeen"]).toBe("false");
    expect(restoredMerged["agy.onboarding.lastLoginIsGcpTos"]).toBe("true");
    expect(restoredMerged["ide-install-wizard-shown"]).toBeUndefined();
    expect(restoredMerged["jetski.onboarding.cloudResourceDisclosureSeen"]).toBeUndefined();
    expect(restoredMerged.didAskForNotificationPermission).toBeUndefined();
    expect(restoredMerged.userTheme).toBe("dark");
    expect(restoredMerged.sidebarCollapsed).toBe(true);
  });

  test("desktop app_storage.json cleans all seat keys across multi-session runtime UI mutations (fresh machine)", () => {
    const homeDir = makeTempDir("tako-seat-appstorage-multi-fresh-");
    const stateDir = join(homeDir, ".tako", "agy-seat");
    const storagePath = resolveDesktopAppStoragePath(homeDir, "linux");

    // Case 1: Fresh machine -> Seat Run 1 -> Desktop adds windowBounds -> Seat Run 2 -> restore removes file cleanly
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf1", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");
    const mut1 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mut1.windowBounds = { width: 1200, height: 760 };
    writeFileSync(storagePath, JSON.stringify(mut1, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf2", "seat-u7@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u7@tako.local", true, "linux");

    const res1 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res1.restoredAppStorage).toBe(false);
    expect(res1.clearedAppStorage).toBe(true);
    expect(existsSync(storagePath)).toBe(false);

    // Case 2: Fresh machine -> Run 1 (empty seat email fallback) -> windowBounds -> Run 2 -> Run 2 adds layout -> restore strips all seat keys
    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf3", "");
    prepareDesktopAppStorage(homeDir, stateDir, "", true, "linux");
    const mut2 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mut2.windowBounds = { width: 1024, height: 700 };
    writeFileSync(storagePath, JSON.stringify(mut2, null, 2) + "\n");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.mf4", "seat-u9@tako.local");
    prepareDesktopAppStorage(homeDir, stateDir, "seat-u9@tako.local", true, "linux");
    const mut3 = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    mut3.panelLayout = "split";
    writeFileSync(storagePath, JSON.stringify(mut3, null, 2) + "\n");

    const res2 = restorePersonalOrClearPlaceholder(homeDir, stateDir, { platform: "linux" });
    expect(res2.restoredAppStorage).toBe(false);
    expect(res2.clearedAppStorage).toBe(true);
    expect(existsSync(storagePath)).toBe(true);
    const cleaned = JSON.parse(readFileSync(storagePath, "utf8")) as Record<string, unknown>;
    expect(cleaned["agy.onboarding.lastLoginUsername"]).toBeUndefined();
    expect(cleaned.autoCheckForUpdates).toBeUndefined();
    expect(cleaned["agy.onboarding.welcomeModalSeen"]).toBeUndefined();
    expect(cleaned["agy.onboarding.lastLoginIsGcpTos"]).toBeUndefined();
    expect(cleaned["ide-install-wizard-shown"]).toBeUndefined();
    expect(cleaned["jetski.onboarding.cloudResourceDisclosureSeen"]).toBeUndefined();
    expect(cleaned.didAskForNotificationPermission).toBeUndefined();
    expect(cleaned.windowBounds).toEqual({ width: 1024, height: 700 });
    expect(cleaned.panelLayout).toBe("split");
  });

  test("refuses untraced placeholder restore by default and isolates cross-TAKO_HOME receipts/locks", () => {
    const homeDir = makeTempDir("tako-seat-own-");
    const stateA = join(homeDir, "cfg-a", "agy-seat");
    const stateB = join(homeDir, "cfg-b", "agy-seat");

    // Config A writes placeholder + receipt
    writePlaceholderTokens(homeDir, stateA, "ya29.tako-seat.ownedA", "a@tako");
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.ownedA",
        takoToken: "sk-user-a",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 42,
        accountCode: "ultra-3",
      }),
    );

    // Config B MUST be refused by restorePersonalOrClearPlaceholder (untraced) & continuity check (foreign owner)
    expect(() => restorePersonalOrClearPlaceholder(homeDir, stateB)).toThrow(UntracedSeatPlaceholderError);
    expect(() =>
      validateSessionContinuity({
        homeDir,
        stateDir: stateB,
        gatewayUrl: "https://seat.shiroha.tech",
        takoToken: "sk-user-b",
      }),
    ).toThrow(ForeignSeatOwnerError);

    // Same config with different Tako token MUST be blocked by PendingSeatReceiptError
    expect(() =>
      validateSessionContinuity({
        homeDir,
        stateDir: stateA,
        gatewayUrl: "https://seat.shiroha.tech",
        takoToken: "sk-different-user",
      }),
    ).toThrow(PendingSeatReceiptError);

    // Config A's switch proof succeeds without needing exclusive lock
    const proof = readSwitchProof({
      homeDir,
      stateDir: stateA,
      gatewayUrl: "https://seat.shiroha.tech",
      takoToken: "sk-user-a",
    });
    expect(proof.leaseToken).toBe("ya29.tako-seat.ownedA");
    expect(proof.clientKind).toBe("agy-cli");
    expect(proof.leaseId).toBe(42);

    // Exclusive lock blocks second concurrent acquisition, then releases cleanly
    const lock = acquireSeatLock(homeDir);
    expect(() => acquireSeatLock(homeDir)).toThrow();
    lock.release();
    const lock2 = acquireSeatLock(homeDir);
    lock2.release();

    // --claim-untraced clears untraced live placeholders cleanly without crashing
    clearSeatReceipt(homeDir);
    const claimed = restorePersonalOrClearPlaceholder(homeDir, stateB, { claimUntraced: true });
    expect(claimed.clearedPlaceholders).toBe(3);
    expect(readSeatReceipt(homeDir)).toBeNull();
  });
});

describe("agy-seat classification, credentials, env stripping, and v1.0.1 gateway client", () => {
  test("classifyUpstreamStatus distinguishes switchable 429 quota exhaustion from protective gateway throttles & 403 codes", () => {
    expect(
      classifyUpstreamStatus({ host: "daily-cloudcode-pa.googleapis.com", path: "/x", statusCode: 401, headers: {} }),
    ).toEqual({ event: "reauth_required", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/x",
        statusCode: 403,
        headers: { "x-tako-seat-error-code": "SEAT_ACCESS_DENIED" },
      }),
    ).toEqual({ event: "access_denied", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:connectInstance",
        statusCode: 403,
        headers: { "x-tako-seat-error-code": "TAKO_SEAT_CLOUD_ISOLATED" },
      }),
    ).toEqual({ event: "cloud_isolated", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent",
        statusCode: 403,
        headers: { "x-tako-seat-error-code": "TAKO_QUOTA_EXHAUSTED" },
      }),
    ).toEqual({ event: "subscription_required", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent",
        statusCode: 403,
        headers: {},
        body: JSON.stringify({ error: { code: 403, message: "TAKO_SEAT_SUBSCRIPTION_REQUIRED" } }),
      }),
    ).toEqual({ event: "subscription_required", canSwitch: false });

    // Upstream Google 403 (marked UPSTREAM_FORBIDDEN or unmarked PERMISSION_DENIED on aicode.googleapis.com)
    // MUST NOT be misclassified as Tako wallet/subscription exhaustion!
    expect(
      classifyUpstreamStatus({
        host: "aicode.googleapis.com",
        path: "/v1alpha:fetchConfig",
        statusCode: 403,
        headers: { "x-tako-seat-error-code": "UPSTREAM_FORBIDDEN" },
        body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "Caller does not have permission" } }),
      }),
    ).toEqual({ event: "", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "aicode.googleapis.com",
        path: "/v1alpha:fetchConfig",
        statusCode: 403,
        headers: {},
        body: JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message: "Caller does not have permission" } }),
      }),
    ).toEqual({ event: "", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/x",
        statusCode: 429,
        headers: { "x-tako-seat-switchable": "false", "x-tako-seat-error-code": "TAKO_CARPOOL_FAIR_SHARE_CAP" },
      }),
    ).toEqual({ event: "rate_limited", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/x",
        statusCode: 429,
        headers: { "x-tako-seat-switched": "true" },
      }),
    ).toEqual({ event: "quota_exhausted", canSwitch: false });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/x",
        statusCode: 429,
        headers: {},
        body: JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } }),
      }),
    ).toEqual({ event: "quota_exhausted", canSwitch: true });

    expect(
      classifyUpstreamStatus({
        host: "daily-cloudcode-pa.googleapis.com",
        path: "/x",
        statusCode: 429,
        headers: {},
        body: JSON.stringify({ error: { type: "tako_seat_error", message: "TAKO_EMPLOYEE_LOOP_COOLDOWN" } }),
      }),
    ).toEqual({ event: "rate_limited", canSwitch: false });
  });

  test("resolves Tako credentials, strips conflicting & raw Tako keys from child env, and formats v1.0.1 errors", () => {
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

    expect(formatSeatError(new SeatGatewayError(403, "SEAT_ACCESS_DENIED", "denied"))).toContain("白名单");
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
        if (req.url === "/api/v1/carpool/hall") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_policy: "hybrid", authenticated: false, plans: [], vehicles: [] }));
          return;
        }
        if (req.url === "/api/v1/leases/acquire") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              lease_id: 9,
              provider: "gemini",
              lease_token: "ya29.tako-seat.abc",
              account_code: "ultra-3",
              account_email: "seat-u7@tako.local",
              max_seats: 3,
              auto_switch: true,
              slot_no: 1,
              expires_at: "2026-12-22T20:00:00Z",
              remain_quota: 500000,
              remain_cny: 1.0,
              reused_existing: false,
            }),
          );
          return;
        }
        if (req.url?.startsWith("/api/v1/leases/me")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ active: true, lease: { id: 9, slot_no: 1, account_code: "ultra-3" } }));
          return;
        }
        if (req.url === "/api/v1/leases/switch") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              switched: true,
              already_switched: false,
              account_code: "pro-02",
              remaining_pct: 95,
              lease: { id: 9, provider: "gemini", account_code: "pro-02", slot_no: 2 },
              switch_event: { lease_id: 9, from_account_code: "ultra-3", to_account_code: "pro-02", to_slot_no: 2 },
            }),
          );
          return;
        }
        if (req.url === "/api/v1/leases/release") {
          lastReleaseBody = body;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }
        if (req.url === "/api/v1/leases/release-receipt") {
          lastReceiptBody = body;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise<void>((r) => mockSrv.listen(0, "127.0.0.1", r));
    const port = (mockSrv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const hall = await getCarpoolHall(base);
      expect(hall.access_policy).toBe("hybrid");

      const acq = await acquireSeat(base, "sk-test", {
        client_kind: "agy-cli",
        client_os: "darwin",
        device_fingerprint: "fp-1",
      });
      expect(acq.lease_id).toBe(9);

      const st = await getMySeat(base, "sk-test", "gemini");
      expect(st.active).toBe(true);

      const sw = await switchSeat(base, "sk-test", {
        provider: "gemini",
        account_code: "auto",
        client_kind: "agy-cli",
        device_fingerprint: "fp-1",
        lease_token: acq.lease_token,
        from_account_code: "ultra-3",
      });
      const verified = verifySwitchReceipt(sw, {
        provider: "gemini",
        expectedLeaseId: 9,
        fromAccountCode: "ultra-3",
        requireActualSwitch: true,
      });
      expect(verified).toEqual({ accountCode: "pro-02", switched: true, alreadySwitched: false });

      const rel = await releaseSeat(base, "sk-test", acq.lease_token);
      expect(rel.released).toBe(true);
      expect(JSON.parse(lastReleaseBody).lease_token).toBe("ya29.tako-seat.abc");

      const relReceipt = await releaseSeatByReceipt(base, "sk-test", {
        provider: "gemini",
        device_fingerprint: "fp-1",
        expected_token_hash: "a".repeat(64),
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
          res.end(
            JSON.stringify({
              lease_id: 77,
              provider: "gemini",
              lease_token: "ya29.tako-seat.e2e-lease-77",
              account_code: currentAcc,
              account_email: "seat-u7@tako.local",
              installation_id: "cloud-e2e-iid",
              max_seats: 3,
              auto_switch: true,
              slot_no: 1,
              expires_at: "2026-12-23T00:00:00Z",
              remain_quota: 1_500_000,
              remain_cny: 1.0,
              reused_existing: false,
            }),
          );
          return;
        }
        if (req.url === "/api/v1/leases/switch") {
          const parsed = JSON.parse(body || "{}");
          const prevAcc = currentAcc;
          if (parsed.from_account_code) {
            switchFromHistory.push(String(parsed.from_account_code));
          }
          // Mirror real agy-seat-gateway: if from_account_code is stale (!== currentAcc), return already_switched
          if (parsed.account_code === "auto" && parsed.from_account_code && parsed.from_account_code !== currentAcc) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                switched: false,
                already_switched: true,
                account_code: currentAcc,
                remaining_pct: 92,
                lease: { id: 77, provider: "gemini", account_code: currentAcc, slot_no: 2 },
                switch_event: null,
              }),
            );
            return;
          }
          currentAcc =
            parsed.account_code && parsed.account_code !== "auto"
              ? parsed.account_code
              : (autoSwitchTargets.shift() ?? "pro-fallback-99");
          switchCount++;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              switched: true,
              already_switched: false,
              account_code: currentAcc,
              remaining_pct: 92,
              lease: { id: 77, provider: "gemini", account_code: currentAcc, slot_no: 2 },
              switch_event: { lease_id: 77, from_account_code: prevAcc, to_account_code: currentAcc, to_slot_no: 2 },
            }),
          );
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
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-Tako-Seat-Account": currentAcc,
          });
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
    const gwPort = (mockGw.address() as AddressInfo).port;
    const gwUrl = `http://127.0.0.1:${gwPort}`;
    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const childEnv = {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      TAKO_HOME: takoHome,
      TAKO_API_KEY: "sk-e2e-admin",
      TAKO_SEAT_GATEWAY_URL: gwUrl,
      TAKO_DEV: "1",
    };

    try {
      const bridgeProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "bridge", "--client", "cli", "--json", "--release-on-exit", "--restore-on-exit"],
        {
          env: childEnv,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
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

      // 1. Trigger switchable 429 through local bridge -> automatic zero-restart switch fires!
      const r429 = await httpsViaConnectProxy({
        proxyPort,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?trigger429=1",
        method: "POST",
        caPem,
      });
      expect(r429.status).toBe(429);

      const switchedEv = await readNextEvent();
      expect(switchedEv.event).toBe("seat_switched");
      expect(switchedEv.source).toBe("client");
      expect(switchedEv.from_account_code).toBe("ultra-3");
      expect(switchedEv.to_account_code).toBe("pro-backup-01");
      expect(switchCount).toBe(1);

      // 2. Manual `tako agy seat switch pro-manual-02 --json` works concurrently while bridge holds lock
      const manualSwProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "switch", "pro-manual-02", "--json"],
        { env: childEnv, stdout: "pipe", stderr: "pipe" },
      );
      const manualSwExit = await manualSwProc.exited;
      const manualSwStdout = await new Response(manualSwProc.stdout).text();
      expect(manualSwExit).toBe(0);
      expect(JSON.parse(manualSwStdout).account_code).toBe("pro-manual-02");

      // 2b. Immediate switchable 429 from pro-manual-02 with NO intervening 2xx response MUST sync
      //     currentAccount from X-Tako-Seat-Account and send from_account_code="pro-manual-02" (not stale pro-backup-01)
      const r429AfterManual = await httpsViaConnectProxy({
        proxyPort,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:streamGenerateContent?trigger429=1",
        method: "POST",
        caPem,
      });
      expect(r429AfterManual.status).toBe(429);

      const switchedAfterManualEv = await readNextEvent();
      expect(switchedAfterManualEv.event).toBe("seat_switched");
      expect(switchedAfterManualEv.source).toBe("client");
      expect(switchedAfterManualEv.switched).toBe(true);
      expect(switchedAfterManualEv.from_account_code).toBe("pro-manual-02");
      expect(switchedAfterManualEv.to_account_code).toBe("pro-after-manual-03");
      expect(switchFromHistory).toContain("pro-manual-02");

      // 3. Subsequent request through bridge sees the auto-switched account without restarting bridge
      const rAfter = await httpsViaConnectProxy({
        proxyPort,
        targetHost: "daily-cloudcode-pa.googleapis.com",
        path: "/v1internal:loadCodeAssist",
        caPem,
      });
      expect(rAfter.status).toBe(200);
      expect(JSON.parse(rAfter.body).account).toBe("pro-after-manual-03");

      // 4. Close bridge stdin -> release fails transiently (502), personal files STILL restored, receipt kept!
      bridgeProc.stdin.end();
      await bridgeProc.exited;
      const stderrText = await new Response(bridgeProc.stderr).text();
      expect(stderrText).toContain("自动归还席位失败");
      expect(readFileSync(join(cliDir, "antigravity-oauth-token"), "utf8")).toBe(personalTok);
      expect(readFileSync(join(cliDir, "installation_id"), "utf8")).toBe("personal-e2e-iid");
      expect(readSeatReceipt(homeDir)).not.toBeNull();

      // 5. Retry `tako agy seat release --json` -> uses /api/v1/leases/release-receipt and clears receipt!
      const retryRelProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "release", "--json"],
        { env: childEnv, stdout: "pipe", stderr: "pipe" },
      );
      const retryRelExit = await retryRelProc.exited;
      const retryRelStdout = await new Response(retryRelProc.stdout).text();
      expect(retryRelExit).toBe(0);
      expect(JSON.parse(retryRelStdout)).toEqual({ ok: true, released: true });
      expect(releasedByReceipt).toBe(true);
      expect(readSeatReceipt(homeDir)).toBeNull();

      // 6. Calling `tako agy seat release --json` again with no local receipt/placeholder refuses blind release
      const blindRelProc = Bun.spawn(
        [process.execPath, entryPath, "agy", "seat", "release", "--json"],
        { env: childEnv, stdout: "pipe", stderr: "pipe" },
      );
      const blindRelExit = await blindRelProc.exited;
      const blindRelStdout = await new Response(blindRelProc.stdout).text();
      expect(blindRelExit).toBe(1);
      expect(JSON.parse(blindRelStdout).ok).toBe(false);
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

    // Config A writes receipt, while live placeholder on disk belongs to Config B (edge case where live hash !== receipt hash)
    writeSeatReceipt(
      homeDir,
      buildSeatReceipt({
        stateDir: stateA,
        gatewayUrl: "https://seat.shiroha.tech",
        leaseToken: "ya29.tako-seat.owner-a-tok",
        takoToken: "sk-owner-a",
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 91,
        accountCode: "ultra-3",
      }),
    );
    writePlaceholderTokens(homeDir, stateB, "ya29.tako-seat.owner-b-tok", "b@tako.local");

    const entryPath = join(import.meta.dir, "..", "src", "index.ts");
    const proc = Bun.spawn(
      [process.execPath, entryPath, "agy", "seat", "restore-personal", "--forget-lease", "--json"],
      {
        env: {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          TAKO_HOME: takoHomeB,
          TAKO_DEV: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(stdout) as { ok: boolean; forgot_lease?: boolean; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.forgot_lease).toBeUndefined();
    expect(readSeatReceipt(homeDir)?.lease_id).toBe(91);
  });
});


describe("agy 1.6.3 unified oauth token & CA env support", () => {
  test("backs up, injects unified:true + empty session sidecar, and restores personal unified login cleanly", () => {
    const homeDir = makeTempDir("agy-unified-home-");
    const stateDir = makeTempDir("agy-unified-state-");
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });

    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");
    const personalUnified = JSON.stringify({
      token: { access_token: "ya29.real-personal", refresh_token: "1//real-personal-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "personal@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, personalUnified, "utf8");
    writeFileSync(unifiedSessionPath, "session-personal-abc", "utf8");

    const before = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(before.hasLivePersonalCliToken).toBe(true);
    expect(before.hasLivePersonalCliUnifiedToken).toBe(true);
    expect(before.hasLivePlaceholder).toBe(false);

    const written = writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.unified123", "seat@tako.local");
    expect(written.personalBackedUp).toBe(true);
    expect(written.cliUnifiedTokenPath).toBe(unifiedPath);

    const injectedUnified = JSON.parse(readFileSync(unifiedPath, "utf8"));
    expect(injectedUnified.unified).toBe(true);
    expect(injectedUnified.token.access_token).toBe("ya29.tako-seat.unified123");
    expect(injectedUnified.id_token_email).toBe("seat@tako.local");
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("");

    const during = inspectPersonalGoogleAuth(homeDir, stateDir);
    expect(during.hasLivePlaceholder).toBe(true);
    expect(during.hasLivePersonalCliUnifiedToken).toBe(false);
    expect(during.hasBackupCliToken).toBe(true);

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("session-personal-abc");
  });

  test("clears unified token and empty session sidecar on fresh machine without residue", () => {
    const homeDir = makeTempDir("agy-unified-fresh-home-");
    const stateDir = makeTempDir("agy-unified-fresh-state-");
    const cliDir = join(homeDir, ".gemini", "antigravity-cli");
    const unifiedPath = join(cliDir, "antigravity-oauth-token-unified");
    const unifiedSessionPath = join(cliDir, "antigravity-oauth-token-unified-session");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.fresh456", "seat@tako.local");
    expect(existsSync(unifiedPath)).toBe(true);
    expect(existsSync(unifiedSessionPath)).toBe(true);

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.clearedPlaceholders).toBeGreaterThanOrEqual(3);
    expect(existsSync(unifiedPath)).toBe(false);
    expect(existsSync(unifiedSessionPath)).toBe(false);
  });

  test("rewritten unified session restores the personal original and keeps the only backup if that write fails", () => {
    const homeDir = makeTempDir("agy-unified-rewrite-home-");
    const stateDir = makeTempDir("agy-unified-rewrite-state-");
    const personalSession = "session-personal-abc";
    const { unifiedPath, unifiedSessionPath, personalUnified } = writePersonalUnifiedLogin(homeDir, personalSession);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.rewrite1", "seat@tako.local");
    const backedUp = readUnifiedSessionBackup(stateDir);
    expect(backedUp?.raw).toBe(personalSession);
    writeFileSync(unifiedSessionPath, "seat-rewrote-session", "utf8");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.restoredCli).toBe(true);
    expect(restored.unifiedSessionRestored).toBe(true);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);
    expect(readUnifiedSessionBackup(stateDir)).toBeNull();
    expect(formatRestorePersonalMessage(restored, false)).toContain("无损恢复");

    const homeDir2 = makeTempDir("agy-unified-rewrite-fail-home-");
    const stateDir2 = makeTempDir("agy-unified-rewrite-fail-state-");
    const seeded = writePersonalUnifiedLogin(homeDir2, personalSession);
    writePlaceholderTokens(homeDir2, stateDir2, "ya29.tako-seat.rewrite2", "seat@tako.local");
    writeFileSync(seeded.unifiedSessionPath, "seat-rewrote-session", "utf8");
    const backupBeforeFailure = readUnifiedSessionBackup(stateDir2);
    expect(backupBeforeFailure?.raw).toBe(personalSession);
    rmSync(seeded.unifiedSessionPath);
    mkdirSync(seeded.unifiedSessionPath);

    expect(() => restorePersonalOrClearPlaceholder(homeDir2, stateDir2)).toThrow();
    expect(readUnifiedSessionBackup(stateDir2)?.raw).toBe(personalSession);
    expect(readUnifiedSessionBackup(stateDir2)?.rel).toBe(backupBeforeFailure?.rel);
    expect(existsSync(join(stateDir2, "backup", "gemini-session-manifest.json"))).toBe(true);

    rmSync(seeded.unifiedSessionPath, { recursive: true, force: true });
    const retried = restorePersonalOrClearPlaceholder(homeDir2, stateDir2);
    expect(retried.unifiedSessionRestored).toBe(true);
    expect(retried.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(seeded.unifiedSessionPath, "utf8")).toBe(personalSession);
    expect(readFileSync(seeded.unifiedPath, "utf8")).toBe(seeded.personalUnified);
    expect(readUnifiedSessionBackup(stateDir2)).toBeNull();
    expect(formatRestorePersonalMessage(retried, false)).toContain("无损恢复");
  });

  test("a second inject does not replace the personal session backup with bytes written during the seat", () => {
    const homeDir = makeTempDir("agy-unified-reinject-home-");
    const stateDir = makeTempDir("agy-unified-reinject-state-");
    const personalSession = "session-personal-abc";
    const { unifiedPath, unifiedSessionPath, personalUnified } = writePersonalUnifiedLogin(homeDir, personalSession);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.once", "seat@tako.local");
    const firstBackup = readUnifiedSessionBackup(stateDir);
    expect(firstBackup?.raw).toBe(personalSession);
    writeFileSync(unifiedSessionPath, "seat-session-during-first-lease", "utf8");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.twice", "seat@tako.local");
    const secondBackup = readUnifiedSessionBackup(stateDir);
    expect(secondBackup?.rel).toBe(firstBackup?.rel);
    expect(secondBackup?.raw).toBe(personalSession);
    expect(secondBackup?.raw).not.toBe("seat-session-during-first-lease");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.unifiedSessionRestored).toBe(true);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(unifiedPath, "utf8")).toBe(personalUnified);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe(personalSession);
    expect(formatRestorePersonalMessage(restored, false)).toContain("无损恢复");
  });

  test("fresh machine removes a seat-created session file after it is rewritten", () => {
    const homeDir = makeTempDir("agy-unified-fresh-rewrite-home-");
    const stateDir = makeTempDir("agy-unified-fresh-rewrite-state-");
    const unifiedSessionPath = join(homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified-session");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.fresh-rewrite", "seat@tako.local");
    expect(existsSync(unifiedSessionPath)).toBe(true);
    writeFileSync(unifiedSessionPath, "seat-created-then-rewritten", "utf8");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(existsSync(unifiedSessionPath)).toBe(false);
    expect(restored.unifiedSessionRestored).toBe(false);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(restored.clearedPlaceholders).toBeGreaterThanOrEqual(3);
    expect(formatRestorePersonalMessage(restored, false)).not.toContain("无损恢复");
  });

  test("keeping a new personal unified login does not overwrite the session or delete the only session backup", () => {
    const homeDir = makeTempDir("agy-unified-new-login-home-");
    const stateDir = makeTempDir("agy-unified-new-login-state-");
    const personalSession = "session-personal-abc";
    const { unifiedPath, unifiedSessionPath } = writePersonalUnifiedLogin(homeDir, personalSession);

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.keep-new", "seat@tako.local");
    writeFileSync(unifiedSessionPath, "seat-session-left-in-place", "utf8");
    const newLogin = JSON.stringify({
      token: { access_token: "ya29.new-personal", refresh_token: "1//new-personal-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "new@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, newLogin, "utf8");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(readFileSync(unifiedPath, "utf8")).toBe(newLogin);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("seat-session-left-in-place");
    expect(restored.unifiedSessionRestored).toBe(false);
    expect(restored.unifiedSessionBackupRetained).toBe(true);
    expect(readUnifiedSessionBackup(stateDir)?.raw).toBe(personalSession);
    const message = formatRestorePersonalMessage(restored, false);
    expect(message).not.toContain("已无损恢复");
    expect(message).toContain("备份仍在");
  });

  test("a personal re-login between seat runs replaces the unified session backup", () => {
    const homeDir = makeTempDir("agy-unified-relogin-home-");
    const stateDir = makeTempDir("agy-unified-relogin-state-");
    const { unifiedPath, unifiedSessionPath } = writePersonalUnifiedLogin(homeDir, "session-personal-abc");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.relogin-1", "seat@tako.local");
    const relogin = JSON.stringify({
      token: { access_token: "ya29.relogin-personal", refresh_token: "1//relogin-rt", token_type: "Bearer" },
      auth_method: "consumer",
      id_token_email: "relogin@example.com",
      unified: true,
    });
    writeFileSync(unifiedPath, relogin, "utf8");
    writeFileSync(unifiedSessionPath, "session-relogin-xyz", "utf8");

    writePlaceholderTokens(homeDir, stateDir, "ya29.tako-seat.relogin-2", "seat@tako.local");
    expect(readUnifiedSessionBackup(stateDir)?.raw).toBe("session-relogin-xyz");

    const restored = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    expect(restored.unifiedSessionRestored).toBe(true);
    expect(restored.unifiedSessionBackupRetained).toBe(false);
    expect(readFileSync(unifiedPath, "utf8")).toBe(relogin);
    expect(readFileSync(unifiedSessionPath, "utf8")).toBe("session-relogin-xyz");
  });

  test("buildSeatChildEnv injects AGY_CA_CERT, AGY_LLM_GATEWAY_CA_CERT, and AGY_CLI_FORCE_FILE_TOKEN_STORAGE", () => {
    const res = buildSeatChildEnv({}, "http://127.0.0.1:43210", "/tmp/ca.crt", "/tmp/ca-bundle.pem");
    expect(res.env.AGY_CA_CERT).toBe("/tmp/ca.crt");
    expect(res.env.AGY_LLM_GATEWAY_CA_CERT).toBe("/tmp/ca.crt");
    expect(res.env.SSL_CERT_FILE).toBe("/tmp/ca-bundle.pem");
    expect(res.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
  });

  test("formatCanonicalHardwareId matches exact Go/Rust cross-client SHA-256 vector and acquireSeat sends hardware metadata", async () => {
    expect(
      formatCanonicalHardwareId("darwin", "AABBCCDD-1122-3344-5566-77889900AABB", "MacA", "arm64"),
    ).toBe("hw-c296ccaaa8cea6ef0ec2e4511d0e0eb7");
    expect(formatCanonicalHardwareId("darwin", "", "MacA.local", "x64")).toBe("hw-363ae8cd3478e2b7b4cca5e642b31345");
    expect(
      formatCanonicalHardwareId("win32", "11111111-2222-3333-4444-555555555555", "PC", "x64"),
    ).toBe(formatCanonicalHardwareId("windows", "11111111-2222-3333-4444-555555555555", "PC", "amd64"));

    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          lease_id: 1,
          lease_token: "ya29.tako-seat.hw-test",
          account_code: "u20-test",
          account_email: "seat@tako.local",
          slot_no: 1,
          expires_at: "2027-01-26T00:00:00Z",
          remain_quota: 1000,
          remain_cny: 10,
          reused_existing: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    await acquireSeat(
      "https://seat.shiroha.tech",
      "sk-test",
      {
        client_kind: "agy-cli",
        client_os: "darwin",
        device_fingerprint: "tako-cli-fp",
      },
      mockFetch,
    );

    expect(typeof capturedBody?.device_hardware_id).toBe("string");
    expect(String(capturedBody?.device_hardware_id)).toMatch(/^hw-[0-9a-f]{32}$/);
    expect(typeof capturedBody?.device_name).toBe("string");
    expect(String(capturedBody?.device_name).length).toBeGreaterThan(0);
    expect(typeof capturedBody?.device_os_version).toBe("string");
  });
});
