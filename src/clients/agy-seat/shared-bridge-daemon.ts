import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SeatBridgeEngine } from "./bridge-engine";
import { gatewayClientKind } from "./cli-args";
import { desktopSeatHook } from "./desktop";
import { canonicalizeSeatPath, sha256Hex } from "./fs-util";
import { acquireSeat, buildDeviceFingerprint } from "./gateway-client";
import { computeSeatOwnerHash } from "./ownership";
import { normalizeClientOs } from "./platform";
import { acquireSeatLock, isPidAlive, validateSessionContinuity } from "./session";
import { createSharedBridgeControlServer } from "./shared-bridge-control";
import {
  applyLeaseToLocalState,
  BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS,
  createOnDemandLeaseGuard,
  finalizeBridgeLocalResources,
  isLeaseInvalidationGatewayError,
  syncSeatReceiptAccount,
  verifyBridgeLeaseWithGateway,
} from "./shared-bridge-lease";
import {
  consumeDaemonBootstrapEnv,
  isSessionAlive,
  postHandshake,
  serializeBridgeError,
  startDaemonSessionReaper,
  type AttachedSessionEntry,
  type DaemonInitConfig,
} from "./shared-bridge-protocol";
import {
  buildSharedBridgeHealthSnapshot,
  buildSharedBridgeRecordSnapshot,
} from "./shared-bridge-record";
import { installDaemonPipeErrorGuards } from "./shared-bridge-spawn";
import {
  persistSharedBridgeRecord,
  readStickySharedBridgePort,
  removeSharedBridgeRecord,
  withSeatCoordLock,
} from "./shared-bridge-state";
import { migrateLegacySeatState } from "./state-store";
import type { PlaceholderWriteResult } from "./storage";
import { RESIDENT_RENEW_INTERVAL_MS } from "./timeouts";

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
  migrateLegacySeatState(cfg.homeDir, canonicalStateDir);
  const ownerHash = computeSeatOwnerHash(canonicalStateDir, cfg.homeDir);
  const gatewayHash = sha256Hex(cfg.gatewayUrl.replace(/\/+$/, ""));
  const identityHash = sha256Hex(takoToken);
  const gwClientKind = gatewayClientKind(cfg.clientKind);
  const deviceFp = buildDeviceFingerprint(cfg.homeDir);

  let lock: ReturnType<typeof acquireSeatLock> | null = null;
  let controlServer: http.Server | null = null;
  let engine: SeatBridgeEngine | null = null;
  let injected = false;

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
    const initialLease = await acquireSeat(cfg.gatewayUrl, takoToken, {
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

    let desktopPrepared = false;
    let bootstrapped = false;
    let lastAccountEmail = initialLease.account_email;
    let reauthRequired = false;
    let reauthReason: string | undefined;
    let reauthAt: string | undefined;
    let pendingRestoreOnExit = cfg.restoreOnExit;
    let pendingReleaseOnExit = cfg.releaseOnExit;
    let controlPort = 0;
    let tokResult: PlaceholderWriteResult;
    const startedAt = new Date().toISOString();

    const sessions = new Map<string, AttachedSessionEntry>([[
      cfg.initialSessionId,
      {
        sessionId: cfg.initialSessionId,
        pid: cfg.initialPid,
        clientKind: cfg.clientKind,
        restoreOnExit: cfg.restoreOnExit,
        releaseOnExit: cfg.releaseOnExit,
        attachedAt: Date.now(),
      },
    ]]);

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

    const buildRecord = () =>
      buildSharedBridgeRecordSnapshot({
        instanceId, ownerHash, canonicalStateDir, backupStateDir, gatewayHash, identityHash,
        deviceFp, bridgeSecret, startedAt, controlPort,
        personalBackedUp: tokResult.personalBackedUp, desktopPrepared, engine: engine!,
      });

    const persistRecord = () => {
      if (!engine || engine.isShuttingDown || reauthRequired || controlPort <= 0) return;
      try { persistSharedBridgeRecord(cfg.homeDir, canonicalStateDir, buildRecord()); } catch { /* best effort */ }
    };

    const performFinalCleanup = async (opts?: {
      forceRelease?: boolean;
      forceRestore?: boolean;
      skipRelease?: boolean;
      clearInvalidReceipt?: boolean;
    }): Promise<void> => {
      if (!engine) return;
      await engine.shutdown(async () => {
        if (reapTimer) {
          clearInterval(reapTimer);
          reapTimer = null;
        }
        removeSharedBridgeRecord(cfg.homeDir, canonicalStateDir, instanceId);
        const cur = engine!.currentLease;
        await finalizeBridgeLocalResources({
          homeDir: cfg.homeDir,
          backupStateDir,
          gatewayUrl: cfg.gatewayUrl,
          takoToken,
          leaseToken: cur?.leaseToken ?? initialLease.lease_token,
          leaseTokenHash: cur?.leaseTokenHash ?? sha256Hex(initialLease.lease_token),
          shouldRelease: !opts?.skipRelease && Boolean(pendingReleaseOnExit || opts?.forceRelease),
          shouldRestore: Boolean(pendingRestoreOnExit || opts?.forceRestore),
          clearInvalidReceipt: Boolean(opts?.clearInvalidReceipt),
          desktopHook: desktopSeatHook,
        });
        lock?.release();
        lock = null;
      });
    };

    const invalidateAndExit = async (reason: string, deferCloseMs = 0): Promise<void> => {
      if (!reauthRequired) {
        reauthRequired = true;
        reauthReason = reason;
        reauthAt = new Date().toISOString();
      }
      removeSharedBridgeRecord(cfg.homeDir, canonicalStateDir, instanceId);
      if (deferCloseMs > 0) await new Promise<void>((r) => setTimeout(r, deferCloseMs));
      await performFinalCleanup({ skipRelease: true, forceRestore: true, clearInvalidReceipt: true });
      scheduleExit();
    };

    const leaseGuard = createOnDemandLeaseGuard({
      gatewayUrl: cfg.gatewayUrl,
      token: takoToken,
      initialExpiresAt: initialLease.expires_at,
      getCurrentLeaseId: () => engine?.currentLease?.leaseId ?? initialLease.lease_id,
      isUnavailable: () => Boolean(engine?.isShuttingDown || reauthRequired),
      getReacquireInFlight: () => engine?.pendingReacquire ?? null,
      triggerReacquire: (reason) => engine!.ensureLease({ force: true, invalidateCurrent: true, reason }),
    });

    let lastAcquireError: unknown;
    const stickyPort = readStickySharedBridgePort(cfg.homeDir);

    engine = new SeatBridgeEngine({
      homeDir: cfg.homeDir,
      stateDir: canonicalStateDir,
      gatewayUrl: cfg.gatewayUrl,
      clientKind: gwClientKind,
      clientOs: normalizeClientOs(),
      deviceFingerprint: deviceFp,
      accountCode: cfg.accountCode,
      autoSwitch: requestedAutoSwitch,
      clientAutoSwitch: true,
      bindPort: stickyPort,
      readToken: () => takoToken,
      readInvite: () => cfg.inviteCode ?? "",
      reacquireMode: "window",
      beforeForward: () => leaseGuard.beforeForward(),
      onAcquireError: (err) => {
        lastAcquireError = err;
      },
      onLeaseApplied: (nextLease, state) => {
        if (!bootstrapped) return;
        tokResult = applyLeaseToLocalState({
          homeDir: cfg.homeDir,
          backupStateDir,
          gatewayUrl: cfg.gatewayUrl,
          takoToken,
          clientKind: gwClientKind,
          deviceFingerprint: deviceFp,
          lease: nextLease,
          prepareDesktop: desktopPrepared && nextLease.account_email !== lastAccountEmail,
          desktopHook: desktopSeatHook,
        });
        lastAccountEmail = nextLease.account_email;
        leaseGuard.resetExpiry(state.expiresAt);
        reauthRequired = false;
        reauthReason = undefined;
        reauthAt = undefined;
        persistRecord();
      },
      onInvalidated: (reason) => {
        void invalidateAndExit(reason, 30);
      },
      onAccountChanged: (_prev, nextAcc) => {
        syncSeatReceiptAccount(cfg.homeDir, nextAcc);
        persistRecord();
      },
      onAutoSwitchComplete: ({ ok }) => {
        if (ok) persistRecord();
      },
    });

    try {
      const wantDesktop = desktopSeatHook.isDesktopClient(cfg.clientKind);
      tokResult = applyLeaseToLocalState({
        homeDir: cfg.homeDir,
        backupStateDir,
        gatewayUrl: cfg.gatewayUrl,
        takoToken,
        clientKind: gwClientKind,
        deviceFingerprint: deviceFp,
        lease: initialLease,
        prepareDesktop: wantDesktop,
        desktopHook: desktopSeatHook,
      });
      injected = true;
      desktopPrepared = wantDesktop;
      engine.applyAcquireResponse(initialLease);
      bootstrapped = true;
      await engine.startBridge();
    } catch (setupErr) {
      await engine.shutdown().catch(() => {});
      await finalizeBridgeLocalResources({
        homeDir: cfg.homeDir,
        backupStateDir,
        gatewayUrl: cfg.gatewayUrl,
        takoToken,
        leaseToken: initialLease.lease_token,
        leaseTokenHash: sha256Hex(initialLease.lease_token),
        shouldRelease: true,
        shouldRestore: injected,
        clearInvalidReceipt: false,
        desktopHook: desktopSeatHook,
      });
      throw setupErr;
    }

    const maybeShutdownIfIdle = async (forceRelease = false, forceRestore = false): Promise<boolean> =>
      withSeatCoordLock(cfg.homeDir, async () => {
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

    controlServer = createSharedBridgeControlServer({
      bridgeSecret,
      buildRecord,
      getHealth: () =>
        buildSharedBridgeHealthSnapshot({
          record: buildRecord(),
          engine: engine!,
          reauthRequired,
          reauthReason,
          reauthAt,
          activeSessions: sessions.size,
          managedChildPids: [...sessions.values()]
            .map((s) => s.childPid)
            .filter((p): p is number => typeof p === "number" && p > 0 && isPidAlive(p)),
        }),
      isUnavailable: () => ({ unavailable: engine!.isShuttingDown || reauthRequired, reauthRequired }),
      waitForPendingReacquire: async () => {
        const inflight = engine!.pendingReacquire;
        if (!inflight) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          inflight.catch(() => false),
          new Promise<void>((r) => { timer = setTimeout(r, BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS); timer.unref?.(); }),
        ]).finally(() => { if (timer) clearTimeout(timer); });
      },
      refreshLeaseIfNeeded: async (force) => {
        if (!force && engine!.isLeaseReady()) return { ok: true };
        lastAcquireError = undefined;
        const ok = await engine!.ensureLease({
          force: true,
          invalidateCurrent: true,
          reason: "attach_refresh",
          retryOn409: true,
        });
        if (ok) {
          persistRecord();
          return { ok: true };
        }
        return {
          ok: false,
          leaseInvalidated: Boolean(reauthRequired || engine!.isShuttingDown),
          error: lastAcquireError ?? new Error("刷新坐席租约失败"),
        };
      },
      switchAccountIfNeeded: async ({ requestedAccount, inviteCode, clientKind }) => {
        const currentAcc = engine!.currentLease?.accountCode ?? "";
        if (!requestedAccount || requestedAccount.toLowerCase() === "auto" || requestedAccount.toLowerCase() === currentAcc.toLowerCase()) {
          return { ok: true };
        }
        try {
          await engine!.switchAccount({
            targetAccount: requestedAccount,
            clientKind: gatewayClientKind(clientKind),
            inviteCode,
            requireActualSwitch: false,
          });
          persistRecord();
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
        if (desktopSeatHook.isDesktopClient(kind) && !desktopPrepared) {
          desktopSeatHook.prepareAppStorage(cfg.homeDir, backupStateDir, engine!.currentLease?.accountEmail ?? "", true);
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
      updateSessionChildPid: (sessionId, childPid, detached) => {
        const entry = sessions.get(sessionId);
        if (!entry) return false;
        entry.childPid = childPid;
        if (detached) entry.detached = true;
        return true;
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
        const closedNow = sessions.size === 0 ? await maybeShutdownIfIdle(forceRelease, forceRestore) : false;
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
      isShuttingDown: () => engine!.isShuttingDown,
      maybeShutdownIfIdle: () => maybeShutdownIfIdle(false, false),
      scheduleExit,
    });

    // Keep gateway lease warm while live `agy` windows remain open so 30m reading/thinking pauses
    // never reap an active desktop/CLI session mid-conversation.
    engine.registerInterval(() => {
      if (engine!.isShuttingDown || reauthRequired || engine!.pendingReacquire) return;
      const hasLiveWindow = [...sessions.values()].some((entry) => isSessionAlive(entry));
      if (!hasLiveWindow) return;
      const cur = engine!.currentLease;
      if (!cur) return;
      const expMs = Date.parse(cur.expiresAt);
      if (Number.isFinite(expMs) && expMs - Date.now() <= 15 * 60_000) {
        void engine!.ensureLease({ force: true, invalidateCurrent: false, reason: "active_session_renew" });
        return;
      }
      void verifyBridgeLeaseWithGateway({
        gatewayUrl: cfg.gatewayUrl,
        token: takoToken,
        leaseId: cur.leaseId,
      }).then((st) => {
        if (engine!.isShuttingDown || reauthRequired || engine!.pendingReacquire) return;
        if (st.state === "inactive") {
          void engine!.ensureLease({ force: true, invalidateCurrent: true, reason: "active_session_keepalive" });
        }
      });
    }, RESIDENT_RENEW_INTERVAL_MS);

    engine.attachSignals(() => {
      void performFinalCleanup({ forceRelease: false, forceRestore: false }).finally(() => scheduleExit());
    }, { once: true });

    if (handshakeUrl && handshakeToken) {
      const delivered = await postHandshake(handshakeUrl, handshakeToken, {
        ok: true,
        bridge: record,
        active_window_count: sessions.size,
      });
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
