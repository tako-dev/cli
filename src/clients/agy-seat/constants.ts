export const DEFAULT_SEAT_GATEWAY_HOST = "seat.shiroha.tech";
export const DEFAULT_TAKO_CONTROL_HOST = "tako.shiroha.tech";
export const DEFAULT_SEAT_GATEWAY_URL = `https://${DEFAULT_SEAT_GATEWAY_HOST}`;
export const SEAT_WEB_ORIGIN = `https://${DEFAULT_TAKO_CONTROL_HOST}`;
export const SEAT_PURCHASE_URL = `${SEAT_WEB_ORIGIN}/seats`;

export const DEFAULT_PLACEHOLDER_EMAIL = "tako-seat@shiroha.tech";
export const PLACEHOLDER_ACCESS_PREFIX = "ya29.tako-seat.";
export const PLACEHOLDER_REFRESH_TOKEN = "tako-seat-placeholder-rt";
export const PLACEHOLDER_EXPIRY = "2099-01-01T00:00:00Z";
export const PLACEHOLDER_EXPIRES_IN = 3599;
export const PLACEHOLDER_AUTH_METHOD = "consumer";
export const FALLBACK_PLACEHOLDER_TOKEN = `${PLACEHOLDER_ACCESS_PREFIX}resident-placeholder`;

export const SEAT_ACTIVE_ENV_VAR = "TAKO_SEAT_ACTIVE";
/**
 * Single compatibility table for active-seat environment markers.
 * New processes emit only `TAKO_SEAT_ACTIVE`; legacy `TAKO_AGY_SEAT_ACTIVE` is honored
 * on read/strip/shim-bypass for backward compatibility with older running terminals.
 */
export const SEAT_ACTIVE_COMPAT_ENV_VARS = [SEAT_ACTIVE_ENV_VAR, "TAKO_AGY_SEAT_ACTIVE"] as const;
export const SEAT_ACTIVE_ENV_NAMES_LOWER: ReadonlySet<string> = new Set(
  SEAT_ACTIVE_COMPAT_ENV_VARS.map((k) => k.toLowerCase()),
);
export const AGY_SHIM_BYPASS_ENV_VAR = "TAKO_AGY_SHIM_BYPASS";

export const DAEMON_CONFIG_ENV = "TAKO_SEAT_DAEMON_CONFIG";
export const DAEMON_TOKEN_ENV = "TAKO_SEAT_DAEMON_TOKEN";
export const DAEMON_HANDSHAKE_URL_ENV = "TAKO_SEAT_HANDSHAKE_URL";
export const DAEMON_HANDSHAKE_TOKEN_ENV = "TAKO_SEAT_HANDSHAKE_TOKEN";
export const DAEMON_REAP_INTERVAL_ENV = "TAKO_SEAT_REAP_INTERVAL_MS";

export const LEASE_INVALID_MARKERS = [
  "TAKO_SEAT_LEASE_EXPIRED_OR_REVOKED",
  "TAKO_ACCOUNT_NOT_ACTIVE_REACQUIRE_SEAT",
  "TAKO_SEAT_EXPIRED",
] as const;

export const BRIDGE_HEALTH_PATH = "/__tako_seat_health";
export const BRIDGE_HEALTH_COMPAT_PATH = "/__seat_bridge_health";
export const BRIDGE_SERVICE_ID = "tako-cli-seat-bridge";
export const BRIDGE_MANAGED_BY = "tako-cli" as const;

export const DEFAULT_SEAT_ACCOUNT_DISPLAY = "云端高额度节点";
export const DEFAULT_NO_PROXY_ENTRIES = ["localhost", "127.0.0.1", "::1"] as const;

export const DEFAULT_CA_CN = "Tako Antigravity Seat Local CA";
export const DEFAULT_CA_ORG = "Tako Enterprise Seat Bridge";

export const SEAT_STATE_SUBDIR = "agy-seat";
export const PERSONAL_BACKUP_DIRNAME = "personal-backup";
export const LEGACY_BACKUP_DIRNAME = "backup";

export const RESCUE_RESTORE_CMD = "tako agy seat restore-personal --forget-lease";
export const RESCUE_RESTORE_UNTRACED_CMD = `${RESCUE_RESTORE_CMD} --claim-untraced`;
