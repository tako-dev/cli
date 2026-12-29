import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { checkSeatAccess } from "../src/clients/agy-seat/access";
import { extractSpkiBitStringPayload, readDerTlv } from "../src/clients/agy-seat/ca";
import {
  DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS,
  DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES,
  directNodeFetch,
} from "../src/clients/agy-seat/direct-http";
import { probeIsLocalSeatBridge } from "../src/clients/agy-seat/network";
import { redactSecretValues, sanitizeDaemonStderr } from "../src/clients/agy-seat/redact";
import { sanitizeDaemonStderr as spawnSanitizeDaemonStderr } from "../src/clients/agy-seat/shared-bridge-spawn";
import { atomicWriteFile } from "../src/clients/agy-seat/storage";

const tempDirs: string[] = [];
const activeServers: Array<http.Server | net.Server> = [];
const activeSockets: net.Socket[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const sock of activeSockets.splice(0)) {
    try { sock.destroy(); } catch { /* ignore */ }
  }
  for (const srv of activeServers.splice(0)) {
    if ("closeAllConnections" in srv && typeof srv.closeAllConnections === "function") {
      try { srv.closeAllConnections(); } catch { /* ignore */ }
    }
    await new Promise<void>((r) => srv.close(() => r()));
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("P0-6: ca.ts DER parser unsigned length & bounds validation", () => {
  test("readDerTlv parses valid short and long definite lengths and rejects malformed inputs deterministically", () => {
    const shortTlv = readDerTlv(Buffer.from([0x04, 0x03, 0x61, 0x62, 0x63]), 0);
    expect(shortTlv).toEqual({ tag: 0x04, length: 3, contentStart: 2, end: 5 });

    const payload = Buffer.alloc(300, 0xaa);
    const longBuf = Buffer.concat([Buffer.from([0x04, 0x82, 0x01, 0x2c]), payload]);
    const longTlv = readDerTlv(longBuf, 0);
    expect(longTlv).toEqual({ tag: 0x04, length: 300, contentStart: 4, end: 304 });

    expect(() => readDerTlv(Buffer.from([0x30, 0x84, 0x80, 0x00, 0x00, 0x01, 0x00]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0x00]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x80, 0x00, 0x00]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x85, 0x00, 0x00, 0x00, 0x00, 0x01, 0xaa]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.alloc(0), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x82, 0x01]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x05, 0x01, 0x02]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x00]), -1)).toThrow(RangeError);
  });

  test("extractSpkiBitStringPayload parses real ECDSA SPKI and throws deterministically on malformed SPKI DER", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
    const rawKey = extractSpkiBitStringPayload(spkiDer);
    expect(rawKey.length).toBe(65);
    expect(rawKey[0]).toBe(0x04);

    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x84, 0x80, 0x00, 0x00, 0x01, 0x30, 0x00])),
    ).toThrow(RangeError);
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x08, 0x30, 0x84, 0x80, 0x00, 0x00, 0x01, 0x03, 0x01])),
    ).toThrow(RangeError);
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x09, 0x30, 0x00, 0x03, 0x84, 0x80, 0x00, 0x00, 0x01, 0x00])),
    ).toThrow(RangeError);
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x06, 0x30, 0x00, 0x03, 0x80, 0x00, 0x00])),
    ).toThrow(RangeError);
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x08, 0x30, 0x85, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00])),
    ).toThrow(RangeError);
    expect(() => extractSpkiBitStringPayload(spkiDer.subarray(0, 12))).toThrow(RangeError);
    expect(() => extractSpkiBitStringPayload(Buffer.from([0x30, 0x04, 0x30, 0x00, 0x03, 0x00]))).toThrow(RangeError);
  });
});

