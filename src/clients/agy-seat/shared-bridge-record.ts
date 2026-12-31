import type { SeatBridgeEngine } from "./bridge-engine";
import {
  currentBridgeCliVersion,
  type SharedBridgeHealth,
  type SharedBridgeRecord,
} from "./shared-bridge-state";

export interface SharedBridgeRecordContext {
  instanceId: string;
  ownerHash: string;
  canonicalStateDir: string;
  backupStateDir?: string;
  gatewayHash: string;
  identityHash: string;
  deviceFp: string;
  bridgeSecret: string;
  startedAt: string;
  controlPort: number;
  personalBackedUp: boolean;
  desktopPrepared: boolean;
  engine: SeatBridgeEngine;
}

export function buildSharedBridgeRecordSnapshot(ctx: SharedBridgeRecordContext): SharedBridgeRecord {
  const cliVersion = currentBridgeCliVersion();
  const cur = ctx.engine.currentLease!;
  return {
    version: 1,
    ...(cliVersion ? { cli_version: cliVersion } : {}),
    instance_id: ctx.instanceId,
    pid: process.pid,
    owner: ctx.ownerHash,
    state_dir: ctx.canonicalStateDir,
    ...(ctx.backupStateDir ? { backup_state_dir: ctx.backupStateDir } : {}),
    gateway: ctx.gatewayHash,
    identity: ctx.identityHash,
    device_fingerprint: ctx.deviceFp,
    proxy_url: ctx.engine.proxyUrl,
    control_port: ctx.controlPort,
    bridge_secret: ctx.bridgeSecret,
    ca_cert_path: ctx.engine.ca.certPath,
    ca_bundle_path: ctx.engine.ca.bundlePath,
    lease_id: cur.leaseId,
    lease_token_hash: cur.leaseTokenHash,
    account_code: cur.accountCode,
    account_email: cur.accountEmail,
    slot_no: cur.slotNo,
    max_seats: cur.maxSeats,
    auto_switch: cur.autoSwitchEnabled,
    remain_cny: cur.remainCny,
    personal_backed_up: ctx.personalBackedUp,
    desktop_prepared: ctx.desktopPrepared,
    started_at: ctx.startedAt,
  };
}

export function buildSharedBridgeHealthSnapshot(opts: {
  record: SharedBridgeRecord;
  engine: SeatBridgeEngine;
  reauthRequired: boolean;
  reauthReason?: string;
  reauthAt?: string;
  activeSessions: number;
  managedChildPids?: number[];
}): SharedBridgeHealth {
  const healthy = !opts.engine.isShuttingDown && !opts.reauthRequired;
  const startedRefresh = opts.engine.pendingReacquireStartedAt;
  return {
    ok: healthy,
    ready: healthy,
    shutting_down: opts.engine.isShuttingDown,
    lease_valid: !opts.reauthRequired,
    lease_refreshing: Boolean(opts.engine.pendingReacquire),
    ...(startedRefresh ? { lease_refresh_started_at: startedRefresh } : {}),
    reauth_required: opts.reauthRequired,
    ...(opts.reauthReason ? { reauth_reason: opts.reauthReason } : {}),
    ...(opts.reauthAt ? { reauth_at: opts.reauthAt } : {}),
    ...opts.record,
    active_sessions: opts.activeSessions,
    ...(opts.managedChildPids ? { managed_child_pids: opts.managedChildPids } : {}),
  };
}
