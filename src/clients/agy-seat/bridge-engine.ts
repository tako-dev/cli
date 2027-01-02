import { join } from "node:path";
import { startSeatLocalBridge, type BridgeStatusEvent, type SeatLocalBridge } from "./bridge";
import {
  attachNamedSignalHandlers,
  hasLeaseInvalidMarker,
  type EngineLeaseSnapshot,
  type SeatBridgeEngineOptions,
} from "./bridge-engine-helpers";
import { SeatLocalCA } from "./ca";
import { sha256Hex } from "./fs-util";
import { acquireSeat, SeatGatewayError, type AcquireSeatResponse } from "./gateway-client";
import { classifyUpstreamStatus } from "./session";
import {
  canAttemptBridgeReacquire,
  isLeaseInvalidationGatewayError,
  releaseBestEffort,
  switchBridgeSeatLease,
} from "./shared-bridge-lease";
import {
  BRIDGE_SWITCH_DRAIN_TIMEOUT_MS,
  RESIDENT_LEASE_EXPIRY_SKEW_MS,
  RESIDENT_REACQUIRE_COOLDOWN_MS,
  RESIDENT_RELEASE_TIMEOUT_MS,
} from "./timeouts";

export {
  attachNamedSignalHandlers,
  hasLeaseInvalidMarker,
  type EngineLeaseSnapshot,
  type SeatBridgeEngineOptions,
};

/**
 * Unified local seat bridge lifecycle engine shared by `resident-daemon.ts`,
 * `shared-bridge-daemon.ts`, and `runner.ts`.
 */
export class SeatBridgeEngine {
  readonly ca: SeatLocalCA;
  private bridgeInstance: SeatLocalBridge | null = null;
  private readonly opts: SeatBridgeEngineOptions;
  private readonly fetchFn: typeof fetch;
  private readonly releaseTimeoutMs: number;
  private readonly reacquireCooldownMs: number;
  private readonly intervals = new Set<ReturnType<typeof setInterval>>();
  private detachSignalsFn: (() => void) | null = null;

  private lease: EngineLeaseSnapshot | null = null;
  private switchesObserved = 0;
  private leaseSawSuccess = false;
  private lastInvalidReacquireAtMs = 0;
  private recentReacquireTimestamps: number[] = [];
  private reacquireInFlight: Promise<boolean> | null = null;
  private reacquireStartedAt: string | undefined;
  private switchInFlight: Promise<void> | null = null;
  private shuttingDown = false;
  private invalidated = false;
  private closed = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(opts: SeatBridgeEngineOptions) {
    this.opts = opts;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.releaseTimeoutMs = opts.releaseTimeoutMs ?? RESIDENT_RELEASE_TIMEOUT_MS;
    this.reacquireCooldownMs = opts.reacquireCooldownMs ?? RESIDENT_REACQUIRE_COOLDOWN_MS;
    this.ca = SeatLocalCA.loadOrCreate(join(opts.stateDir, "ca"));
    if (opts.initialLease?.leaseToken) {
      this.lease = {
        leaseId: opts.initialLease.leaseId ?? 0,
        leaseToken: opts.initialLease.leaseToken,
        leaseTokenHash: sha256Hex(opts.initialLease.leaseToken),
        accountCode: opts.initialLease.accountCode ?? "",
        accountEmail: opts.initialLease.accountEmail ?? "",
        accountTier: opts.initialLease.accountTier,
        remainingQuotaPct: opts.initialLease.remainingQuotaPct,
        slotNo: opts.initialLease.slotNo ?? 0,
        maxSeats: opts.initialLease.maxSeats,
        autoSwitchEnabled: opts.initialLease.autoSwitchEnabled ?? opts.autoSwitch,
        remainCny: opts.initialLease.remainCny ?? 0,
        expiresAt: opts.initialLease.expiresAt ?? "",
      };
    }
  }

