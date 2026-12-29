import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { TakoConfig } from "../../config";
import {
  buildDeviceFingerprint,
  formatCanonicalHardwareId,
  resolveHardwareDeviceIdentity,
  type HardwareDeviceIdentity,
} from "./hardware-id";
import { PLACEHOLDER_ACCESS_PREFIX } from "./storage";
import { canonicalizeSeatPath } from "./ownership";
import {
  formatTimeoutDuration, resolveSeatControlFetch, SEAT_ACQUIRE_TIMEOUT_MS, SEAT_HALL_TIMEOUT_MS,
  SEAT_RELEASE_TIMEOUT_MS, SEAT_STATUS_TIMEOUT_MS, SEAT_SWITCH_TIMEOUT_MS, seatFetchWithTimeout,
  type SeatRequestOptions,
} from "./network";
export {
  SEAT_ACQUIRE_TIMEOUT_MS, SEAT_HALL_TIMEOUT_MS, SEAT_RELEASE_TIMEOUT_MS,
  SEAT_STATUS_TIMEOUT_MS, SEAT_SWITCH_TIMEOUT_MS, type SeatRequestOptions,
};
export {
  checkSeatAccess, SEAT_ACCESS_TIMEOUT_MS, SEAT_ACCESS_RETRY_DELAY_MS,
  type CheckSeatAccessOptions, type SeatAccessResponse, type SeatAccessStatus,
} from "./access";

export { buildDeviceFingerprint, formatCanonicalHardwareId, resolveHardwareDeviceIdentity, type HardwareDeviceIdentity };

export const DEFAULT_SEAT_GATEWAY_URL = "https://seat.shiroha.tech";

export interface ResolvedSeatCredentials {
  token: string;
  tokenSource: string;
  gatewayUrl: string;
  takoDir: string;
  homeDir: string;
  stateDir: string;
}

export interface AcquireSeatRequest {
  provider?: "gemini" | "gpt";
  account_code?: string;
  invite_code?: string;
  auto_switch?: boolean;
  force_new_account?: boolean;
  client_kind: string;
  client_os: string;
  device_fingerprint: string;
  device_hardware_id?: string;
  device_name?: string;
  device_os_version?: string;
  lease_token?: string;
  expected_token_hash?: string;
}

export interface AcquireSeatResponse {
  lease_id: number;
  provider?: string;
  lease_token: string;
  codex_base_url?: string;
  account_code: string;
  account_email: string;
  account_tier?: string;
  pro_units?: number;
  max_seats?: number;
  remaining_quota_pct?: number;
  auto_switch?: boolean;
  billing_covered?: boolean;
  subscription_id?: number;
  installation_id?: string;
  slot_no: number;
  expires_at: string;
  remain_quota: number;
  remain_cny: number;
  reused_existing: boolean;
}

export interface SeatLeaseSummary {
  id: number;
  provider?: string;
  account_id: number;
  account_code?: string;
  account_email?: string;
  account_tier?: string;
  slot_no: number;
  auto_switch?: boolean;
  client_kind: string;
  client_os: string;
  status: string;
  expires_at: string;
  last_active_at: string;
}

export interface SeatStatusResponse {
  active: boolean;
  lease?: SeatLeaseSummary;
  active_leases?: SeatLeaseSummary[];
  tako_user?: {
    allowed: boolean;
    user_id: number;
    username: string;
    effective_remain_quota: number;
    available_usd?: number;
  };
  usage?: {
    pool_health?: {
      active_accounts: number;
      total_seats: number;
      occupied_seats: number;
      available_seats: number;
      gemini_seats?: number;
      gpt_seats?: number;
    };
  };
}

export interface CarpoolPlanItem {
  plan_code: string;
  title: string;
  subtitle: string;
  provider: string;
  tier_filter: string;
  whole_account_pro_units: number;
  whole_account_price_cny: number;
  default_max_seats: number;
  single_seat_price_cny: number;
  per_seat_pro_units: number;
  min_purchase_seats?: number;
  max_purchase_seats?: number;
  duration_days: number;
}

