import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, safeUnlink, sha256Hex } from "./fs-util";
import type { ResolvedSeatCredentials } from "./gateway-client";
import { inspectLocalSeatHealth, type LocalSeatHealth, type LocalSeatHealthStatus } from "./local-health";
import { isPidAlive } from "./session";
import {
  requestSharedBridgeControl,
  seatCoordLockPath,
  withSeatCoordLock,
} from "./shared-bridge-protocol";
import {
  homeSeatStateDir,
  homeSharedBridgeRecordPath,
  isValidSharedBridgeRecord,
  legacyGeminiBridgePath,
  legacyLocalBridgePath,
  migrateLegacySeatState,
  mutateSeatStateFile,
  readSeatStateFile,
} from "./state-store";
import { readLivePlaceholderTokens } from "./storage";
import { BRIDGE_HEALTH_PROBE_TIMEOUT_MS } from "./timeouts";

export {
  homeSharedBridgeRecordPath,
  inspectLocalSeatHealth,
  requestSharedBridgeControl,
  seatCoordLockPath,
  withSeatCoordLock,
  type LocalSeatHealth,
  type LocalSeatHealthStatus,
};

export interface SharedBridgeRecord {
  version: 1;
  cli_version?: string;
  instance_id: string;
  pid: number;
  owner: string;
  state_dir?: string;
  backup_state_dir?: string;
  gateway: string;
  identity: string;
  device_fingerprint: string;
  proxy_url: string;
  control_port: number;
  bridge_secret: string;
  ca_cert_path: string;
  ca_bundle_path: string;
  lease_id: number;
  lease_token_hash: string;
  account_code: string;
  account_email: string;
  slot_no: number;
  max_seats?: number;
  auto_switch: boolean;
  remain_cny: number;
  personal_backed_up: boolean;
  desktop_prepared?: boolean;
  started_at: string;
}

export interface SharedBridgeHealth {
  ok: boolean;
  ready: boolean;
  cli_version?: string;
  shutting_down?: boolean;
  lease_valid?: boolean;
  lease_refreshing?: boolean;
  lease_refresh_started_at?: string;
  reauth_required?: boolean;
  reauth_reason?: string;
  reauth_at?: string;
  instance_id: string;
  pid: number;
  owner: string;
  state_dir?: string;
  backup_state_dir?: string;
  gateway: string;
  identity: string;
  proxy_url: string;
  control_port: number;
  ca_cert_path: string;
  ca_bundle_path: string;
  lease_id: number;
  lease_token_hash: string;
  account_code: string;
  account_email: string;
  slot_no: number;
  max_seats?: number;
  auto_switch: boolean;
  remain_cny: number;
  personal_backed_up: boolean;
  desktop_prepared?: boolean;
  active_sessions: number;
  managed_child_pids?: number[];
}

export interface SharedBridgeAttachResponse {
  ok: boolean;
  session_id: string;
  active_window_count: number;
  bridge: SharedBridgeRecord;
}

export interface SharedBridgeDetachResponse {
  ok: boolean;
  remaining_sessions: number;
  shutting_down: boolean;
}

export interface SharedBridgeCandidate {
  record: SharedBridgeRecord;
  source: "home" | "local";
}

export type SharedBridgeInvalidationReason = "reauth_required" | "lease_invalid" | "shutting_down";

export interface SharedBridgeInspection {
  status: "none" | "stale" | "mismatch" | "invalidated" | "healthy";
  record?: SharedBridgeRecord;
  staleRecords?: SharedBridgeRecord[];
  health?: SharedBridgeHealth;
  mismatchReason?: "owner" | "gateway" | "identity" | "placeholder_mismatch";
  invalidationReason?: SharedBridgeInvalidationReason;
}

export function sharedBridgeRecordPath(stateDir: string): string {
  return join(stateDir, "state.json");
}

function readBridgeRecordFromFile(path: string): SharedBridgeRecord | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      if (parsed.version === 2 && isValidSharedBridgeRecord(parsed.shared_bridge)) {
        return parsed.shared_bridge;
      }
      if (isValidSharedBridgeRecord(parsed)) return parsed;
    }
  } catch {
    // ignore corrupt record
  }
  return null;
}

export function readSharedBridgeRecord(stateDir: string): SharedBridgeRecord | null {
  return (
    readBridgeRecordFromFile(sharedBridgeRecordPath(stateDir)) ??
    readBridgeRecordFromFile(legacyLocalBridgePath(stateDir))
  );
}

export function readHomeSharedBridgeRecord(homeDir: string): SharedBridgeRecord | null {
  const st = readSeatStateFile(homeDir);
  return st.status === "valid" ? (st.doc?.shared_bridge ?? null) : null;
}