  get proxyUrl(): string { return this.bridgeInstance?.proxyUrl ?? ""; }
  get port(): number { return this.bridgeInstance?.port ?? 0; }
  get currentLease(): EngineLeaseSnapshot | null { return this.lease; }
  get isShuttingDown(): boolean { return this.shuttingDown; }
  get isInvalidated(): boolean { return this.invalidated; }
  get isClosed(): boolean { return this.closed; }
  get observedSwitches(): number { return this.switchesObserved; }
  get pendingReacquire(): Promise<boolean> | null { return this.reacquireInFlight; }
  get pendingReacquireStartedAt(): string | undefined { return this.reacquireStartedAt; }
  getOpenSocketsCount(): number { return this.bridgeInstance?.getOpenSocketsCount() ?? 0; }

  isLeaseReady(): boolean {
    if (this.shuttingDown || this.invalidated || !this.lease?.leaseToken) return false;
    const expMs = Date.parse(this.lease.expiresAt);
    return !Number.isFinite(expMs) || expMs > Date.now() + RESIDENT_LEASE_EXPIRY_SKEW_MS;
  }

  /** Latches the engine as invalidated so no further lease acquire / auto-switch can start. */
  markInvalidated(): void {
    this.invalidated = true;
  }

  registerInterval(fn: () => void, intervalMs: number): void {
    const timer = setInterval(() => { if (!this.shuttingDown) fn(); }, intervalMs);
    timer.unref?.();
    this.intervals.add(timer);
  }

  attachSignals(onSignal: (sig: "SIGTERM" | "SIGINT") => void, opts?: { once?: boolean }): void {
    this.detachSignalsFn?.();
    this.detachSignalsFn = attachNamedSignalHandlers(onSignal, opts);
  }

  async startBridge(): Promise<SeatLocalBridge> {
    this.bridgeInstance = await startSeatLocalBridge({
      gatewayUrl: this.opts.gatewayUrl,
      leaseToken: this.lease?.leaseToken,
      ca: this.ca,
      bindHost: this.opts.bindHost,
      bindPort: this.opts.bindPort,
      getHealthSnapshot: this.opts.getHealthSnapshot,
      beforeForward: this.opts.beforeForward,
      onLeaseInvalidRetry: async (failedHash) => {
        if (this.shuttingDown || this.invalidated) return false;
        if (failedHash && this.lease?.leaseTokenHash && failedHash !== this.lease.leaseTokenHash) {
          return Boolean(this.lease?.leaseToken);
        }
        return this.ensureLease({
          force: true,
          invalidateCurrent: true,
          reason: "PROXY_401_RETRY",
          retryOn409: this.opts.reacquireMode === "cooldown",
        });
      },
      onStatus: (ev) => this.handleBridgeStatus(ev),
      onProxySuccess: (tokHash) => {
        if (!tokHash || tokHash === this.lease?.leaseTokenHash) this.leaseSawSuccess = true;
      },
    });
    return this.bridgeInstance;
  }

  applyAcquireResponse(resp: AcquireSeatResponse): EngineLeaseSnapshot {
    const next: EngineLeaseSnapshot = {
      leaseId: resp.lease_id,
      leaseToken: resp.lease_token,
      leaseTokenHash: sha256Hex(resp.lease_token),
      accountCode: resp.account_code,
      accountEmail: resp.account_email,
      accountTier: resp.account_tier,
      remainingQuotaPct: typeof resp.remaining_quota_pct === "number" ? resp.remaining_quota_pct : undefined,
      slotNo: resp.slot_no,
      maxSeats: resp.max_seats,
      autoSwitchEnabled: this.opts.autoSwitch && resp.auto_switch !== false,
      remainCny: resp.remain_cny,
      expiresAt: resp.expires_at,
    };
    this.lease = next;
    this.leaseSawSuccess = false;
    this.bridgeInstance?.updateLeaseToken(next.leaseToken);
    this.opts.onLeaseApplied?.(resp, next);
    return next;
  }

  clearLease(): void {
    this.lease = null;
    this.bridgeInstance?.updateLeaseToken(undefined);
    this.opts.onLeaseCleared?.();
  }

