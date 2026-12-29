import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SeatBridgeEngine, type EngineLeaseSnapshot } from "./bridge-engine";
import { gatewayClientKind, normalizeClientKind, type ParsedFlags } from "./cli-args";
import {
  BRIDGE_MANAGED_BY,
  DEFAULT_PLACEHOLDER_EMAIL,
  PLACEHOLDER_ACCESS_PREFIX,
} from "./constants";
import { atomicWriteFile, canonicalizeSeatPath, readTrimmedFile, safeUnlink } from "./fs-util";
import {
  buildDeviceFingerprint,
  SeatGatewayError,
  type ResolvedSeatCredentials,
} from "./gateway-client";
import { PlaceholderManager } from "./placeholder-manager";
import { normalizeClientOs } from "./platform";
import { sanitizeDaemonStderr } from "./redact";
import { releaseBestEffort } from "./shared-bridge-lease";
import { installDaemonPipeErrorGuards } from "./shared-bridge-spawn";
import { currentBridgeCliVersion } from "./shared-bridge-state";
import {
  RESIDENT_HEARTBEAT_MS,
  RESIDENT_REACQUIRE_COOLDOWN_MS,
  RESIDENT_RELEASE_TIMEOUT_MS,
  RESIDENT_RENEW_INTERVAL_MS,
  RESIDENT_RETRY_INTERVAL_MS,
} from "./timeouts";

export interface PersistedDaemonLease {
  lease_token: string;
  lease_id: number;
  account_code: string;
  account_tier?: string;
  account_email?: string;
  remaining_quota_pct?: number;
  expires_at: string;
  updated_at: string;
}

export interface ResidentSeatStatusSnapshot {
  ok: boolean;
  ready: boolean;
  pid: number;
  cli_version: string;
  managed_by: "tako-cli";
  profile: string;
  proxy_url: string;
  ca_cert: string;
  ca_bundle: string;
  account_code: string;
  account_tier: string;
  remaining_quota_pct: number | null;
  expires_at: string;
  switches_observed: number;
  open_sockets: number;
  last_error: string;
  uptime_sec: number;
  updated_at: string;
}

export interface ResidentSeatDaemonOptions {
  deviceFingerprint?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  onExit?: (code: number) => void;
  registerSignals?: boolean;
  releaseTimeoutMs?: number;
  reacquireCooldownMs?: number;
  log?: (msg: string) => void;
}

export interface ResidentSeatDaemonHandle {
  readonly proxyUrl: string;
  readonly port: number;
  readonly stateDir: string;
  readonly statusFile: string;
  readonly leaseFile: string;
  readonly caCertPath: string;
  readonly caBundlePath: string;
  readonly deviceFingerprint: string;
  getStatusSnapshot(): ResidentSeatStatusSnapshot;
  ensureLease(opts?: { force?: boolean; invalidateCurrent?: boolean }): Promise<boolean>;
  ensurePlaceholders(): void;
  shutdown(reason?: string): Promise<void>;
  readonly exited: Promise<number>;
}

/** Builds the device fingerprint scoped by profile when provided (preserves legacy `tako-cli-<16hex>` and 32hex profile formats). */
export function buildResidentDeviceFingerprint(profile: string | undefined, homeDir: string): string {
  return buildDeviceFingerprint(homeDir, { profile });
}

function formatSafeError(err: unknown, secrets: string[]): string {
  if (err instanceof SeatGatewayError) {
    const code = sanitizeDaemonStderr(err.code, { secrets });
    const msg = sanitizeDaemonStderr(err.message, { secrets });
    return msg && msg !== code ? `${code}: ${msg}` : code;
  }
  return sanitizeDaemonStderr(err instanceof Error ? err.message : String(err), { secrets });
}

function readPersistedLease(leaseFile: string): PersistedDaemonLease | null {
  try {
    if (!existsSync(leaseFile)) return null;
    const p = JSON.parse(readFileSync(leaseFile, "utf8")) as Partial<PersistedDaemonLease>;
    if (
      p &&
      typeof p.lease_token === "string" &&
      p.lease_token.startsWith(PLACEHOLDER_ACCESS_PREFIX) &&
      typeof p.lease_id === "number" &&
      p.lease_id > 0 &&
      typeof p.account_code === "string" &&
      typeof p.expires_at === "string"
    ) {
      return {
        lease_token: p.lease_token,
        lease_id: p.lease_id,
        account_code: p.account_code,
        account_tier: typeof p.account_tier === "string" ? p.account_tier : undefined,
        account_email: typeof p.account_email === "string" ? p.account_email : undefined,
        remaining_quota_pct: typeof p.remaining_quota_pct === "number" ? p.remaining_quota_pct : undefined,
        expires_at: p.expires_at,
        updated_at: typeof p.updated_at === "string" ? p.updated_at : new Date().toISOString(),
      };
    }
  } catch {
    // ignore corrupt lease file
  }
  return null;
}

