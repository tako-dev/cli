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