  private requestGatewayAcquire(
    takoToken: string,
    opts?: { reuseToken?: string; expectedTokenHash?: string; forceNewAccount?: boolean },
  ): Promise<AcquireSeatResponse> {
    return acquireSeat(
      this.opts.gatewayUrl,
      takoToken,
      {
        provider: "gemini",
        account_code: this.opts.accountCode?.trim() || undefined,
        invite_code: this.opts.readInvite?.()?.trim() || undefined,
        auto_switch: this.opts.autoSwitch,
        ...(opts?.forceNewAccount !== undefined ? { force_new_account: opts.forceNewAccount } : {}),
        client_kind: this.opts.clientKind,
        client_os: this.opts.clientOs,
        device_fingerprint: this.opts.deviceFingerprint,
        lease_token: opts?.reuseToken || undefined,
        ...(opts?.expectedTokenHash ? { expected_token_hash: opts.expectedTokenHash } : {}),
      },
      this.fetchFn,
    );
  }

  private async releaseLateAcquire(takoToken: string, leaseToken: string): Promise<void> {
    await releaseBestEffort({
      gatewayUrl: this.opts.gatewayUrl,
      takoToken,
      leaseToken,
      fetchFn: this.fetchFn,
      timeoutMs: this.releaseTimeoutMs,
    });
  }

  ensureLease(reqOpts: {
    force?: boolean;
    invalidateCurrent?: boolean;
    reason?: string;
    fallbackStaleToken?: string;
    expectedTokenHash?: string;
    retryOn409?: boolean;
  } = {}): Promise<boolean> {
    if (this.shuttingDown || this.invalidated) return Promise.resolve(false);
    if (this.reacquireInFlight) return this.reacquireInFlight;
    if (!reqOpts.force && this.isLeaseReady()) return Promise.resolve(true);

    if (this.opts.reacquireMode === "cooldown") {
      if (
        reqOpts.invalidateCurrent &&
        this.reacquireCooldownMs > 0 &&
        Date.now() - this.lastInvalidReacquireAtMs < this.reacquireCooldownMs
      ) {
        return Promise.resolve(false);
      }
      if (reqOpts.invalidateCurrent) this.lastInvalidReacquireAtMs = Date.now();
    } else if (this.opts.reacquireMode === "window") {
      const voluntaryRefresh =
        reqOpts.reason === "attach_refresh" ||
        reqOpts.reason === "active_session_keepalive" ||
        reqOpts.reason === "active_session_renew";
      const gate = canAttemptBridgeReacquire({
        timestamps: this.recentReacquireTimestamps,
        now: Date.now(),
        leaseSawSuccess: voluntaryRefresh ? true : this.leaseSawSuccess,
      });
      this.recentReacquireTimestamps = gate.nextTimestamps;
      if (!gate.allowed) {
        this.invalidated = true;
        this.opts.onInvalidated?.(`${reqOpts.reason ?? "reacquire"}:${gate.reason ?? "reacquire_blocked"}`);
        return Promise.resolve(false);
      }
    }

    const prevToken = this.lease?.leaseToken || reqOpts.fallbackStaleToken || undefined;
    const prevHash = reqOpts.expectedTokenHash ?? (prevToken ? sha256Hex(prevToken) : undefined);
    this.reacquireStartedAt = new Date().toISOString();

    const run = (async (): Promise<boolean> => {
      const takoToken = this.opts.readToken().trim();
      if (!takoToken) {
        this.opts.onAcquireError?.(new Error("MISSING_TAKO_TOKEN"));
        return false;
      }
      const reuseToken =
        this.opts.reacquireMode === "cooldown"
          ? (reqOpts.invalidateCurrent ? undefined : prevToken)
          : prevToken;
      try {
        const acquired = await this.requestGatewayAcquire(takoToken, {
          reuseToken,
          expectedTokenHash: this.opts.reacquireMode === "window" ? prevHash : undefined,
          forceNewAccount: this.opts.reacquireMode === "window" ? false : undefined,
        });
        if (this.shuttingDown || this.invalidated) {
          await this.releaseLateAcquire(takoToken, acquired.lease_token);
          return false;
        }
        this.applyAcquireResponse(acquired);
        return true;
      } catch (err) {
        if (this.shuttingDown || this.invalidated) return false;
        if (reqOpts.retryOn409 && err instanceof SeatGatewayError && err.status === 409 && prevToken) {
          try {
            const retried = await this.requestGatewayAcquire(takoToken, { reuseToken: prevToken });
            if (this.shuttingDown || this.invalidated) {
              await this.releaseLateAcquire(takoToken, retried.lease_token);
              return false;
            }
            this.applyAcquireResponse(retried);
            return true;
          } catch (retryErr) {
            if (this.shuttingDown || this.invalidated) return false;
            err = retryErr;
          }
        }
        if (this.opts.reacquireMode === "cooldown" && err instanceof SeatGatewayError && (err.status === 401 || err.status === 403)) {
          this.clearLease();
        }
        this.opts.onAcquireError?.(err);
        if (this.opts.reacquireMode === "window") {
          this.invalidated = true;
          const detail = err instanceof Error ? err.message : String(err);
          this.opts.onInvalidated?.(`${reqOpts.reason ?? "reacquire"}: ${detail}`);
        }
        return false;
      }
    })();

    this.reacquireInFlight = run;
    void run.finally(() => {
      if (this.opts.reacquireMode === "cooldown" && reqOpts.invalidateCurrent) {
        this.lastInvalidReacquireAtMs = Date.now();
      }
      if (this.reacquireInFlight === run) {
        this.reacquireInFlight = null;
        this.reacquireStartedAt = undefined;
      }
    });
    return run;
  }

