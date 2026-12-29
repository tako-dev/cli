import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { SeatLocalCA } from "./ca";
import { startSeatLocalBridge, type BridgeStatusEvent, type SeatLocalBridge } from "./bridge";
import {
  acquireSeat,
  buildDeviceFingerprint,
  releaseSeat,
  type AcquireSeatResponse,
} from "./gateway-client";
import { canonicalizeSeatPath, computeSeatOwnerHash } from "./ownership";
import {
  acquireSeatLock,
  classifyUpstreamStatus,
  validateSessionContinuity,
} from "./session";
import {
  prepareDesktopAppStorage,
  sha256Hex,
  type PlaceholderWriteResult,
} from "./tokens";
import { gatewayClientKind, normalizeClientOs } from "./cli-args";
import {
  currentBridgeCliVersion,
  persistSharedBridgeRecord,
  removeSharedBridgeRecord,
  withSeatCoordLock,
  type SharedBridgeHealth,
  type SharedBridgeRecord,
} from "./shared-bridge-state";
import {
  applyLeaseToLocalState,
  BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS,
  canAttemptBridgeReacquire,
  createOnDemandLeaseGuard,
  finalizeBridgeLocalResources,
  isLeaseInvalidationGatewayError,
  switchBridgeSeatLease,
  syncSeatReceiptAccount,
} from "./shared-bridge-lease";
import { createSharedBridgeControlServer } from "./shared-bridge-control";
import {
  consumeDaemonBootstrapEnv,
  isSessionAlive,
  postHandshake,
  serializeBridgeError,
  startDaemonSessionReaper,
  type AttachedSessionEntry,
  type DaemonInitConfig,
} from "./shared-bridge-protocol";
import { installDaemonPipeErrorGuards } from "./shared-bridge-spawn";

