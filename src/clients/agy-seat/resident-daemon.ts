import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { startSeatLocalBridge, type BridgeStatusEvent, type SeatLocalBridge } from "./bridge";
import { SeatLocalCA } from "./ca";
import { gatewayClientKind, normalizeClientKind, normalizeClientOs, type ParsedFlags } from "./cli-args";
import {
  acquireSeat,
  buildDeviceFingerprint,
  releaseSeat,
  SeatGatewayError,
  type AcquireSeatResponse,
  type ResolvedSeatCredentials,
} from "./gateway-client";
import { canonicalizeSeatPath } from "./ownership";
import { currentBridgeCliVersion } from "./shared-bridge-state";
import { installDaemonPipeErrorGuards, sanitizeDaemonStderr } from "./shared-bridge-spawn";
import {
  atomicWriteFile,
  PLACEHOLDER_ACCESS_PREFIX,
  PLACEHOLDER_REFRESH_TOKEN,
  safeUnlink,
  sha256Hex,
  tokenPaths,
} from "./storage";

const DEFAULT_RENEW_INTERVAL_MS = 10 * 60_000;
const DEFAULT_RETRY_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
const DEFAULT_REACQUIRE_COOLDOWN_MS = 5_000;
const RELEASE_HARD_TIMEOUT_MS = 6_000;
const DEFAULT_PLACEHOLDER_EMAIL = "tako-seat@shiroha.tech";
const FALLBACK_PLACEHOLDER_TOKEN = `${PLACEHOLDER_ACCESS_PREFIX}resident-placeholder`;
const PLACEHOLDER_EXPIRY = "2099-01-01T00:00:00Z";
const PLACEHOLDER_EXPIRES_IN = 3599;
const LEASE_INVALID_MARKERS = [
  "TAKO_SEAT_LEASE_EXPIRED_OR_REVOKED",
  "TAKO_ACCOUNT_NOT_ACTIVE_REACQUIRE_SEAT",
  "TAKO_SEAT_EXPIRED",
] as const;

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

function readTrimmedFile(filePath: string | undefined): string {
  if (!filePath?.trim() || !existsSync(filePath)) return "";
  try { return readFileSync(filePath, "utf8").trim(); } catch { return ""; }
}

export function buildResidentDeviceFingerprint(profile: string | undefined, homeDir: string): string {
  const clean = profile?.trim();
  if (!clean) return buildDeviceFingerprint(homeDir);
  return createHash("sha256").update(`tako-seat-daemon:${hostname()}:${clean}`).digest("hex").slice(0, 32);
}

function redactSecretValues(text: string, secrets: string[]): string {
  let out = sanitizeDaemonStderr(text);
  for (const s of secrets) {
    const clean = s.trim();
    if (clean.length >= 4 && out.includes(clean)) out = out.split(clean).join("[REDACTED]");
  }
  return out;
}

function formatSafeError(err: unknown, secrets: string[]): string {
  if (err instanceof SeatGatewayError) {
    const code = redactSecretValues(err.code, secrets);
    const msg = redactSecretValues(err.message, secrets);
    return msg && msg !== code ? `${code}: ${msg}` : code;
  }
  return redactSecretValues(err instanceof Error ? err.message : String(err), secrets);
}

