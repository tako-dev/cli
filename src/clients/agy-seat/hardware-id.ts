import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { SEAT_STATE_SUBDIR } from "./constants";
import { atomicWriteFile, canonicalizeSeatPath, sha256Hex } from "./fs-util";
import {
  currentPlatform,
  detectOsVersionLabel,
  normalizeClientOs,
  normalizeHardwareArch,
  readOsHardwareUuid,
} from "./platform";

export interface HardwareDeviceIdentity {
  device_hardware_id: string;
  device_name: string;
  device_os_version: string;
}

interface PersistedHardwareUuidCache {
  version: 1;
  platform: string;
  raw_uuid: string;
  device_hardware_id: string;
  updated_at: string;
}

export function hardwareIdCachePath(homeDir: string): string {
  return join(canonicalizeSeatPath(homeDir), ".tako", SEAT_STATE_SUBDIR, "hardware-id.json");
}

/**
 * Canonical cross-client hardware fingerprint ("hw-<32hex>") matching tako-agy (Go)
 * and tako-switch (Rust) so CLI / Switch / multi-window on the same machine share 1 device slot.
 */
export function formatCanonicalHardwareId(
  platform: string,
  rawHardwareUuid: string,
  host: string,
  arch: string,
): string {
  const normOs = normalizeClientOs(platform.trim().toLowerCase() as NodeJS.Platform);
  const rawHw = rawHardwareUuid.trim().toLowerCase();
  const input = rawHw
    ? `tako-hw-v1|${normOs}|${rawHw}`
    : `tako-hw-v1|${normOs}|fallback|${normalizeHardwareHost(host)}|${normalizeHardwareArch(arch)}`;
  return `hw-${sha256Hex(input).slice(0, 32)}`;
}

let cachedHardwareIdentity: HardwareDeviceIdentity | null = null;

export function resetCachedHardwareIdentityForTests(): void {
  cachedHardwareIdentity = null;
}

function defaultHomeDir(): string {
  return process.env.HOME?.trim() || process.env.USERPROFILE?.trim() || homedir();
}

function readCachedRawUuid(cachePath: string, normOs: string): string {
  if (!existsSync(cachePath)) return "";
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<PersistedHardwareUuidCache>;
    if (
      parsed?.version === 1 &&
      parsed.platform === normOs &&
      typeof parsed.raw_uuid === "string" &&
      parsed.raw_uuid.trim().length > 0
    ) {
      return parsed.raw_uuid.trim();
    }
  } catch {
    // ignore corrupt cache
  }
  return "";
}

function persistRawUuidCache(cachePath: string, normOs: string, rawUuid: string, hwId: string): void {
  try {
    const payload: PersistedHardwareUuidCache = {
      version: 1,
      platform: normOs,
      raw_uuid: rawUuid,
      device_hardware_id: hwId,
      updated_at: new Date().toISOString(),
    };
    atomicWriteFile(cachePath, JSON.stringify(payload, null, 2) + "\n", 0o600);
  } catch {
    // best-effort cache persistence
  }
}

export function resolveHardwareDeviceIdentity(opts?: {
  homeDir?: string;
  platform?: NodeJS.Platform;
  host?: string;
  arch?: string;
  readRawUuid?: (platform: NodeJS.Platform) => string;
}): HardwareDeviceIdentity {
  const isDefaultCall = !opts;
  if (isDefaultCall && cachedHardwareIdentity) return cachedHardwareIdentity;

  const plat = opts?.platform ?? currentPlatform();
  const normOs = normalizeClientOs(plat);
  const arch = opts?.arch ?? process.arch;
  const rawHost = (opts?.host ?? hostname()).trim().replace(/\.local$/i, "").slice(0, 64);
  const reader = opts?.readRawUuid ?? readOsHardwareUuid;
  const effectiveHome = opts?.homeDir?.trim() || defaultHomeDir();
  const cacheFile = effectiveHome ? hardwareIdCachePath(effectiveHome) : "";

  let rawUuid = reader(plat).trim();
  if (!rawUuid) {
    // Retry once before consulting disk cache so transient ioreg/reg timeouts self-heal immediately.
    rawUuid = reader(plat).trim();
  }
  let fromLiveProbe = Boolean(rawUuid);
  if (!rawUuid && cacheFile) {
    rawUuid = readCachedRawUuid(cacheFile, normOs);
  }

  const hwId = formatCanonicalHardwareId(plat, rawUuid, rawHost, arch);
  if (fromLiveProbe && cacheFile) {
    persistRawUuidCache(cacheFile, normOs, rawUuid, hwId);
  }

  const resolved: HardwareDeviceIdentity = {
    device_hardware_id: hwId,
    device_name: rawHost || `${plat}-device`,
    device_os_version: detectOsVersionLabel(plat, arch),
  };
  // Never memoize an unverified empty-UUID fallback in RAM so subsequent calls can recover.
  if (isDefaultCall && rawUuid) {
    cachedHardwareIdentity = resolved;
  }
  return resolved;
}

/**
 * Preserves legacy `device_fingerprint` formulas alongside canonical `device_hardware_id` (`hw-<32hex>`)
 * so gateways can seamlessly migrate existing `<0.3.101` CLI bindings (`tako-cli-<16hex>`) in-place
 * and keep `.26` resident daemons (`--profile`) on zero-drift 32-hex fingerprints.
 */
export function buildDeviceFingerprint(
  homeDir: string,
  opts?: { profile?: string },
): string {
  const profile = opts?.profile?.trim();
  if (profile) {
    return sha256Hex(`tako-seat-daemon:${hostname()}:${profile}`).slice(0, 32);
  }
  const raw = `${hostname()}|${currentPlatform()}|${process.arch}|${homeDir}`;
  return `tako-cli-${sha256Hex(raw).slice(0, 16)}`;
}

export function normalizeHardwareHost(host: string): string {
  // Strip .local and macOS Bonjour collision suffixes (e.g. "MacBook-Pro-2" -> "macbook-pro")
  return host
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/-\d{1,3}$/, "");
}