describe("P0-7: unified credential redactor (redact.ts)", () => {
  test("shared-bridge-spawn re-exports unified sanitizeDaemonStderr and scrubs all required keys across JSON, headers, query, and key=val", () => {
    expect(spawnSanitizeDaemonStderr).toBe(sanitizeDaemonStderr);

    const secrets = [
      "tk_secret_tako_tok_01",
      "tkey_secret_api_02",
      "INV_SECRET_ROOM_03",
      "goog_api_key_secret_04",
      "lease_tok_secret_05",
      "bridge_tok_secret_06",
      "acc_tok_secret_07",
      "ref_tok_secret_08",
      "auth_raw_secret_09",
      "my_raw_secret_10",
      "my_raw_password_11",
      "json_auth_bearer_secret_12",
      "hdr_goog_secret_13",
      "hdr_invite_secret_14",
      "qs_tako_tok_15",
      "qs_tako_api_16",
      "qs_invite_17",
      "qs_goog_18",
      "kv_lease_19",
      "kv_bridge_20",
      "kv_access_21",
      "kv_refresh_22",
      "kv_auth_23",
      "kv_secret_24",
      "kv_pass_25",
    ];

    const jsonSample = JSON.stringify({
      tako_token: secrets[0],
      tako_api_key: secrets[1],
      invite_code: secrets[2],
      "x-goog-api-key": secrets[3],
      lease_token: secrets[4],
      bridge_token: secrets[5],
      access_token: secrets[6],
      refresh_token: secrets[7],
      authorization: `Bearer ${secrets[11]}`,
      secret: secrets[9],
      password: secrets[10],
    });
    const headerSample = [
      `Authorization: Bearer ${secrets[8]}`,
      `X-Goog-Api-Key: ${secrets[12]}`,
      `invite_code: ${secrets[13]}`,
    ].join("\n");
    const querySample =
      `https://seat.example.test/api?tako_token=${secrets[14]}&tako_api_key=${secrets[15]}&invite_code=${secrets[16]}&x-goog-api-key=${secrets[17]}`;
    const kvSample =
      `lease_token=${secrets[18]};bridge_token="${secrets[19]}" access_token='${secrets[20]}' refresh_token=${secrets[21]} (authorization=${secrets[22]}) secret=${secrets[23]} password=${secrets[24]}`;

    const fullRedacted = redactSecretValues([jsonSample, headerSample, querySample, kvSample].join("\n"));
    for (const secret of secrets) {
      expect(fullRedacted).not.toContain(secret);
    }

    const boundarySecret = "BOUNDARY_SECRET_TOKEN_XYZ_9999";
    const longInput = `${"a".repeat(390)}${boundarySecret}${"b".repeat(50)}`;
    const truncated = sanitizeDaemonStderr(longInput, { secrets: [boundarySecret] });
    expect(truncated).not.toContain("BOUNDARY_SECRET");
    expect(truncated).toContain("[REDACTED]");
    expect(redactSecretValues("MISSING_TAKO_TOKEN: please sign in")).toBe("MISSING_TAKO_TOKEN: please sign in");
  });
});