function writePersistedLease(leaseFile: string, state: EngineLeaseSnapshot): void {
  const payload: Record<string, unknown> = {
    lease_token: state.leaseToken,
    lease_id: state.leaseId,
    account_code: state.accountCode,
    expires_at: state.expiresAt,
    updated_at: new Date().toISOString(),
  };
  if (state.accountTier !== undefined) payload.account_tier = state.accountTier;
  if (state.accountEmail) payload.account_email = state.accountEmail;
  if (state.remainingQuotaPct !== undefined) payload.remaining_quota_pct = state.remainingQuotaPct;
  atomicWriteFile(leaseFile, JSON.stringify(payload, null, 2) + "\n", 0o600);
}

function firstAllowedEmail(env: Record<string, string | undefined>): string {
  const raw = env.HQ_AGY_ALLOWED_EMAILS?.trim() ?? "";
  return raw ? (raw.split(/[,;\s]+/).map((s) => s.trim()).find(Boolean) ?? "") : "";
}

export async function startResidentSeatDaemon(
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
  opts: ResidentSeatDaemonOptions = {},
): Promise<ResidentSeatDaemonHandle> {
  installDaemonPipeErrorGuards();
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const log = opts.log ?? ((msg: string) => { process.stderr?.write?.(`[tako-seat-daemon] ${msg}\n`); });
  const startedAtMs = Date.now();

  const stateDir = canonicalizeSeatPath(flags.stateDir?.trim() || creds.stateDir, creds.homeDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const statusFile = canonicalizeSeatPath(flags.statusFile?.trim() || join(stateDir, "status.json"), stateDir);
  const leaseFile = join(stateDir, "lease.json");
  const placeholderHome = canonicalizeSeatPath(flags.placeholderHome?.trim() || creds.homeDir, creds.homeDir);
  const profile = flags.profile?.trim() || "";
  const deviceFingerprint =
    opts.deviceFingerprint?.trim() || buildResidentDeviceFingerprint(profile || undefined, creds.homeDir);
  const renewIntervalMs = flags.renewIntervalMs ?? RESIDENT_RENEW_INTERVAL_MS;
  const retryIntervalMs = flags.retryIntervalMs ?? RESIDENT_RETRY_INTERVAL_MS;
  const heartbeatMs = flags.heartbeatMs ?? RESIDENT_HEARTBEAT_MS;
  const releaseTimeoutMs = opts.releaseTimeoutMs ?? RESIDENT_RELEASE_TIMEOUT_MS;
  const cliVersion = currentBridgeCliVersion() ?? "";

  const persisted = readPersistedLease(leaseFile);
  const placeholderManager = new PlaceholderManager({
    homeDir: placeholderHome,
    stateDir,
    desktopHook: null,
  });

  let lastError = "";
  const warnedProtectedPaths = new Set<string>();
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((res) => { resolveExited = res; });

  const readToken = () =>
    flags.tokenFile?.trim() ? readTrimmedFile(flags.tokenFile) : (flags.token?.trim() || creds.token || "").trim();
  const readInvite = () =>
    flags.inviteFile?.trim() ? readTrimmedFile(flags.inviteFile) : (flags.invite?.trim() || "").trim();
  const currentSecrets = () => [readToken(), readInvite(), engine.currentLease?.leaseToken ?? ""].filter(Boolean);
  const resolvePlaceholderEmail = () =>
    flags.placeholderEmail?.trim() ||
    firstAllowedEmail(env) ||
    engine.currentLease?.accountEmail?.trim() ||
    DEFAULT_PLACEHOLDER_EMAIL;

  const ensurePlaceholders = (): void => {
    if (flags.noPlaceholders || engine.isShuttingDown) return;
    try {
      placeholderManager.ensureHeadlessPlaceholders({
        leaseToken: engine.currentLease?.leaseToken,
        email: resolvePlaceholderEmail(),
        onProtected: (filePath) => {
          if (!warnedProtectedPaths.has(filePath)) {
            warnedProtectedPaths.add(filePath);
            log(`protected personal oauth token skipped: ${filePath}`);
          }
        },
      });
    } catch (err) {
      lastError = `PLACEHOLDER_ERROR: ${formatSafeError(err, currentSecrets())}`;
      log(lastError);
    }
  };

  const getStatusSnapshot = (): ResidentSeatStatusSnapshot => {
    const cur = engine.currentLease;
    return {
      ok: !engine.isClosed,
      ready: engine.isLeaseReady(),
      pid: process.pid,
      cli_version: cliVersion,
      managed_by: BRIDGE_MANAGED_BY,
      profile,
      proxy_url: engine.proxyUrl,
      ca_cert: engine.ca.certPath,
      ca_bundle: engine.ca.bundlePath,
      account_code: cur?.accountCode ?? "",
      account_tier: cur?.accountTier ?? "",
      remaining_quota_pct: typeof cur?.remainingQuotaPct === "number" ? cur.remainingQuotaPct : null,
      expires_at: cur?.expiresAt ?? "",
      switches_observed: engine.observedSwitches,
      open_sockets: engine.getOpenSocketsCount(),
      last_error: lastError,
      uptime_sec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      updated_at: new Date().toISOString(),
    };
  };

  const writeStatus = (): void => {
    try {
      atomicWriteFile(statusFile, JSON.stringify(getStatusSnapshot(), null, 2) + "\n", 0o600);
    } catch (err) {
      log(`status write failed: ${formatSafeError(err, currentSecrets())}`);
    }
  };

  const engine = new SeatBridgeEngine({
    homeDir: creds.homeDir,
    stateDir,
    gatewayUrl: creds.gatewayUrl,
    clientKind: gatewayClientKind(normalizeClientKind(flags.client)),
    clientOs: normalizeClientOs(),
    deviceFingerprint,
    accountCode: flags.account,
    autoSwitch: !flags.noAutoSwitch,
    clientAutoSwitch: false,
    bindHost: flags.host,
    bindPort: flags.port ?? 0,
    fetchFn,
    readToken,
    readInvite,
    reacquireMode: "cooldown",
    reacquireCooldownMs: opts.reacquireCooldownMs ?? RESIDENT_REACQUIRE_COOLDOWN_MS,
    releaseTimeoutMs,
    initialLease: persisted
      ? {
          leaseId: persisted.lease_id,
          leaseToken: persisted.lease_token,
          accountCode: persisted.account_code,
          accountEmail: persisted.account_email ?? "",
          accountTier: persisted.account_tier,
          remainingQuotaPct: persisted.remaining_quota_pct,
          expiresAt: persisted.expires_at,
        }
      : null,
    getHealthSnapshot: () => getStatusSnapshot() as unknown as Record<string, unknown>,
    onLeaseApplied: (_resp, state) => {
      lastError = "";
      writePersistedLease(leaseFile, state);
      ensurePlaceholders();
      writeStatus();
    },
    onLeaseCleared: () => {
      try { safeUnlink(leaseFile); } catch { /* ignore */ }
    },
    onAcquireError: (err) => {
      lastError = err instanceof Error && err.message === "MISSING_TAKO_TOKEN"
        ? "MISSING_TAKO_TOKEN"
        : formatSafeError(err, currentSecrets());
      if (lastError !== "MISSING_TAKO_TOKEN") log(`lease acquire failed: ${lastError}`);
      writeStatus();
    },
    onAccountChanged: () => {
      if (engine.currentLease) writePersistedLease(leaseFile, engine.currentLease);
      writeStatus();
    },
  });

  const ensureLease = (leaseOpts: { force?: boolean; invalidateCurrent?: boolean } = {}): Promise<boolean> =>
    engine.ensureLease({
      force: leaseOpts.force,
      invalidateCurrent: leaseOpts.invalidateCurrent,
      fallbackStaleToken: readPersistedLease(leaseFile)?.lease_token,
      retryOn409: true,
    });

  await engine.startBridge();
  ensurePlaceholders();
  writeStatus();
  await ensureLease({ force: true, invalidateCurrent: false });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (reason = "SIGTERM"): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = engine.shutdown(async () => {
      log(`shutting down (${reason})`);
      writeStatus();
      const leaseToRelease = engine.currentLease?.leaseToken || readPersistedLease(leaseFile)?.lease_token;
      if (leaseToRelease) {
        await releaseBestEffort({
          gatewayUrl: creds.gatewayUrl,
          takoToken: readToken(),
          leaseToken: leaseToRelease,
          fetchFn,
          timeoutMs: releaseTimeoutMs,
        });
        engine.clearLease();
      }
    }).then(() => {
      writeStatus();
      resolveExited(0);
      opts.onExit?.(0);
    });
    return shutdownPromise;
  };

  if (opts.registerSignals !== false) {
    engine.attachSignals((sig) => { void shutdown(sig); });
  }
  engine.registerInterval(() => { void ensureLease({ force: true }); }, renewIntervalMs);
  engine.registerInterval(() => { if (!engine.isLeaseReady()) void ensureLease({ force: true }); }, retryIntervalMs);
  engine.registerInterval(() => { ensurePlaceholders(); writeStatus(); }, heartbeatMs);

  return {
    proxyUrl: engine.proxyUrl,
    port: engine.port,
    stateDir,
    statusFile,
    leaseFile,
    caCertPath: engine.ca.certPath,
    caBundlePath: engine.ca.bundlePath,
    deviceFingerprint,
    getStatusSnapshot,
    ensureLease,
    ensurePlaceholders,
    shutdown,
    exited,
  };
}

export async function runResidentSeatDaemon(
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
  opts?: ResidentSeatDaemonOptions,
): Promise<number> {
  try {
    const handle = await startResidentSeatDaemon(flags, creds, opts);
    return await handle.exited;
  } catch (err) {
    const secrets = [
      readTrimmedFile(flags.tokenFile),
      readTrimmedFile(flags.inviteFile),
      flags.token ?? "",
      flags.invite ?? "",
      creds.token ?? "",
    ].filter(Boolean);
    const msg = sanitizeDaemonStderr(err instanceof Error ? err.message : String(err), { secrets });
    process.stderr?.write?.(`[tako-seat-daemon] fatal: ${msg}\n`);
    return 1;
  }
}
