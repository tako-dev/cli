import type { BridgeStatusEvent } from "./bridge";
import { LEASE_INVALID_MARKERS } from "./constants";
import type { AcquireSeatResponse } from "./gateway-client";
import type { UpstreamClassification } from "./session";

/**
 * Registers named SIGTERM / SIGINT listeners and returns a detach function that removes
 * ONLY those exact listeners — never calling `process.removeAllListeners`.
 */
export function attachNamedSignalHandlers(
  onSignal: (sig: "SIGTERM" | "SIGINT") => void,
  opts?: { once?: boolean },
): () => void {
  const onSigTerm = () => onSignal("SIGTERM");
  const onSigInt = () => onSignal("SIGINT");
  if (opts?.once) {
    process.once("SIGTERM", onSigTerm);
    process.once("SIGINT", onSigInt);
  } else {
    process.on("SIGTERM", onSigTerm);
    process.on("SIGINT", onSigInt);
  }
  return () => {
    process.off("SIGTERM", onSigTerm);
    process.off("SIGINT", onSigInt);
  };
}

export function hasLeaseInvalidMarker(ev: BridgeStatusEvent): boolean {
  if (ev.statusCode !== 401 && ev.statusCode !== 503) return false;
  const errCode = (ev.headers?.["x-tako-seat-error-code"] ?? "").toUpperCase();
  const bodyUpper = (ev.body ?? "").toUpperCase();
  return LEASE_INVALID_MARKERS.some((m) => errCode.includes(m) || bodyUpper.includes(m));
}

export interface EngineLeaseSnapshot {
  leaseId: number;
  leaseToken: string;
  leaseTokenHash: string;
  accountCode: string;
  accountEmail: string;
  accountTier?: string;
  remainingQuotaPct?: number;
  slotNo: number;
  maxSeats?: number;
  autoSwitchEnabled: boolean;
  remainCny: number;
  expiresAt: string;
}

export interface SeatBridgeEngineOptions {
  homeDir: string;
  stateDir: string;
  gatewayUrl: string;
  clientKind: string;
  clientOs: string;
  deviceFingerprint: string;
  accountCode?: string;
  /** Passed to gateway acquireSeat (`auto_switch`). */
  autoSwitch: boolean;
  /** Enables client-side `/api/v1/leases/switch` on switchable 429 (shared/foreground bridges; false for headless resident daemon). */
  clientAutoSwitch?: boolean;
  bindHost?: string;
  bindPort?: number;
  fetchFn?: typeof fetch;
  readToken: () => string;
  readInvite?: () => string;
  /** Reacquire storm-protection strategy: `"cooldown"` (resident daemon), `"window"` (shared bridge), or `"none"` (foreground bridge). */
  reacquireMode: "cooldown" | "window" | "none";
  reacquireCooldownMs?: number;
  releaseTimeoutMs?: number;
  initialLease?: Partial<EngineLeaseSnapshot> | null;
  getHealthSnapshot?: () => Record<string, unknown>;
  beforeForward?: () => Promise<boolean | void> | boolean | void;
  onLeaseApplied?: (resp: AcquireSeatResponse, state: EngineLeaseSnapshot) => void;
  onLeaseCleared?: () => void;
  onAcquireError?: (err: unknown) => void;
  onInvalidated?: (reason: string) => void;
  onAccountChanged?: (prevAccount: string, nextAccount: string, ev: BridgeStatusEvent, switchedByGateway: boolean) => void;
  onAutoSwitchComplete?: (info: {
    ok: boolean;
    fromAccount: string;
    toAccount?: string;
    switched?: boolean;
    alreadySwitched?: boolean;
    ev: BridgeStatusEvent;
    error?: unknown;
  }) => void;
  onUpstreamAlert?: (classification: UpstreamClassification, ev: BridgeStatusEvent) => void;
}
