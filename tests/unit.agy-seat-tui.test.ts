import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agySeatMenuArgs } from "../src/clients/agy";
import { checkSeatAccess } from "../src/clients/agy-seat/gateway-client";
import {
  buildAgyOptionRows,
  collectAgyDirectUnsetKeys,
  formatAgySeatSummary,
  getSavedAgySeatMode,
  nextAgySeatMode,
  normalizeAgySeatMode,
  persistAgySeatMode,
  resolveMySeatSummary,
  SEAT_PURCHASE_URL,
} from "../src/clients/agy-seat/mode";
import { buildSeatMenuItems } from "../src/ui/ink/views/SeatMenuView";
import { LauncherOptionsSection, ProviderBadge } from "../src/ui/ink/views/LauncherChrome";
import type { OptionRow } from "../src/ui/shared/types";

describe("agy-seat TUI 3-way run mode & whitelist access", () => {
  test("checkSeatAccess returns allowed/denied/network_error statuses accurately", async () => {
    const okFetch = (async () =>
      new Response(JSON.stringify({ ok: true, allowed: true, user_id: 7 }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkSeatAccess("https://seat.shiroha.tech", "sk-test", okFetch)).toEqual({
      allowed: true,
      status: "allowed",
      userId: 7,
    });

    const deniedFetch = (async () =>
      new Response(JSON.stringify({ ok: true, allowed: false }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkSeatAccess("https://seat.shiroha.tech", "sk-other", deniedFetch)).toEqual({
      allowed: false,
      status: "denied",
    });

    const errFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(
      await checkSeatAccess("https://seat.shiroha.tech", "sk-test", errFetch, { retryDelayMs: 0 }),
    ).toEqual({
      allowed: false,
      status: "network_error",
      error: "network down",
    });

    expect(await checkSeatAccess("https://seat.shiroha.tech", "", okFetch)).toEqual({
      allowed: false,
      status: "denied",
    });
  });

  test("nextAgySeatMode & normalizeAgySeatMode cycle 3-way for whitelisted users and hide cloud for non-whitelisted", () => {
    expect(nextAgySeatMode("proxy", true)).toBe("cloud");
    expect(nextAgySeatMode("cloud", true)).toBe("local");
    expect(nextAgySeatMode("local", true)).toBe("proxy");

    // Non-whitelisted users only cycle proxy <-> local
    expect(nextAgySeatMode("proxy", false)).toBe("local");
    expect(nextAgySeatMode("local", false)).toBe("proxy");
    expect(normalizeAgySeatMode("cloud", false)).toBe("proxy");
    expect(normalizeAgySeatMode(undefined, true)).toBe("proxy");
    expect(normalizeAgySeatMode("local", false)).toBe("local");
  });

  test("formatAgySeatSummary renders proxy, local direct, active cloud quota/devices, and 0-seat web buy link", () => {
    const base = {
      loaded: true,
      totalSeats: 0,
      window5hPct: -1,
      window7dPct: -1,
      quotaKnown: false,
      devicesUsed: 0,
      deviceLimit: 0,
    };

    const proxyWhite = formatAgySeatSummary({ ...base, mode: "proxy", seatAllowed: true }, true);
    expect(proxyWhite.badge).toContain("Tako 代理");
    expect(proxyWhite.detail).toContain("云端坐席");
    expect(proxyWhite.needsPurchase).toBe(false);

    const proxyNormal = formatAgySeatSummary({ ...base, mode: "proxy", seatAllowed: false }, true);
    expect(proxyNormal.badge).toContain("Tako 代理");
    expect(proxyNormal.detail).not.toContain("云端坐席");
    expect(proxyNormal.detail).toContain("本地个人号");

    const localView = formatAgySeatSummary({ ...base, mode: "local", seatAllowed: true }, true);
    expect(localView.badge).toContain("本地个人号");
    expect(localView.detail).toContain("清网关直连".slice(0, 0) || "不走 Tako");
    expect(localView.needsPurchase).toBe(false);

    const cloudActive = formatAgySeatSummary(
      {
        mode: "cloud",
        seatAllowed: true,
        loaded: true,
        totalSeats: 10,
        window5hPct: 86,
        window7dPct: 74,
        quotaKnown: true,
        devicesUsed: 2,
        deviceLimit: 4,
      },
      true,
    );
    expect(cloudActive.badge).toContain("云端坐席");
    expect(cloudActive.detail).toContain("10席");
    expect(cloudActive.detail).toContain("5h 86% / 周 74%");
    expect(cloudActive.detail).toContain("设备 2/4台");
    expect(cloudActive.needsPurchase).toBe(false);

    const cloudEmpty = formatAgySeatSummary({ ...base, mode: "cloud", seatAllowed: true }, true);
    expect(cloudEmpty.needsPurchase).toBe(true);
    expect(cloudEmpty.detail).toContain(SEAT_PURCHASE_URL);

    // Non-whitelisted user clamped to proxy even if passed cloud
    const cloudClamped = formatAgySeatSummary({ ...base, mode: "cloud", seatAllowed: false }, true);
    expect(cloudClamped.badge).toContain("Tako 代理");
    expect(cloudClamped.needsPurchase).toBe(false);
  });

  test("seat menu strips unsupported bare proxy model IDs while preserving valid native overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "tako-agy-seat-model-"));
    const settings = join(dir, "settings.json");
    const original = ["--continue", "--model", "gemini-4-neon", "--sandbox"];
    try {
      // Missing settings.json must still strip unsupported bare proxy model ID.
      expect(agySeatMenuArgs(original, dir)).toEqual(["--continue", "--sandbox"]);
      for (const model of ["Gemini Neon (XHigh)", "gemini-4-neon-medium", "Gemini Carbon (High)"]) {
        writeFileSync(settings, JSON.stringify({ model }));
        expect(agySeatMenuArgs(original, dir)).toEqual(["--continue", "--sandbox"]);
        expect(readFileSync(settings, "utf8")).toBe(JSON.stringify({ model }));
      }
      // --settings presence must NOT bypass bare proxy model cleanup.
      expect(agySeatMenuArgs([...original, "--settings=/tmp/s.json"], dir)).toEqual([
        "--continue",
        "--sandbox",
        "--settings=/tmp/s.json",
      ]);
      // Other bare proxy IDs and --model= form are stripped too.
      for (const bare of [
        "gemini-4-carbon",
        "gemini-4-hydrogen",
        "gemini-4-argon",
        "gemini-helium",
        "claude-opus-5-5",
      ]) {
        expect(agySeatMenuArgs(["--model", bare], dir)).toEqual([]);
        expect(agySeatMenuArgs([`--model=${bare}`], dir)).toEqual([]);
      }
      // Valid effort-suffixed native IDs, custom models, and unrelated flags stay untouched.
      for (const args of [
        ["--model", "gemini-4-neon-high"],
        ["--model", "gemini-4-carbon-medium"],
        ["--model", "claude-opus-5-5-high"],
        ["--model", "my-custom-model"],
        ["--continue"],
      ]) expect(agySeatMenuArgs(args, dir)).toEqual(args);
      writeFileSync(settings, "{broken");
      expect(agySeatMenuArgs(original, dir)).toEqual(["--continue", "--sandbox"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildAgyOptionRows shows provider row only in proxy mode and hides it in cloud/local modes", () => {
    const baseRows: OptionRow[] = [
      { kind: "group", group: "model", title: "模型" },
      { kind: "provider", title: "服务商" },
    ];
    const proxyRows = buildAgyOptionRows(baseRows, "proxy", true);
    expect(proxyRows[0]).toEqual({ kind: "seat-mode", title: "运行模式" });
    expect(proxyRows.some((r) => r.kind === "provider")).toBe(true);

    const cloudRows = buildAgyOptionRows(baseRows, "cloud", true);
    expect(cloudRows[0]).toEqual({ kind: "seat-mode", title: "运行模式" });
    expect(cloudRows.some((r) => r.kind === "provider")).toBe(false);
    expect(cloudRows.some((r) => r.kind === "group")).toBe(true);

    const localRows = buildAgyOptionRows(baseRows, "local", true);
    expect(localRows[0]).toEqual({ kind: "seat-mode", title: "运行模式" });
    expect(localRows.some((r) => r.kind === "provider")).toBe(false);
    expect(localRows.some((r) => r.kind === "group")).toBe(true);
  });

  test("collectAgyDirectUnsetKeys clears all Tako gateway & conflicting Google API env vars", () => {
    const keys = collectAgyDirectUnsetKeys({
      AGY_LLM_GATEWAY_URL: "https://tako.example",
      AGY_LLM_GATEWAY_TIER_PRO: "gemini-4-neon",
      HOME: "/tmp",
    });
    expect(keys).toContain("AGY_LLM_GATEWAY_URL");
    expect(keys).toContain("AGY_LLM_GATEWAY_API_KEY");
    expect(keys).toContain("AGY_LLM_GATEWAY_TIER_PRO");
    expect(keys).toContain("GOOGLE_GEMINI_BASE_URL");
    expect(keys).toContain("GEMINI_API_KEY");
    expect(keys).not.toContain("HOME");
  });

  test("buildSeatMenuItems never lists raw account pool and cycles 3-way mode + web purchase URL", () => {
    const hallWithSeats = {
      user: { id: 1, username: "owner", remain_cny: 1000 },
      my_summary: {
        gemini: {
          provider: "gemini",
          total_seats: 8,
          active_subscriptions: 1,
          usable_5h_pct: 90,
          usable_7d_pct: 80,
          monthly_devices_used: 1,
          monthly_devices_limit: 4,
          has_active_lease: true,
        },
      },
      pool_summary: {
        gemini: {
          provider: "gemini",
          unit_price_cny: 75,
          min_purchase_seats: 4,
          max_seats_per_account: 20,
          max_devices_per_account: 8,
          public_pool_available: true,
        },
      },
      accounts: [{ id: 1, account_code: "secret-pool-acc-1" } as never],
    };

    const activeStatus = {
      active: true,
      lease: {
        lease_id: 9,
        provider: "gemini",
        account_code: "secret-pool-acc-1",
        account_tier: "ultra_20",
        slot_no: 1,
        client_kind: "agy-cli",
        expires_at: "2026-12-31T00:00:00Z",
        remaining_quota_pct: 90,
      },
    };

    const activeItems = buildSeatMenuItems(activeStatus, hallWithSeats, "cloud", true);
    const serialized = JSON.stringify(activeItems);
    expect(serialized).not.toContain("secret-pool-acc-1");
    expect(activeItems.map((i) => i.id)).toEqual([
      "toggle-mode",
      "start-cli",
      "switch-auto",
      "release",
      "open-buy",
    ]);
    expect(activeItems[0]?.label).toContain("本地个人号");
    expect(activeItems.find((i) => i.id === "open-buy")?.hint).toBe(SEAT_PURCHASE_URL);

    const localItems = buildSeatMenuItems({ active: false }, { ...hallWithSeats, my_summary: {} }, "local", true);
    expect(localItems[0]?.label).toContain("Tako 代理");

    const proxyItems = buildSeatMenuItems({ active: false }, { ...hallWithSeats, my_summary: {} }, "proxy", true);
    expect(proxyItems[0]?.label).toContain("云端坐席");
  });
});

describe("agy-seat hotfix regressions (LauncherChrome import, flat my_summary, non-destructive config)", () => {
  test("LauncherOptionsSection and ProviderBadge render cleanly across all 3 modes", () => {
    for (const mode of ["proxy", "cloud", "local"] as const) {
      const element = LauncherOptionsSection({
        optionRows: [{ kind: "seat-mode", title: "运行模式" }],
        options: [],
        enabled: new Set<string>(),
        focusedArea: false,
        optionIdx: 0,
        color: "green",
        currentProv: undefined,
        provName: "Tako 官方",
        agySeat: {
          mode,
          seatAllowed: true,
          loaded: true,
          totalSeats: 12,
          window5hPct: 88,
          window7dPct: 72,
          quotaKnown: true,
          devicesUsed: 1,
          deviceLimit: 4,
          hasActiveLease: false,
          minPurchaseSeats: 4,
          unitPriceCNY: 75,
          notice: null,
          toggleMode: () => "cloud",
          setMode: () => {},
          openPurchasePage: () => {},
          showNeedSeatNotice: () => {},
        },
        zh: true,
      });
      expect(element).toBeTruthy();

      const badge = ProviderBadge({ provider: undefined, agyMode: mode, zh: true });
      expect(badge).toBeTruthy();
    }
  });

  test("resolveMySeatSummary supports both flat my_summary and provider-bucketed map", () => {
    const flat = {
      provider: "gemini",
      total_seats: 24,
      active_subscriptions: 3,
      usable_5h_pct: 91,
      usable_7d_pct: 84,
      monthly_devices_used: 2,
      monthly_devices_limit: 8,
      has_active_lease: true,
    };
    expect(resolveMySeatSummary(flat, "gemini")?.total_seats).toBe(24);
    expect(resolveMySeatSummary({ gemini: flat }, "gemini")?.total_seats).toBe(24);
    expect(resolveMySeatSummary(undefined, "gemini")).toBeNull();
  });

  test("persistAgySeatMode preserves existing apiKey and providers across proxy/cloud/local", () => {
    const dir = mkdtempSync(join(tmpdir(), "tako-seat-mode-cfg-"));
    const cfgPath = join(dir, "config.json");
    try {
      writeFileSync(
        cfgPath,
        JSON.stringify({
          apiKey: "sk-keep-me",
          apiId: "user-123",
          providers: [{ id: "tako", name: "Tako 官方", type: "tako", apiKey: "sk-keep-me" }],
        }),
        "utf8",
      );
      expect(getSavedAgySeatMode(cfgPath)).toBe("proxy");

      for (const next of ["cloud", "local", "proxy"] as const) {
        persistAgySeatMode(next, cfgPath);
        expect(getSavedAgySeatMode(cfgPath)).toBe(next);
        const saved = JSON.parse(readFileSync(cfgPath, "utf8"));
        expect(saved.apiKey).toBe("sk-keep-me");
        expect(saved.apiId).toBe("user-123");
        expect(saved.providers).toHaveLength(1);
        expect(saved.agySeatMode).toBe(next);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
