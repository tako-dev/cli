import { describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_SEAT_ACCOUNT_DISPLAY,
  SEAT_ACCESS_RETRY_DELAY_MS,
  SEAT_ACCESS_TIMEOUT_MS,
  buildSeatChildEnv,
  buildSeatDaemonSpawnEnv,
  buildSeatNoProxyValue,
  checkSeatAccess,
  detectLocalSeatBridgeProxy,
  directNodeFetch,
  formatSeatAccountDisplay,
  hasInheritedSeatBridgeEnv,
  isHostBypassedByNoProxy,
  isMaskedSeatAccountCode,
  probeIsLocalSeatBridge,
  readCachedSeatAccess,
  resolveInitialSeatWhitelistState,
  resolveProbedSeatWhitelistState,
  resolveSeatControlFetch,
  writeCachedSeatAccess,
} from "../src/clients/agy-seat";
import {
  applyAgySeatModeSync,
  formatAgySeatSummary,
  getSavedAgySeatMode,
  normalizeAgySeatMode,
  persistAgySeatMode,
  resolveEffectiveAgySeatAllowed,
} from "../src/clients/agy-seat/mode";
import { inspectAgySeatShim, installAgySeatShim, syncAgySeatShimForMode } from "../src/clients/agy-seat/shim";

function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

