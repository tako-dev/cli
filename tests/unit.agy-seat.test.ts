import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import {
  SeatLocalCA,
  classifyUpstreamStatus,
  startSeatLocalBridge,
  type BridgeStatusEvent,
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

describe("agy-seat Local CA + MITM Bridge", () => {
  test("reloaded persisted CA preserves SKI/AKI match and completes strict TLS handshake through bridge", async () => {
    const dir = makeTempDir("tako-seat-ca-reload-");
    const caDir = join(dir, "ca");

    const ca1 = SeatLocalCA.loadOrCreate(caDir);
    expect(existsSync(ca1.certPath)).toBe(true);
    expect(existsSync(ca1.keyPath)).toBe(true);

    const ca2 = SeatLocalCA.loadOrCreate(caDir);
    expect(ca2.certPem).toBe(ca1.certPem);

    const leaf = ca2.issueLeaf("daily-cloudcode-pa.googleapis.com");
    expect(leaf.certPem).toContain("BEGIN CERTIFICATE");
    expect(ca2.issueLeaf("daily-cloudcode-pa.googleapis.com")).toBe(leaf);

    const leafPath = join(dir, "leaf.crt");
    writeFileSync(leafPath, leaf.certPem);
    const opensslCheck = spawnSync("openssl", ["verify", "-CAfile", ca2.certPath, leafPath], {
      encoding: "utf8",
    });
    if (!opensslCheck.error) {
      expect(opensslCheck.status).toBe(0);
      expect(`${opensslCheck.stdout}${opensslCheck.stderr}`).toContain("OK");
    }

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
