import { describe, expect, test } from "bun:test";
import {
  checkSeatAccess,
  type CarpoolHallResponse,
  type SeatStatusResponse,
} from "../src/clients/agy-seat/gateway-client";
import { formatAgySeatSummary, SEAT_PURCHASE_URL } from "../src/clients/agy-seat/mode";
import { buildSeatMenuItems } from "../src/ui/ink/views/SeatMenuView";

describe("agy-seat TUI minimal mode switch & whitelist access", () => {
  test("checkSeatAccess returns allowed=true for whitelisted token and fails closed otherwise", async () => {
    const okFetch = (async () =>
      new Response(JSON.stringify({ ok: true, allowed: true, user_id: 7 }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkSeatAccess("https://seat.shiroha.tech", "sk-test", okFetch)).toEqual({
      allowed: true,
      userId: 7,
    });

    const deniedFetch = (async () =>
      new Response(JSON.stringify({ ok: true, allowed: false }), { status: 200 })) as unknown as typeof fetch;
    expect(await checkSeatAccess("https://seat.shiroha.tech", "sk-other", deniedFetch)).toEqual({
      allowed: false,
      userId: undefined,
    });

    const errFetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await checkSeatAccess("https://seat.shiroha.tech", "sk-test", errFetch)).toEqual({
      allowed: false,
    });

    expect(await checkSeatAccess("https://seat.shiroha.tech", "", okFetch)).toEqual({
      allowed: false,
    });
  });

  test("formatAgySeatSummary renders local toggle, active cloud quota/devices, and 0-seat web buy link", () => {
    const localView = formatAgySeatSummary(
      { mode: "local", loaded: true, totalSeats: 12, window5hPct: 88, window7dPct: 76, quotaKnown: true, devicesUsed: 2, deviceLimit: 5 },
      true,
    );
    expect(localView.badge).toContain("本地个人号");
    expect(localView.needsPurchase).toBe(false);

    const cloudActive = formatAgySeatSummary(
      { mode: "cloud", loaded: true, totalSeats: 12, window5hPct: 88.4, window7dPct: 75.6, quotaKnown: true, devicesUsed: 2, deviceLimit: 5 },
      true,
    );
    expect(cloudActive.badge).toContain("云端坐席");
    expect(cloudActive.detail).toContain("12席");
    expect(cloudActive.detail).toContain("5h 88% / 周 76%");
    expect(cloudActive.detail).toContain("2/5台");
    expect(cloudActive.needsPurchase).toBe(false);

    const cloudEmpty = formatAgySeatSummary(
      { mode: "cloud", loaded: true, totalSeats: 0, window5hPct: 0, window7dPct: 0, quotaKnown: false, devicesUsed: 0, deviceLimit: 0 },
      true,
    );
    expect(cloudEmpty.needsPurchase).toBe(true);
    expect(cloudEmpty.detail).toContain(SEAT_PURCHASE_URL);
  });

  test("buildSeatMenuItems never lists raw account pool and exposes mode switch + web purchase URL", () => {
    const hallWithSeats: CarpoolHallResponse = {
      access_policy: "subscription_only",
      authenticated: true,
      plans: [],
      vehicles: [],
      my_summary: {
        gemini: {
          total_seats: 12,
          active_subscriptions: 1,
          monthly_devices_limit: 5,
          monthly_devices_used: 2,
          has_active_lease: true,
          auto_switch_enabled: true,
          usable_5h_pct: 90,
          usable_7d_pct: 82,
          has_bound_pool: false,
        },
      },
    };
    const activeStatus: SeatStatusResponse = {
      active: true,
      lease: {
        id: 29,
        account_id: 5,
        slot_no: 1,
        client_kind: "agy-cli",
        client_os: "darwin",
        status: "active",
        expires_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
      },
    };

    const activeItems = buildSeatMenuItems(activeStatus, hallWithSeats, "cloud", true);
    expect(activeItems.map((i) => i.id)).toEqual([
      "toggle-mode",
      "start-cli",
      "switch-auto",
      "release",
      "open-buy",
    ]);
    // Ensure zero raw pool account codes are leaked in menu labels
    expect(activeItems.some((i) => i.label.includes("ultra-own"))).toBe(false);

    const emptyHall: CarpoolHallResponse = {
      access_policy: "subscription_only",
      authenticated: true,
      plans: [],
      vehicles: [],
      my_summary: {
        gemini: {
          total_seats: 0,
          active_subscriptions: 0,
          monthly_devices_limit: 0,
          monthly_devices_used: 0,
          has_active_lease: false,
          auto_switch_enabled: true,
          usable_5h_pct: -1,
          usable_7d_pct: -1,
          has_bound_pool: false,
        },
      },
    };
    const idleItems = buildSeatMenuItems({ active: false }, emptyHall, "local", true);
    expect(idleItems.map((i) => i.id)).toEqual(["toggle-mode", "open-buy"]);
  });
});


import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSavedAgySeatMode, persistAgySeatMode, resolveMySeatSummary } from "../src/clients/agy-seat/mode";
import { LauncherOptionsSection } from "../src/ui/ink/views/LauncherChrome";