  async switchAccount(req: {
    targetAccount: string;
    clientKind?: string;
    inviteCode?: string;
    requireActualSwitch: boolean;
  }): Promise<{ accountCode: string; slotNo?: number; switched: boolean; alreadySwitched: boolean }> {
    if (this.shuttingDown || this.invalidated) throw new Error("当前坐席租约已失效");
    if (!this.lease) throw new Error("当前没有活跃坐席租约");
    const result = await switchBridgeSeatLease({
      homeDir: this.opts.homeDir,
      gatewayUrl: this.opts.gatewayUrl,
      takoToken: this.opts.readToken(),
      leaseId: this.lease.leaseId,
      leaseToken: this.lease.leaseToken,
      deviceFingerprint: this.opts.deviceFingerprint,
      fromAccountCode: this.lease.accountCode,
      targetAccount: req.targetAccount,
      clientKind: req.clientKind ?? this.opts.clientKind,
      inviteCode: req.inviteCode,
      requireActualSwitch: req.requireActualSwitch,
      fetchFn: this.fetchFn,
    });
    if (this.shuttingDown || this.invalidated) throw new Error("当前坐席租约已失效");
    this.lease = {
      ...this.lease,
      accountCode: result.accountCode,
      ...(result.slotNo ? { slotNo: result.slotNo } : {}),
    };
    return result;
  }