export interface CarpoolVehicleCard {
  account_code: string;
  provider: string;
  tier: string;
  tier_label: string;
  pro_units: number;
  package_price_cny: number;
  seat_price_cny: number;
  status: string;
  visibility: string;
  is_exclusive_locked: boolean;
  is_pinned_by_me: boolean;
  is_current_lease: boolean;
  max_seats: number;
  active_seats: number;
  reserved_seats: number;
  available_seats: number;
  remaining_quota_pct: number;
  max_devices?: number;
  total_units?: number;
  sold_units?: number;
  available_units?: number;
  min_purchase_units?: number;
  unit_seat_price_cny?: number;
  max_carpoolers?: number;
  active_carpoolers?: number;
  my_purchased_units?: number;
  quota_known: boolean;
  window_5h_pct: number;
  window_5h_reset_at?: string;
  window_7d_pct: number;
  window_7d_reset_at?: string;
  claude_5h_pct?: number;
  claude_7d_pct?: number;
  my_share_pct?: number;
  my_usable_5h_pct?: number;
  my_usable_7d_pct?: number;
  reset_at?: string;
}

export interface PoolSummary {
  provider: string;
  unit_price_cny: number;
  min_purchase_seats: number;
  seats_per_account: number;
  max_devices_per_account_30d: number;
  purchasable: boolean;
  max_purchasable_seats: number;
  terms?: string[];
}

export interface MySeatSummary {
  total_seats: number;
  active_subscriptions: number;
  monthly_devices_used: number;
  monthly_devices_limit: number;
  usable_5h_pct: number;
  usable_7d_pct: number;
  has_active_lease: boolean;
  auto_switch_enabled: boolean;
  has_bound_pool: boolean;
}

export interface CarpoolHallResponse {
  access_policy: string;
  authenticated: boolean;
  user?: {
    user_id: number;
    username: string;
    group?: string;
    remain_quota: number;
    remain_cny: number;
  };
  plans: CarpoolPlanItem[];
  vehicles: CarpoolVehicleCard[];
  pool_summary?: Record<string, PoolSummary>;
  my_summary?: MySeatSummary | Record<string, MySeatSummary>;
  active_leases?: SeatLeaseSummary[];
}

export interface SwitchSeatRequest {
  provider: "gemini" | "gpt";
  account_code: string;
  client_kind: string;
  device_fingerprint: string;
  lease_token: string;
  from_account_code?: string;
  invite_code?: string;
  auto_switch?: boolean;
}

export interface SwitchSeatResponse {
  ok: boolean;
  switched: boolean;
  already_switched?: boolean;
  account_code: string;
  remaining_pct?: number;
  zero_restart_swap?: boolean;
  lease: {
    id: number;
    provider?: string;
    account_code?: string;
    slot_no: number;
  };
  switch_event?: {
    id?: number;
    lease_id?: number;
    from_account_code?: string;
    to_account_code?: string;
    to_slot_no?: number;
    reason?: string;
  } | null;
}

export interface ReleaseSeatResponse {
  ok: boolean;
  released: boolean;
}

export interface ReleaseReceiptRequest {
  provider: "gemini" | "gpt";
  device_fingerprint: string;
  expected_token_hash: string;
}

export class SeatGatewayError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "SeatGatewayError";
    this.status = status;
    this.code = code;
  }
}

export function resolveSeatStateDir(env: Record<string, string | undefined> = process.env): {
  homeDir: string;
  takoDir: string;
  stateDir: string;
} {
  const homeDir = canonicalizeSeatPath(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir());
  const takoDir = canonicalizeSeatPath(env.TAKO_HOME?.trim() || join(homeDir, ".tako"), homeDir);
  return { homeDir, takoDir, stateDir: join(takoDir, "agy-seat") };
}

export function readTakoConfigFromDir(takoDir: string): Partial<TakoConfig> {
  const cfgPath = join(takoDir, "config.json");
  if (!existsSync(cfgPath)) return {};
  try {
    return JSON.parse(readFileSync(cfgPath, "utf8")) as Partial<TakoConfig>;
  } catch {
    return {};
  }
}

