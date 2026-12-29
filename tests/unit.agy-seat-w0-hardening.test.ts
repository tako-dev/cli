import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  executeSeatRelease,
  executeSeatRestorePersonal,
  executeSeatSwitch,
} from "../src/clients/agy-seat/actions";
import { checkSeatAccess } from "../src/clients/agy-seat/access";
import { extractSpkiBitStringPayload, readDerTlv } from "../src/clients/agy-seat/ca";
import {
  DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS,
  DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES,
  directNodeFetch,
} from "../src/clients/agy-seat/direct-http";
import type { ResolvedSeatCredentials } from "../src/clients/agy-seat/gateway-client";
import { probeIsLocalSeatBridge } from "../src/clients/agy-seat/network";
import { redactSecretValues, sanitizeDaemonStderr } from "../src/clients/agy-seat/redact";
import {
  buildSeatReceipt,
  ForeignSeatOwnerError,
  readSeatReceipt,
  seatReceiptPath,
  writeSeatReceipt,
} from "../src/clients/agy-seat/session";
import { sanitizeDaemonStderr as spawnSanitizeDaemonStderr } from "../src/clients/agy-seat/shared-bridge-spawn";
import {
  atomicWriteFile,
  PLACEHOLDER_ACCESS_PREFIX,
  sha256Hex,
  tokenPaths,
  UntracedSeatPlaceholderError,
} from "../src/clients/agy-seat/storage";
import { writePlaceholderTokens } from "../src/clients/agy-seat/tokens";
import {
  detachAddedStdinInputListeners,
  snapshotStdinInputListeners,
} from "../src/ui/ink/views/SeatMenuView";

const tempDirs: string[] = [];
const activeServers: Array<http.Server | net.Server> = [];
const activeSockets: net.Socket[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCreds(root: string, opts?: { token?: string; gatewayUrl?: string; stateName?: string }): ResolvedSeatCredentials {
  const homeDir = join(root, "home");
  const takoDir = join(root, opts?.stateName ?? "tako");
  const stateDir = join(takoDir, "agy-seat");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return {
    token: opts?.token ?? "sk-user-a-token-1234",
    tokenSource: "test",
    gatewayUrl: opts?.gatewayUrl ?? "https://seat.example.test",
    takoDir,
    homeDir,
    stateDir,
  };
}

const idleBridgeStub = async () => ({ stopped: false, activeSessions: 0 });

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

    // 4-byte length with MSB >= 0x80 must NOT wrap negative via signed int32 shift
    expect(() => readDerTlv(Buffer.from([0x30, 0x84, 0x80, 0x00, 0x00, 0x01, 0x00]), 0)).toThrow(RangeError);
    expect(() => readDerTlv(Buffer.from([0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0x00]), 0)).toThrow(RangeError);

    // numBytes = 0 (BER indefinite length 0x80)
    expect(() => readDerTlv(Buffer.from([0x30, 0x80, 0x00, 0x00]), 0)).toThrow(RangeError);

    // numBytes = 5 (> 4)
    expect(() => readDerTlv(Buffer.from([0x30, 0x85, 0x00, 0x00, 0x00, 0x00, 0x01, 0xaa]), 0)).toThrow(RangeError);

    // Truncated buffers & invalid offsets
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
    expect(rawKey.length).toBe(65); // uncompressed P-256 point (0x04 || X || Y)
    expect(rawKey[0]).toBe(0x04);

    // Outer SEQUENCE with MSB >= 0x80 4-byte length
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x84, 0x80, 0x00, 0x00, 0x01, 0x30, 0x00])),
    ).toThrow(RangeError);

    // AlgorithmIdentifier SEQUENCE with MSB >= 0x80 4-byte length
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x08, 0x30, 0x84, 0x80, 0x00, 0x00, 0x01, 0x03, 0x01])),
    ).toThrow(RangeError);

    // BIT STRING with MSB >= 0x80 4-byte length
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x09, 0x30, 0x00, 0x03, 0x84, 0x80, 0x00, 0x00, 0x01, 0x00])),
    ).toThrow(RangeError);

    // numBytes = 0 in BIT STRING
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x06, 0x30, 0x00, 0x03, 0x80, 0x00, 0x00])),
    ).toThrow(RangeError);

    // numBytes = 5 in AlgorithmIdentifier
    expect(() =>
      extractSpkiBitStringPayload(Buffer.from([0x30, 0x08, 0x30, 0x85, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00])),
    ).toThrow(RangeError);

    // Truncated SPKI & empty BIT STRING (missing unused-bits byte)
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

    // Explicit secrets spanning the 400-char display truncation boundary must be redacted BEFORE truncation.
    const boundarySecret = "BOUNDARY_SECRET_TOKEN_XYZ_9999";
    const longInput = `${"a".repeat(390)}${boundarySecret}${"b".repeat(50)}`;
    const truncated = sanitizeDaemonStderr(longInput, { secrets: [boundarySecret] });
    expect(truncated).not.toContain("BOUNDARY_SECRET");
    expect(truncated).toContain("[REDACTED]");

    // Must not mangle normal uppercase error codes like MISSING_TAKO_TOKEN
    expect(redactSecretValues("MISSING_TAKO_TOKEN: please sign in")).toBe("MISSING_TAKO_TOKEN: please sign in");
  });
});

