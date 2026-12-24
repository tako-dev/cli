/**
 * Analytics Module
 *
 * Provides anonymous usage & core error telemetry for Tako CLI,
 * unified into the Tako Telemetry console (https://telemetry.lven.asia).
 * - Non-blocking (fire-and-forget with bounded shutdown flush)
 * - Privacy-respecting (hashed user_id_hash matching Tako Switch, zero PII)
 * - Strictly suppressed in unit tests, CI, and dev builds
 */

import {
  computeUserIdHash,
  reportError,
  shutdown as shutdownClient,
  trackEvent,
  type TelemetryErrorInput,
} from "./client";
import { loadConfig } from "../config";
import { getCommonProperties } from "./properties";
import type { TakoEvent, EventProperties } from "./events";

export * from "./events";
export * from "./properties";
export {
  computeUserIdHash,
  isTelemetrySuppressed,
  setTelemetryTransportForTest,
  resetClientForTest,
  type TelemetryErrorInput,
} from "./client";

let analyticsEnabled: boolean | null = null;
let cachedUserIdHash: string | null = null;

async function isEnabled(): Promise<boolean> {
  if (analyticsEnabled !== null) return analyticsEnabled;
  try {
    const config = await loadConfig();
    analyticsEnabled = config.telemetryEnabled !== false;
    return analyticsEnabled;
  } catch {
    analyticsEnabled = false;
    return false;
  }
}

/**
 * Resolves cross-surface user_id_hash (sha256("tako-uid:" + apiId)[0..16])
 * identical to Tako Switch Desktop. Returns "" for anonymous users (never uploads PII/email).
 */
async function getUserIdHash(): Promise<string> {
  if (cachedUserIdHash !== null) return cachedUserIdHash;
  try {
    const config = await loadConfig();
    if (config.apiId) {
      cachedUserIdHash = computeUserIdHash(config.apiId);
      return cachedUserIdHash;
    }
    const providers = config.providers ?? [];
    const defaultId = config.defaultProviderId;
    const defaultProv = defaultId
      ? providers.find((p) => p.id === defaultId)
      : providers[0];
    if (defaultProv?.apiId) {
      cachedUserIdHash = computeUserIdHash(defaultProv.apiId);
      return cachedUserIdHash;
    }
    cachedUserIdHash = "";
    return "";
  } catch {
    return "";
  }
}

/**
 * Refreshes user identity hash cache (no PII upload).
 */
export async function identify(): Promise<void> {
  try {
    if (!(await isEnabled())) return;
    cachedUserIdHash = null;
    await getUserIdHash();
  } catch {
    // Silently fail
  }
}

function inferTargetApp(event: TakoEvent, props?: Record<string, unknown>): string {
  const clientId = typeof props?.client_id === "string" ? props.client_id : "";
  if (clientId) return clientId;
  if (event.startsWith("cli_")) return "tako-cli";
  if (event.startsWith("seat_")) return "antigravity";
  return "";
}

function inferEventOk(event: TakoEvent, props?: Record<string, unknown>): boolean {
  if (typeof props?.success === "boolean") return props.success;
  if (
    event === "error_occurred" ||
    event === "cli_update_verify_failed" ||
    event === "cli_update_loop_blocked" ||
    event === "cli_update_failed"
  ) {
    return false;
  }
  return true;
}

/**
 * Track an event (fire-and-forget)
 */
export function track<E extends TakoEvent>(
  event: E,
  properties?: EventProperties[E],
): void {
  trackImpl(event, properties).catch(() => {});
}

async function trackImpl<E extends TakoEvent>(
  event: E,
  properties?: EventProperties[E],
): Promise<void> {
  try {
    if (!(await isEnabled())) return;
    const userIdHash = await getUserIdHash();
    const rawProps = (properties ?? {}) as Record<string, unknown>;
    trackEvent(
      event,
      userIdHash,
      {
        ...getCommonProperties(),
        ...rawProps,
      },
      {
        targetApp: inferTargetApp(event, rawProps),
        ok: inferEventOk(event, rawProps),
      },
    );
  } catch {
    // Silently fail
  }
}

/**
 * Report a structured core error to /v1/errors (fire-and-forget)
 */
export function trackError(input: TelemetryErrorInput): void {
  trackErrorImpl(input).catch(() => {});
}

async function trackErrorImpl(input: TelemetryErrorInput): Promise<void> {
  try {
    if (!(await isEnabled())) return;
    reportError(input);
  } catch {
    // Silently fail
  }
}

/**
 * Unified helper for updater failure / loop circuit breaker telemetry.
 */
export function reportCliUpdateFailure(
  kind: "verify_failed" | "loop_blocked" | "failed",
  details: { fromVersion: string; toVersion: string; actualVersion?: string; reason?: string },
): void {
  if (kind === "verify_failed") {
    track("cli_update_verify_failed", {
      from_version: details.fromVersion,
      to_version: details.toVersion,
      ...(details.actualVersion ? { actual_version: details.actualVersion } : {}),
    });
    trackError({
      source: "updater",
      category: "cli_updater",
      error_type: "CliUpdateVerifyFailed",
      message: `CLI update verification failed: expected v${details.toVersion}, actual v${details.actualVersion ?? details.fromVersion}`,
      location: "src/updater.ts:performUpdate",
      context: details,
    });
    return;
  }
  if (kind === "loop_blocked") {
    track("cli_update_loop_blocked", {
      from_version: details.fromVersion,
      to_version: details.toVersion,
    });
    trackError({
      source: "updater",
      category: "cli_updater",
      error_type: "CliUpdateLoopBlocked",
      message: `CLI auto-update loop blocked: v${details.fromVersion} -> v${details.toVersion}`,
      location: "src/updater.ts:checkAndUpdate",
      context: details,
    });
    return;
  }
  track("cli_update_failed", {
    from_version: details.fromVersion,
    to_version: details.toVersion,
    ...(details.reason ? { reason: details.reason } : {}),
  });
  trackError({
    source: "updater",
    category: "cli_updater",
    error_type: "CliUpdateFailed",
    message: `CLI auto-update failed: v${details.fromVersion} -> v${details.toVersion}${details.reason ? ` (${details.reason})` : ""}`,
    location: "src/updater.ts:performUpdate",
    context: details,
  });
}

/**
 * Shutdown analytics — waits for all pending requests (bounded timeout)
 */
export async function shutdown(timeoutMs?: number): Promise<void> {
  await shutdownClient(timeoutMs);
}

export function reset(): void {
  analyticsEnabled = null;
  cachedUserIdHash = null;
}
