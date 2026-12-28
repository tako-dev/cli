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
  switchSeat,
  verifySwitchReceipt,
} from "./gateway-client";
import { canonicalizeSeatPath, computeSeatOwnerHash } from "./ownership";
import {
  acquireSeatLock,
  buildSeatReceipt,
  classifyUpstreamStatus,
  clearSeatReceipt,
  readSeatReceipt,
  validateSessionContinuity,
  writeSeatReceipt,
} from "./session";
import {
  applyCloudInstallationId,
  prepareDesktopAppStorage,
  restorePersonalOrClearPlaceholder,
  sha256Hex,
  writePlaceholderTokens,
} from "./tokens";
import { gatewayClientKind, normalizeClientOs, type SeatClientKind } from "./cli-args";
import {
  persistSharedBridgeRecord,
  removeSharedBridgeRecord,
  withSeatCoordLock,
  type SharedBridgeAttachResponse,
  type SharedBridgeDetachResponse,
  type SharedBridgeHealth,
  type SharedBridgeRecord,
} from "./shared-bridge-state";
import {
  bridgeSecretMatches,
  DAEMON_CONFIG_ENV,
  DAEMON_HANDSHAKE_TOKEN_ENV,
  DAEMON_HANDSHAKE_URL_ENV,
  DAEMON_REAP_INTERVAL_ENV,
  DAEMON_TOKEN_ENV,
  isSessionAlive,
  postHandshake,
  readControlJsonBody,
  sendControlJson,
  serializeBridgeError,
  type AttachedSessionEntry,
  type DaemonInitConfig,
} from "./shared-bridge-protocol";

