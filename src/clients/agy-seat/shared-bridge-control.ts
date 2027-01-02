import { randomUUID } from "node:crypto";
import http from "node:http";
import type { SeatClientKind } from "./cli-args";
import {
  bridgeSecretMatches,
  readControlJsonBody,
  sendControlJson,
  serializeBridgeError,
  type AttachedSessionEntry,
} from "./shared-bridge-protocol";
import type {
  SharedBridgeAttachResponse,
  SharedBridgeDetachResponse,
  SharedBridgeHealth,
  SharedBridgeRecord,
} from "./shared-bridge-state";
import {
  BRIDGE_WINDOWS_HANDOFF_MAX_GRACE_MS,
  BRIDGE_WINDOWS_HANDOFF_MIN_GRACE_MS,
} from "./timeouts";

export interface SharedBridgeSwitchResult {
  ok: boolean;
  leaseInvalidated?: boolean;
  error?: unknown;
}

export interface SharedBridgeControlHooks {
  bridgeSecret: string;
  getHealth(): SharedBridgeHealth;
  buildRecord(): SharedBridgeRecord;
  isUnavailable(): { unavailable: boolean; reauthRequired: boolean };
  waitForPendingReacquire(): Promise<void>;
  refreshLeaseIfNeeded?(force: boolean): Promise<SharedBridgeSwitchResult>;
  switchAccountIfNeeded(opts: {
    requestedAccount?: string;
    inviteCode?: string;
    clientKind: SeatClientKind;
  }): Promise<SharedBridgeSwitchResult>;
  ensureDesktopPrepared(clientKind: SeatClientKind): void;
  attachSession(entry: AttachedSessionEntry): number;
  updateSessionChildPid(sessionId: string, childPid: number): void;
  armSessionHandoff?(sessionId: string, graceMs: number): boolean;
  detachSession(opts: {
    sessionId?: string;
    forceRelease: boolean;
    forceRestore: boolean;
  }): Promise<{ remainingSessions: number; shuttingDown: boolean }>;
  shutdownIdle(): Promise<{ closedNow: boolean; activeSessions: number }>;
  forceShutdown(opts: { leaseInvalidated: boolean; reason?: string }): Promise<void>;
  scheduleExit(): void;
}