describe("Bug 1: checkSeatAccess 12s timeout, retry, cache, and cloud-mode preservation", () => {
  test("default timeout is relaxed to 12000ms and 3.1s+ slow gateway response succeeds without aborting", async () => {
    expect(SEAT_ACCESS_TIMEOUT_MS).toBe(12_000);
    expect(SEAT_ACCESS_RETRY_DELAY_MS).toBe(500);

    let calls = 0;
    const slowFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls++;
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 3_150);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(t);
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
      return new Response(JSON.stringify({ ok: true, allowed: true, user_id: 42 }), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await checkSeatAccess("https://seat.shiroha.tech", "sk-slow-ok", slowFetch);
    expect(res).toEqual({ allowed: true, status: "allowed", userId: 42 });
    expect(calls).toBe(1);
  }, 10_000);

  test("retries once on timeout / transient network error / 5xx, but never retries explicit 401/403 or allowed=false", async () => {
    // 1) Transient timeout followed by success on retry
    let flakyCalls = 0;
    const flakyFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      flakyCalls++;
      if (flakyCalls === 1) {
        await new Promise<void>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("timed out");
            err.name = "AbortError";
            rej(err);
          });
        });
      }
      return new Response(JSON.stringify({ ok: true, allowed: true, user_id: 9 }), { status: 200 });
    }) as unknown as typeof fetch;

    const recovered = await checkSeatAccess("https://seat.shiroha.tech", "sk-retry", flakyFetch, {
      timeoutMs: 40,
      retryDelayMs: 20,
    });
    expect(recovered).toEqual({ allowed: true, status: "allowed", userId: 9 });
    expect(flakyCalls).toBe(2);

    // 2) Persistent network error returns status="network_error" after 1 retry (2 attempts total)
    let downCalls = 0;
    const downFetch = (async () => {
      downCalls++;
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    const netErr = await checkSeatAccess("https://seat.shiroha.tech", "sk-down", downFetch, {
      timeoutMs: 100,
      retryDelayMs: 10,
    });
    expect(netErr).toEqual({ allowed: false, status: "network_error", error: "ECONNRESET" });
    expect(downCalls).toBe(2);

    // 3) 503 gateway error retries once then reports network_error
    let s503Calls = 0;
    const s503Fetch = (async () => {
      s503Calls++;
      return new Response("bad gateway", { status: 503 });
    }) as unknown as typeof fetch;
    const err503 = await checkSeatAccess("https://seat.shiroha.tech", "sk-503", s503Fetch, {
      retryDelayMs: 10,
    });
    expect(err503.status).toBe("network_error");
    expect(err503.allowed).toBe(false);
    expect(s503Calls).toBe(2);

    // 4) Explicit 403 / 401 / HTTP 200 allowed=false -> status="denied" with ZERO retries
    for (const [label, fn] of [
      ["403", async () => new Response(JSON.stringify({ code: "SEAT_ACCESS_DENIED" }), { status: 403 })],
      ["401", async () => new Response("unauthorized", { status: 401 })],
      ["200-false", async () => new Response(JSON.stringify({ ok: true, allowed: false }), { status: 200 })],
    ] as const) {
      let c = 0;
      const res = await checkSeatAccess(
        "https://seat.shiroha.tech",
        `sk-${label}`,
        (async () => {
          c++;
          return fn();
        }) as unknown as typeof fetch,
        { retryDelayMs: 10 },
      );
      expect(res.allowed).toBe(false);
      expect(res.status).toBe("denied");
      expect(c).toBe(1);
    }
  });

  test("caches explicit allowed/denied outcomes, never clobbers cache on network_error, and isolates gateway/token", async () => {
    await withTempDir("tako-seat-access-cache-", async (dir) => {
      const okFetch = (async () =>
        new Response(JSON.stringify({ ok: true, allowed: true, user_id: 11 }), { status: 200 })) as unknown as typeof fetch;
      const errFetch = (async () => {
        throw new Error("TLS handshake timeout");
      }) as unknown as typeof fetch;
      const denyFetch = (async () =>
        new Response(JSON.stringify({ ok: true, allowed: false }), { status: 200 })) as unknown as typeof fetch;

      await checkSeatAccess("https://seat.shiroha.tech", "sk-user-a", okFetch, { cacheStateDir: dir });
      const cachedOk = readCachedSeatAccess(dir, "https://seat.shiroha.tech", "sk-user-a");
      expect(cachedOk?.allowed).toBe(true);
      expect(cachedOk?.userId).toBe(11);

      // Different token or gateway must not reuse cached entry
      expect(readCachedSeatAccess(dir, "https://seat.shiroha.tech", "sk-user-b")).toBeNull();
      expect(readCachedSeatAccess(dir, "https://other-seat.example.com", "sk-user-a")).toBeNull();

      // Network error must preserve previously cached allowed=true
      const netRes = await checkSeatAccess("https://seat.shiroha.tech", "sk-user-a", errFetch, {
        cacheStateDir: dir,
        retryDelayMs: 0,
      });
      expect(netRes.status).toBe("network_error");
      expect(readCachedSeatAccess(dir, "https://seat.shiroha.tech", "sk-user-a")?.allowed).toBe(true);

      // Explicit denial overwrites cache to allowed=false
      const deniedRes = await checkSeatAccess("https://seat.shiroha.tech", "sk-user-a", denyFetch, {
        cacheStateDir: dir,
      });
      expect(deniedRes.status).toBe("denied");
      expect(readCachedSeatAccess(dir, "https://seat.shiroha.tech", "sk-user-a")?.allowed).toBe(false);
    });
  });

  test("loading & network_error preserve saved agySeatMode=cloud and never uninstall agy shim; explicit denied still hides cloud", async () => {
    await withTempDir("tako-seat-preserve-", async (dir) => {
      const cfgPath = join(dir, "config.json");
      const stateDir = join(dir, "state");
      const agyPath = join(dir, "agy");
      const takoPath = join(dir, "tako");

      writeFileSync(cfgPath, JSON.stringify({ apiKey: "sk-cloud-user", agySeatMode: "cloud" }), "utf8");
      writeFileSync(agyPath, "#!/bin/sh\necho REAL_AGY\n", { mode: 0o755 });
      writeFileSync(takoPath, "#!/bin/sh\necho TAKO\n", { mode: 0o755 });
      chmodSync(agyPath, 0o755);
      chmodSync(takoPath, 0o755);

      if (process.platform !== "win32") {
        expect(installAgySeatShim({ targetPath: agyPath, takoBin: takoPath, platform: "darwin" }).ok).toBe(true);
        expect(inspectAgySeatShim({ targetPath: agyPath, platform: "darwin" }).isShim).toBe(true);
      }

      // 1) Loading state before checkSeatAccess settles must keep cloud allowed and not downgrade
      const initState = resolveInitialSeatWhitelistState({
        savedMode: getSavedAgySeatMode(cfgPath, true),
        cached: null,
        hasToken: true,
      });
      expect(initState.allowed).toBe(true);
      expect(initState.status).toBe("loading");
      expect(resolveEffectiveAgySeatAllowed("cloud", false, "loading")).toBe(true);

      // Even if a caller attempts to sync with rawSeatAllowed=false during loading/network_error,
      // saved cloud mode must NOT be overwritten to proxy and shim must NOT be uninstalled.
      let shimSyncCalls = 0;
      const guardLoading = applyAgySeatModeSync({
        nextMode: "cloud",
        currentSavedMode: "cloud",
        seatAllowed: false,
        accessStatus: "loading",
        configPath: cfgPath,
        syncShim: (m) => {
          shimSyncCalls++;
          return process.platform === "win32"
            ? null
            : syncAgySeatShimForMode(m, { targetPath: agyPath, takoBin: takoPath, platform: "darwin" });
        },
      });
      expect(guardLoading.mode).toBe("cloud");
      expect(getSavedAgySeatMode(cfgPath, true)).toBe("cloud");

      const guardNetErr = applyAgySeatModeSync({
        nextMode: "proxy",
        currentSavedMode: "cloud",
        seatAllowed: false,
        accessStatus: "network_error",
        configPath: cfgPath,
        syncShim: () => {
          shimSyncCalls++;
          return null;
        },
      });
      expect(guardNetErr.mode).toBe("cloud");
      expect(guardNetErr.persisted).toBe(false);
      expect(getSavedAgySeatMode(cfgPath, true)).toBe("cloud");
      if (process.platform !== "win32") {
        expect(inspectAgySeatShim({ targetPath: agyPath, platform: "darwin" }).isShim).toBe(true);
      }

      // 2) Probed network_error preserves cloud access with slow-network notice
      writeCachedSeatAccess(stateDir, "https://seat.shiroha.tech", "sk-cloud-user", {
        allowed: true,
        status: "allowed",
      });
      const cached = readCachedSeatAccess(stateDir, "https://seat.shiroha.tech", "sk-cloud-user");
      const netState = resolveProbedSeatWhitelistState({
        probe: { allowed: false, status: "network_error", error: "AbortError" },
        savedMode: "cloud",
        cached,
        zh: true,
      });
      expect(netState.allowed).toBe(true);
      expect(netState.status).toBe("network_error");
      expect(netState.preservedFromCacheOrConfig).toBe(true);
      expect(netState.notice).toContain("网络较慢");

      // Also preserves access when savedMode is proxy if cache previously recorded allowed=true
      const cachedNetState = resolveProbedSeatWhitelistState({
        probe: { allowed: false, status: "network_error" },
        savedMode: "proxy",
        cached,
        zh: true,
      });
      expect(cachedNetState.allowed).toBe(true);

      // 3) Explicit denied (200 allowed=false or 403) strictly hides cloud mode
      const deniedState = resolveProbedSeatWhitelistState({
        probe: { allowed: false, status: "denied" },
        savedMode: "cloud",
        cached,
        zh: true,
      });
      expect(deniedState.allowed).toBe(false);
      expect(deniedState.status).toBe("denied");
      expect(resolveEffectiveAgySeatAllowed("cloud", false, "denied", true)).toBe(false);
      expect(normalizeAgySeatMode("cloud", false)).toBe("proxy");

      // 4) Non-whitelisted user with proxy mode and no cache stays fail-closed during loading & network_error
      const freshInit = resolveInitialSeatWhitelistState({
        savedMode: "proxy",
        cached: null,
        hasToken: true,
      });
      expect(freshInit.allowed).toBe(false);
      const freshNetErr = resolveProbedSeatWhitelistState({
        probe: { allowed: false, status: "network_error" },
        savedMode: "proxy",
        cached: null,
        zh: true,
      });
      expect(freshNetErr.allowed).toBe(false);
      expect(shimSyncCalls).toBeLessThanOrEqual(1);
      // Confirm persisted config stayed cloud throughout
      persistAgySeatMode("cloud", cfgPath);
      expect(JSON.parse(readFileSync(cfgPath, "utf8")).agySeatMode).toBe("cloud");
    });
  });
});

