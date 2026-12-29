import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isBlockedSeatNoProxyEntry } from "./bridge-hosts";
import {
  DEFAULT_NO_PROXY_ENTRIES,
  DEFAULT_SEAT_GATEWAY_HOST,
  DEFAULT_TAKO_CONTROL_HOST,
  SEAT_ACTIVE_ENV_NAMES_LOWER,
  SEAT_STATE_SUBDIR,
} from "./constants";
import { canonicalizeSeatPath } from "./fs-util";
import {
  legacyGeminiBridgePath,
  legacyLocalBridgePath,
  seatStateFilePath,
} from "./state-store";

export const PROXY_ENV_NAMES_LOWER = new Set<string>(["https_proxy", "http_proxy", "all_proxy"]);
export const NO_PROXY_ENV_NAMES_LOWER = new Set<string>(["no_proxy"]);

export function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

export function deleteEnvKeysCaseInsensitive(
  env: Record<string, string | undefined>,
  targetNamesLower: ReadonlySet<string>,
): void {
  for (const key of Object.keys(env)) {
    if (targetNamesLower.has(key.toLowerCase())) delete env[key];
  }
}

export function collectEnvValuesCaseInsensitive(
  env: Record<string, string | undefined>,
  targetNamesLower: readonly string[],
): string[] {
  const out: string[] = [];
  for (const target of targetNamesLower) {
    const seenKeys = new Set<string>();
    for (const exactKey of [target.toUpperCase(), target]) {
      const val = env[exactKey]?.trim();
      if (val) {
        out.push(val);
        seenKeys.add(exactKey);
      }
    }
    for (const [k, v] of Object.entries(env)) {
      if (seenKeys.has(k)) continue;
      if (k.toLowerCase() === target && typeof v === "string" && v.trim()) out.push(v.trim());
    }
  }
  return out;
}

export function getFirstEnvValueCaseInsensitive(
  env: Record<string, string | undefined>,
  preferredOrderLower: readonly string[],
): string | undefined {
  for (const target of preferredOrderLower) {
    const exactUpper = env[target.toUpperCase()]?.trim();
    if (exactUpper) return exactUpper;
    const exactLower = env[target]?.trim();
    if (exactLower) return exactLower;
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return undefined;
}

export function isSeatActiveEnv(env: Record<string, string | undefined>): boolean {
  for (const [k, v] of Object.entries(env)) {
    if (SEAT_ACTIVE_ENV_NAMES_LOWER.has(k.toLowerCase()) && v?.trim() === "1") return true;
  }
  return false;
}

export function extractHostname(raw?: string | null): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
    const host = stripIpv6Brackets(new URL(candidate).hostname.trim().toLowerCase());
    return host || null;
  } catch {
    return null;
  }
}

export function normalizeProxyOrigin(raw?: string | null): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `http://${trimmed}`;
    const parsed = new URL(candidate);
    const host = stripIpv6Brackets(parsed.hostname.trim().toLowerCase());
    if (!host) return null;
    const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    return `${parsed.protocol}//${host.includes(":") ? `[${host}]` : host}:${port}`;
  } catch {
    return null;
  }
}

export function isLoopbackHostname(host?: string | null): boolean {
  const norm = stripIpv6Brackets(String(host ?? "").trim().toLowerCase());
  return norm === "127.0.0.1" || norm === "localhost" || norm === "::1";
}

export function isLoopbackProxyUrl(rawProxy?: string | null): boolean {
  return isLoopbackHostname(extractHostname(rawProxy));
}

export function buildSeatNoProxyValue(
  baseEnv: Record<string, string | undefined>,
  gatewayUrl?: string,
  extraHosts: string[] = [],
): string {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushEntry = (raw?: string | null, filterBridgeHosts = false) => {
    const val = String(raw ?? "").trim();
    if (!val) return;
    if (filterBridgeHosts && isBlockedSeatNoProxyEntry(val)) return;
    const key = val.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(val);
  };

  for (const rawList of collectEnvValuesCaseInsensitive(baseEnv, ["no_proxy"])) {
    for (const part of rawList.split(",")) pushEntry(part, true);
  }
  for (const entry of DEFAULT_NO_PROXY_ENTRIES) pushEntry(entry);
  pushEntry(extractHostname(gatewayUrl) ?? DEFAULT_SEAT_GATEWAY_HOST);
  pushEntry(DEFAULT_TAKO_CONTROL_HOST);
  for (const envUrl of [
    getFirstEnvValueCaseInsensitive(baseEnv, ["tako_server"]),
    getFirstEnvValueCaseInsensitive(baseEnv, ["proxy_base_url"]),
  ]) {
    const host = extractHostname(envUrl);
    if (host) pushEntry(host, true);
  }
  for (const item of extraHosts) {
    const host = extractHostname(item) ?? item.trim().toLowerCase();
    if (host) pushEntry(host, true);
  }
  return out.join(",");
}