export function collectSharedBridgeCandidates(
  homeDir: string | undefined,
  stateDir: string,
): SharedBridgeCandidate[] {
  if (homeDir) migrateLegacySeatState(homeDir, stateDir);
  const out: SharedBridgeCandidate[] = [];
  const pushUnique = (record: SharedBridgeRecord | null, source: "home" | "local") => {
    if (!record) return;
    if (out.some((c) => c.record.instance_id === record.instance_id)) return;
    out.push({ record, source });
  };
  if (homeDir) pushUnique(readHomeSharedBridgeRecord(homeDir), "home");
  pushUnique(readSharedBridgeRecord(stateDir), "local");
  return out;
}

export function findLiveSharedBridgeRecord(homeDir: string, stateDir: string): SharedBridgeRecord | null {
  const candidates = collectSharedBridgeCandidates(homeDir, stateDir);
  return candidates.find((c) => isPidAlive(c.record.pid))?.record ?? candidates[0]?.record ?? null;
}

export function cleanupSharedBridgeCandidate(
  homeDir: string | undefined,
  stateDir: string,
  rec: SharedBridgeRecord,
): void {
  if (homeDir) {
    removeSharedBridgeRecord(homeDir, stateDir, rec.instance_id);
  } else {
    clearSharedBridgeRecord(stateDir, rec.instance_id);
  }
  if (rec.state_dir && rec.state_dir !== stateDir) {
    clearSharedBridgeRecord(rec.state_dir, rec.instance_id);
  }
}

export function writeSharedBridgeRecord(stateDir: string, rec: SharedBridgeRecord): void {
  const stateFile = sharedBridgeRecordPath(stateDir);
  let base: Record<string, unknown> = { version: 2 };
  if (existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.version === 2) {
        base = { ...parsed };
      }
    } catch {
      // overwrite corrupt local state
    }
  }
  base.version = 2;
  base.shared_bridge = rec;
  base.updated_at = new Date().toISOString();
  atomicWriteFile(stateFile, JSON.stringify(base, null, 2) + "\n", 0o600);
  try { safeUnlink(legacyLocalBridgePath(stateDir)); } catch { /* ignore */ }
}

export function stickyBridgePortPath(homeDir: string): string {
  return join(homeSeatStateDir(homeDir), "bridge-port.json");
}

export function readStickySharedBridgePort(homeDir: string): number | undefined {
  const p = stickyBridgePortPath(homeDir);
  if (!existsSync(p)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8")) as { port?: unknown };
    const port = Number(parsed?.port);
    if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
  } catch {
    // ignore corrupt hint
  }
  return undefined;
}

function writeStickySharedBridgePort(homeDir: string, proxyUrl: string): void {
  try {
    const port = Number(new URL(proxyUrl).port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return;
    atomicWriteFile(
      stickyBridgePortPath(homeDir),
      JSON.stringify({ port, updated_at: new Date().toISOString() }) + "\n",
      0o600,
    );
  } catch {
    // best-effort sticky port hint
  }
}

/**
 * Single atomic write into `~/.tako/agy-seat/state.json` — eliminates the legacy
 * non-atomic dual-write split-brain between `<stateDir>/shared-bridge.json` and
 * `~/.gemini/.tako-seat-gemini-bridge.json`.
 */
export function persistSharedBridgeRecord(homeDir: string, stateDir: string, rec: SharedBridgeRecord): void {
  mutateSeatStateFile(homeDir, (doc) => ({ ...doc, shared_bridge: rec }));
  writeStickySharedBridgePort(homeDir, rec.proxy_url);
  // Remove any stale legacy duplicate files once committed to the single authoritative state.json.
  try { safeUnlink(legacyGeminiBridgePath(homeDir)); } catch { /* ignore */ }
  try { safeUnlink(legacyLocalBridgePath(stateDir)); } catch { /* ignore */ }
}

function clearBridgeInStateFile(path: string, expectedInstanceId?: string): void {
  if (!existsSync(path)) return;
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && parsed.version === 2) {
      const cur = isValidSharedBridgeRecord(parsed.shared_bridge) ? parsed.shared_bridge : null;
      if (expectedInstanceId && cur && cur.instance_id !== expectedInstanceId) return;
      if (!parsed.receipt) {
        safeUnlink(path);
      } else {
        const next = { ...parsed };
        delete next.shared_bridge;
        next.updated_at = new Date().toISOString();
        atomicWriteFile(path, JSON.stringify(next, null, 2) + "\n", 0o600);
      }
      return;
    }
    if (expectedInstanceId && isValidSharedBridgeRecord(parsed) && parsed.instance_id !== expectedInstanceId) {
      return;
    }
    safeUnlink(path);
  } catch {
    try { safeUnlink(path); } catch { /* ignore */ }
  }
}

