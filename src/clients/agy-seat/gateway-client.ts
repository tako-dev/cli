import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import type { TakoConfig } from "../../config";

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
  client_kind: string;
  client_os: string;
  device_fingerprint: string;
}

export interface AcquireSeatResponse {
  lease_id: number;
  lease_token: string;
  account_code: string;
  account_email: string;
  installation_id?: string;
  slot_no: number;
  expires_at: string;
  remain_quota: number;
  remain_cny: number;
  reused_existing: boolean;
}

export interface SeatStatusResponse {
  active: boolean;
  lease?: {
    id: number;
    account_id: number;
    slot_no: number;
    client_kind: string;
    client_os: string;
    status: string;
    expires_at: string;
    last_active_at: string;
  };
  tako_user?: {
    allowed: boolean;
    user_id: number;
    username: string;
    effective_remain_quota: number;
    available_usd?: number;
  };
}

export interface ReleaseSeatResponse {
  ok: boolean;
  released: boolean;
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
  const homeDir = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const takoDir = resolve(env.TAKO_HOME?.trim() || join(homeDir, ".tako"));
  return {
    homeDir,
    takoDir,
    stateDir: join(takoDir, "agy-seat"),
  };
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
    return { token: cfg.agyApiKey.trim(), tokenSource: "~/.tako/config.json (agyApiKey)", gatewayUrl, takoDir, homeDir, stateDir };
  }

  if (Array.isArray(cfg.providers)) {
    const takoProvider = cfg.providers.find(
      (p) => p && (p.type === "tako" || p.id === "tako") && typeof p.apiKey === "string" && p.apiKey.trim(),
    );
    if (takoProvider?.apiKey?.trim()) {
      return { token: takoProvider.apiKey.trim(), tokenSource: "~/.tako/config.json (tako provider)", gatewayUrl, takoDir, homeDir, stateDir };
    }
  }

  if (cfg.apiKey?.trim()) {
    return { token: cfg.apiKey.trim(), tokenSource: "~/.tako/config.json (apiKey)", gatewayUrl, takoDir, homeDir, stateDir };
  }

  return { token: "", tokenSource: "none", gatewayUrl, takoDir, homeDir, stateDir };
}

export function buildDeviceFingerprint(homeDir: string): string {
  const raw = `${hostname()}|${process.platform}|${process.arch}|${homeDir}`;
  return `tako-cli-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
}

async function parseError(resp: Response): Promise<SeatGatewayError> {
  const text = await resp.text().catch(() => "");
  try {
    const obj = JSON.parse(text) as { error?: string; code?: string };
    return new SeatGatewayError(resp.status, obj.code || `HTTP_${resp.status}`, obj.error || text || `HTTP ${resp.status}`);
  } catch {
    return new SeatGatewayError(resp.status, `HTTP_${resp.status}`, text || `HTTP ${resp.status}`);
  }
}

export async function acquireSeat(
  gatewayUrl: string,
  takoToken: string,
  req: AcquireSeatRequest,
  fetchFn: typeof fetch = fetch,
): Promise<AcquireSeatResponse> {
  const resp = await fetchFn(`${gatewayUrl.replace(/\/+$/, "")}/api/v1/leases/acquire`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${takoToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(req),
  });
  if (!resp.ok) throw await parseError(resp);
  return (await resp.json()) as AcquireSeatResponse;
}

export async function getMySeat(
  gatewayUrl: string,
  takoToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<SeatStatusResponse> {
  const resp = await fetchFn(`${gatewayUrl.replace(/\/+$/, "")}/api/v1/leases/me`, {
    method: "GET",
    headers: { Authorization: `Bearer ${takoToken}` },
  });
  if (!resp.ok) throw await parseError(resp);
  return (await resp.json()) as SeatStatusResponse;
}

export async function releaseSeat(
  gatewayUrl: string,
  takoToken: string,
  leaseToken?: string,
  fetchFn: typeof fetch = fetch,
): Promise<ReleaseSeatResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (takoToken) headers.Authorization = `Bearer ${takoToken}`;
  const resp = await fetchFn(`${gatewayUrl.replace(/\/+$/, "")}/api/v1/leases/release`, {
    method: "POST",
    headers,
    body: JSON.stringify(leaseToken ? { lease_token: leaseToken } : {}),
  });
  if (!resp.ok) throw await parseError(resp);
  return (await resp.json()) as ReleaseSeatResponse;
}