export function resolveSeatCredentials(opts?: {
  token?: string;
  gatewayUrl?: string;
  env?: Record<string, string | undefined>;
}): ResolvedSeatCredentials {
  const env = opts?.env ?? process.env;
  const { homeDir, takoDir, stateDir } = resolveSeatStateDir(env);
  const cfg = readTakoConfigFromDir(takoDir);

  const gatewayUrl = (
    opts?.gatewayUrl?.trim() ||
    env.TAKO_SEAT_GATEWAY_URL?.trim() ||
    cfg.agySeatGatewayUrl?.trim() ||
    DEFAULT_SEAT_GATEWAY_URL
  ).replace(/\/+$/, "");

  const explicit = opts?.token?.trim();
  if (explicit) {
    return { token: explicit, tokenSource: "flag:--token", gatewayUrl, takoDir, homeDir, stateDir };
  }

  const envSeatKey = env.TAKO_SEAT_API_KEY?.trim();
  if (envSeatKey) {
    return { token: envSeatKey, tokenSource: "env:TAKO_SEAT_API_KEY", gatewayUrl, takoDir, homeDir, stateDir };
  }

  const envKey = env.TAKO_API_KEY?.trim();
  if (envKey) {
    return { token: envKey, tokenSource: "env:TAKO_API_KEY", gatewayUrl, takoDir, homeDir, stateDir };
  }

  if (cfg.agyApiKey?.trim()) {
    return {
      token: cfg.agyApiKey.trim(),
      tokenSource: "~/.tako/config.json (agyApiKey)",
      gatewayUrl,
      takoDir,
      homeDir,
      stateDir,
    };
  }

  if (Array.isArray(cfg.providers)) {
    const takoProvider = cfg.providers.find(
      (p) => p && (p.type === "tako" || p.id === "tako") && typeof p.apiKey === "string" && p.apiKey.trim(),
    );
    if (takoProvider?.apiKey?.trim()) {
      return {
        token: takoProvider.apiKey.trim(),
        tokenSource: "~/.tako/config.json (tako provider)",
        gatewayUrl,
        takoDir,
        homeDir,
        stateDir,
      };
    }
  }

  if (cfg.apiKey?.trim()) {
    return {
      token: cfg.apiKey.trim(),
      tokenSource: "~/.tako/config.json (apiKey)",
      gatewayUrl,
      takoDir,
      homeDir,
      stateDir,
    };
  }

  return { token: "", tokenSource: "none", gatewayUrl, takoDir, homeDir, stateDir };
}

async function parseError(resp: Response): Promise<SeatGatewayError> {
  const text = await resp.text().catch(() => "");
  try {
    const obj = JSON.parse(text) as { error?: string | { message?: string; code?: string }; code?: string };
    const errMsg =
      typeof obj.error === "string"
        ? obj.error
        : typeof obj.error?.message === "string"
          ? obj.error.message
          : text || `HTTP ${resp.status}`;
    const errCode = obj.code || (typeof obj.error === "object" ? obj.error?.code : undefined) || `HTTP_${resp.status}`;
    return new SeatGatewayError(resp.status, String(errCode), errMsg);
  } catch {
    return new SeatGatewayError(resp.status, `HTTP_${resp.status}`, text || `HTTP ${resp.status}`);
  }
}

async function requestSeatJson<T>(
  gatewayUrl: string,
  path: string,
  init: RequestInit,
  timeoutMs: number,
  timeoutLabel: string,
  fetchFn: typeof fetch,
  opts?: SeatRequestOptions,
): Promise<T> {
  const effectiveFetch = resolveSeatControlFetch(gatewayUrl, fetchFn);
  return await seatFetchWithTimeout<T>(
    `${gatewayUrl.replace(/\/+$/, "")}${path}`,
    { ...init, redirect: "manual" },
    {
      timeoutMs: opts?.timeoutMs ?? timeoutMs,
      fetchFn: effectiveFetch,
      signal: opts?.signal,
      createTimeoutError: (ms) =>
        new SeatGatewayError(504, "GATEWAY_TIMEOUT", `${timeoutLabel}（${formatTimeoutDuration(ms)}），请检查网络或代理设置`),
      consume: async (resp) => {
        if (!resp.ok) throw await parseError(resp);
        return (await resp.json()) as T;
      },
    },
  );
}