export function clearSharedBridgeRecord(stateDir: string, expectedInstanceId?: string): void {
  clearBridgeInStateFile(sharedBridgeRecordPath(stateDir), expectedInstanceId);
  clearBridgeInStateFile(legacyLocalBridgePath(stateDir), expectedInstanceId);
}

export function removeSharedBridgeRecord(homeDir: string, stateDir: string, expectedInstanceId?: string): void {
  mutateSeatStateFile(homeDir, (doc) => {
    if (expectedInstanceId && doc.shared_bridge && doc.shared_bridge.instance_id !== expectedInstanceId) {
      return doc;
    }
    const next = { ...doc };
    delete next.shared_bridge;
    return next;
  });
  clearBridgeInStateFile(legacyGeminiBridgePath(homeDir), expectedInstanceId);
  if (sharedBridgeRecordPath(stateDir) !== homeSharedBridgeRecordPath(homeDir)) {
    clearBridgeInStateFile(sharedBridgeRecordPath(stateDir), expectedInstanceId);
  }
  clearBridgeInStateFile(legacyLocalBridgePath(stateDir), expectedInstanceId);
}

interface SharedBridgeProbeOutcome {
  state: "healthy" | "invalidated" | "unreachable";
  health?: SharedBridgeHealth;
  invalidationReason?: SharedBridgeInvalidationReason;
}

// Keep literal `process.env.VERSION` so Bun.build({ define }) statically inlines the release version in dist/.
const BUILT_CLI_VERSION = process.env.VERSION;

export function currentBridgeCliVersion(
  env?: Record<string, string | undefined>,
): string | undefined {
  const raw = env ? env.VERSION : (BUILT_CLI_VERSION ?? process.env.VERSION);
  const v = raw?.trim();
  if (!v || v === "dev" || !/^\d+\.\d+\.\d+/.test(v)) return undefined;
  return v;
}

