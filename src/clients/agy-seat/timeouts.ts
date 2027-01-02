// Gateway control-plane timeouts
export const SEAT_ACQUIRE_TIMEOUT_MS = 12_000;
export const SEAT_SWITCH_TIMEOUT_MS = 12_000;
export const SEAT_RELEASE_TIMEOUT_MS = 6_000;
export const SEAT_HALL_TIMEOUT_MS = 8_000;
export const SEAT_STATUS_TIMEOUT_MS = 8_000;
export const SEAT_ACCESS_TIMEOUT_MS = 12_000;
export const SEAT_ACCESS_RETRY_DELAY_MS = 500;
export const GATEWAY_LEASE_CHECK_TIMEOUT_MS = 4_000;

// Direct HTTP transport defaults
export const DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB

// Shared bridge control, handshake, and lease recovery timings
export const DAEMON_HANDSHAKE_TIMEOUT_MS = 15_000;
export const BRIDGE_CONTROL_REQUEST_TIMEOUT_MS = 4_000;
export const BRIDGE_HEALTH_PROBE_TIMEOUT_MS = 1_500;
export const BRIDGE_LOOPBACK_PROBE_TIMEOUT_MS = 400;
export const BRIDGE_HANDSHAKE_POST_TIMEOUT_MS = 5_000;
export const BRIDGE_UPDATE_CHILD_TIMEOUT_MS = 1_500;
export const BRIDGE_WINDOWS_HANDOFF_GRACE_MS = 30_000;
export const BRIDGE_WINDOWS_HANDOFF_MIN_GRACE_MS = 1_000;
export const BRIDGE_WINDOWS_HANDOFF_MAX_GRACE_MS = 60_000;
export const BRIDGE_DETACH_TIMEOUT_MS = 10_000;
export const BRIDGE_SHUTDOWN_TIMEOUT_MS = 3_000;
export const BRIDGE_CLOSE_TIMEOUT_MS = 2_000;
export const BRIDGE_SWITCH_DRAIN_TIMEOUT_MS = 2_000;
export const BRIDGE_REACQUIRE_WINDOW_MS = 60_000;
export const BRIDGE_REACQUIRE_MAX_ATTEMPTS = 3;
export const BRIDGE_LEASE_REFRESH_GRACE_MS = 12_000;
export const ON_DEMAND_LEASE_RECHECK_FALLBACK_MS = 30_000;
// Cover the full acquireSeat budget plus settle margin so a 9-11s refresh still answers /attach.
export const BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS = SEAT_ACQUIRE_TIMEOUT_MS + 1_000;
// Client /attach timeout must strictly outlast the daemon's wait.
export const BRIDGE_ATTACH_CLIENT_TIMEOUT_MS = BRIDGE_ATTACH_WAIT_FOR_REACQUIRE_MS + 2_000;
export const BRIDGE_GRACEFUL_TERMINATE_TIMEOUT_MS = 2_000;
export const BRIDGE_KILL_TERMINATE_TIMEOUT_MS = 1_500;
export const BRIDGE_SIGKILL_WAIT_TIMEOUT_MS = 1_000;
export const BRIDGE_DEFAULT_REAP_INTERVAL_MS = 2_000;
export const BRIDGE_MIN_REAP_INTERVAL_MS = 30;

// Lock coordination & stale reclaim timings
export const COORD_LOCK_TIMEOUT_MS = 25_000;
export const COORD_LOCK_POLL_MS = 50;
export const COORD_LOCK_CORRUPT_STALE_MS = 5_000;
export const COORD_LOCK_LIVE_STALE_MS = 35_000;
export const SEAT_LOCK_EMPTY_STALE_MS = 30_000;
export const SEAT_LOCK_CORRUPT_STALE_MS = 5_000;

// Resident headless daemon timings
export const RESIDENT_RENEW_INTERVAL_MS = 10 * 60_000;
export const RESIDENT_RETRY_INTERVAL_MS = 30_000;
export const RESIDENT_HEARTBEAT_MS = 10_000;
export const RESIDENT_REACQUIRE_COOLDOWN_MS = 5_000;
export const RESIDENT_RELEASE_TIMEOUT_MS = 6_000;
export const RESIDENT_LEASE_EXPIRY_SKEW_MS = 30_000;

// Local MITM bridge server/tunnel timeouts
export const BRIDGE_MITM_KEEP_ALIVE_TIMEOUT_MS = 15_000;
export const BRIDGE_MITM_HEADERS_TIMEOUT_MS = 30_000;
export const BRIDGE_TUNNEL_IDLE_TIMEOUT_MS = 360_000;
export const BRIDGE_TUNNEL_HALF_CLOSE_GRACE_MS = 2_000;

// CLI runner & OS probe timings
export const FAST_EXIT_ERROR_WINDOW_MS = 3_000;
export const HARDWARE_UUID_CMD_TIMEOUT_MS = 2_000;
export const SW_VERS_CMD_TIMEOUT_MS = 1_500;
export const BRIDGE_ALERT_THROTTLE_MS = 5_000;
export const SESSION_ALERT_THROTTLE_MS = 10_000;

export function formatTimeoutDuration(timeoutMs: number): string {
  if (timeoutMs >= 1_000 && timeoutMs % 1_000 === 0) return `${timeoutMs / 1_000}s`;
  return `${timeoutMs}ms`;
}
