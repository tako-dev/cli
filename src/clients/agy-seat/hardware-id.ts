import { hostname } from "node:os";
import { sha256Hex } from "./fs-util";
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

export function resolveHardwareDeviceIdentity(): HardwareDeviceIdentity {
  if (cachedHardwareIdentity) return cachedHardwareIdentity;
  const plat = currentPlatform();
  const host = hostname().trim().replace(/\.local$/i, "").slice(0, 64);
  const rawUuid = readOsHardwareUuid(plat);
  cachedHardwareIdentity = {
    device_hardware_id: formatCanonicalHardwareId(plat, rawUuid, host, process.arch),
    device_name: host || `${plat}-device`,
    device_os_version: detectOsVersionLabel(plat, process.arch),
  };
  return cachedHardwareIdentity;
}

/**
 * Unified canonical device fingerprint (`hw-<32hex>`).
 * - Default CLI/shared-bridge sessions use the machine's canonical `device_hardware_id`.
 * - Resident daemon profiles (`--profile <name>`, e.g. `hq-agy` vs `steward` on `.26`)
 *   derive a deterministic profile-scoped `hw-<32hex>` so multiple daemons on one host
 *   stay isolated while using the single canonical format.
 */
export function buildDeviceFingerprint(
  _homeDir?: string,
  opts?: { profile?: string },
): string {
  const profile = opts?.profile?.trim();
  if (!profile) {
    return resolveHardwareDeviceIdentity().device_hardware_id;
  }
  const host = normalizeHardwareHost(hostname());
  return `hw-${sha256Hex(`tako-hw-v1|profile|${host}|${profile}`).slice(0, 32)}`;
}

function normalizeHardwareHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.local$/, "");
}
