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

function normalizeHardwareHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.local$/, "");
}
