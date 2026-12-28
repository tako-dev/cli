import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { useCallback, useEffect, useRef, useState } from "react";
import { CONFIG_PATH } from "../../config";
import type { OptionRow } from "../../ui/shared/types";
import {
  getCarpoolHall,
  resolveSeatCredentials,
  type MySeatSummary,
  type PoolSummary,
} from "./gateway-client";
import {
  checkSeatAccess,
  readCachedSeatAccess,
  resolveInitialSeatWhitelistState,
  resolveProbedSeatWhitelistState,
  shouldPreserveCloudMode,
  type SeatAccessStatus,
  type SeatWhitelistState,
} from "./access";
import { getLocale } from "../../i18n";
import { syncAgySeatShimForMode, type AgyShimResult } from "./shim";
import { inspectLocalSeatHealth } from "./shared-bridge-state";

export const SEAT_PURCHASE_URL = "https://tako.shiroha.tech/seats";

export type AgySeatMode = "proxy" | "cloud" | "local";

export const AGY_DIRECT_UNSET_ENV_KEYS = [
  "AGY_LLM_GATEWAY_URL",
  "AGY_LLM_GATEWAY_API_KEY",
  "AGY_LLM_GATEWAY_MODELS",
  "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
  "WIRE_PROTOCOL",
  "AGY_AUTO_COMPACT_THRESHOLD_TOKENS",
  "GOOGLE_GEMINI_BASE_URL",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AICODE_ENDPOINT_URL",
] as const;

export function collectAgyDirectUnsetKeys(
  env: Record<string, string | undefined> = process.env,
): string[] {
  const keys = new Set<string>(AGY_DIRECT_UNSET_ENV_KEYS);
  for (const k of Object.keys(env)) {
    if (k.startsWith("AGY_LLM_GATEWAY_")) keys.add(k);
  }
  return [...keys];
}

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

export function normalizeAgySeatMode(raw: unknown, seatAllowed = true): AgySeatMode {
  if (raw === "cloud") return seatAllowed ? "cloud" : "proxy";
  if (raw === "local") return "local";
  return "proxy";
}

export function nextAgySeatMode(current: AgySeatMode, seatAllowed: boolean): AgySeatMode {
  if (seatAllowed) {
    if (current === "proxy") return "cloud";
    if (current === "cloud") return "local";
    return "proxy";
  }
  return current === "proxy" ? "local" : "proxy";
}

export function buildAgyOptionRows(
  rows: OptionRow[],
  mode: AgySeatMode,
  zh: boolean,
): OptionRow[] {
  const filtered = mode === "proxy" ? rows : rows.filter((r) => r.kind !== "provider");
  return [{ kind: "seat-mode", title: zh ? "运行模式" : "Run Mode" }, ...filtered];
}

