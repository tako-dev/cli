import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  executeSeatRelease,
  executeSeatRestorePersonal,
  executeSeatSwitch,
} from "../src/clients/agy-seat/actions";
import type { ResolvedSeatCredentials } from "../src/clients/agy-seat/gateway-client";
import {
  buildSeatReceipt,
  ForeignSeatOwnerError,
  readSeatReceipt,
  seatReceiptPath,
  writeSeatReceipt,
} from "../src/clients/agy-seat/session";
import {
  PLACEHOLDER_ACCESS_PREFIX,
  tokenPaths,
  UntracedSeatPlaceholderError,
} from "../src/clients/agy-seat/storage";
import { writePlaceholderTokens } from "../src/clients/agy-seat/tokens";
import {
  detachAddedStdinInputListeners,
  snapshotStdinInputListeners,
} from "../src/ui/ink/views/SeatMenuView";

const tempDirs: string[] = [];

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

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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

    const foreignToken = `${PLACEHOLDER_ACCESS_PREFIX}foreign-live-1`;
    writePlaceholderTokens(credsA.homeDir, credsA.stateDir, foreignToken, "a@example.com");

    // Case 1: Corrupt receipt + live placeholder not owned by B -> must refuse without deleting A's placeholder
    mkdirSync(dirname(seatReceiptPath(credsB.homeDir)), { recursive: true });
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

    await expect(
      executeSeatRelease(creds, { fetchFn: mockFetch, stopSharedBridgeFn: idleBridgeStub }),
    ).rejects.toThrow("没有可核验的本地坐席回执或占位凭证");
    expect(fetchCalls).toBe(0);

    mkdirSync(dirname(seatReceiptPath(creds.homeDir)), { recursive: true });
    writeFileSync(seatReceiptPath(creds.homeDir), "{broken", "utf8");
    await expect(
      executeSeatRelease(creds, { fetchFn: mockFetch, stopSharedBridgeFn: idleBridgeStub }),
    ).rejects.toThrow(ForeignSeatOwnerError);
    expect(fetchCalls).toBe(0);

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