export async function runSharedBridgeDaemon(): Promise<number> {
  const rawConfig = process.env[DAEMON_CONFIG_ENV] ?? "";
  const takoToken = process.env[DAEMON_TOKEN_ENV] ?? "";
  const handshakeUrl = process.env[DAEMON_HANDSHAKE_URL_ENV] ?? "";
  const handshakeToken = process.env[DAEMON_HANDSHAKE_TOKEN_ENV] ?? "";

  delete process.env[DAEMON_CONFIG_ENV];
  delete process.env[DAEMON_TOKEN_ENV];
  delete process.env[DAEMON_HANDSHAKE_URL_ENV];
  delete process.env[DAEMON_HANDSHAKE_TOKEN_ENV];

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

    leaseToken = lease.lease_token;
    const leaseTokenHash = sha256Hex(leaseToken);
    const autoSwitchEnabled = requestedAutoSwitch && lease.auto_switch !== false;
    let currentAccount = lease.account_code;
    let currentSlotNo = lease.slot_no;
    let desktopPrepared = false;
    let switchInFlight: Promise<void> | null = null;
    let shuttingDown = false;
    let shutdownPromise: Promise<void> | null = null;
    let pendingRestoreOnExit = cfg.restoreOnExit;
    let pendingReleaseOnExit = cfg.releaseOnExit;

    const sessions = new Map<string, AttachedSessionEntry>([[
      cfg.initialSessionId,
      { sessionId: cfg.initialSessionId, pid: cfg.initialPid, clientKind: cfg.clientKind, restoreOnExit: cfg.restoreOnExit, releaseOnExit: cfg.releaseOnExit, attachedAt: Date.now() },
    ]]);

    const syncReceiptAccount = (accountCode: string) => {
      try {
        const cur = readSeatReceipt(cfg.homeDir);
        if (cur) writeSeatReceipt(cfg.homeDir, { ...cur, account_code: accountCode });
      } catch { /* best-effort receipt sync */ }
    };

    const startedAt = new Date().toISOString();
    let controlPort = 0;
    let tokResult: ReturnType<typeof writePlaceholderTokens>;
    let ca: SeatLocalCA;

    const buildRecord = (): SharedBridgeRecord => ({
      version: 1, instance_id: instanceId, pid: process.pid, owner: ownerHash,
      state_dir: canonicalStateDir, gateway: gatewayHash, identity: identityHash,
      device_fingerprint: deviceFp, proxy_url: bridge!.proxyUrl, control_port: controlPort,
      bridge_secret: bridgeSecret, ca_cert_path: ca.certPath, ca_bundle_path: ca.bundlePath,
      lease_id: lease.lease_id, lease_token_hash: leaseTokenHash, account_code: currentAccount,
      account_email: lease.account_email, slot_no: currentSlotNo, max_seats: lease.max_seats,
      auto_switch: autoSwitchEnabled, remain_cny: lease.remain_cny,
      personal_backed_up: tokResult.personalBackedUp, desktop_prepared: desktopPrepared,
      started_at: startedAt,
    });

    const persistRecord = () => {
      if (shuttingDown || !bridge || controlPort <= 0) return;
      try { persistSharedBridgeRecord(cfg.homeDir, canonicalStateDir, buildRecord()); } catch { /* best effort */ }
    };

    const handleBridgeStatus = (ev: BridgeStatusEvent) => {
      const hdrAccount = (ev.headers["x-tako-seat-account"] ?? "").trim();
      if (hdrAccount && hdrAccount.toLowerCase() !== currentAccount.toLowerCase()) {
        currentAccount = hdrAccount;
        syncReceiptAccount(hdrAccount);
        persistRecord();
      }
      if (ev.statusCode >= 200 && ev.statusCode < 300) return;
      const { event: evName, canSwitch } = classifyUpstreamStatus(ev);
      if (!evName || !canSwitch || !autoSwitchEnabled || switchInFlight) return;
      const fromAcc = currentAccount;
      switchInFlight = (async () => {
        try {
          const resp = await switchSeat(cfg.gatewayUrl, takoToken, {
            provider: "gemini",
            account_code: "auto",
            client_kind: gwClientKind,
            device_fingerprint: deviceFp,
            lease_token: leaseToken,
            from_account_code: fromAcc,
          });
          const verified = verifySwitchReceipt(resp, {
            provider: "gemini",
            expectedLeaseId: lease.lease_id,
            fromAccountCode: fromAcc,
            requireActualSwitch: true,
          });
          currentAccount = verified.accountCode;
          if (resp.lease?.slot_no) currentSlotNo = resp.lease.slot_no;
          syncReceiptAccount(verified.accountCode);
          persistRecord();
        } catch {
          // keep shared bridge alive for active windows
        }
      })().finally(() => {
        switchInFlight = null;
      });
    };

    try {
      writeSeatReceipt(
        cfg.homeDir,
        buildSeatReceipt({
          stateDir: backupStateDir,
          homeDir: cfg.homeDir,
          gatewayUrl: cfg.gatewayUrl,
          leaseToken,
          takoToken,
          clientKind: gwClientKind,
          deviceFingerprint: deviceFp,
          leaseId: lease.lease_id,
          accountCode: lease.account_code,
        }),
      );
      tokResult = writePlaceholderTokens(cfg.homeDir, backupStateDir, leaseToken, lease.account_email);
      injected = true;
      applyCloudInstallationId(cfg.homeDir, backupStateDir, lease.installation_id);
      if (cfg.clientKind === "hub" || cfg.clientKind === "ide") {
        prepareDesktopAppStorage(cfg.homeDir, backupStateDir, lease.account_email, true);
        desktopPrepared = true;
      }
      ca = SeatLocalCA.loadOrCreate(join(canonicalStateDir, "ca"));
      bridge = await startSeatLocalBridge({
        gatewayUrl: cfg.gatewayUrl,
        leaseToken,
        ca,
        onStatus: handleBridgeStatus,
      });
    } catch (setupErr) {
      if (bridge) await bridge.close().catch(() => {});
      let released = false;
      try {
        const rel = await releaseSeat(cfg.gatewayUrl, takoToken, { leaseToken, provider: "gemini" });
        released = Boolean(rel.ok && rel.released);
      } catch { released = false; }
      if (injected) {
        try { restorePersonalOrClearPlaceholder(cfg.homeDir, backupStateDir); } catch { /* best-effort */ }
      }
      if (released) {
        try { clearSeatReceipt(cfg.homeDir); } catch { /* ignore */ }
      }
      throw setupErr;
    }

    let exitResolve: (() => void) | null = null;
    const exitDone = new Promise<void>((r) => {
      exitResolve = r;
    });
    let reapTimer: ReturnType<typeof setInterval> | null = null;

    const performFinalCleanup = async (forceRelease = false, forceRestore = false): Promise<void> => {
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
        let releaseSucceeded = false;
        if (pendingReleaseOnExit || forceRelease) {
          try {
            const rel = await releaseSeat(cfg.gatewayUrl, takoToken, { leaseToken, provider: "gemini" });
            releaseSucceeded = Boolean(rel.ok && rel.released);
          } catch {
            releaseSucceeded = false;
          }
        }
        if (pendingRestoreOnExit || forceRestore) {
          try {
            restorePersonalOrClearPlaceholder(cfg.homeDir, backupStateDir);
          } catch {
            // best-effort restore
          }
        }
        if (releaseSucceeded) {
          try {
            clearSeatReceipt(cfg.homeDir);
          } catch {
            // ignore
          }
        }
        lock?.release();
        lock = null;
      })();
      return shutdownPromise;
    };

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
        await performFinalCleanup(forceRelease, forceRestore);
        return true;
      });
    };

    const scheduleExit = () => {
      setTimeout(() => {
        const srv = controlServer as (http.Server & { closeAllConnections?: () => void }) | null;
        try {
          srv?.closeAllConnections?.();
        } catch {
          // ignore
        }
        controlServer?.close(() => exitResolve?.());
        setTimeout(() => exitResolve?.(), 200).unref?.();
      }, 25).unref?.();
    };

    controlServer = http.createServer((req, res) => {
      void (async () => {
        const hdr = Array.isArray(req.headers["x-tako-bridge-secret"])
          ? req.headers["x-tako-bridge-secret"][0]
          : req.headers["x-tako-bridge-secret"];
        if (!bridgeSecretMatches(hdr, bridgeSecret)) {
          sendControlJson(res, 401, { ok: false, error: "unauthorized" });
          return;
        }
        const urlPath = (req.url ?? "/").split("?")[0];
        const method = (req.method ?? "GET").toUpperCase();

        if (method === "GET" && urlPath === "/health") {
          const rec = buildRecord();
          const health: SharedBridgeHealth = {
            ok: !shuttingDown,
            ready: !shuttingDown,
            shutting_down: shuttingDown,
            ...rec,
            active_sessions: sessions.size,
          };
          sendControlJson(res, 200, health);
          return;
        }

        if (method === "POST" && urlPath === "/attach") {
          if (shuttingDown) {
            sendControlJson(res, 410, { ok: false, code: "BRIDGE_SHUTTING_DOWN", error: "bridge is shutting down" });
            return;
          }
          const body = await readControlJsonBody<{
            session_id?: string;
            pid?: number;
            client_kind?: SeatClientKind;
            account_code?: string;
            invite_code?: string;
            restore_on_exit?: boolean;
            release_on_exit?: boolean;
          }>(req);
          const sessionId = (body.session_id || randomUUID()).trim();
          const pid = Number(body.pid || 0);
          const kind = body.client_kind ?? "cli";
          if (!Number.isInteger(pid) || pid <= 0) {
            sendControlJson(res, 400, { ok: false, error: "invalid pid" });
            return;
          }

          const requestedAccount = body.account_code?.trim();
          if (
            requestedAccount &&
            requestedAccount.toLowerCase() !== "auto" &&
            requestedAccount.toLowerCase() !== currentAccount.toLowerCase()
          ) {
            try {
              const sw = await switchSeat(cfg.gatewayUrl, takoToken, {
                provider: "gemini",
                account_code: requestedAccount,
                client_kind: gatewayClientKind(kind),
                device_fingerprint: deviceFp,
                lease_token: leaseToken,
                from_account_code: currentAccount,
                invite_code: body.invite_code?.trim() || undefined,
              });
              const verified = verifySwitchReceipt(sw, {
                provider: "gemini",
                expectedLeaseId: lease.lease_id,
                fromAccountCode: currentAccount,
                requireActualSwitch: false,
              });
              currentAccount = verified.accountCode;
              if (sw.lease?.slot_no) currentSlotNo = sw.lease.slot_no;
              syncReceiptAccount(currentAccount);
              persistRecord();
            } catch (swErr) {
              sendControlJson(res, 422, { ok: false, error: serializeBridgeError(swErr) });
              return;
            }
          }

          if (shuttingDown) {
            sendControlJson(res, 410, { ok: false, code: "BRIDGE_SHUTTING_DOWN", error: "bridge is shutting down" });
            return;
          }
          if ((kind === "hub" || kind === "ide") && !desktopPrepared) {
            prepareDesktopAppStorage(cfg.homeDir, backupStateDir, lease.account_email, true);
            desktopPrepared = true;
            persistRecord();
          }
          if (shuttingDown) {
            sendControlJson(res, 410, { ok: false, code: "BRIDGE_SHUTTING_DOWN", error: "bridge is shutting down" });
            return;
          }
          sessions.set(sessionId, {
            sessionId,
            pid,
            clientKind: kind,
            restoreOnExit: Boolean(body.restore_on_exit),
            releaseOnExit: Boolean(body.release_on_exit),
            attachedAt: Date.now(),
          });
          pendingRestoreOnExit = pendingRestoreOnExit || Boolean(body.restore_on_exit);
          pendingReleaseOnExit = pendingReleaseOnExit || Boolean(body.release_on_exit);

          const payload: SharedBridgeAttachResponse = {
            ok: true,
            session_id: sessionId,
            active_window_count: sessions.size,
            bridge: buildRecord(),
          };
          sendControlJson(res, 200, payload);
          return;
        }

        if (method === "POST" && urlPath === "/update-child") {
          const body = await readControlJsonBody<{ session_id?: string; child_pid?: number }>(req);
          const entry = body.session_id ? sessions.get(body.session_id) : undefined;
          if (entry && typeof body.child_pid === "number" && body.child_pid > 0) {
            entry.childPid = body.child_pid;
          }
          sendControlJson(res, 200, { ok: true });
          return;
        }

        if (method === "POST" && urlPath === "/detach") {
          const body = await readControlJsonBody<{
            session_id?: string;
            force_restore?: boolean;
            force_release?: boolean;
          }>(req);
          if (body.session_id) {
            const removed = sessions.get(body.session_id);
            if (removed) {
              pendingRestoreOnExit = pendingRestoreOnExit || removed.restoreOnExit;
              pendingReleaseOnExit = pendingReleaseOnExit || removed.releaseOnExit;
              sessions.delete(body.session_id);
            }
          }
          let closedNow = false;
          if (sessions.size === 0) {
            closedNow = await maybeShutdownIfIdle(Boolean(body.force_release), Boolean(body.force_restore));
          }
          const payload: SharedBridgeDetachResponse = {
            ok: true,
            remaining_sessions: sessions.size,
            shutting_down: closedNow,
          };
          sendControlJson(res, 200, payload);
          if (closedNow) scheduleExit();
          return;
        }

        if (method === "POST" && urlPath === "/shutdown") {
          const closedNow = await maybeShutdownIfIdle(false, false);
          sendControlJson(res, 200, { ok: closedNow, active_sessions: sessions.size, shutting_down: closedNow });
          if (closedNow) scheduleExit();
          return;
        }

        sendControlJson(res, 404, { ok: false, error: "not found" });
      })().catch((err) => {
        if (!res.headersSent) sendControlJson(res, 500, { ok: false, error: serializeBridgeError(err) });
      });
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

    const reapMsRaw = Number(process.env[DAEMON_REAP_INTERVAL_ENV] ?? "");
    const reapIntervalMs = Number.isFinite(reapMsRaw) && reapMsRaw >= 30 ? reapMsRaw : 2_000;
    let reaping = false;
    reapTimer = setInterval(() => {
      if (reaping || shuttingDown) return;
      let anyDead = false;
      for (const entry of sessions.values()) {
        if (!isSessionAlive(entry)) {
          anyDead = true;
          break;
        }
      }
      if (!anyDead && sessions.size > 0) return;
      reaping = true;
      void maybeShutdownIfIdle(false, false)
        .then((closedNow) => {
          if (closedNow) scheduleExit();
        })
        .catch(() => {})
        .finally(() => {
          reaping = false;
        });
    }, reapIntervalMs);
    reapTimer.unref?.();

    const onTerminationSignal = () => {
      void performFinalCleanup(false, false).finally(() => scheduleExit());
    };
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGINT");
    process.once("SIGTERM", onTerminationSignal);
    process.once("SIGINT", onTerminationSignal);

    if (handshakeUrl && handshakeToken) {
      const delivered = await postHandshake(handshakeUrl, handshakeToken, { ok: true, bridge: record, active_window_count: sessions.size });
      if (!delivered) {
        await performFinalCleanup(false, false);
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
    if (controlServer) {
      try {
        controlServer.close();
      } catch {
        // ignore
      }
    }
    return notifyFailure(err);
  }
}