describe("agy-seat hotfix regressions (LauncherChrome import, flat my_summary, non-destructive config)", () => {
  test("LauncherChrome LauncherOptionsSection is importable and formatAgySeatSummary is bound", () => {
    expect(typeof LauncherOptionsSection).toBe("function");
    const rendered = LauncherOptionsSection({
      options: [],
      enabled: new Set(),
      optionRows: [{ kind: "seat-mode", title: "账号模式" }],
      focus: "options",
      optCursor: 0,
      color: "green",
      currentProv: undefined,
      provName: "",
      zh: true,
      agySeat: {
        mode: "cloud",
        loaded: true,
        totalSeats: 24,
        window5hPct: 82,
        window7dPct: 64,
        quotaKnown: true,
        devicesUsed: 2,
        deviceLimit: 9,
        hasActiveLease: true,
        minPurchaseSeats: 4,
        unitPriceCNY: 75,
        notice: null,
        toggleMode: () => "local",
        setMode: () => {},
        openPurchasePage: () => {},
        showNeedSeatNotice: () => {},
      },
    });
    expect(rendered).toBeTruthy();
  });

  test("resolveMySeatSummary supports both flat my_summary and provider-bucketed map", () => {
    const flat = {
      total_seats: 24,
      active_subscriptions: 2,
      monthly_devices_used: 2,
      monthly_devices_limit: 9,
      usable_5h_pct: 82,
      usable_7d_pct: 64,
      has_active_lease: true,
      auto_switch_enabled: true,
    };
    expect(resolveMySeatSummary(flat, "gemini")?.total_seats).toBe(24);
    expect(resolveMySeatSummary({ gemini: flat }, "gemini")?.total_seats).toBe(24);
    expect(resolveMySeatSummary(undefined, "gemini")).toBeNull();
  });

  test("persistAgySeatMode preserves existing apiKey and providers in config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "tako-seat-cfg-"));
    try {
      const cfgPath = join(dir, "config.json");
      writeFileSync(cfgPath, JSON.stringify({ apiKey: "sk-keep-me", apiId: "u7", providers: [{ id: "p1" }] }), "utf8");
      expect(getSavedAgySeatMode(cfgPath)).toBe("local");
      persistAgySeatMode("cloud", cfgPath);
      expect(getSavedAgySeatMode(cfgPath)).toBe("cloud");
      const saved = JSON.parse(readFileSync(cfgPath, "utf8"));
      expect(saved.apiKey).toBe("sk-keep-me");
      expect(saved.apiId).toBe("u7");
      expect(saved.providers).toEqual([{ id: "p1" }]);
      expect(saved.agySeatMode).toBe("cloud");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