export async function runSharedBridgeDaemon(): Promise<number> {
  installDaemonPipeErrorGuards();
  const { rawConfig, takoToken, handshakeUrl, handshakeToken } = consumeDaemonBootstrapEnv();

  const notifyFailure = async (err: unknown): Promise<number> => {
    if (handshakeUrl && handshakeToken) {
      await postHandshake(handshakeUrl, handshakeToken, { ok: false, error: serializeBridgeError(err) });
    }
    return 1;
  };

  let cfg: DaemonInitConfig;
  try {
    cfg = JSON.parse(rawConfig) as DaemonInitConfig;
    if (!cfg || !cfg.homeDir || !cfg.stateDir || !cfg.gatewayUrl || !takoToken) {
      throw new Error("坐席共享桥初始化参数不完整。");
    }
  } catch (err) {
    return notifyFailure(err);
  }

  const instanceId = randomUUID();
  const bridgeSecret = randomBytes(24).toString("hex");
  const canonicalStateDir = canonicalizeSeatPath(cfg.stateDir, cfg.homeDir);
  const ownerHash = computeSeatOwnerHash(canonicalStateDir, cfg.homeDir);
  const gatewayHash = sha256Hex(cfg.gatewayUrl.replace(/\/+$/, ""));
  const identityHash = sha256Hex(takoToken);
  const gwClientKind = gatewayClientKind(cfg.clientKind);
  const deviceFp = buildDeviceFingerprint(cfg.homeDir);

  let lock: ReturnType<typeof acquireSeatLock> | null = null;
  let bridge: SeatLocalBridge | null = null;
  let controlServer: http.Server | null = null;
  let injected = false;
  let leaseToken = "";

  try {
    lock = acquireSeatLock(cfg.homeDir, {
      mode: "shared-bridge",
      owner: ownerHash,
      state_dir: canonicalStateDir,
      gateway: gatewayHash,
      identity: identityHash,
      instance_id: instanceId,
    });
    const continuity = validateSessionContinuity({
      homeDir: cfg.homeDir,
      stateDir: canonicalStateDir,
      gatewayUrl: cfg.gatewayUrl,
      takoToken,
    });
    const backupStateDir = continuity.backupStateDir ?? canonicalStateDir;

    const requestedAutoSwitch = !cfg.noAutoSwitch;
    const lease = await acquireSeat(cfg.gatewayUrl, takoToken, {
      provider: "gemini",
      account_code: cfg.accountCode?.trim() || undefined,
      invite_code: cfg.inviteCode?.trim() || undefined,
      auto_switch: requestedAutoSwitch,
      force_new_account: Boolean(cfg.accountCode?.trim()),
      client_kind: gwClientKind,
      client_os: normalizeClientOs(),
      device_fingerprint: deviceFp,
      lease_token: continuity.proofToken,
      expected_token_hash: continuity.expectedTokenHash,
    });

    let currentLeaseId = lease.lease_id;
    leaseToken = lease.lease_token;
    let leaseTokenHash = sha256Hex(leaseToken);
    let autoSwitchEnabled = requestedAutoSwitch && lease.auto_switch !== false;
    let currentAccount = lease.account_code;
    let currentAccountEmail = lease.account_email;
    let currentSlotNo = lease.slot_no;
    let currentMaxSeats = lease.max_seats;
    let currentRemainCny = lease.remain_cny;
    let desktopPrepared = false;
    let switchInFlight: Promise<void> | null = null;
    let reacquireInFlight: Promise<boolean> | null = null;
    let reacquireStartedAt: string | undefined;
    let recentReacquireTimestamps: number[] = [];
    let leaseSawSuccess = false;
    let reauthRequired = false;
    let reauthReason: string | undefined;
    let reauthAt: string | undefined;
    let shuttingDown = false;
    let shutdownPromise: Promise<void> | null = null;
    let pendingRestoreOnExit = cfg.restoreOnExit;
    let pendingReleaseOnExit = cfg.releaseOnExit;

    const sessions = new Map<string, AttachedSessionEntry>([[
      cfg.initialSessionId,
      { sessionId: cfg.initialSessionId, pid: cfg.initialPid, clientKind: cfg.clientKind, restoreOnExit: cfg.restoreOnExit, releaseOnExit: cfg.releaseOnExit, attachedAt: Date.now() },
    ]]);

    const startedAt = new Date().toISOString();
    let controlPort = 0;
    let tokResult: PlaceholderWriteResult;
    let ca: SeatLocalCA;

    const buildRecord = (): SharedBridgeRecord => {
      const cliVersion = currentBridgeCliVersion();
      return {
        version: 1, ...(cliVersion ? { cli_version: cliVersion } : {}), instance_id: instanceId, pid: process.pid, owner: ownerHash,
        state_dir: canonicalStateDir, gateway: gatewayHash, identity: identityHash,
        device_fingerprint: deviceFp, proxy_url: bridge!.proxyUrl, control_port: controlPort,
        bridge_secret: bridgeSecret, ca_cert_path: ca.certPath, ca_bundle_path: ca.bundlePath,
        lease_id: currentLeaseId, lease_token_hash: leaseTokenHash, account_code: currentAccount,
        account_email: currentAccountEmail, slot_no: currentSlotNo, max_seats: currentMaxSeats,
        auto_switch: autoSwitchEnabled, remain_cny: currentRemainCny,
        personal_backed_up: tokResult.personalBackedUp, desktop_prepared: desktopPrepared,
        started_at: startedAt,
      };
    };

    const persistRecord = () => {
      if (shuttingDown || reauthRequired || !bridge || controlPort <= 0) return;
      try { persistSharedBridgeRecord(cfg.homeDir, canonicalStateDir, buildRecord()); } catch { /* best effort */ }
    };

    let exitResolve: (() => void) | null = null;
    const exitDone = new Promise<void>((r) => { exitResolve = r; });
    let reapTimer: ReturnType<typeof setInterval> | null = null;

    const scheduleExit = () => {
      setTimeout(() => {
        const srv = controlServer as (http.Server & { closeAllConnections?: () => void }) | null;
        try { srv?.closeAllConnections?.(); } catch { /* ignore */ }
        controlServer?.close(() => exitResolve?.());
        setTimeout(() => exitResolve?.(), 200).unref?.();
      }, 25).unref?.();
    };

    const performFinalCleanup = async (opts?: {
      forceRelease?: boolean;
      forceRestore?: boolean;
      skipRelease?: boolean;
      clearInvalidReceipt?: boolean;
    }): Promise<void> => {
      if (shutdownPromise) return shutdownPromise;
      shutdownPromise = (async () => {
        shuttingDown = true;
        if (reapTimer) {
          clearInterval(reapTimer);
          reapTimer = null;
        }
        removeSharedBridgeRecord(cfg.homeDir, canonicalStateDir, instanceId);
        if (switchInFlight) {
          await Promise.race([switchInFlight, new Promise((r) => setTimeout(r, 2_000))]).catch(() => {});
        }
        if (bridge) await bridge.close().catch(() => {});
        await finalizeBridgeLocalResources({
          homeDir: cfg.homeDir,
          backupStateDir,
          gatewayUrl: cfg.gatewayUrl,
          takoToken,
          leaseToken,
          leaseTokenHash,
          shouldRelease: !opts?.skipRelease && Boolean(pendingReleaseOnExit || opts?.forceRelease),
          shouldRestore: Boolean(pendingRestoreOnExit || opts?.forceRestore),
          clearInvalidReceipt: Boolean(opts?.clearInvalidReceipt),
        });
        lock?.release();
        lock = null;
      })();
      return shutdownPromise;
    };

    const invalidateAndExit = async (reason: string, deferCloseMs = 0): Promise<void> => {
      if (!reauthRequired) {
        reauthRequired = true;
        reauthReason = reason;
        reauthAt = new Date().toISOString();
      }
      removeSharedBridgeRecord(cfg.homeDir, canonicalStateDir, instanceId);
      if (deferCloseMs > 0) {
        await new Promise<void>((r) => setTimeout(r, deferCloseMs));
      }
      await performFinalCleanup({ skipRelease: true, forceRestore: true, clearInvalidReceipt: true });
      scheduleExit();
    };

    const applyRefreshedLease = (nextLease: AcquireSeatResponse): void => {
      const nextToken = nextLease.lease_token;
      tokResult = applyLeaseToLocalState({
        homeDir: cfg.homeDir,
        backupStateDir,
        gatewayUrl: cfg.gatewayUrl,
        takoToken,
        clientKind: gwClientKind,
        deviceFingerprint: deviceFp,
        lease: nextLease,
        prepareDesktop: desktopPrepared && nextLease.account_email !== currentAccountEmail,
      });
      currentLeaseId = nextLease.lease_id;
      leaseGuard.resetExpiry(nextLease.expires_at);
      leaseToken = nextToken;
      leaseTokenHash = sha256Hex(nextToken);
      currentAccount = nextLease.account_code;
      currentAccountEmail = nextLease.account_email;
      currentSlotNo = nextLease.slot_no;
      currentMaxSeats = nextLease.max_seats;
      autoSwitchEnabled = requestedAutoSwitch && nextLease.auto_switch !== false;
      currentRemainCny = nextLease.remain_cny;
      leaseSawSuccess = false;
      reauthRequired = false;
      reauthReason = undefined;
      reauthAt = undefined;
      bridge?.updateLeaseToken(nextToken);
      persistRecord();
    };

    const triggerInPlaceReacquire = (reason: string): Promise<boolean> => {
      if (shuttingDown || reauthRequired) return Promise.resolve(false);
      if (reacquireInFlight) return reacquireInFlight;
      const gate = canAttemptBridgeReacquire({
        timestamps: recentReacquireTimestamps,
        now: Date.now(),
        leaseSawSuccess,
      });
      recentReacquireTimestamps = gate.nextTimestamps;
      if (!gate.allowed) {
        void invalidateAndExit(`${reason}:${gate.reason ?? "reacquire_blocked"}`, 30);
        return Promise.resolve(false);
      }
      const prevLeaseToken = leaseToken;
      const prevLeaseTokenHash = leaseTokenHash;
      reacquireStartedAt = new Date().toISOString();
      reacquireInFlight = (async (): Promise<boolean> => {
        try {
          const nextLease = await acquireSeat(cfg.gatewayUrl, takoToken, {
            provider: "gemini",
            account_code: cfg.accountCode?.trim() || undefined,
            invite_code: cfg.inviteCode?.trim() || undefined,
            auto_switch: requestedAutoSwitch,
            force_new_account: false,
            client_kind: gwClientKind,
            client_os: normalizeClientOs(),
            device_fingerprint: deviceFp,
            lease_token: prevLeaseToken,
            expected_token_hash: prevLeaseTokenHash,
          });
          if (shuttingDown) {
            await releaseSeat(cfg.gatewayUrl, takoToken, {
              leaseToken: nextLease.lease_token,
              provider: "gemini",
            }).catch(() => {});
            return false;
          }
          applyRefreshedLease(nextLease);
          return true;
        } catch (err) {
          if (!shuttingDown) {
            const detail = err instanceof Error ? err.message : String(err);
            void invalidateAndExit(`${reason}: ${detail}`, 30);
          }
          return false;
        }
      })().finally(() => {
        reacquireInFlight = null;
        reacquireStartedAt = undefined;
      });
      return reacquireInFlight;
    };

    const leaseGuard = createOnDemandLeaseGuard({
      gatewayUrl: cfg.gatewayUrl,
      token: takoToken,
      initialExpiresAt: lease.expires_at,
      getCurrentLeaseId: () => currentLeaseId,
      isUnavailable: () => shuttingDown || reauthRequired,
      getReacquireInFlight: () => reacquireInFlight,
      triggerReacquire: triggerInPlaceReacquire,
    });

    const performSeatSwitch = async (opts: {
      targetAccount: string;
      clientKind: string;
      inviteCode?: string;
      requireActualSwitch: boolean;
    }): Promise<void> => {
      const switched = await switchBridgeSeatLease({
        homeDir: cfg.homeDir,
        gatewayUrl: cfg.gatewayUrl,
        takoToken,
        leaseId: currentLeaseId,
        leaseToken,
        deviceFingerprint: deviceFp,
        fromAccountCode: currentAccount,
        ...opts,
      });
      currentAccount = switched.accountCode;
      if (switched.slotNo) currentSlotNo = switched.slotNo;
      persistRecord();
    };

    const handleBridgeStatus = (ev: BridgeStatusEvent) => {
      const hdrAccount = (ev.headers["x-tako-seat-account"] ?? "").trim();
      if (ev.statusCode >= 200 && ev.statusCode < 300) {
        if (!ev.leaseTokenHash || ev.leaseTokenHash === leaseTokenHash) {
          leaseSawSuccess = true;
        }
        if (hdrAccount && hdrAccount.toLowerCase() !== currentAccount.toLowerCase()) {
          currentAccount = hdrAccount;
          syncSeatReceiptAccount(cfg.homeDir, hdrAccount);
          persistRecord();
        }
        return;
      }
      if (ev.statusCode !== 401 && hdrAccount && hdrAccount.toLowerCase() !== currentAccount.toLowerCase()) {
        currentAccount = hdrAccount;
        syncSeatReceiptAccount(cfg.homeDir, hdrAccount);
        persistRecord();
      }
      const { event: evName, canSwitch } = classifyUpstreamStatus(ev);
      if (evName === "reauth_required") {
        // Ignore stale 401 responses emitted by requests sent before an in-place lease refresh completed.
        if (ev.leaseTokenHash && ev.leaseTokenHash !== leaseTokenHash) return;
        const code = (ev.headers["x-tako-seat-error-code"] ?? "").trim() || "HTTP_401";
        void triggerInPlaceReacquire(code);
        return;
      }
      if (!evName || !canSwitch || !autoSwitchEnabled || switchInFlight || reacquireInFlight || reauthRequired) return;
      switchInFlight = performSeatSwitch({
        targetAccount: "auto",
        clientKind: gwClientKind,
        requireActualSwitch: true,
      })
        .catch((swErr) => {
          if (isLeaseInvalidationGatewayError(swErr)) {
            void triggerInPlaceReacquire("SWITCH_401");
          }
        })
        .finally(() => {
          switchInFlight = null;
        });
    };

    try {
      const wantDesktop = cfg.clientKind === "hub" || cfg.clientKind === "ide";
      tokResult = applyLeaseToLocalState({
        homeDir: cfg.homeDir,
        backupStateDir,
        gatewayUrl: cfg.gatewayUrl,
        takoToken,
        clientKind: gwClientKind,
        deviceFingerprint: deviceFp,
        lease,
        prepareDesktop: wantDesktop,
      });
      injected = true;
      desktopPrepared = wantDesktop;
      ca = SeatLocalCA.loadOrCreate(join(canonicalStateDir, "ca"));
      bridge = await startSeatLocalBridge({
        gatewayUrl: cfg.gatewayUrl,
        leaseToken,
        ca,
        beforeForward: () => leaseGuard.beforeForward(),
        onStatus: handleBridgeStatus,
        onProxySuccess: (tokHash) => {
          if (!tokHash || tokHash === leaseTokenHash) leaseSawSuccess = true;
        },
      });
    } catch (setupErr) {
      if (bridge) await bridge.close().catch(() => {});
      await finalizeBridgeLocalResources({
        homeDir: cfg.homeDir,
        backupStateDir,
        gatewayUrl: cfg.gatewayUrl,
        takoToken,
        leaseToken,
        leaseTokenHash,
        shouldRelease: true,
        shouldRestore: injected,
        clearInvalidReceipt: false,
      });
      throw setupErr;
    }

    const maybeShutdownIfIdle = async (forceRelease = false, forceRestore = false): Promise<boolean> => {
      return withSeatCoordLock(cfg.homeDir, async () => {
        for (const [id, entry] of sessions) {
          if (!isSessionAlive(entry)) {
            pendingRestoreOnExit = pendingRestoreOnExit || entry.restoreOnExit;
            pendingReleaseOnExit = pendingReleaseOnExit || entry.releaseOnExit;
            sessions.delete(id);
          }
        }
        if (sessions.size > 0) return false;
        await performFinalCleanup({ forceRelease, forceRestore });
        return true;
      });
    };

    controlServer = createSharedBridgeControlServer({
      bridgeSecret,
      buildRecord,
      getHealth: (): SharedBridgeHealth => {
        const healthy = !shuttingDown && !reauthRequired;
        return {
          ok: healthy,
          ready: healthy,
          shutting_down: shuttingDown,
          lease_valid: !reauthRequired,
          lease_refreshing: Boolean(reacquireInFlight),
          ...(reacquireStartedAt ? { lease_refresh_started_at: reacquireStartedAt } : {}),
          reauth_required: reauthRequired,
          ...(reauthReason ? { reauth_reason: reauthReason } : {}),
          ...(reauthAt ? { reauth_at: reauthAt } : {}),
          ...buildRecord(),
          active_sessions: sessions.size,
        };
      },
      isUnavailable: () => ({ unavailable: shuttingDown || reauthRequired, reauthRequired }),
      waitForPendingReacquire: async () => {
        if (!reacquireInFlight) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          reacquireInFlight.catch(() => false),
          new Promise<void>((r) => { timer = setTimeout(r, BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS); timer.unref?.(); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
      },
      switchAccountIfNeeded: async ({ requestedAccount, inviteCode, clientKind }) => {
        if (
          !requestedAccount ||
          requestedAccount.toLowerCase() === "auto" ||
          requestedAccount.toLowerCase() === currentAccount.toLowerCase()
        ) {
          return { ok: true };
        }
        try {
          await performSeatSwitch({
            targetAccount: requestedAccount,
            clientKind: gatewayClientKind(clientKind),
            inviteCode,
            requireActualSwitch: false,
          });
          return { ok: true };
        } catch (swErr) {
          if (isLeaseInvalidationGatewayError(swErr)) {
            await invalidateAndExit(swErr instanceof Error ? swErr.message : "SWITCH_401");
            return { ok: false, leaseInvalidated: true, error: swErr };
          }
          return { ok: false, leaseInvalidated: false, error: swErr };
        }
      },
      ensureDesktopPrepared: (kind) => {
        if ((kind === "hub" || kind === "ide") && !desktopPrepared) {
          prepareDesktopAppStorage(cfg.homeDir, backupStateDir, currentAccountEmail, true);
          desktopPrepared = true;
          persistRecord();
        }
      },
      attachSession: (entry) => {
        sessions.set(entry.sessionId, entry);
        pendingRestoreOnExit = pendingRestoreOnExit || entry.restoreOnExit;
        pendingReleaseOnExit = pendingReleaseOnExit || entry.releaseOnExit;
        return sessions.size;
      },
      updateSessionChildPid: (sessionId, childPid) => {
        const entry = sessions.get(sessionId);
        if (entry) entry.childPid = childPid;
      },
      detachSession: async ({ sessionId, forceRelease, forceRestore }) => {
        if (sessionId) {
          const removed = sessions.get(sessionId);
          if (removed) {
            pendingRestoreOnExit = pendingRestoreOnExit || removed.restoreOnExit;
            pendingReleaseOnExit = pendingReleaseOnExit || removed.releaseOnExit;
            sessions.delete(sessionId);
          }
        }
        const closedNow =
          sessions.size === 0 ? await maybeShutdownIfIdle(forceRelease, forceRestore) : false;
        return { remainingSessions: sessions.size, shuttingDown: closedNow };
      },
      shutdownIdle: async () => {
        const closedNow = await maybeShutdownIfIdle(false, false);
        return { closedNow, activeSessions: sessions.size };
      },
      forceShutdown: async ({ leaseInvalidated, reason }) => {
        if (leaseInvalidated && !reauthRequired) {
          reauthRequired = true;
          reauthReason = reason || "lease_invalidated";
          reauthAt = new Date().toISOString();
        }
        // Force shutdown is invoked while the caller already holds seatCoordLock; never re-enter it.
        await performFinalCleanup({
          skipRelease: leaseInvalidated,
          forceRestore: leaseInvalidated,
          clearInvalidReceipt: leaseInvalidated,
        });
      },
      scheduleExit,
    });

    await new Promise<void>((resListen, rejListen) => {
      controlServer!.once("error", rejListen);
      controlServer!.listen(0, "127.0.0.1", () => {
        controlServer!.off("error", rejListen);
        resListen();
      });
    });
    controlPort = (controlServer.address() as AddressInfo).port;
    const record = buildRecord();
    persistSharedBridgeRecord(cfg.homeDir, canonicalStateDir, record);

    reapTimer = startDaemonSessionReaper({
      sessions,
      isShuttingDown: () => shuttingDown,
      maybeShutdownIfIdle: () => maybeShutdownIfIdle(false, false),
      scheduleExit,
    });

    const onTerminationSignal = () => {
      void performFinalCleanup({ forceRelease: false, forceRestore: false }).finally(() => scheduleExit());
    };
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGINT");
    process.once("SIGTERM", onTerminationSignal);
    process.once("SIGINT", onTerminationSignal);

    if (handshakeUrl && handshakeToken) {
      const delivered = await postHandshake(handshakeUrl, handshakeToken, { ok: true, bridge: record, active_window_count: sessions.size });
      if (!delivered) {
        await performFinalCleanup({ forceRelease: false, forceRestore: false });
        scheduleExit();
        await exitDone;
        return 1;
      }
    }

    await exitDone;
    return 0;
  } catch (err) {
    removeSharedBridgeRecord(cfg.homeDir, canonicalStateDir, instanceId);
    lock?.release();
    try { controlServer?.close(); } catch { /* ignore */ }
    return notifyFailure(err);
  }
}