  private handleBridgeStatus(ev: BridgeStatusEvent): void {
    if (this.shuttingDown || this.invalidated) return;
    const hdrs = ev.headers ?? {};
    const hdrAccount = (hdrs["x-tako-seat-account"] ?? "").trim();
    const hdrSwitched = (hdrs["x-tako-seat-switched"] ?? "").trim().toLowerCase() === "true";

    if (ev.statusCode >= 200 && ev.statusCode < 300) {
      if (!ev.leaseTokenHash || ev.leaseTokenHash === this.lease?.leaseTokenHash) this.leaseSawSuccess = true;
      const accountChanged = Boolean(
        hdrAccount && this.lease && hdrAccount.toLowerCase() !== this.lease.accountCode.toLowerCase(),
      );
      if (hdrSwitched || accountChanged) {
        this.switchesObserved += 1;
        const prevAcc = this.lease?.accountCode ?? "";
        if (accountChanged && this.lease) this.lease = { ...this.lease, accountCode: hdrAccount };
        this.opts.onAccountChanged?.(prevAcc, hdrAccount || prevAcc, ev, hdrSwitched);
      }
      return;
    }

    if (ev.statusCode !== 401 && hdrAccount && this.lease && hdrAccount.toLowerCase() !== this.lease.accountCode.toLowerCase()) {
      const prevAcc = this.lease.accountCode;
      this.switchesObserved += 1;
      this.lease = { ...this.lease, accountCode: hdrAccount };
      this.opts.onAccountChanged?.(prevAcc, hdrAccount, ev, hdrSwitched);
    } else if (ev.statusCode !== 401 && hdrSwitched) {
      this.switchesObserved += 1;
      this.opts.onAccountChanged?.(this.lease?.accountCode ?? "", this.lease?.accountCode ?? "", ev, true);
    }

    if (this.opts.reacquireMode === "cooldown" && hasLeaseInvalidMarker(ev)) {
      if (ev.leaseTokenHash && this.lease?.leaseTokenHash && ev.leaseTokenHash !== this.lease.leaseTokenHash) return;
      void this.ensureLease({ force: true, invalidateCurrent: true, retryOn409: true });
      return;
    }

    const classification = classifyUpstreamStatus(ev);
    const isWindowLeaseInvalid =
      this.opts.reacquireMode === "window" &&
      (classification.event === "reauth_required" || (ev.statusCode === 503 && hasLeaseInvalidMarker(ev)));
    if (isWindowLeaseInvalid) {
      if (ev.leaseTokenHash && this.lease?.leaseTokenHash && ev.leaseTokenHash !== this.lease.leaseTokenHash) return;
      const code =
        (hdrs["x-tako-seat-error-code"] ?? "").trim() ||
        (ev.statusCode === 503 ? "HTTP_503_LEASE_INVALID" : "HTTP_401");
      void this.ensureLease({ force: true, invalidateCurrent: true, reason: code });
      return;
    }
    if (classification.event === "reauth_required") {
      this.opts.onUpstreamAlert?.(classification, ev);
      return;
    }

    if (this.opts.clientAutoSwitch && classification.event && classification.canSwitch && this.lease?.autoSwitchEnabled) {
      if (this.switchInFlight || this.reacquireInFlight) return;
      const fromAcc = this.lease.accountCode;
      this.switchInFlight = this.switchAccount({ targetAccount: "auto", requireActualSwitch: true })
        .then((res) => {
          this.opts.onAutoSwitchComplete?.({
            ok: true,
            fromAccount: fromAcc,
            toAccount: res.accountCode,
            switched: res.switched,
            alreadySwitched: res.alreadySwitched,
            ev,
          });
        })
        .catch((swErr) => {
          if (this.opts.reacquireMode === "window" && isLeaseInvalidationGatewayError(swErr)) {
            void this.ensureLease({ force: true, invalidateCurrent: true, reason: "SWITCH_401" });
            return;
          }
          this.opts.onAutoSwitchComplete?.({ ok: false, fromAccount: fromAcc, ev, error: swErr });
        })
        .finally(() => { this.switchInFlight = null; });
      return;
    }

    if (classification.event) this.opts.onUpstreamAlert?.(classification, ev);
  }

  async drainInFlight(timeoutMs = BRIDGE_SWITCH_DRAIN_TIMEOUT_MS): Promise<void> {
    if (this.reacquireInFlight) {
      await Promise.race([
        this.reacquireInFlight.catch(() => false),
        new Promise<void>((r) => { const t = setTimeout(r, timeoutMs); t.unref?.(); }),
      ]);
    }
    if (this.switchInFlight) {
      await Promise.race([
        this.switchInFlight.catch(() => {}),
        new Promise<void>((r) => { const t = setTimeout(r, BRIDGE_SWITCH_DRAIN_TIMEOUT_MS); t.unref?.(); }),
      ]);
    }
  }

  async shutdown(onCleanup?: () => Promise<void> | void): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      this.detachSignalsFn?.();
      this.detachSignalsFn = null;
      for (const timer of this.intervals) clearInterval(timer);
      this.intervals.clear();
      await this.drainInFlight(this.releaseTimeoutMs);
      if (this.bridgeInstance) await this.bridgeInstance.close().catch(() => {});
      if (onCleanup) await onCleanup();
      this.closed = true;
    })();
    return this.shutdownPromise;
  }
}
