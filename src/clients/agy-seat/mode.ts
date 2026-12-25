import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { useCallback, useEffect, useState } from "react";
import { CONFIG_PATH } from "../../config";
import {
  getCarpoolHall,
  resolveSeatCredentials,
  type MySeatSummary,
  type PoolSummary,
} from "./gateway-client";

export const SEAT_PURCHASE_URL = "https://tako.shiroha.tech/seats";

export function resolveMySeatSummary(
  raw: MySeatSummary | Record<string, MySeatSummary> | undefined | null,
  provider = "gemini",
): MySeatSummary | null {
  if (!raw || typeof raw !== "object") return null;
  if ("total_seats" in raw && typeof (raw as MySeatSummary).total_seats === "number") {
    return raw as MySeatSummary;
  }
  const bucket = (raw as Record<string, MySeatSummary>)[provider];
  return bucket && typeof bucket === "object" ? bucket : null;
}

export type AgySeatMode = "local" | "cloud";

export interface AgySeatModeState {
  mode: AgySeatMode;
  loaded: boolean;
  totalSeats: number;
  window5hPct: number;
  window7dPct: number;
  quotaKnown: boolean;
  devicesUsed: number;
  deviceLimit: number;
  hasActiveLease: boolean;
  minPurchaseSeats: number;
  unitPriceCNY: number;
  notice: string | null;
  toggleMode: () => AgySeatMode;
  setMode: (next: AgySeatMode) => void;
  openPurchasePage: () => void;
  showNeedSeatNotice: (zh: boolean) => void;
}

export function getSavedAgySeatMode(configPath: string = CONFIG_PATH): AgySeatMode {
  try {
    if (!existsSync(configPath)) return "local";
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { agySeatMode?: unknown };
    return parsed?.agySeatMode === "cloud" ? "cloud" : "local";
  } catch {
    return "local";
  }
}

export function persistAgySeatMode(mode: AgySeatMode, configPath: string = CONFIG_PATH): void {
  try {
    let existing: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      const parsed = JSON.parse(readFileSync(configPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ ...existing, agySeatMode: mode }, null, 2), "utf8");
  } catch {
    // ignore read-only config errors in sandboxed tests
  }
}

export function openExternalUrl(url: string): boolean {
  try {
    const plat = process.platform;
    let cmd = "xdg-open";
    let args = [url];
    if (plat === "darwin") {
      cmd = "open";
    } else if (plat === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function formatAgySeatSummary(
  state: Pick<
    AgySeatModeState,
    | "mode"
    | "loaded"
    | "totalSeats"
    | "window5hPct"
    | "window7dPct"
    | "quotaKnown"
    | "devicesUsed"
    | "deviceLimit"
  >,
  zh: boolean,
): { badge: string; detail: string; needsPurchase: boolean } {
  if (state.mode === "local") {
    return {
      badge: zh ? "👤 本地个人号" : "👤 Local Account",
      detail: zh ? "Space / e 切至云端坐席" : "Space / e for Cloud Seat",
      needsPurchase: false,
    };
  }
  if (state.loaded && state.totalSeats <= 0) {
    return {
      badge: zh ? "☁ 云端坐席（未开通）" : "☁ Cloud Seat (No Plan)",
      detail: zh
        ? `按 o 网页购买 ${SEAT_PURCHASE_URL}`
        : `Press o to buy at ${SEAT_PURCHASE_URL}`,
      needsPurchase: true,
    };
  }
  const parts: string[] = [];
  if (state.totalSeats > 0) {
    parts.push(zh ? `${state.totalSeats}席` : `${state.totalSeats} seats`);
  }
  if (state.quotaKnown) {
    const w5 = Math.round(state.window5hPct);
    const w7 = Math.round(state.window7dPct);
    parts.push(zh ? `5h ${w5}% / 周 ${w7}%` : `5h ${w5}% / 7d ${w7}%`);
  }
  if (state.deviceLimit > 0) {
    parts.push(
      zh
        ? `设备 ${state.devicesUsed}/${state.deviceLimit}台`
        : `${state.devicesUsed}/${state.deviceLimit} devs`,
    );
  }
  return {
    badge: zh ? "☁ 云端坐席（自动高额度）" : "☁ Cloud Seat (Auto Best)",
    detail:
      parts.length > 0
        ? parts.join(" · ")
        : zh
          ? "自动分配高额度节点"
          : "auto highest-quota node",
    needsPurchase: false,
  };
}

export function useAgySeatMode(enabled: boolean): AgySeatModeState {
  const [mode, setModeState] = useState<AgySeatMode>(() => getSavedAgySeatMode());
  const [loaded, setLoaded] = useState(false);
  const [mySummary, setMySummary] = useState<MySeatSummary | null>(null);
  const [poolSummary, setPoolSummary] = useState<PoolSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    try {
      const creds = resolveSeatCredentials({});
      if (!creds.token) {
        setLoaded(true);
        return;
      }
      getCarpoolHall(creds.gatewayUrl, creds.token)
        .then((hall) => {
          if (cancelled) return;
          setMySummary(resolveMySeatSummary(hall.my_summary, "gemini"));
          setPoolSummary(hall.pool_summary?.gemini ?? null);
          setLoaded(true);
        })
        .catch(() => {
          if (!cancelled) setLoaded(true);
        });
    } catch {
      setLoaded(true);
    }
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const setMode = useCallback((next: AgySeatMode) => {
    setModeState(next);
    persistAgySeatMode(next);
    setNotice(null);
  }, []);

  const toggleMode = useCallback((): AgySeatMode => {
    let nextMode: AgySeatMode = "local";
    setModeState((prev) => {
      nextMode = prev === "cloud" ? "local" : "cloud";
      persistAgySeatMode(nextMode);
      return nextMode;
    });
    setNotice(null);
    return nextMode;
  }, []);

  const openPurchasePage = useCallback(() => {
    openExternalUrl(SEAT_PURCHASE_URL);
    setNotice(`已打开坐席购买页：${SEAT_PURCHASE_URL}`);
  }, []);

  const showNeedSeatNotice = useCallback((zh: boolean) => {
    setNotice(
      zh
        ? `尚未开通云端坐席，请按 o 打开网页购买（${SEAT_PURCHASE_URL}）或按 e 切回本地个人号`
        : `No active cloud seats. Press o to purchase (${SEAT_PURCHASE_URL}) or e for local mode.`,
    );
  }, []);

  return {
    mode,
    loaded,
    totalSeats: mySummary?.total_seats ?? 0,
    window5hPct: mySummary?.usable_5h_pct ?? -1,
    window7dPct: mySummary?.usable_7d_pct ?? -1,
    quotaKnown: Boolean(mySummary && mySummary.usable_5h_pct >= 0),
    devicesUsed: mySummary?.monthly_devices_used ?? 0,
    deviceLimit: mySummary?.monthly_devices_limit ?? 0,
    hasActiveLease: Boolean(mySummary?.has_active_lease),
    minPurchaseSeats: poolSummary?.min_purchase_seats ?? 4,
    unitPriceCNY: poolSummary?.unit_price_cny ?? 75,
    notice,
    toggleMode,
    setMode,
    openPurchasePage,
    showNeedSeatNotice,
  };
}