function readPersistedLease(leaseFile: string): PersistedDaemonLease | null {
  try {
    if (!existsSync(leaseFile)) return null;
    const p = JSON.parse(readFileSync(leaseFile, "utf8")) as Partial<PersistedDaemonLease>;
    if (
      p && typeof p.lease_token === "string" && p.lease_token.startsWith(PLACEHOLDER_ACCESS_PREFIX) &&
      typeof p.lease_id === "number" && p.lease_id > 0 &&
      typeof p.account_code === "string" && typeof p.expires_at === "string"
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

function writePersistedLease(leaseFile: string, lease: PersistedDaemonLease): void {
  const payload: Record<string, unknown> = {
    lease_token: lease.lease_token,
    lease_id: lease.lease_id,
    account_code: lease.account_code,
    expires_at: lease.expires_at,
    updated_at: lease.updated_at,
  };
  if (lease.account_tier !== undefined) payload.account_tier = lease.account_tier;
  if (lease.account_email !== undefined) payload.account_email = lease.account_email;
  if (lease.remaining_quota_pct !== undefined) payload.remaining_quota_pct = lease.remaining_quota_pct;
  atomicWriteFile(leaseFile, JSON.stringify(payload, null, 2) + "\n", 0o600);
}

function firstAllowedEmail(env: Record<string, string | undefined>): string {
  const raw = env.HQ_AGY_ALLOWED_EMAILS?.trim() ?? "";
  return raw ? (raw.split(/[,;\s]+/).map((s) => s.trim()).find(Boolean) ?? "") : "";
}

type PlaceholderInspection = "healthy" | "needs_write" | "protected_personal";

function inspectPlaceholderFile(filePath: string, expectUnified: boolean): PlaceholderInspection {
  try {
    if (!existsSync(filePath)) return "needs_write";
    const raw = readFileSync(filePath, "utf8");
    if (!raw.trim()) return "needs_write";
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "needs_write";
    const tok = parsed.token && typeof parsed.token === "object" ? (parsed.token as Record<string, unknown>) : null;
    const access = (
      typeof tok?.access_token === "string" ? tok.access_token
        : typeof parsed.access_token === "string" ? parsed.access_token : ""
    ).trim();
    const refresh = typeof tok?.refresh_token === "string" ? tok.refresh_token.trim() : "";

    // Protect any real personal Google OAuth token (even if id_token_email is missing).
    if (access && !access.startsWith(PLACEHOLDER_ACCESS_PREFIX)) return "protected_personal";
    if (!tok || (!access.startsWith(PLACEHOLDER_ACCESS_PREFIX) && refresh !== PLACEHOLDER_REFRESH_TOKEN)) {
      return "needs_write";
    }
    const emailOk = typeof parsed.id_token_email === "string" && parsed.id_token_email.trim().length > 0;
    const expiryOk = typeof tok.expiry === "string" && tok.expiry.trim().length > 0;
    const expiresInOk = tok.expires_in === PLACEHOLDER_EXPIRES_IN;
    const authMethodOk = parsed.auth_method === "consumer";
    const unifiedOk = expectUnified ? parsed.unified === true : !("unified" in parsed);
    return emailOk && expiryOk && expiresInOk && authMethodOk && unifiedOk ? "healthy" : "needs_write";
  } catch {
    return "needs_write";
  }
}

function ensurePlaceholderFiles(
  placeholderHome: string,
  leaseToken: string | undefined,
  email: string,
  onProtected?: (filePath: string) => void,
): void {
  const p = tokenPaths(placeholderHome, "");
  const effectiveToken = leaseToken?.startsWith(PLACEHOLDER_ACCESS_PREFIX) ? leaseToken : FALLBACK_PLACEHOLDER_TOKEN;
  const baseObj = {
    token: {
      access_token: effectiveToken,
      token_type: "Bearer",
      refresh_token: PLACEHOLDER_REFRESH_TOKEN,
      expiry: PLACEHOLDER_EXPIRY,
      expires_in: PLACEHOLDER_EXPIRES_IN,
    },
    auth_method: "consumer",
    id_token_email: email || DEFAULT_PLACEHOLDER_EMAIL,
  };
  const targets = [
    { path: p.cliTokenPath, unified: false },
    { path: p.cliUnifiedTokenPath, unified: true },
    { path: p.hubTokenPath, unified: false },
  ];
  for (const t of targets) {
    const state = inspectPlaceholderFile(t.path, t.unified);
    if (state === "healthy") continue;
    if (state === "protected_personal") {
      onProtected?.(t.path);
      continue;
    }
    atomicWriteFile(t.path, JSON.stringify(t.unified ? { ...baseObj, unified: true } : baseObj, null, 2) + "\n", 0o600);
  }
}

function hasLeaseInvalidMarker(ev: BridgeStatusEvent): boolean {
  if (ev.statusCode !== 401 && ev.statusCode !== 503) return false;
  const errCode = (ev.headers?.["x-tako-seat-error-code"] ?? "").toUpperCase();
  const bodyUpper = (ev.body ?? "").toUpperCase();
  return LEASE_INVALID_MARKERS.some((m) => errCode.includes(m) || bodyUpper.includes(m));
}

function isLeaseNotExpired(lease: PersistedDaemonLease | null): boolean {
  if (!lease?.lease_token) return false;
  const expMs = Date.parse(lease.expires_at);
  return !Number.isFinite(expMs) || expMs > Date.now() + 30_000;
}

async function releaseBestEffort(
  gatewayUrl: string,
  takoToken: string,
  leaseToken: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    await Promise.race([
      releaseSeat(gatewayUrl, takoToken, { leaseToken, provider: "gemini" }, fetchFn, {
        timeoutMs,
        signal: controller.signal,
      }),
      new Promise<void>((res) => { const t = setTimeout(res, timeoutMs); t.unref?.(); }),
    ]);
  } catch {
    // best-effort release
  } finally {
    clearTimeout(timer);
  }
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
  const clientKind = gatewayClientKind(normalizeClientKind(flags.client));
  const clientOs = normalizeClientOs();
  const deviceFingerprint = opts.deviceFingerprint?.trim() || buildResidentDeviceFingerprint(profile || undefined, creds.homeDir);
  const renewIntervalMs = flags.renewIntervalMs ?? DEFAULT_RENEW_INTERVAL_MS;
  const retryIntervalMs = flags.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const heartbeatMs = flags.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const reacquireCooldownMs = opts.reacquireCooldownMs ?? DEFAULT_REACQUIRE_COOLDOWN_MS;
  const releaseTimeoutMs = opts.releaseTimeoutMs ?? RELEASE_HARD_TIMEOUT_MS;
  const cliVersion = currentBridgeCliVersion() ?? "";
  const ca = SeatLocalCA.loadOrCreate(join(stateDir, "ca"));

  let activeLease: PersistedDaemonLease | null = readPersistedLease(leaseFile);
  let activeLeaseTokenHash = activeLease ? sha256Hex(activeLease.lease_token) : "";
  let switchesObserved = 0;
  let lastError = "";
  let lastInvalidReacquireAtMs = 0;
  let shuttingDown = false;
  let closed = false;
  let inFlightLease: Promise<boolean> | null = null;
  let shutdownPromise: Promise<void> | null = null;
  let bridge: SeatLocalBridge | null = null;
  let renewTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const warnedProtectedPaths = new Set<string>();
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((res) => { resolveExited = res; });

  const readToken = () => flags.tokenFile?.trim() ? readTrimmedFile(flags.tokenFile) : (flags.token?.trim() || creds.token || "").trim();
  const readInvite = () => flags.inviteFile?.trim() ? readTrimmedFile(flags.inviteFile) : (flags.invite?.trim() || "").trim();
  const currentSecrets = () => [readToken(), readInvite(), activeLease?.lease_token ?? ""].filter(Boolean);
  const resolvePlaceholderEmail = () =>
    flags.placeholderEmail?.trim() || firstAllowedEmail(env) || activeLease?.account_email?.trim() || DEFAULT_PLACEHOLDER_EMAIL;

  const ensurePlaceholders = (): void => {
    if (flags.noPlaceholders || shuttingDown) return;
    try {
      ensurePlaceholderFiles(placeholderHome, activeLease?.lease_token, resolvePlaceholderEmail(), (filePath) => {
        if (!warnedProtectedPaths.has(filePath)) {
          warnedProtectedPaths.add(filePath);
          log(`protected personal oauth token skipped: ${filePath}`);
        }
      });
    } catch (err) {
      lastError = `PLACEHOLDER_ERROR: ${formatSafeError(err, currentSecrets())}`;
      log(lastError);
    }
  };

  const getStatusSnapshot = (): ResidentSeatStatusSnapshot => ({
    ok: !closed,
    ready: Boolean(!shuttingDown && activeLease?.lease_token && isLeaseNotExpired(activeLease)),
    pid: process.pid,
    cli_version: cliVersion,
    managed_by: "tako-cli",
    profile,
    proxy_url: bridge?.proxyUrl ?? "",
    ca_cert: ca.certPath,
    ca_bundle: ca.bundlePath,
    account_code: activeLease?.account_code ?? "",
    account_tier: activeLease?.account_tier ?? "",
    remaining_quota_pct: typeof activeLease?.remaining_quota_pct === "number" ? activeLease.remaining_quota_pct : null,
    expires_at: activeLease?.expires_at ?? "",
    switches_observed: switchesObserved,
    open_sockets: bridge?.getOpenSocketsCount() ?? 0,
    last_error: lastError,
    uptime_sec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
    updated_at: new Date().toISOString(),
  });

  const writeStatus = (): void => {
    try {
      atomicWriteFile(statusFile, JSON.stringify(getStatusSnapshot(), null, 2) + "\n", 0o600);
    } catch (err) {
      log(`status write failed: ${formatSafeError(err, currentSecrets())}`);
    }
  };

  const clearPersistedLease = (): void => {
    activeLease = null;
    activeLeaseTokenHash = "";
    bridge?.updateLeaseToken(undefined);
    try { safeUnlink(leaseFile); } catch {}
  };

  const applyAcquiredLease = (resp: AcquireSeatResponse): void => {
    const next: PersistedDaemonLease = {
      lease_token: resp.lease_token,
      lease_id: resp.lease_id,
      account_code: resp.account_code,
      account_tier: resp.account_tier,
      account_email: resp.account_email,
      remaining_quota_pct: typeof resp.remaining_quota_pct === "number" ? resp.remaining_quota_pct : undefined,
      expires_at: resp.expires_at,
      updated_at: new Date().toISOString(),
    };
    activeLease = next;
    activeLeaseTokenHash = sha256Hex(next.lease_token);
    lastError = "";
    writePersistedLease(leaseFile, next);
    bridge?.updateLeaseToken(next.lease_token);
    ensurePlaceholders();
    writeStatus();
  };

  const requestAcquire = async (takoToken: string, reuseToken: string | undefined): Promise<AcquireSeatResponse> =>
    acquireSeat(creds.gatewayUrl, takoToken, {
      provider: "gemini",
      account_code: flags.account?.trim() || undefined,
      invite_code: readInvite() || undefined,
      auto_switch: !flags.noAutoSwitch,
      client_kind: clientKind,
      client_os: clientOs,
      device_fingerprint: deviceFingerprint,
      lease_token: reuseToken || undefined,
    }, fetchFn);

  const ensureLease = async (leaseOpts: { force?: boolean; invalidateCurrent?: boolean } = {}): Promise<boolean> => {
    if (shuttingDown) return false;
    if (inFlightLease) return inFlightLease;
    if (!leaseOpts.force && activeLease && isLeaseNotExpired(activeLease)) return true;
    if (leaseOpts.invalidateCurrent && reacquireCooldownMs > 0 && Date.now() - lastInvalidReacquireAtMs < reacquireCooldownMs) {
      return false;
    }
    if (leaseOpts.invalidateCurrent) lastInvalidReacquireAtMs = Date.now();

    const doAcquire = async (): Promise<boolean> => {
      const takoToken = readToken();
      if (!takoToken) { lastError = "MISSING_TAKO_TOKEN"; writeStatus(); return false; }
      const persisted = readPersistedLease(leaseFile);
      const staleToken = activeLease?.lease_token || persisted?.lease_token || undefined;
      try {
        const acquired = await requestAcquire(takoToken, leaseOpts.invalidateCurrent ? undefined : staleToken);
        if (shuttingDown) {
          await releaseBestEffort(creds.gatewayUrl, takoToken, acquired.lease_token, fetchFn, releaseTimeoutMs);
          return false;
        }
        applyAcquiredLease(acquired);
        return true;
      } catch (err) {
        if (shuttingDown) return false;
        if (err instanceof SeatGatewayError && err.status === 409 && staleToken) {
          try {
            const retried = await requestAcquire(takoToken, staleToken);
            if (shuttingDown) {
              await releaseBestEffort(creds.gatewayUrl, takoToken, retried.lease_token, fetchFn, releaseTimeoutMs);
              return false;
            }
            applyAcquiredLease(retried);
            return true;
          } catch (retryErr) {
            if (shuttingDown) return false;
            err = retryErr;
          }
        }
        if (err instanceof SeatGatewayError && (err.status === 401 || err.status === 403)) clearPersistedLease();
        lastError = formatSafeError(err, currentSecrets());
        log(`lease acquire failed: ${lastError}`);
        writeStatus();
        return false;
      }
    };
    const run = doAcquire();
    inFlightLease = run;
    void run.finally(() => {
      if (leaseOpts.invalidateCurrent) lastInvalidReacquireAtMs = Date.now();
      if (inFlightLease === run) inFlightLease = null;
    });
    return run;
  };

  const handleBridgeStatus = (ev: BridgeStatusEvent): void => {
    if (shuttingDown) return;
    const hdrs = ev.headers ?? {};
    const switchedFlag = (hdrs["x-tako-seat-switched"] ?? "").trim().toLowerCase() === "true";
    const headerAccount = (hdrs["x-tako-seat-account"] ?? "").trim();
    const accountChanged = Boolean(headerAccount && activeLease && headerAccount !== activeLease.account_code);
    if (switchedFlag || accountChanged) switchesObserved += 1;
    if (accountChanged && activeLease) {
      activeLease = { ...activeLease, account_code: headerAccount, updated_at: new Date().toISOString() };
      writePersistedLease(leaseFile, activeLease);
    }
    if (switchedFlag || accountChanged) writeStatus();
    if (hasLeaseInvalidMarker(ev)) {
      if (ev.leaseTokenHash && activeLeaseTokenHash && ev.leaseTokenHash !== activeLeaseTokenHash) return;
      void ensureLease({ force: true, invalidateCurrent: true });
    }
  };

  bridge = await startSeatLocalBridge({
    gatewayUrl: creds.gatewayUrl,
    leaseToken: activeLease?.lease_token,
    ca,
    bindPort: flags.port ?? 0,
    getHealthSnapshot: () => getStatusSnapshot() as unknown as Record<string, unknown>,
    onStatus: handleBridgeStatus,
  });

  ensurePlaceholders();
  writeStatus();
  await ensureLease({ force: true, invalidateCurrent: false });

  const onSigTerm = () => { void shutdown("SIGTERM"); };
  const onSigInt = () => { void shutdown("SIGINT"); };
  const detachSignals = () => { process.off("SIGTERM", onSigTerm); process.off("SIGINT", onSigInt); };
  if (opts.registerSignals !== false) {
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
  }

  renewTimer = setInterval(() => { if (!shuttingDown) void ensureLease({ force: true }); }, renewIntervalMs);
  retryTimer = setInterval(() => {
    if (!shuttingDown && (!activeLease || !isLeaseNotExpired(activeLease))) void ensureLease({ force: true });
  }, retryIntervalMs);
  heartbeatTimer = setInterval(() => { if (!shuttingDown) { ensurePlaceholders(); writeStatus(); } }, heartbeatMs);
  renewTimer.unref?.();
  retryTimer.unref?.();
  heartbeatTimer.unref?.();

  const clearTimers = () => {
    if (renewTimer) { clearInterval(renewTimer); renewTimer = null; }
    if (retryTimer) { clearInterval(retryTimer); retryTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  };

  const shutdown = (reason = "SIGTERM"): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      log(`shutting down (${reason})`);
      detachSignals();
      clearTimers();
      writeStatus();
      if (inFlightLease) {
        await Promise.race([
          inFlightLease.catch(() => false),
          new Promise<void>((res) => { const t = setTimeout(res, releaseTimeoutMs); t.unref?.(); }),
        ]);
      }
      const leaseToRelease = activeLease?.lease_token || readPersistedLease(leaseFile)?.lease_token;
      if (leaseToRelease) {
        await releaseBestEffort(creds.gatewayUrl, readToken(), leaseToRelease, fetchFn, releaseTimeoutMs);
        clearPersistedLease();
      }
      if (bridge) await bridge.close().catch(() => {});
      closed = true;
      writeStatus();
      resolveExited(0);
      opts.onExit?.(0);
    })();
    return shutdownPromise;
  };

  return {
    proxyUrl: bridge.proxyUrl,
    port: bridge.port,
    stateDir,
    statusFile,
    leaseFile,
    caCertPath: ca.certPath,
    caBundlePath: ca.bundlePath,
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
    const secrets = [readTrimmedFile(flags.tokenFile), readTrimmedFile(flags.inviteFile), flags.token ?? "", flags.invite ?? "", creds.token ?? ""].filter(Boolean);
    const msg = redactSecretValues(err instanceof Error ? err.message : String(err), secrets);
    process.stderr?.write?.(`[tako-seat-daemon] fatal: ${msg}\n`);
    return 1;
  }
}