describe("P1: SeatMenuView.tsx 4 safety divergences & Bun PTY stdin cleanup", () => {
  test("detachAddedStdinInputListeners preserves Bun internal resume listener and pre-existing listeners without arg-less removeAllListeners", () => {
    const emitter = new EventEmitter();
    const bunInternalResume = () => {};
    const preExistingData = () => {};
    const inkData = () => {};
    const inkReadable = () => {};
    const inkKeypress = () => {};
    let removeAllCalled = 0;
    let rawModeValue: boolean | undefined;
    let paused = false;
    let unrefed = false;

    const fakeStdin = Object.assign(emitter, {
      isTTY: true,
      removeAllListeners() {
        removeAllCalled += 1;
        return emitter;
      },
      setRawMode(v: boolean) {
        rawModeValue = v;
      },
      pause() {
        paused = true;
      },
      unref() {
        unrefed = true;
      },
    });

    fakeStdin.on("resume", bunInternalResume);
    fakeStdin.on("data", preExistingData);

    const before = snapshotStdinInputListeners(fakeStdin);

    fakeStdin.on("data", inkData);
    fakeStdin.on("readable", inkReadable);
    fakeStdin.once("keypress", inkKeypress);

    detachAddedStdinInputListeners(fakeStdin, before);

    expect(removeAllCalled).toBe(0);
    expect(fakeStdin.listeners("resume")).toEqual([bunInternalResume]);
    expect(fakeStdin.listeners("data")).toEqual([preExistingData]);
    expect(fakeStdin.listeners("readable")).toEqual([]);
    expect(fakeStdin.listeners("keypress")).toEqual([]);
    expect(rawModeValue).toBe(false);
    expect(paused).toBe(true);
    expect(unrefed).toBe(true);

    // Regression guard: SeatMenuView.tsx code must not invoke arg-less removeAllListeners()
    const seatMenuSrc = readFileSync(join(process.cwd(), "src", "ui", "ink", "views", "SeatMenuView.tsx"), "utf8");
    const codeLines = seatMenuSrc
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
      .join("\n");
    expect(codeLines).not.toContain("removeAllListeners()");
  });

  test("restore-local rejects corrupt/foreign/untraced live placeholders instead of unconditionally claiming them", async () => {
    const root = makeTempDir("tako-w0-restore-");
    const credsA = makeCreds(root, { token: "sk-user-a-1111", stateName: "tako-a" });
    const credsB = makeCreds(root, { token: "sk-user-b-2222", stateName: "tako-b" });

    // Owner A writes placeholder tokens under stateDir A
    const foreignToken = `${PLACEHOLDER_ACCESS_PREFIX}foreign-live-1`;
    writePlaceholderTokens(credsA.homeDir, credsA.stateDir, foreignToken, "a@example.com");

    // Case 1: Corrupt receipt + live placeholder not owned by B -> must refuse without deleting A's placeholder
    writeFileSync(seatReceiptPath(credsB.homeDir), "{corrupt-json", "utf8");
    await expect(
      executeSeatRestorePersonal(credsB, {
        claimUntraced: false,
        forgetLease: true,
        stopSharedBridgeFn: idleBridgeStub,
      }),
    ).rejects.toThrow(ForeignSeatOwnerError);
    expect(readFileSync(tokenPaths(credsA.homeDir, credsA.stateDir).cliTokenPath, "utf8")).toContain(foreignToken);

    // Case 2: Valid foreign receipt belonging to A + live placeholder -> B must refuse
    writeSeatReceipt(
      credsA.homeDir,
      buildSeatReceipt({
        stateDir: credsA.stateDir,
        homeDir: credsA.homeDir,
        gatewayUrl: credsA.gatewayUrl,
        leaseToken: foreignToken,
        takoToken: credsA.token,
        clientKind: "agy-cli",
        deviceFingerprint: "fp-a",
        leaseId: 11,
        accountCode: "U20-••AAA1",
      }),
    );
    await expect(
      executeSeatRestorePersonal(credsB, {
        claimUntraced: false,
        forgetLease: true,
        stopSharedBridgeFn: idleBridgeStub,
      }),
    ).rejects.toThrow(ForeignSeatOwnerError);
    expect(readFileSync(tokenPaths(credsA.homeDir, credsA.stateDir).cliTokenPath, "utf8")).toContain(foreignToken);

    // Case 3: No receipt + untraced placeholder -> B must refuse with UntracedSeatPlaceholderError
    rmSync(seatReceiptPath(credsA.homeDir), { force: true });
    await expect(
      executeSeatRestorePersonal(credsB, {
        claimUntraced: false,
        forgetLease: true,
        stopSharedBridgeFn: idleBridgeStub,
      }),
    ).rejects.toThrow(UntracedSeatPlaceholderError);
    expect(readFileSync(tokenPaths(credsA.homeDir, credsA.stateDir).cliTokenPath, "utf8")).toContain(foreignToken);
  });

  test("switch-auto uses proof.clientKind instead of hardcoded agy-cli and persists updated receipt account_code", async () => {
    const root = makeTempDir("tako-w0-switch-");
    const creds = makeCreds(root, { token: "sk-switch-user-1" });
    const leaseToken = `${PLACEHOLDER_ACCESS_PREFIX}switch-lease-1`;
    writePlaceholderTokens(creds.homeDir, creds.stateDir, leaseToken, "seat@example.com");
    writeSeatReceipt(
      creds.homeDir,
      buildSeatReceipt({
        stateDir: creds.stateDir,
        homeDir: creds.homeDir,
        gatewayUrl: creds.gatewayUrl,
        leaseToken,
        takoToken: creds.token,
        clientKind: "antigravity-hub",
        deviceFingerprint: "fp-hub-1",
        leaseId: 42,
        accountCode: "U20-••OLD1",
      }),
    );

    let capturedBody: Record<string, unknown> | null = null;
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          ok: true,
          switched: true,
          account_code: "U20-••NEW2",
          lease: { id: 42, provider: "gemini", account_code: "U20-••NEW2", slot_no: 2 },
          switch_event: { lease_id: 42, from_account_code: "U20-••OLD1", to_account_code: "U20-••NEW2" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { verified } = await executeSeatSwitch(creds, {
      accountCode: "auto",
      autoSwitch: true,
      fetchFn: mockFetch,
    });

    expect(capturedBody?.client_kind).toBe("antigravity-hub");
    expect(capturedBody?.lease_token).toBe(leaseToken);
    expect(verified.accountCode).toBe("U20-••NEW2");
    expect(readSeatReceipt(creds.homeDir)?.account_code).toBe("U20-••NEW2");
  });

  test("release validates corrupt receipt, live token mismatch, and refuses unverified blind release", async () => {
    const root = makeTempDir("tako-w0-release-");
    const creds = makeCreds(root, { token: "sk-rel-user-1" });
    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
    }) as unknown as typeof fetch;

    // 1. Neither receipt nor live placeholder -> must NOT call remote release blindly
    await expect(
      executeSeatRelease(creds, { fetchFn: mockFetch, stopSharedBridgeFn: idleBridgeStub }),
    ).rejects.toThrow("没有可核验的本地坐席回执或占位凭证");
    expect(fetchCalls).toBe(0);

    // 2. Corrupt receipt -> must fail with ForeignSeatOwnerError without calling gateway
    writeFileSync(seatReceiptPath(creds.homeDir), "{broken", "utf8");
    await expect(
      executeSeatRelease(creds, { fetchFn: mockFetch, stopSharedBridgeFn: idleBridgeStub }),
    ).rejects.toThrow(ForeignSeatOwnerError);
    expect(fetchCalls).toBe(0);

    // 3. Receipt token_hash mismatches live placeholder token -> must fail without calling gateway
    const receiptToken = `${PLACEHOLDER_ACCESS_PREFIX}expected-token`;
    const otherLiveToken = `${PLACEHOLDER_ACCESS_PREFIX}other-live-token`;
    writePlaceholderTokens(creds.homeDir, creds.stateDir, otherLiveToken, "seat@example.com");
    writeSeatReceipt(
      creds.homeDir,
      buildSeatReceipt({
        stateDir: creds.stateDir,
        homeDir: creds.homeDir,
        gatewayUrl: creds.gatewayUrl,
        leaseToken: receiptToken,
        takoToken: creds.token,
        clientKind: "agy-cli",
        deviceFingerprint: "fp-rel-1",
        leaseId: 77,
        accountCode: "U20-••REL1",
      }),
    );
    await expect(
      executeSeatRelease(creds, { fetchFn: mockFetch, stopSharedBridgeFn: idleBridgeStub }),
    ).rejects.toThrow(ForeignSeatOwnerError);
    expect(fetchCalls).toBe(0);

    // 4. Matching receipt + live placeholder token -> releases via exact lease_token and cleans up
    writePlaceholderTokens(creds.homeDir, creds.stateDir, receiptToken, "seat@example.com");
    let releasedLeaseToken: unknown;
    const okReleaseFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      releasedLeaseToken = parsed.lease_token;
      return new Response(JSON.stringify({ ok: true, released: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await executeSeatRelease(creds, { fetchFn: okReleaseFetch, stopSharedBridgeFn: idleBridgeStub });
    expect(res).toEqual({ ok: true, released: true });
    expect(releasedLeaseToken).toBe(receiptToken);
    expect(readSeatReceipt(creds.homeDir)).toBeNull();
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

    // 1. Socket idle timeout on silent TCP peer
    const silentServer = net.createServer((sock) => {
      activeSockets.push(sock);
      // Hold connection open silently without sending any bytes
    });
    activeServers.push(silentServer);
    await new Promise<void>((r) => silentServer.listen(0, "127.0.0.1", () => r()));
    const silentPort = (silentServer.address() as AddressInfo).port;

    const t0 = Date.now();
    await expect(
      directNodeFetch(`http://127.0.0.1:${silentPort}/hang`, { idleTimeoutMs: 120 }),
    ).rejects.toThrow("idle timeout");
    expect(Date.now() - t0).toBeLessThan(1_500);

    // 2. Oversized responses across Content-Length, chunked, EOF, and gzip zip-bomb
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
      new Response(
        new ReadableStream({
          start() {
            // Never enqueue or close: resp.json() hangs indefinitely unless wall-clock bounded
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const start = Date.now();
    const ok = await probeIsLocalSeatBridge("http://127.0.0.1:18999", 80, hangingJsonFetch);
    const elapsed = Date.now() - start;
    expect(ok).toBe(false);
    expect(elapsed).toBeLessThan(1_000);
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