export function createSharedBridgeControlServer(hooks: SharedBridgeControlHooks): http.Server {
  const sendUnavailable = (res: http.ServerResponse, reauthRequired: boolean) => {
    sendControlJson(res, 410, {
      ok: false,
      code: reauthRequired ? "LEASE_INVALIDATED" : "BRIDGE_SHUTTING_DOWN",
      error: reauthRequired ? "bridge lease invalidated" : "bridge is shutting down",
    });
  };

  return http.createServer((req, res) => {
    void (async () => {
      const hdr = Array.isArray(req.headers["x-tako-bridge-secret"])
        ? req.headers["x-tako-bridge-secret"][0]
        : req.headers["x-tako-bridge-secret"];
      if (!bridgeSecretMatches(hdr, hooks.bridgeSecret)) {
        sendControlJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }
      const urlPath = (req.url ?? "/").split("?")[0];
      const method = (req.method ?? "GET").toUpperCase();

      if (method === "GET" && urlPath === "/health") {
        sendControlJson(res, 200, hooks.getHealth());
        return;
      }

      if (method === "POST" && urlPath === "/attach") {
        await hooks.waitForPendingReacquire();
        const pre = hooks.isUnavailable();
        if (pre.unavailable) {
          sendUnavailable(res, pre.reauthRequired);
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
          refresh_lease?: boolean;
        }>(req);
        const sessionId = (body.session_id || randomUUID()).trim();
        const pid = Number(body.pid || 0);
        const kind = body.client_kind ?? "cli";
        if (!Number.isInteger(pid) || pid <= 0) {
          sendControlJson(res, 400, { ok: false, error: "invalid pid" });
          return;
        }

        if (hooks.refreshLeaseIfNeeded) {
          const rfRes = await hooks.refreshLeaseIfNeeded(Boolean(body.refresh_lease));
          if (!rfRes.ok) {
            if (rfRes.leaseInvalidated) {
              sendUnavailable(res, true);
              return;
            }
            sendControlJson(res, 422, { ok: false, error: serializeBridgeError(rfRes.error) });
            return;
          }
        }

        const swRes = await hooks.switchAccountIfNeeded({
          requestedAccount: body.account_code?.trim(),
          inviteCode: body.invite_code?.trim() || undefined,
          clientKind: kind,
        });
        if (!swRes.ok) {
          if (swRes.leaseInvalidated) {
            sendUnavailable(res, true);
            return;
          }
          sendControlJson(res, 422, { ok: false, error: serializeBridgeError(swRes.error) });
          return;
        }

        const mid = hooks.isUnavailable();
        if (mid.unavailable) {
          sendUnavailable(res, mid.reauthRequired);
          return;
        }
        hooks.ensureDesktopPrepared(kind);
        const post = hooks.isUnavailable();
        if (post.unavailable) {
          sendUnavailable(res, post.reauthRequired);
          return;
        }

        const activeCount = hooks.attachSession({
          sessionId,
          pid,
          clientKind: kind,
          restoreOnExit: Boolean(body.restore_on_exit),
          releaseOnExit: Boolean(body.release_on_exit),
          attachedAt: Date.now(),
        });

        const payload: SharedBridgeAttachResponse = {
          ok: true,
          session_id: sessionId,
          active_window_count: activeCount,
          bridge: hooks.buildRecord(),
        };
        sendControlJson(res, 200, payload);
        return;
      }

      if (method === "POST" && urlPath === "/update-child") {
        const body = await readControlJsonBody<{
          session_id?: string;
          child_pid?: number;
          handoff_grace_ms?: number;
        }>(req);
        let handoffArmed = false;
        if (body.session_id && typeof body.child_pid === "number" && body.child_pid > 0) {
          hooks.updateSessionChildPid(body.session_id, body.child_pid);
        }
        if (
          body.session_id &&
          typeof body.handoff_grace_ms === "number" &&
          Number.isFinite(body.handoff_grace_ms) &&
          body.handoff_grace_ms > 0 &&
          hooks.armSessionHandoff
        ) {
          const clampedGrace = Math.min(
            BRIDGE_WINDOWS_HANDOFF_MAX_GRACE_MS,
            Math.max(BRIDGE_WINDOWS_HANDOFF_MIN_GRACE_MS, Math.round(body.handoff_grace_ms)),
          );
          handoffArmed = hooks.armSessionHandoff(body.session_id, clampedGrace);
        }
        sendControlJson(res, 200, { ok: true, ...(handoffArmed ? { handoff_armed: true } : {}) });
        return;
      }

      if (method === "POST" && urlPath === "/detach") {
        const body = await readControlJsonBody<{
          session_id?: string;
          force_restore?: boolean;
          force_release?: boolean;
        }>(req);
        const result = await hooks.detachSession({
          sessionId: body.session_id,
          forceRelease: Boolean(body.force_release),
          forceRestore: Boolean(body.force_restore),
        });
        const payload: SharedBridgeDetachResponse = {
          ok: true,
          remaining_sessions: result.remainingSessions,
          shutting_down: result.shuttingDown,
        };
        sendControlJson(res, 200, payload);
        if (result.shuttingDown) hooks.scheduleExit();
        return;
      }

      if (method === "POST" && urlPath === "/shutdown") {
        const body = await readControlJsonBody<{
          force?: boolean;
          lease_invalidated?: boolean;
          reason?: string;
        }>(req).catch(() => ({} as { force?: boolean; lease_invalidated?: boolean; reason?: string }));
        if (body.force) {
          await hooks.forceShutdown({
            leaseInvalidated: Boolean(body.lease_invalidated),
            reason: body.reason,
          });
          sendControlJson(res, 200, { ok: true, active_sessions: 0, shutting_down: true });
          hooks.scheduleExit();
          return;
        }
        const idle = await hooks.shutdownIdle();
        sendControlJson(res, 200, {
          ok: idle.closedNow,
          active_sessions: idle.activeSessions,
          shutting_down: idle.closedNow,
        });
        if (idle.closedNow) hooks.scheduleExit();
        return;
      }

      sendControlJson(res, 404, { ok: false, error: "not found" });
    })().catch((err) => {
      if (!res.headersSent) sendControlJson(res, 500, { ok: false, error: serializeBridgeError(err) });
    });
  });
}
