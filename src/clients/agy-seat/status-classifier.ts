import type { BridgeStatusEvent } from "./bridge";

export type UpstreamClassificationEvent =
  | ""
  | "reauth_required"
  | "access_denied"
  | "cloud_isolated"
  | "subscription_required"
  | "rate_limited"
  | "quota_exhausted";

export interface UpstreamClassification {
  event: UpstreamClassificationEvent;
  canSwitch: boolean;
}

const PROTECTIVE_RATE_LIMIT_MARKERS = [
  "TAKO_EMPLOYEE_LOOP_COOLDOWN",
  "TAKO_CARPOOL_FAIR_SHARE_CAP",
  "TAKO_ACCOUNT_RPM_PROTECTION",
  "TAKO_ACCOUNT_CONCURRENCY_BUSY",
  "TAKO_SEAT_SUBSCRIPTION_REQUIRED",
  "TAKO_QUOTA_EXHAUSTED",
  "SEAT_ACCESS_DENIED",
  "NO_SEAT_AVAILABLE",
] as const;

function isProtectiveRateLimitCode(upper: string): boolean {
  return PROTECTIVE_RATE_LIMIT_MARKERS.some((marker) => upper.includes(marker));
}

function classifyUnmarked429Body(body: string | undefined): UpstreamClassification {
  const trimmed = (body ?? "").trim();
  if (!trimmed.startsWith("{")) {
    return { event: "rate_limited", canSwitch: false };
  }
  let parsed: {
    error?: {
      code?: unknown;
      status?: string;
      message?: string;
      type?: string;
      details?: Array<{ reason?: string }>;
    };
    code?: string;
  };
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { event: "rate_limited", canSwitch: false };
  }
  if (!parsed?.error || typeof parsed.error !== "object") {
    return { event: "rate_limited", canSwitch: false };
  }

  const msgUpper = String(parsed.error.message ?? "").trim().toUpperCase();
  const statusUpper = String(parsed.error.status ?? "").trim().toUpperCase();
  const typeLower = String(parsed.error.type ?? "").trim().toLowerCase();
  const codeUpper = String(parsed.error.code ?? "").trim().toUpperCase();
  const topCodeUpper = String(parsed.code ?? "").trim().toUpperCase();

  if (
    typeLower === "tako_seat_error" ||
    msgUpper.includes("TAKO_") ||
    codeUpper.includes("TAKO_") ||
    isProtectiveRateLimitCode(msgUpper) ||
    isProtectiveRateLimitCode(codeUpper) ||
    isProtectiveRateLimitCode(topCodeUpper)
  ) {
    return { event: "rate_limited", canSwitch: false };
  }

  if (statusUpper === "RESOURCE_EXHAUSTED") {
    return { event: "quota_exhausted", canSwitch: true };
  }
  if (Array.isArray(parsed.error.details)) {
    for (const detail of parsed.error.details) {
      const reason = String(detail?.reason ?? "").trim().toUpperCase();
      if (
        reason === "QUOTA_EXCEEDED" ||
        reason === "RATE_LIMIT_EXCEEDED" ||
        reason === "MODEL_CAPACITY_EXHAUSTED" ||
        reason === "USER_RATE_LIMIT_EXCEEDED"
      ) {
        return { event: "quota_exhausted", canSwitch: true };
      }
    }
  }
  if (codeUpper === "RATE_LIMIT_EXCEEDED" || codeUpper === "INSUFFICIENT_QUOTA" || codeUpper === "USAGE_LIMIT_REACHED") {
    return { event: "quota_exhausted", canSwitch: true };
  }
  return { event: "rate_limited", canSwitch: false };
}

function isGatewayBilling403(errCode: string, bodyUpper: string): boolean {
  for (const marker of [
    "TAKO_SEAT_SUBSCRIPTION_REQUIRED",
    "SEAT_SUBSCRIPTION_REQUIRED",
    "TAKO_QUOTA_EXHAUSTED",
    "QUOTA_EXHAUSTED",
    "TAKO_DAILY_QUOTA_EXHAUSTED",
    "DAILY_QUOTA_EXHAUSTED",
    "TAKO_INSUFFICIENT_BALANCE",
    "INSUFFICIENT_BALANCE",
    "TAKO_USER_DISABLED",
    "TAKO_TOKEN_REVOKED",
    "TAKO_TOKEN_EXPIRED",
    "TAKO_TOKEN_INVALID",
    "TAKO_TOKEN_MISSING",
    "TAKO_USER_NOT_FOUND",
    "TAKO_MODEL_NOT_ALLOWED",
  ]) {
    if (errCode === marker || bodyUpper.includes(marker)) {
      return true;
    }
  }
  return false;
}

/**
 * Classifies cloud-proxied error statuses, mirroring `agy-seat-gateway` (`cmd/tako-agy/session.go`).
 * Strictly separates switchable upstream Google quota exhaustion from auth failures (401),
 * permission/wallet blocks (403), gateway protective throttles (429 TAKO_*), and already-switched replies.
 */
export function classifyUpstreamStatus(ev: BridgeStatusEvent): UpstreamClassification {
  const headers = ev.headers ?? {};
  const errCode = (headers["x-tako-seat-error-code"] ?? "").trim().toUpperCase();
  const bodyUpper = (ev.body ?? "").toUpperCase();

  switch (ev.statusCode) {
    case 401:
      return { event: "reauth_required", canSwitch: false };
    case 403:
      if (errCode === "UPSTREAM_FORBIDDEN") {
        return { event: "", canSwitch: false };
      }
      if (errCode === "SEAT_ACCESS_DENIED" || bodyUpper.includes("SEAT_ACCESS_DENIED")) {
        return { event: "access_denied", canSwitch: false };
      }
      if (
        errCode === "TAKO_SEAT_CLOUD_ISOLATED" ||
        errCode === "TAKO_UPSTREAM_HOST_NOT_ALLOWED" ||
        errCode === "TAKO_WRONG_PROVIDER" ||
        bodyUpper.includes("TAKO_SEAT_CLOUD_ISOLATED") ||
        bodyUpper.includes("TAKO_UPSTREAM_HOST_NOT_ALLOWED")
      ) {
        return { event: "cloud_isolated", canSwitch: false };
      }
      if (isGatewayBilling403(errCode, bodyUpper)) {
        return { event: "subscription_required", canSwitch: false };
      }
      return { event: "", canSwitch: false };
    case 429: {
      if ((headers["x-tako-seat-switched"] ?? "").trim().toLowerCase() === "true") {
        return { event: "quota_exhausted", canSwitch: false };
      }
      const switchable = (headers["x-tako-seat-switchable"] ?? "").trim().toLowerCase();
      if (switchable !== "") {
        if (switchable === "true") {
          return { event: "quota_exhausted", canSwitch: true };
        }
        if (isProtectiveRateLimitCode(errCode) || isProtectiveRateLimitCode(bodyUpper)) {
          return { event: "rate_limited", canSwitch: false };
        }
        return { event: "quota_exhausted", canSwitch: false };
      }
      return classifyUnmarked429Body(ev.body);
    }
    default:
      return { event: "", canSwitch: false };
  }
}