export async function acquireSeat(
  gatewayUrl: string,
  takoToken: string,
  req: AcquireSeatRequest,
  fetchFn: typeof fetch = fetch,
  opts?: SeatRequestOptions,
): Promise<AcquireSeatResponse> {
  const hw = req.device_hardware_id && req.device_name ? null : resolveHardwareDeviceIdentity();
  const payload: AcquireSeatRequest = { provider: "gemini", ...(hw ?? {}), ...req };
  const out = await requestSeatJson<AcquireSeatResponse>(
    gatewayUrl,
    "/api/v1/leases/acquire",
    { method: "POST", headers: { Authorization: `Bearer ${takoToken}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) },
    SEAT_ACQUIRE_TIMEOUT_MS,
    "连接坐席网关超时",
    fetchFn,
    opts,
  );
  if (!out || typeof out.lease_id !== "number" || out.lease_id <= 0 || !String(out.lease_token ?? "").startsWith(PLACEHOLDER_ACCESS_PREFIX)) {
    throw new SeatGatewayError(502, "INVALID_LEASE_RESPONSE", "网关未返回有效的坐席租约");
  }
  return out;
}

export async function getMySeat(
  gatewayUrl: string,
  takoToken: string,
  provider?: "gemini" | "gpt" | "all",
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  opts?: SeatRequestOptions,
): Promise<SeatStatusResponse> {
  const qs = provider ? `?provider=${encodeURIComponent(provider)}` : "";
  return requestSeatJson<SeatStatusResponse>(
    gatewayUrl,
    `/api/v1/leases/me${qs}`,
    { method: "GET", headers: { Authorization: `Bearer ${takoToken}` } },
    SEAT_STATUS_TIMEOUT_MS,
    "查询坐席状态超时",
    fetchFn,
    { timeoutMs: opts?.timeoutMs, signal: signal ?? opts?.signal },
  );
}

export async function getCarpoolHall(
  gatewayUrl: string,
  takoToken?: string,
  fetchFn: typeof fetch = fetch,
  opts?: SeatRequestOptions,
): Promise<CarpoolHallResponse> {
  const headers: Record<string, string> = takoToken?.trim() ? { Authorization: `Bearer ${takoToken.trim()}` } : {};
  return requestSeatJson<CarpoolHallResponse>(
    gatewayUrl,
    "/api/v1/carpool/hall",
    { method: "GET", headers },
    SEAT_HALL_TIMEOUT_MS,
    "查询坐席大厅超时",
    fetchFn,
    opts,
  );
}

export function verifySwitchReceipt(
  receipt: SwitchSeatResponse,
  opts: {
    provider: string;
    expectedLeaseId?: number;
    fromAccountCode?: string;
    requireActualSwitch?: boolean;
  },
): { accountCode: string; switched: boolean; alreadySwitched: boolean } {
  const targetCode = String(receipt?.account_code ?? "").trim();
  if (!receipt?.ok || !targetCode || !receipt.lease || typeof receipt.lease.id !== "number" || receipt.lease.id <= 0) {
    throw new SeatGatewayError(502, "INVALID_SWITCH_RECEIPT", "网关未确认换席成功");
  }
  if (opts.expectedLeaseId && receipt.lease.id !== opts.expectedLeaseId) {
    throw new SeatGatewayError(502, "SWITCH_LEASE_MISMATCH", "换席回执与当前租约编号不匹配");
  }
  if (receipt.lease.provider && receipt.lease.provider.toLowerCase() !== opts.provider.toLowerCase()) {
    throw new SeatGatewayError(502, "SWITCH_PROVIDER_MISMATCH", "换席回执与当前坐席家族不匹配");
  }
  if (receipt.lease.account_code && receipt.lease.account_code.trim().toLowerCase() !== targetCode.toLowerCase()) {
    throw new SeatGatewayError(502, "SWITCH_ACCOUNT_MISMATCH", "换席回执中的目标账号不一致");
  }

  const fromCode = opts.fromAccountCode?.trim() ?? "";
  if (receipt.already_switched) {
    if (fromCode && targetCode.toLowerCase() !== fromCode.toLowerCase()) {
      return { accountCode: targetCode, switched: false, alreadySwitched: true };
    }
    throw new SeatGatewayError(502, "SWITCH_NOT_CONFIRMED", "网关未确认租约已迁移");
  }

  if (opts.requireActualSwitch) {
    if (receipt.switched === false) {
      throw new SeatGatewayError(502, "SWITCH_NOT_PERFORMED", "网关报告本次未发生切席");
    }
    if (!receipt.switch_event) {
      throw new SeatGatewayError(502, "MISSING_SWITCH_EVENT", "网关未返回租约迁移事件");
    }
    if (receipt.switch_event.lease_id && opts.expectedLeaseId && receipt.switch_event.lease_id !== opts.expectedLeaseId) {
      throw new SeatGatewayError(502, "SWITCH_EVENT_MISMATCH", "迁移事件与当前租约编号不匹配");
    }
    if (
      !receipt.switch_event.to_account_code ||
      receipt.switch_event.to_account_code.trim().toLowerCase() !== targetCode.toLowerCase()
    ) {
      throw new SeatGatewayError(502, "SWITCH_EVENT_TARGET_MISMATCH", "迁移事件目标账号与响应不一致");
    }
    if (fromCode) {
      if (targetCode.toLowerCase() === fromCode.toLowerCase()) {
        throw new SeatGatewayError(502, "SWITCH_SAME_ACCOUNT", "租约仍停留在原账号，未实际换席");
      }
      const evFrom = receipt.switch_event.from_account_code?.trim();
      if (evFrom && evFrom.toLowerCase() !== fromCode.toLowerCase()) {
        throw new SeatGatewayError(502, "SWITCH_EVENT_FROM_MISMATCH", "迁移事件原账号与当前租约不一致");
      }
    }
  }

  return {
    accountCode: targetCode,
    switched: Boolean(receipt.switched),
    alreadySwitched: false,
  };
}

export async function switchSeat(
  gatewayUrl: string,
  takoToken: string,
  req: SwitchSeatRequest,
  fetchFn: typeof fetch = fetch,
  opts?: SeatRequestOptions,
): Promise<SwitchSeatResponse> {
  return requestSeatJson<SwitchSeatResponse>(
    gatewayUrl,
    "/api/v1/leases/switch",
    { method: "POST", headers: { Authorization: `Bearer ${takoToken}`, "Content-Type": "application/json" }, body: JSON.stringify(req) },
    SEAT_SWITCH_TIMEOUT_MS,
    "换席网关请求超时",
    fetchFn,
    opts,
  );
}

export async function releaseSeat(
  gatewayUrl: string,
  takoToken: string,
  leaseTokenOrOpts?: string | { leaseToken?: string; provider?: "gemini" | "gpt" | "all" },
  fetchFn: typeof fetch = fetch,
  reqOpts?: SeatRequestOptions,
): Promise<ReleaseSeatResponse> {
  const opts =
    typeof leaseTokenOrOpts === "string"
      ? { leaseToken: leaseTokenOrOpts, provider: "gemini" as const }
      : { leaseToken: leaseTokenOrOpts?.leaseToken, provider: leaseTokenOrOpts?.provider ?? ("gemini" as const) };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (takoToken) headers.Authorization = `Bearer ${takoToken}`;
  const body: Record<string, string> = { provider: opts.provider };
  if (opts.leaseToken?.trim()) body.lease_token = opts.leaseToken.trim();
  return requestSeatJson<ReleaseSeatResponse>(
    gatewayUrl,
    "/api/v1/leases/release",
    { method: "POST", headers, body: JSON.stringify(body) },
    SEAT_RELEASE_TIMEOUT_MS,
    "归还坐席超时",
    fetchFn,
    reqOpts,
  );
}

export async function releaseSeatByReceipt(
  gatewayUrl: string,
  takoToken: string,
  req: ReleaseReceiptRequest,
  fetchFn: typeof fetch = fetch,
  opts?: SeatRequestOptions,
): Promise<ReleaseSeatResponse> {
  return requestSeatJson<ReleaseSeatResponse>(
    gatewayUrl,
    "/api/v1/leases/release-receipt",
    { method: "POST", headers: { Authorization: `Bearer ${takoToken}`, "Content-Type": "application/json" }, body: JSON.stringify(req) },
    SEAT_RELEASE_TIMEOUT_MS,
    "归还坐席超时",
    fetchFn,
    opts,
  );
}
