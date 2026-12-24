import { describe, expect, test } from "bun:test";
import { checkSeatAccess, type CarpoolHallResponse, type CarpoolVehicleCard, type SeatStatusResponse } from "../src/clients/agy-seat/gateway-client";
import { buildSeatMenuItems, formatSeatVehicleRow } from "../src/ui/ink/views/SeatMenuView";

describe("agy-seat TUI & whitelist access", () => {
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

  test("formatSeatVehicleRow displays plain Chinese CLI quota and status without carpool sales clutter", () => {
    const card: CarpoolVehicleCard = {
      account_code: "ultra-own-s2",
      provider: "gemini",
      tier: "ultra_20",
      tier_label: "Gemini Ultra 20 (20 席)",
      pro_units: 20,
      package_price_cny: 1500,
      seat_price_cny: 75,
      status: "active",
      visibility: "invite_only",
      is_exclusive_locked: false,
      is_pinned_by_me: true,
      is_current_lease: true,
      max_seats: 3,
      max_devices: 8,
      total_units: 20,
      sold_units: 0,
      available_units: 20,
      unit_seat_price_cny: 75,
      max_carpoolers: 3,
      active_carpoolers: 1,
      active_seats: 1,
      reserved_seats: 0,
      available_seats: 2,
      remaining_quota_pct: 94,
      quota_known: true,
      window_5h_pct: 94,
      window_7d_pct: 87,
      my_usable_5h_pct: 94,
    };
    const row = formatSeatVehicleRow(card, true);
    expect(row.badge).toBe("★当前");
    expect(row.quota).toBe("5h 94% / 周 87%");
    expect(row.statusText).toContain("私有");
    expect(row.statusText).toContain("1 台在线");
  });

  test("buildSeatMenuItems is strictly CLI-only (no desktop hub actions) and hides switch/release when idle", () => {
    const activeStatus: SeatStatusResponse = {
      active: true,
      lease: {
        id: 29,
        account_id: 5,
        account_code: "ultra-own-s2",
        slot_no: 3,
        client_kind: "agy-cli",
        client_os: "darwin",
        status: "active",
        expires_at: new Date().toISOString(),
        last_active_at: new Date().toISOString(),
      },
    };
    const hall: CarpoolHallResponse = {
      access_policy: "hybrid",
      authenticated: true,
      plans: [],
      vehicles: [
        {
          account_code: "ultra-own-s2",
          provider: "gemini",
          tier: "ultra_20",
          tier_label: "Gemini Ultra 20",
          pro_units: 20,
          package_price_cny: 1500,
          seat_price_cny: 75,
          status: "active",
          visibility: "invite_only",
          is_exclusive_locked: false,
          is_pinned_by_me: false,
          is_current_lease: true,
          max_seats: 3,
          active_seats: 1,
          reserved_seats: 0,
          available_seats: 2,
          remaining_quota_pct: 90,
          quota_known: true,
          window_5h_pct: 90,
          window_7d_pct: 85,
        },
        {
          account_code: "codex-01",
          provider: "gpt",
          tier: "ultra_20",
          tier_label: "GPT Ultra 20",
          pro_units: 20,
          package_price_cny: 1500,
          seat_price_cny: 75,
          status: "active",
          visibility: "public",
          is_exclusive_locked: false,
          is_pinned_by_me: false,
          is_current_lease: false,
          max_seats: 3,
          active_seats: 0,
          reserved_seats: 0,
          available_seats: 3,
          remaining_quota_pct: 100,
          quota_known: true,
          window_5h_pct: 100,
          window_7d_pct: 100,
        },
      ],
    };

    const seatedItems = buildSeatMenuItems(activeStatus, hall, true);
    expect(seatedItems.filter((i) => i.kind === "action").map((i) => i.id)).toEqual([
      "start-cli",
      "switch-auto",
      "release",
    ]);
    expect(seatedItems.filter((i) => i.kind === "vehicle")).toHaveLength(1);

    const idleItems = buildSeatMenuItems({ active: false }, hall, true);
    expect(idleItems.filter((i) => i.kind === "action").map((i) => i.id)).toEqual([
      "start-cli",
    ]);
  });
});