function compareSemver(a: string, b: string): number {
  const parse = (v: string) => v.trim().replace(/^v/i, "").split("-")[0]!.split(".").map((p) => Number.parseInt(p, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function isSharedBridgeVersionOutdated(bridgeVersion?: string, currentVersion?: string): boolean {
  const cur = currentVersion?.trim();
  if (!cur || cur === "dev" || !/^\d+\.\d+\.\d+/.test(cur)) return false;
  const old = bridgeVersion?.trim();
  if (!old || old === "dev" || !/^\d+\.\d+\.\d+/.test(old)) return true;
  return compareSemver(old, cur) < 0;
}

export function classifySharedBridgeHealth(
  health: SharedBridgeHealth,
): { healthy: boolean; reason?: SharedBridgeInvalidationReason } {
  if (health.reauth_required === true) return { healthy: false, reason: "reauth_required" };
  if (health.lease_valid === false) return { healthy: false, reason: "lease_invalid" };
  if (health.shutting_down === true || health.ok !== true || health.ready !== true) {
    return { healthy: false, reason: "shutting_down" };
  }
  return { healthy: true };
}

export async function probeSharedBridgeHealthDetailed(
  rec: SharedBridgeRecord,
): Promise<SharedBridgeProbeOutcome> {
  if (!isPidAlive(rec.pid)) return { state: "unreachable" };
  try {
    const resp = await requestSharedBridgeControl<SharedBridgeHealth>({
      port: rec.control_port,
      secret: rec.bridge_secret,
      method: "GET",
      path: "/health",
      timeoutMs: BRIDGE_HEALTH_PROBE_TIMEOUT_MS,
    });
    if (resp.status === 200 && resp.data && resp.data.instance_id === rec.instance_id) {
      const check = classifySharedBridgeHealth(resp.data);
      if (check.healthy) return { state: "healthy", health: resp.data };
      return { state: "invalidated", health: resp.data, invalidationReason: check.reason ?? "shutting_down" };
    }
  } catch {
    // unreachable or unrelated process on reused PID/port
  }
  return { state: "unreachable" };
}

export async function inspectSharedBridge(
  homeDir: string,
  creds: Pick<ResolvedSeatCredentials, "stateDir" | "gatewayUrl" | "token">,
): Promise<SharedBridgeInspection> {
  const candidates = collectSharedBridgeCandidates(homeDir, creds.stateDir);
  if (candidates.length === 0) return { status: "none" };

  let matchedRec: SharedBridgeRecord | null = null;
  let health: SharedBridgeHealth | null = null;
  let invalidatedCand: {
    record: SharedBridgeRecord;
    health: SharedBridgeHealth;
    reason: SharedBridgeInvalidationReason;
  } | null = null;
  const staleRecords: SharedBridgeRecord[] = [];

  for (const cand of candidates) {
    const probe = await probeSharedBridgeHealthDetailed(cand.record);
    if (probe.state === "healthy" && probe.health) {
      matchedRec = cand.record;
      health = probe.health;
      break;
    }
    if (probe.state === "invalidated" && probe.health && probe.invalidationReason) {
      if (!invalidatedCand) {
        invalidatedCand = { record: cand.record, health: probe.health, reason: probe.invalidationReason };
      } else {
        staleRecords.push(cand.record);
      }
      continue;
    }
    staleRecords.push(cand.record);
  }

  const expectedGateway = sha256Hex(creds.gatewayUrl.replace(/\/+$/, ""));
  const expectedIdentity = creds.token ? sha256Hex(creds.token) : "";

  if (!matchedRec || !health) {
    if (invalidatedCand) {
      for (const other of candidates) {
        if (other.record.instance_id !== invalidatedCand.record.instance_id) {
          cleanupSharedBridgeCandidate(homeDir, creds.stateDir, other.record);
        }
      }
      if (invalidatedCand.health.gateway !== expectedGateway) {
        return { status: "mismatch", record: invalidatedCand.record, health: invalidatedCand.health, mismatchReason: "gateway" };
      }
      if (!expectedIdentity || invalidatedCand.health.identity !== expectedIdentity) {
        return { status: "mismatch", record: invalidatedCand.record, health: invalidatedCand.health, mismatchReason: "identity" };
      }
      return {
        status: "invalidated",
        record: invalidatedCand.record,
        health: invalidatedCand.health,
        staleRecords: staleRecords.length > 0 ? staleRecords : undefined,
        invalidationReason: invalidatedCand.reason,
      };
    }
    return { status: "stale", record: staleRecords[0], staleRecords };
  }

  for (const other of candidates) {
    if (other.record.instance_id !== matchedRec.instance_id) {
      cleanupSharedBridgeCandidate(homeDir, creds.stateDir, other.record);
    }
  }

  if (health.gateway !== expectedGateway) {
    return { status: "mismatch", record: matchedRec, health, mismatchReason: "gateway" };
  }
  if (!expectedIdentity || health.identity !== expectedIdentity) {
    return { status: "mismatch", record: matchedRec, health, mismatchReason: "identity" };
  }

  const live = readLivePlaceholderTokens(homeDir);
  if (live.hasMismatch || live.hashes.length === 0 || live.hashes[0] !== health.lease_token_hash) {
    return { status: "mismatch", record: matchedRec, health, mismatchReason: "placeholder_mismatch" };
  }

  return { status: "healthy", record: matchedRec, health };
}

function currentModuleFilePath(): string | undefined {
  try {
    if (typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) return fileURLToPath(import.meta.url);
  } catch { /* ignore non-file URLs */ }
  return undefined;
}

export function isStandaloneSeatRuntimeEntry(entryPath: string): boolean {
  return /(?:^|[/\\])(?:tako-)?(?:agy-seat-runtime|runtime-entry)(?:-[^/\\]+)?\.[cm]?[jt]s$/i.test(entryPath.trim());
}

function buildSeatDaemonArgv(execPath: string, entryPath: string): string[] {
  return isStandaloneSeatRuntimeEntry(entryPath)
    ? [execPath, entryPath, "_bridge-daemon"]
    : [execPath, entryPath, "agy", "seat", "_bridge-daemon"];
}

export function resolveSeatDaemonCommand(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
  execPath: string = process.execPath,
): string[] {
  const explicitEntry = env.TAKO_SEAT_DAEMON_ENTRY?.trim();
  if (explicitEntry) return buildSeatDaemonArgv(execPath, explicitEntry);
  const argv1 = argv[1]?.trim();
  if (argv1 && existsSync(argv1) && !/\.test\.[cm]?[jt]sx?$/i.test(argv1)) return buildSeatDaemonArgv(execPath, argv1);
  const moduleFile = currentModuleFilePath();
  if (moduleFile && isStandaloneSeatRuntimeEntry(moduleFile) && existsSync(moduleFile)) {
    return [execPath, moduleFile, "_bridge-daemon"];
  }
  const metaDir = (import.meta as ImportMeta & { dir?: string }).dir;
  const dir = (typeof metaDir === "string" && metaDir) || (moduleFile ? dirname(moduleFile) : process.cwd());
  for (const cand of [resolve(dir, "../../index.ts"), resolve(dir, "../index.js"), resolve(dir, "index.js")]) {
    if (existsSync(cand)) return [execPath, cand, "agy", "seat", "_bridge-daemon"];
  }
  return [execPath, "agy", "seat", "_bridge-daemon"];
}