export function isHostBypassedByNoProxy(
  targetHost: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const host = stripIpv6Brackets(targetHost.trim().toLowerCase());
  if (!host) return false;
  const rawCombined = collectEnvValuesCaseInsensitive(env, ["no_proxy"]).join(",");
  if (!rawCombined.trim()) return false;

  for (const rawEntry of rawCombined.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    let withoutPort = entry;
    if (entry.startsWith("[")) {
      withoutPort = entry.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1");
    } else if (/^[^:]+:\d+$/.test(entry)) {
      withoutPort = entry.replace(/:\d+$/, "");
    }
    if (!withoutPort) continue;
    if (withoutPort.startsWith(".")) {
      const suffix = withoutPort.slice(1);
      if (host === suffix || host.endsWith(`.${suffix}`)) return true;
    } else if (host === withoutPort || host.endsWith(`.${withoutPort}`)) {
      return true;
    }
  }
  return false;
}

export function readKnownSharedBridgeProxyUrls(env: Record<string, string | undefined>): string[] {
  const urls: string[] = [];
  try {
    const rawHome = getFirstEnvValueCaseInsensitive(env, ["home", "userprofile"]) || homedir();
    const homeDir = canonicalizeSeatPath(rawHome);
    const rawTakoHome = getFirstEnvValueCaseInsensitive(env, ["tako_home"]) || join(homeDir, ".tako");
    const takoDir = canonicalizeSeatPath(rawTakoHome, homeDir);
    const stateDir = join(takoDir, SEAT_STATE_SUBDIR);
    for (const p of [seatStateFilePath(homeDir), legacyGeminiBridgePath(homeDir), legacyLocalBridgePath(stateDir)]) {
      if (!existsSync(p)) continue;
      try {
        const parsed = JSON.parse(readFileSync(p, "utf8")) as {
          proxy_url?: unknown;
          shared_bridge?: { proxy_url?: unknown };
        };
        const url =
          typeof parsed?.shared_bridge?.proxy_url === "string"
            ? parsed.shared_bridge.proxy_url.trim()
            : typeof parsed?.proxy_url === "string"
              ? parsed.proxy_url.trim()
              : "";
        if (url) urls.push(url);
      } catch {
        // ignore corrupt state record
      }
    }
  } catch {
    // ignore filesystem errors
  }
  return urls;
}

export function getEffectiveProxyForUrl(
  targetUrl: string,
  env: Record<string, string | undefined>,
): string | undefined {
  let protocol = "https:";
  try {
    protocol = new URL(targetUrl).protocol;
  } catch {
    // default https
  }
  const preferred = protocol === "http:" ? ["http_proxy", "all_proxy"] : ["https_proxy", "all_proxy"];
  return getFirstEnvValueCaseInsensitive(env, preferred);
}

export function hasInheritedSeatBridgeEnv(
  baseEnv: Record<string, string | undefined>,
  opts?: { knownBridgeProxyUrls?: string[] },
): boolean {
  if (isSeatActiveEnv(baseEnv)) return true;
  const loopbackProxies = collectEnvValuesCaseInsensitive(baseEnv, [
    "https_proxy",
    "http_proxy",
    "all_proxy",
  ]).filter((v) => isLoopbackProxyUrl(v));
  if (loopbackProxies.length === 0) return false;
  const known = opts?.knownBridgeProxyUrls ?? readKnownSharedBridgeProxyUrls(baseEnv);
  if (known.length === 0) return false;
  const knownOrigins = new Set(known.map((item) => normalizeProxyOrigin(item)).filter(Boolean));
  return loopbackProxies.some((val) => {
    const norm = normalizeProxyOrigin(val);
    return Boolean(norm && knownOrigins.has(norm));
  });
}

export function buildSeatDaemonSpawnEnv(
  baseEnv: Record<string, string | undefined>,
  gatewayUrl: string,
  opts?: { knownBridgeProxyUrls?: string[] },
): Record<string, string | undefined> {
  const nextEnv: Record<string, string | undefined> = { ...baseEnv };
  const inheritedBridge = hasInheritedSeatBridgeEnv(baseEnv, opts);
  if (inheritedBridge) {
    deleteEnvKeysCaseInsensitive(
      nextEnv,
      new Set<string>([...PROXY_ENV_NAMES_LOWER, ...SEAT_ACTIVE_ENV_NAMES_LOWER]),
    );
  }
  const hasExternalProxy =
    !inheritedBridge &&
    collectEnvValuesCaseInsensitive(baseEnv, ["https_proxy", "http_proxy", "all_proxy"]).length > 0;
  if (!hasExternalProxy) {
    const noProxy = buildSeatNoProxyValue(nextEnv, gatewayUrl);
    deleteEnvKeysCaseInsensitive(nextEnv, NO_PROXY_ENV_NAMES_LOWER);
    nextEnv.NO_PROXY = noProxy;
    nextEnv.no_proxy = noProxy;
  }
  return nextEnv;
}