describe("P1: foundational hardening (storage, app routing, direct-http, access, network)", () => {
  test("atomicWriteFile cleans up orphan .tmp file when rename fails", () => {
    const dir = makeTempDir("tako-w0-atomic-");
    const targetDir = join(dir, "existing-dir");
    mkdirSync(targetDir, { recursive: true });

    expect(() => atomicWriteFile(targetDir, "data")).toThrow();
    const leftoverTmp = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    expect(leftoverTmp).toEqual([]);
  });

  test("app.ts strips --no-update once at runCli entry across agent, agy seat, and agy feedback", () => {
    const entryPath = join(process.cwd(), "src", "index.ts");
    const root = makeTempDir("tako-w0-routing-");
    const fakeHome = join(root, "home");
    const fakeTako = join(root, "tako");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeTako, { recursive: true });
    const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, TAKO_HOME: fakeTako };

    const agentRes = spawnSync(process.execPath, [entryPath, "--no-update", "agent", "--help"], {
      encoding: "utf8",
      env,
      timeout: 15_000,
    });
    expect(agentRes.status).toBe(0);
    expect(agentRes.stdout).toContain("tako agent");

    const seatRes = spawnSync(process.execPath, [entryPath, "--no-update", "agy", "seat", "help"], {
      encoding: "utf8",
      env,
      timeout: 15_000,
    });
    expect(seatRes.status).toBe(0);
    expect(seatRes.stdout).toContain("tako agy seat");

    const feedbackRes = spawnSync(process.execPath, [entryPath, "--no-update", "agy", "feedback", "status"], {
      encoding: "utf8",
      env,
      timeout: 15_000,
    });
    expect(feedbackRes.status).toBe(0);
    expect(feedbackRes.stdout).toContain("Antigravity 进度反馈");
  });

  test("directNodeFetch enforces explicit socket idle timeout and max response body limit (CL, chunked, EOF, gzip)", async () => {
    expect(DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES).toBe(16 * 1024 * 1024);

    const silentServer = net.createServer((sock) => {
      activeSockets.push(sock);
    });
    activeServers.push(silentServer);
    await new Promise<void>((r) => silentServer.listen(0, "127.0.0.1", () => r()));
    const silentPort = (silentServer.address() as AddressInfo).port;

    const t0 = Date.now();
    await expect(
      directNodeFetch(`http://127.0.0.1:${silentPort}/hang`, { idleTimeoutMs: 120 }),
    ).rejects.toThrow("idle timeout");
    expect(Date.now() - t0).toBeLessThan(1_500);

    const rawServer = net.createServer((sock) => {
      activeSockets.push(sock);
      let reqBuf = "";
      sock.on("data", (chunk) => {
        reqBuf += chunk.toString("latin1");
        if (!reqBuf.includes("\r\n\r\n")) return;
        const firstLine = reqBuf.split("\r\n")[0] ?? "";
        if (firstLine.includes("GET /cl ")) {
          const body = Buffer.alloc(2048, 0x41);
          sock.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.toString("latin1")}`);
        } else if (firstLine.includes("GET /chunked ")) {
          const part = "B".repeat(600);
          const hex = part.length.toString(16);
          sock.end(
            `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${hex}\r\n${part}\r\n${hex}\r\n${part}\r\n0\r\n\r\n`,
          );
        } else if (firstLine.includes("GET /eof ")) {
          sock.end(`HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n${"C".repeat(2048)}`);
        } else if (firstLine.includes("GET /gzip-bomb ")) {
          const compressed = gzipSync(Buffer.alloc(32 * 1024, 0x44));
          const head = Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${compressed.length}\r\nConnection: close\r\n\r\n`,
            "latin1",
          );
          sock.end(Buffer.concat([head, compressed]));
        } else {
          sock.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        }
      });
    });
    activeServers.push(rawServer);
    await new Promise<void>((r) => rawServer.listen(0, "127.0.0.1", () => r()));
    const rawPort = (rawServer.address() as AddressInfo).port;

    for (const path of ["/cl", "/chunked", "/eof", "/gzip-bomb"]) {
      await expect(
        directNodeFetch(`http://127.0.0.1:${rawPort}${path}`, { maxResponseBytes: 1024 }),
      ).rejects.toThrow("exceeds maximum allowed size");
    }

    const okResp = await directNodeFetch(`http://127.0.0.1:${rawPort}/ok`, { maxResponseBytes: 1024 });
    expect(await okResp.text()).toBe("ok");
  });

  test("probeIsLocalSeatBridge enforces wall-clock timeout even when resp.json() hangs forever", async () => {
    const hangingJsonFetch = (async () =>
      new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;

    const start = Date.now();
    const ok = await probeIsLocalSeatBridge("http://127.0.0.1:18999", 80, hangingJsonFetch);
    expect(ok).toBe(false);
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  test("checkSeatAccess unrefs its abort timeout timer so it cannot keep event loop alive", async () => {
    const accessSrc = readFileSync(join(process.cwd(), "src", "clients", "agy-seat", "access.ts"), "utf8");
    expect(accessSrc).toContain("timer.unref?.()");

    const fastFetch = (async () =>
      new Response(JSON.stringify({ ok: true, allowed: true, user_id: 9 }), { status: 200 })) as unknown as typeof fetch;
    const res = await checkSeatAccess("https://seat.example.test", "sk-ok-1234", fastFetch, {
      timeoutMs: 5_000,
      maxRetries: 0,
    });
    expect(res).toEqual({ allowed: true, status: "allowed", userId: 9 });
  });
});