describe("Bug 2: NO_PROXY gateway merge & local seat-bridge proxy loop protection", () => {
  test("buildSeatNoProxyValue & buildSeatChildEnv merge gateway host, tako.shiroha.tech, and existing user NO_PROXY without duplicates", () => {
    const mergedDefault = buildSeatNoProxyValue({}, "https://seat.shiroha.tech");
    expect(mergedDefault.split(",")).toEqual([
      "localhost",
      "127.0.0.1",
      "::1",
      "seat.shiroha.tech",
      "tako.shiroha.tech",
    ]);

    const mergedCustom = buildSeatNoProxyValue(
      {
        NO_PROXY: "corp.internal, Seat.Shiroha.Tech, 127.0.0.1",
        no_proxy: "local.dev,CORP.INTERNAL",
      },
      "https://custom-seat.example.com:8443/v1",
    );
    const items = mergedCustom.split(",");
    expect(items).toContain("corp.internal");
    expect(items).toContain("local.dev");
    expect(items).toContain("localhost");
    expect(items).toContain("127.0.0.1");
    expect(items).toContain("::1");
    expect(items).toContain("custom-seat.example.com");
    expect(items).toContain("tako.shiroha.tech");
    // Case-insensitive deduplication
    const lowerSet = new Set(items.map((x) => x.toLowerCase()));
    expect(lowerSet.size).toBe(items.length);

    const { env, setEnv } = buildSeatChildEnv(
      { NO_PROXY: "internal.example,tako.shiroha.tech" },
      "http://127.0.0.1:54321",
      "/tmp/ca.crt",
      "/tmp/ca-bundle.pem",
      "https://seat.shiroha.tech",
    );
    expect(setEnv.NO_PROXY).toBe(setEnv.no_proxy);
    expect(env.NO_PROXY).toContain("internal.example");
    expect(env.NO_PROXY).toContain("seat.shiroha.tech");
    expect(env.NO_PROXY).toContain("tako.shiroha.tech");
    expect(env.NO_PROXY.split(",").filter((s) => s.toLowerCase() === "tako.shiroha.tech")).toHaveLength(1);
  });

  test("detectLocalSeatBridgeProxy identifies active seat bridge while sparing normal user loopback proxies", () => {
    // Active cloud-seat terminal (TAKO_SEAT_ACTIVE=1 + 127.0.0.1 proxy, missing gateway in NO_PROXY)
    const activeEnv = {
      TAKO_SEAT_ACTIVE: "1",
      HTTPS_PROXY: "http://127.0.0.1:51234",
      NO_PROXY: "localhost,127.0.0.1,::1",
    };
    expect(detectLocalSeatBridgeProxy("https://seat.shiroha.tech", activeEnv)).toMatchObject({
      detected: true,
      proxyUrl: "http://127.0.0.1:51234",
      reason: "seat_active_env",
    });

    // When NO_PROXY already includes seat.shiroha.tech, no loop exists
    expect(
      detectLocalSeatBridgeProxy("https://seat.shiroha.tech", {
        ...activeEnv,
        NO_PROXY: "localhost,127.0.0.1,::1,seat.shiroha.tech,tako.shiroha.tech",
      }).detected,
    ).toBe(false);

    // Known shared-bridge proxy_url matched even without TAKO_SEAT_ACTIVE
    expect(
      detectLocalSeatBridgeProxy(
        "https://seat.shiroha.tech",
        { HTTPS_PROXY: "http://127.0.0.1:59999" },
        { knownBridgeProxyUrls: ["http://127.0.0.1:59999"] },
      ),
    ).toMatchObject({
      detected: true,
      reason: "shared_bridge_record",
    });

    // Normal local user proxy (e.g. Clash on 127.0.0.1:7890) is NOT falsely flagged as a seat bridge
    expect(
      detectLocalSeatBridgeProxy(
        "https://seat.shiroha.tech",
        { HTTPS_PROXY: "http://127.0.0.1:7890" },
        { knownBridgeProxyUrls: [] },
      ),
    ).toMatchObject({
      detected: false,
      isLoopbackProxy: true,
      proxyUrl: "http://127.0.0.1:7890",
    });
  });

  test("resolveSeatControlFetch bypasses local seat-bridge proxy directly and gives actionable Chinese error if direct fails", async () => {
    let directHits = 0;
    const fakeDirectFetch = (async () => {
      directHits++;
      return new Response(JSON.stringify({ ok: true, allowed: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const controlFetch = resolveSeatControlFetch("https://seat.shiroha.tech", undefined, {
      env: {
        TAKO_SEAT_ACTIVE: "1",
        HTTPS_PROXY: "http://127.0.0.1:51234",
        NO_PROXY: "localhost,127.0.0.1,::1",
      },
      directFetchFn: fakeDirectFetch,
    });
    const okResp = await controlFetch("https://seat.shiroha.tech/api/v1/carpool/access");
    expect(okResp.status).toBe(200);
    expect(directHits).toBe(1);

    // When direct bypass also fails, surface clear Chinese guidance
    const failingControlFetch = resolveSeatControlFetch("https://seat.shiroha.tech", undefined, {
      env: {
        TAKO_SEAT_ACTIVE: "1",
        HTTPS_PROXY: "http://127.0.0.1:51234",
        NO_PROXY: "localhost,127.0.0.1,::1",
      },
      directFetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    await expect(failingControlFetch("https://seat.shiroha.tech/api/v1/carpool/hall")).rejects.toThrow(
      /本机云端坐席桥接.*NO_PROXY/,
    );

    // Real directNodeFetch ignores process HTTP_PROXY/HTTPS_PROXY completely
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, direct: true }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const port = (srv.address() as AddressInfo).port;
    try {
      const resp = await directNodeFetch(`http://127.0.0.1:${port}/ping`);
      expect(resp.status).toBe(200);
      expect(await resp.json()).toEqual({ ok: true, direct: true });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    // buildSeatDaemonSpawnEnv strips inherited seat-bridge proxy vars and populates NO_PROXY
    const cleanDaemonEnv = buildSeatDaemonSpawnEnv(
      {
        TAKO_SEAT_ACTIVE: "1",
        HTTPS_PROXY: "http://127.0.0.1:51234",
        https_proxy: "http://127.0.0.1:51234",
        HTTP_PROXY: "http://127.0.0.1:51234",
        NO_PROXY: "localhost,127.0.0.1,::1",
      },
      "https://seat.shiroha.tech",
    );
    expect(cleanDaemonEnv.HTTPS_PROXY).toBeUndefined();
    expect(cleanDaemonEnv.https_proxy).toBeUndefined();
    expect(cleanDaemonEnv.TAKO_SEAT_ACTIVE).toBeUndefined();
    expect(cleanDaemonEnv.NO_PROXY).toContain("seat.shiroha.tech");
    expect(cleanDaemonEnv.no_proxy).toContain("tako.shiroha.tech");
  });

  test("probeIsLocalSeatBridge distinguishes real seat bridges from normal user proxies without TAKO_SEAT_ACTIVE", async () => {
    const bridgeStub = http.createServer((req, res) => {
      if (req.url === "/__tako_seat_health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "tako-cli-seat-bridge" }));
        return;
      }
      res.writeHead(404);
      res.end("tako-cli seat bridge");
    });
    const clashStub = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, via: "user-proxy" }));
    });
    await Promise.all([
      new Promise<void>((r) => bridgeStub.listen(0, "127.0.0.1", () => r())),
      new Promise<void>((r) => clashStub.listen(0, "127.0.0.1", () => r())),
    ]);
    const bridgeUrl = `http://127.0.0.1:${(bridgeStub.address() as AddressInfo).port}`;
    const clashUrl = `http://127.0.0.1:${(clashStub.address() as AddressInfo).port}`;
    try {
      const { probeIsLocalSeatBridge } = await import("../src/clients/agy-seat");
      expect(await probeIsLocalSeatBridge(bridgeUrl)).toBe(true);
      expect(await probeIsLocalSeatBridge(clashUrl)).toBe(false);

      // 1) When loopback proxy returns 404 "tako-cli seat bridge" without TAKO_SEAT_ACTIVE, auto-bypass
      let directCalls = 0;
      const fallbackFetch = resolveSeatControlFetch("http://seat.shiroha.tech", undefined, {
        env: { HTTP_PROXY: bridgeUrl, http_proxy: bridgeUrl, NO_PROXY: "localhost,127.0.0.1" },
        knownBridgeProxyUrls: [],
        baseFetchFn: (async () => new Response("tako-cli seat bridge", { status: 404 })) as unknown as typeof fetch,
        directFetchFn: (async () => {
          directCalls++;
          return new Response(JSON.stringify({ ok: true, bypassed: true }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      const r = await fallbackFetch("http://seat.shiroha.tech/api/v1/carpool/access");
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, bypassed: true });
      expect(directCalls).toBe(1);

      // 2) When loopback proxy throws connect error and /__tako_seat_health confirms seat bridge, auto-bypass
      const errFallbackFetch = resolveSeatControlFetch("https://seat.shiroha.tech", undefined, {
        env: { HTTPS_PROXY: bridgeUrl, NO_PROXY: "localhost,127.0.0.1" },
        knownBridgeProxyUrls: [],
        baseFetchFn: (async () => {
          throw new Error("tunnel error");
        }) as unknown as typeof fetch,
        directFetchFn: (async () => {
          directCalls++;
          return new Response(JSON.stringify({ ok: true, probed: true }), { status: 200 });
        }) as unknown as typeof fetch,
      });
      const r2 = await errFallbackFetch("https://seat.shiroha.tech/api/v1/carpool/access");
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ ok: true, probed: true });
      expect(directCalls).toBe(2);

      // 3) Normal non-bridge local proxy (e.g. Clash) error is NOT bypassed as a seat bridge
      const clashFetch = resolveSeatControlFetch("https://seat.shiroha.tech", undefined, {
        env: { HTTPS_PROXY: clashUrl, NO_PROXY: "localhost,127.0.0.1" },
        knownBridgeProxyUrls: [],
        baseFetchFn: (async () => {
          throw new Error("upstream refused");
        }) as unknown as typeof fetch,
        directFetchFn: (async () => {
          directCalls++;
          return new Response("should not be called", { status: 200 });
        }) as unknown as typeof fetch,
      });
      await expect(clashFetch("https://seat.shiroha.tech/api/v1/carpool/access")).rejects.toThrow("upstream refused");
      expect(directCalls).toBe(2);
    } finally {
      await Promise.all([
        new Promise<void>((r) => bridgeStub.close(() => r())),
        new Promise<void>((r) => clashStub.close(() => r())),
      ]);
    }
  });
});

describe("Bug 3: Hide raw internal account_code in CLI banners & user-facing displays", () => {
  test("formatSeatAccountDisplay preserves masked codes and masks raw internal pool names", () => {
    expect(isMaskedSeatAccountCode("U20-••A1B2")).toBe(true);
    expect(isMaskedSeatAccountCode("P1-••9F3E")).toBe(true);
    expect(isMaskedSeatAccountCode("U20-**1234")).toBe(true);
    expect(formatSeatAccountDisplay("U20-••A1B2")).toBe("U20-••A1B2");
    expect(formatSeatAccountDisplay("P1-••9F3E")).toBe("P1-••9F3E");

    for (const rawInternal of ["ultra-own-s1", "ultra-3", "pro-02", "secret-pool-acc-1", "", undefined, null]) {
      expect(isMaskedSeatAccountCode(rawInternal)).toBe(false);
      expect(formatSeatAccountDisplay(rawInternal)).toBe(DEFAULT_SEAT_ACCOUNT_DISPLAY);
      expect(formatSeatAccountDisplay(rawInternal)).toBe("云端高额度节点");
    }
  });

  test("CLI start banner hides raw account_code while keeping gateway switch from_account_code protocol intact", async () => {
    await withTempDir("tako-seat-banner-", async (root) => {
      const homeDir = join(root, "home");
      const takoHome = join(homeDir, ".tako");
      let capturedSwitchFrom: string | null = null;
      let currentCode = "ultra-own-s1";

      const gw = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          if (req.url === "/api/v1/leases/acquire") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                lease_id: 301,
                provider: "gemini",
                lease_token: "ya29.tako-seat.banner-test-token",
                account_code: currentCode,
                account_email: "seat-banner@tako.local",
                slot_no: 1,
                max_seats: 3,
                auto_switch: true,
                expires_at: "2027-01-01T00:00:00Z",
                remain_quota: 500_000,
                remain_cny: 100,
                reused_existing: false,
              }),
            );
            return;
          }
          if (req.url === "/api/v1/leases/switch") {
            const parsed = raw ? (JSON.parse(raw) as { from_account_code?: string }) : {};
            capturedSwitchFrom = parsed.from_account_code ?? null;
            currentCode = "U20-••9F3E";
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                ok: true,
                switched: true,
                account_code: currentCode,
                lease: { id: 301, provider: "gemini", account_code: currentCode, slot_no: 2 },
                switch_event: {
                  lease_id: 301,
                  from_account_code: capturedSwitchFrom,
                  to_account_code: currentCode,
                  to_slot_no: 2,
                },
              }),
            );
            return;
          }
          if (req.url === "/api/v1/leases/release") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true, released: true }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      await new Promise<void>((r) => gw.listen(0, "127.0.0.1", () => r()));
      const gwUrl = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
      const mockChildScript = join(root, "mock-agy.ts");
      const entryPath = join(import.meta.dir, "..", "src", "index.ts");
      // Mock child prints NO_PROXY and exits cleanly after calling switch
      writeFileSync(
        mockChildScript,
        `console.log("CHILD_NO_PROXY=" + (process.env.NO_PROXY || ""));\nprocess.exit(0);\n`,
        "utf8",
      );

      const cleanEnv: Record<string, string | undefined> = { ...process.env };
      for (const k of [
        "TAKO_SEAT_ACTIVE",
        "TAKO_AGY_SEAT_ACTIVE",
        "TAKO_AGY_SHIM_BYPASS",
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
      ]) {
        delete cleanEnv[k];
      }

      try {
        const proc = Bun.spawn(
          [
            process.execPath,
            entryPath,
            "agy",
            "seat",
            "start",
            "cli",
            "--bin",
            process.execPath,
            "--",
            mockChildScript,
          ],
          {
            env: {
              ...cleanEnv,
              HOME: homeDir,
              USERPROFILE: homeDir,
              TAKO_HOME: takoHome,
              TAKO_API_KEY: "sk-banner-user",
              TAKO_SEAT_GATEWAY_URL: gwUrl,
              TAKO_DEV: "1",
              TAKO_NO_PAUSE_ON_ERROR: "1",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const exitCode = await proc.exited;
        const stdout = await new Response(proc.stdout).text();
        expect(exitCode).toBe(0);
        // Banner must show neutral label and NEVER leak raw internal account_code
        expect(stdout).toContain("云端高额度节点");
        expect(stdout).not.toContain("ultra-own-s1");
        // Child process NO_PROXY must include tako.shiroha.tech and loopback entries
        expect(stdout).toContain("CHILD_NO_PROXY=");
        expect(stdout).toContain("tako.shiroha.tech");

        // Running switch still sends the exact raw `from_account_code` to gateway protocol
        const swProc = Bun.spawn([process.execPath, entryPath, "agy", "seat", "switch", "auto"], {
          env: {
            ...cleanEnv,
            HOME: homeDir,
            USERPROFILE: homeDir,
            TAKO_HOME: takoHome,
            TAKO_API_KEY: "sk-banner-user",
            TAKO_SEAT_GATEWAY_URL: gwUrl,
            TAKO_DEV: "1",
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const swExit = await swProc.exited;
        const swOut = await new Response(swProc.stdout).text();
        expect(swExit).toBe(0);
        expect(capturedSwitchFrom).toBe("ultra-own-s1");
        // Masked target code U20-••9F3E is preserved in user-facing output
        expect(swOut).toContain("U20-••9F3E");
      } finally {
        await new Promise<void>((r) => gw.close(() => r()));
      }
    });
  }, 15_000);
});

describe("QA R2 fixes: decompression, cached-denied precedence, daemon spawn env, IPv6, redirects, and summary loading", () => {
  test("P1-1: directNodeFetch decompresses gzip/x-gzip/deflate/br, strips encoding headers, rejects non-http(s), and handles 204/corrupt bodies", async () => {
    const payload = JSON.stringify({ ok: true, allowed: true, items: ["alpha", "beta"] });
    const srv = http.createServer((req, res) => {
      if (req.url === "/gzip") {
        const body = gzipSync(payload);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          "Content-Length": String(body.length),
        });
        res.end(body);
        return;
      }
      if (req.url === "/x-gzip") {
        const body = gzipSync(payload);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "x-gzip" });
        res.end(body);
        return;
      }
      if (req.url === "/br") {
        const body = brotliCompressSync(payload);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Encoding": "br",
          "Content-Length": String(body.length),
        });
        res.end(body);
        return;
      }
      if (req.url === "/deflate") {
        const body = deflateSync(payload);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "deflate" });
        res.end(body);
        return;
      }
      if (req.url === "/deflate-raw") {
        const body = deflateRawSync(payload);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "deflate" });
        res.end(body);
        return;
      }
      if (req.url === "/204") {
        res.writeHead(204, { "Content-Encoding": "gzip" });
        res.end();
        return;
      }
      if (req.url === "/corrupt-gzip") {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
        res.end(Buffer.from("not-valid-gzip-bytes"));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      for (const path of ["/gzip", "/x-gzip", "/br", "/deflate", "/deflate-raw"]) {
        const resp = await directNodeFetch(`${base}${path}`);
        expect(resp.status).toBe(200);
        expect(resp.headers.get("content-encoding")).toBeNull();
        expect(resp.headers.get("content-length")).toBeNull();
        expect(await resp.json()).toEqual({ ok: true, allowed: true, items: ["alpha", "beta"] });
      }
      const noContent = await directNodeFetch(`${base}/204`);
      expect(noContent.status).toBe(204);
      expect(await noContent.text()).toBe("");

      await expect(directNodeFetch(`${base}/corrupt-gzip`)).rejects.toThrow();
      await expect(directNodeFetch("file:///tmp/test.txt")).rejects.toThrow(TypeError);
      await expect(directNodeFetch("ftp://example.com/resource")).rejects.toThrow(TypeError);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test("P1-2: explicit cached allowed=false is never overridden by savedMode=cloud during loading or network_error", () => {
    const deniedCache = {
      version: 1 as const,
      gateway: "gw-hash",
      identity: "id-hash",
      allowed: false,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const initDenied = resolveInitialSeatWhitelistState({
      savedMode: "cloud",
      cached: deniedCache,
      hasToken: true,
    });
    expect(initDenied.allowed).toBe(false);
    expect(initDenied.status).toBe("loading");
    expect(initDenied.preservedFromCacheOrConfig).toBe(false);
    expect(initDenied.cachedDenied).toBe(true);

    const probedDenied = resolveProbedSeatWhitelistState({
      probe: { allowed: false, status: "network_error", error: "ETIMEDOUT" },
      savedMode: "cloud",
      cached: deniedCache,
      zh: true,
    });
    expect(probedDenied.allowed).toBe(false);
    expect(probedDenied.status).toBe("network_error");
    expect(probedDenied.preservedFromCacheOrConfig).toBe(false);
    expect(probedDenied.cachedDenied).toBe(true);
    expect(probedDenied.notice).toBeNull();

    expect(resolveEffectiveAgySeatAllowed("cloud", false, "loading", false, true)).toBe(false);
    expect(resolveEffectiveAgySeatAllowed("cloud", false, "network_error", false, true)).toBe(false);

    // When cached === null, savedMode="cloud" still keeps loading & network_error protection
    expect(
      resolveInitialSeatWhitelistState({ savedMode: "cloud", cached: null, hasToken: true }).allowed,
    ).toBe(true);
    expect(
      resolveProbedSeatWhitelistState({
        probe: { allowed: false, status: "network_error" },
        savedMode: "cloud",
        cached: null,
        zh: true,
      }).allowed,
    ).toBe(true);
  });

  test("P1-3: buildSeatDaemonSpawnEnv strips inherited seat-bridge env even when NO_PROXY has gateway, and preserves external user proxies", () => {
    // 1) New seat terminal already includes seat.shiroha.tech in NO_PROXY
    const modernSeatEnv = {
      TAKO_SEAT_ACTIVE: "1",
      TAKO_AGY_SEAT_ACTIVE: "1",
      HTTPS_PROXY: "http://127.0.0.1:54321",
      https_proxy: "http://127.0.0.1:54321",
      HTTP_PROXY: "http://127.0.0.1:54321",
      ALL_PROXY: "http://127.0.0.1:54321",
      NO_PROXY: "localhost,127.0.0.1,::1,seat.shiroha.tech,tako.shiroha.tech",
    };
    expect(hasInheritedSeatBridgeEnv(modernSeatEnv, { knownBridgeProxyUrls: [] })).toBe(true);
    const cleanedModern = buildSeatDaemonSpawnEnv(modernSeatEnv, "https://seat.shiroha.tech", {
      knownBridgeProxyUrls: [],
    });
    expect(cleanedModern.HTTPS_PROXY).toBeUndefined();
    expect(cleanedModern.https_proxy).toBeUndefined();
    expect(cleanedModern.HTTP_PROXY).toBeUndefined();
    expect(cleanedModern.ALL_PROXY).toBeUndefined();
    expect(cleanedModern.TAKO_SEAT_ACTIVE).toBeUndefined();
    expect(cleanedModern.TAKO_AGY_SEAT_ACTIVE).toBeUndefined();
    expect(cleanedModern.NO_PROXY).toContain("seat.shiroha.tech");
    expect(cleanedModern.no_proxy).toContain("tako.shiroha.tech");

    // 2) Shared-bridge port matched without TAKO_SEAT_ACTIVE, even with gateway in NO_PROXY
    const sharedBridgeEnv = {
      HTTPS_PROXY: "http://127.0.0.1:59998",
      NO_PROXY: "localhost,127.0.0.1,::1,seat.shiroha.tech",
    };
    expect(
      hasInheritedSeatBridgeEnv(sharedBridgeEnv, { knownBridgeProxyUrls: ["http://127.0.0.1:59998"] }),
    ).toBe(true);
    const cleanedShared = buildSeatDaemonSpawnEnv(sharedBridgeEnv, "https://seat.shiroha.tech", {
      knownBridgeProxyUrls: ["http://127.0.0.1:59998"],
    });
    expect(cleanedShared.HTTPS_PROXY).toBeUndefined();
    expect(cleanedShared.NO_PROXY).toContain("seat.shiroha.tech");

    // 3) External Clash proxy (no TAKO_SEAT_ACTIVE, not a shared-bridge port) is preserved without forcing gateway into NO_PROXY
    const clashEnv = {
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1",
    };
    const preservedClash = buildSeatDaemonSpawnEnv(clashEnv, "https://seat.shiroha.tech", {
      knownBridgeProxyUrls: [],
    });
    expect(preservedClash.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(preservedClash.NO_PROXY).toBe("localhost,127.0.0.1");
    expect(preservedClash.NO_PROXY).not.toContain("seat.shiroha.tech");
    expect(preservedClash.no_proxy).toBeUndefined();

    // 4) Corporate HTTP proxy is preserved without injecting gateway into NO_PROXY
    const corpEnv = { HTTPS_PROXY: "http://corp-proxy.internal:8080" };
    const preservedCorp = buildSeatDaemonSpawnEnv(corpEnv, "https://seat.shiroha.tech", {
      knownBridgeProxyUrls: [],
    });
    expect(preservedCorp.HTTPS_PROXY).toBe("http://corp-proxy.internal:8080");
    expect(preservedCorp.NO_PROXY).toBeUndefined();
  });

  test("P2-4: IPv6 ::1 NO_PROXY matching and bracket stripping for probeIsLocalSeatBridge & directNodeFetch", async () => {
    expect(isHostBypassedByNoProxy("::1", { NO_PROXY: "::1" })).toBe(true);
    expect(isHostBypassedByNoProxy("[::1]", { NO_PROXY: "::1" })).toBe(true);
    expect(isHostBypassedByNoProxy("::1", { NO_PROXY: "[::1]:8080" })).toBe(true);
    expect(isHostBypassedByNoProxy("2001:db8::1", { NO_PROXY: "2001:db8::1" })).toBe(true);
    expect(isHostBypassedByNoProxy("example.com", { NO_PROXY: "example.com:8443" })).toBe(true);
    expect(isHostBypassedByNoProxy("other.example", { NO_PROXY: "::1" })).toBe(false);

    // Exercise real [::1] socket when IPv6 loopback is available on the host
    const srv = http.createServer((req, res) => {
      if (req.url === "/__tako_seat_health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "tako-cli-seat-bridge" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, ipv6: true }));
    });
    const bound = await new Promise<boolean>((resolveBind) => {
      srv.once("error", () => resolveBind(false));
      srv.listen(0, "::1", () => resolveBind(true));
    });
    if (bound) {
      const port = (srv.address() as AddressInfo).port;
      try {
        expect(await probeIsLocalSeatBridge(`http://[::1]:${port}`)).toBe(true);
        const resp = await directNodeFetch(`http://[::1]:${port}/ping`);
        expect(resp.status).toBe(200);
        expect(await resp.json()).toEqual({ ok: true, ipv6: true });
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    }
  });

  test("P2-5: directNodeFetch enforces redirect=error and resolveSeatControlFetch wraps 404 direct fallback errors consistently", async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(302, { Location: "https://seat.shiroha.tech/next" });
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      await expect(directNodeFetch(`${base}/redir`, { redirect: "error" })).rejects.toThrow(TypeError);
      const manual = await directNodeFetch(`${base}/redir`, { redirect: "manual" });
      expect(manual.status).toBe(302);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }

    let directCalls = 0;
    let probeCalls = 0;
    const controlFetch = resolveSeatControlFetch("http://seat.shiroha.tech", undefined, {
      env: { HTTP_PROXY: "http://127.0.0.1:54321", NO_PROXY: "localhost,127.0.0.1" },
      knownBridgeProxyUrls: [],
      baseFetchFn: (async () => new Response("tako-cli seat bridge", { status: 404 })) as unknown as typeof fetch,
      probeBridgeFn: async () => {
        probeCalls++;
        return true;
      },
      directFetchFn: (async () => {
        directCalls++;
        throw new Error("EHOSTUNREACH");
      }) as unknown as typeof fetch,
    });
    await expect(controlFetch("http://seat.shiroha.tech/api/v1/carpool/access")).rejects.toThrow(
      /本机云端坐席桥接.*EHOSTUNREACH.*NO_PROXY/,
    );
    expect(directCalls).toBe(1);
    expect(probeCalls).toBe(0);
  });

  test("P2-6: cloud summary stays non-unpaid when hall failed to load (loaded = !loading && hall !== null)", () => {
    const failedLoad = formatAgySeatSummary(
      {
        mode: "cloud",
        loaded: false,
        totalSeats: 0,
        window5hPct: -1,
        window7dPct: -1,
        quotaKnown: false,
        devicesUsed: 0,
        deviceLimit: 0,
      },
      true,
    );
    expect(failedLoad.needsPurchase).toBe(false);
    expect(failedLoad.badge).not.toContain("未开通");

    const realZeroSeats = formatAgySeatSummary(
      {
        mode: "cloud",
        loaded: true,
        totalSeats: 0,
        window5hPct: -1,
        window7dPct: -1,
        quotaKnown: false,
        devicesUsed: 0,
        deviceLimit: 0,
      },
      true,
    );
    expect(realZeroSeats.needsPurchase).toBe(true);
    expect(realZeroSeats.badge).toContain("未开通");
  });
});