export interface AgySeatModeState {
  mode: AgySeatMode;
  seatAllowed: boolean;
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

export function getSavedAgySeatMode(
  configPath: string = CONFIG_PATH,
  seatAllowed = true,
): AgySeatMode {
  try {
    if (!existsSync(configPath)) return "proxy";
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { agySeatMode?: unknown };
    return normalizeAgySeatMode(parsed?.agySeatMode, seatAllowed);
  } catch {
    return "proxy";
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
  > & { seatAllowed?: boolean },
  zh: boolean,
): { badge: string; detail: string; needsPurchase: boolean } {
  const allowCloud = state.seatAllowed !== false;
  if (state.mode === "proxy" || (state.mode === "cloud" && !allowCloud)) {
    return {
      badge: zh ? "🐙 Tako 代理（按量）" : "🐙 Tako Proxy (Pay-as-you-go)",
      detail: allowCloud
        ? zh
          ? "Space / e 切云端坐席 · 本地号"
          : "Space / e: Cloud / Local"
        : zh
          ? "Space / e 切本地个人号直连"
          : "Space / e: Local Direct",
      needsPurchase: false,
    };
  }
  if (state.mode === "local") {
    return {
      badge: zh ? "👤 本地个人号（清网关直连）" : "👤 Local Google (Direct)",
      detail: zh ? "直连本机 Google 账号 · 不走 Tako 余额" : "Direct local Google login · no proxy",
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

export function maybeSyncAgySeatShim(mode: AgySeatMode): AgyShimResult | null {
  if (process.env.TAKO_DISABLE_AGY_SHIM === "1" || process.env.NODE_ENV === "test") {
    return null;
  }
  try {
    return syncAgySeatShimForMode(mode);
  } catch {
    return null;
  }
}

export function resolveEffectiveAgySeatAllowed(
  savedMode: AgySeatMode,
  seatAllowed: boolean,
  accessStatus: "loading" | SeatAccessStatus = "allowed",
  cachedAllowed = false,
  cachedDenied = false,
): boolean {
  if (seatAllowed) return true;
  return shouldPreserveCloudMode(savedMode, accessStatus, cachedAllowed, cachedDenied);
}

export interface AgySeatAccessOptions {
  accessStatus?: "loading" | SeatAccessStatus;
  accessNotice?: string | null;
  cachedAllowed?: boolean;
  cachedDenied?: boolean;
}

export function applyAgySeatModeSync(opts: {
  nextMode: AgySeatMode;
  currentSavedMode: AgySeatMode;
  seatAllowed: boolean;
  accessStatus?: "loading" | SeatAccessStatus;
  cachedAllowed?: boolean;
  cachedDenied?: boolean;
  configPath?: string;
  syncShim?: (mode: AgySeatMode) => AgyShimResult | null;
}): { mode: AgySeatMode; persisted: boolean; shimResult: AgyShimResult | null } {
  const effectiveAllowed = resolveEffectiveAgySeatAllowed(
    opts.currentSavedMode,
    opts.seatAllowed,
    opts.accessStatus ?? "allowed",
    opts.cachedAllowed ?? false,
    opts.cachedDenied ?? false,
  );
  const safe = normalizeAgySeatMode(opts.nextMode, effectiveAllowed);
  // Never downgrade a persisted cloud mode to proxy or uninstall the shim while access check is still loading or errored.
  if (
    opts.currentSavedMode === "cloud" &&
    safe === "proxy" &&
    (opts.accessStatus === "loading" || opts.accessStatus === "network_error") &&
    !opts.seatAllowed &&
    !opts.cachedDenied
  ) {
    return { mode: "cloud", persisted: false, shimResult: null };
  }
  persistAgySeatMode(safe, opts.configPath ?? CONFIG_PATH);
  const shimFn = opts.syncShim ?? maybeSyncAgySeatShim;
  return { mode: safe, persisted: true, shimResult: shimFn(safe) };
}

export function useSeatWhitelistAccessState(): SeatWhitelistState {
  const zh = getLocale() === "zh";
  const [state, setState] = useState<SeatWhitelistState>(() => {
    try {
      const creds = resolveSeatCredentials({});
      const savedMode = getSavedAgySeatMode(CONFIG_PATH, true);
      const cached = readCachedSeatAccess(creds.stateDir, creds.gatewayUrl, creds.token);
      return resolveInitialSeatWhitelistState({ savedMode, cached, hasToken: Boolean(creds.token) });
    } catch {
      return { allowed: false, status: "loading", preservedFromCacheOrConfig: false, notice: null };
    }
  });

  useEffect(() => {
    let cancelled = false;
    try {
      const creds = resolveSeatCredentials({});
      if (!creds.token) return;
      const savedMode = getSavedAgySeatMode(CONFIG_PATH, true);
      const cached = readCachedSeatAccess(creds.stateDir, creds.gatewayUrl, creds.token);
      checkSeatAccess(creds.gatewayUrl, creds.token, undefined, { cacheStateDir: creds.stateDir })
        .then((res) => {
          if (!cancelled) setState(resolveProbedSeatWhitelistState({ probe: res, savedMode, cached, zh }));
        })
        .catch(() => {
          if (!cancelled) {
            setState(resolveProbedSeatWhitelistState({ probe: { allowed: false, status: "network_error" }, savedMode, cached, zh }));
          }
        });
    } catch {
      // keep initial safe state
    }
    return () => {
      cancelled = true;
    };
  }, [zh]);

  return state;
}

export function useSeatWhitelistAccess(): boolean {
  return useSeatWhitelistAccessState().allowed;
}

export function useAgySeatMode(
  isAgy: boolean,
  rawSeatAllowed = true,
  accessOpts?: AgySeatAccessOptions,
): AgySeatModeState {
  const [rawMode, setRawMode] = useState<AgySeatMode>(() => getSavedAgySeatMode(CONFIG_PATH, true));
  const rawModeRef = useRef<AgySeatMode>(rawMode);
  rawModeRef.current = rawMode;
  const [loaded, setLoaded] = useState(false);
  const [mySummary, setMySummary] = useState<MySeatSummary | null>(null);
  const [poolSummary, setPoolSummary] = useState<PoolSummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const accessStatus = accessOpts?.accessStatus ?? "allowed";
  const cachedAllowed = accessOpts?.cachedAllowed ?? false;
  const cachedDenied = accessOpts?.cachedDenied ?? false;
  const seatAllowed = resolveEffectiveAgySeatAllowed(rawMode, rawSeatAllowed, accessStatus, cachedAllowed, cachedDenied);
  const mode = normalizeAgySeatMode(rawMode, seatAllowed);

  useEffect(() => {
    if (!isAgy || !seatAllowed) return;
    let cancelled = false;
    try {
      const creds = resolveSeatCredentials({});
      const health = inspectLocalSeatHealth({
        homeDir: creds.homeDir,
        stateDir: creds.stateDir,
        gatewayUrl: creds.gatewayUrl,
        takoToken: creds.token,
      });
      if (health.message && mode === "cloud") {
        setNotice((prev) => prev ?? health.message ?? null);
      }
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
          // Keep loaded=false on network error so cloud mode does not falsely report 0 seats / unpaid.
        });
    } catch {
      // Keep loaded=false on unexpected local/network error.
    }
    return () => {
      cancelled = true;
    };
  }, [isAgy, seatAllowed, mode]);

  const setMode = useCallback(
    (next: AgySeatMode) => {
      const applied = applyAgySeatModeSync({
        nextMode: next,
        currentSavedMode: rawModeRef.current,
        seatAllowed,
        accessStatus,
        cachedAllowed,
        cachedDenied,
      });
      rawModeRef.current = applied.mode;
      setRawMode(applied.mode);
      const shimRes = applied.shimResult;
      if (shimRes && (shimRes.status === "overwritten_externally" || shimRes.status === "missing_backup" || shimRes.status === "error")) {
        setNotice(shimRes.message);
      } else {
        setNotice(null);
      }
    },
    [seatAllowed, accessStatus, cachedAllowed, cachedDenied],
  );

  const toggleMode = useCallback((): AgySeatMode => {
    const cur = normalizeAgySeatMode(rawModeRef.current, seatAllowed);
    const nextMode = nextAgySeatMode(cur, seatAllowed);
    const applied = applyAgySeatModeSync({
      nextMode,
      currentSavedMode: rawModeRef.current,
      seatAllowed,
      accessStatus,
      cachedAllowed,
      cachedDenied,
    });
    rawModeRef.current = applied.mode;
    setRawMode(applied.mode);
    const shimRes = applied.shimResult;
    if (shimRes && (shimRes.status === "overwritten_externally" || shimRes.status === "missing_backup" || shimRes.status === "error")) {
      setNotice(shimRes.message);
    } else {
      setNotice(null);
    }
    return applied.mode;
  }, [seatAllowed, accessStatus, cachedAllowed, cachedDenied]);

  const openPurchasePage = useCallback(() => {
    openExternalUrl(SEAT_PURCHASE_URL);
    setNotice(`已打开坐席购买页：${SEAT_PURCHASE_URL}`);
  }, []);

  const showNeedSeatNotice = useCallback((zh: boolean) => {
    setNotice(
      zh
        ? `尚未开通云端坐席，请按 o 打开网页购买（${SEAT_PURCHASE_URL}）或按 e 切换其他运行模式`
        : `No active cloud seats. Press o to purchase (${SEAT_PURCHASE_URL}) or e to switch run mode.`,
    );
  }, []);

  return {
    mode,
    seatAllowed,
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
    notice: notice ?? (mode === "cloud" ? accessOpts?.accessNotice ?? null : null),
    toggleMode,
    setMode,
    openPurchasePage,
    showNeedSeatNotice,
  };
}
