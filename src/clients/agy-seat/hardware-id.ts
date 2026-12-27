import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname, release } from "node:os";

export interface HardwareDeviceIdentity {
  device_hardware_id: string;
  device_name: string;
  device_os_version: string;
}

export function buildDeviceFingerprint(homeDir: string): string {
  const raw = `${hostname()}|${process.platform}|${process.arch}|${homeDir}`;
  return `tako-cli-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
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
  const rawOs = platform.trim().toLowerCase();
  const normOs = rawOs === "win32" ? "windows" : rawOs;
  const rawHw = rawHardwareUuid.trim().toLowerCase();
  const input = rawHw
    ? `tako-hw-v1|${normOs}|${rawHw}`
    : `tako-hw-v1|${normOs}|fallback|${normalizeHardwareHost(host)}|${normalizeHardwareArch(arch)}`;
  return `hw-${createHash("sha256").update(input).digest("hex").slice(0, 32)}`;
}

function readOsHardwareUuid(): string {
  try {
    if (process.platform === "darwin") {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      return m?.[1]?.trim() ?? "";
    }
    if (process.platform === "linux") {
      for (const p of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        if (existsSync(p)) {
          const v = readFileSync(p, "utf8").trim();
          if (v) return v;
        }
      }
      return "";
    }
    if (process.platform === "win32") {
      const out = execFileSync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] },
      );
      const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
      return m?.[1]?.trim() ?? "";
    }
  } catch {
    // Fallback to normalized host+platform+arch
  }
  return "";
}

function detectOsVersionLabel(): string {
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  if (process.platform === "darwin") {
    try {
      const ver = execFileSync("sw_vers", ["-productVersion"], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (ver) return `macOS ${ver} (${arch})`;
    } catch {
      // ignore
    }
    return `macOS (${arch})`;
  }
  if (process.platform === "win32") return `Windows ${release()} (${arch})`;
  if (process.platform === "linux") return `Linux (${arch})`;
  return `${process.platform} (${arch})`;
}

let cachedHardwareIdentity: HardwareDeviceIdentity | null = null;

export function resolveHardwareDeviceIdentity(): HardwareDeviceIdentity {
  if (cachedHardwareIdentity) return cachedHardwareIdentity;
  const host = hostname().trim().replace(/\.local$/i, "").slice(0, 64);
  const rawUuid = readOsHardwareUuid();
  cachedHardwareIdentity = {
    device_hardware_id: formatCanonicalHardwareId(process.platform, rawUuid, host, process.arch),
    device_name: host || `${process.platform}-device`,
    device_os_version: detectOsVersionLabel(),
  };
  return cachedHardwareIdentity;
}

function normalizeHardwareHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.local$/, "");
}

function normalizeHardwareArch(arch: string): string {
  switch (arch.trim().toLowerCase()) {
    case "x64":
    case "x86_64":
    case "amd64":
      return "amd64";
    case "aarch64":
    case "arm64":
      return "arm64";
    default:
      return arch.trim().toLowerCase();
  }
}
