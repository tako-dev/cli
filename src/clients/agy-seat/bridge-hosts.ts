export const INTERCEPTED_GOOGLE_HOSTS = new Set<string>([
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "aicode.googleapis.com",
  "agentaicode.googleapis.com",
  "businessaicode.googleapis.com",
  "www.googleapis.com",
  "oauth2.googleapis.com",
]);

export const STUB_EMPTY_HOSTS = new Set<string>([
  "lh3.googleusercontent.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
]);

export const SWALLOW_TELEMETRY_HOSTS = new Set<string>([
  "play.googleapis.com",
  "feedback-pa.googleapis.com",
  "safebrowsing.googleapis.com",
]);

export const BLOCKED_PRIVACY_HOSTS = new Set<string>([
  "drive.googleapis.com",
  "gmail.googleapis.com",
  "calendar.googleapis.com",
  "docs.googleapis.com",
  "people.googleapis.com",
  "agentregistry.googleapis.com",
]);

export const KNOWN_AUTO_UPDATE_HOST =
  "antigravity-hub-auto-updater-974169037036.us-central1.run.app";

export function isBlockedAutoUpdateHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  // Antigravity IDE v2.10.0 bootstraps ~/.gemini/bin/agy(.exe) from antigravity-cli-auto-updater-*.run.app;
  // allow CLI runtime downloads through direct CONNECT while continuing to block desktop Hub/IDE auto-updaters.
  if (lower.startsWith("antigravity-cli-auto-updater")) return false;
  return (
    lower === KNOWN_AUTO_UPDATE_HOST ||
    (lower.includes("auto-updater") && lower.endsWith(".run.app"))
  );
}

const ALL_BRIDGE_MANAGED_HOSTS: readonly string[] = [
  ...INTERCEPTED_GOOGLE_HOSTS,
  ...STUB_EMPTY_HOSTS,
  ...SWALLOW_TELEMETRY_HOSTS,
  ...BLOCKED_PRIVACY_HOSTS,
  KNOWN_AUTO_UPDATE_HOST,
];

const SYNTHETIC_AUTO_UPDATE_HOSTS: readonly string[] = [
  "antigravity-auto-updater.run.app",
  "antigravity-auto-updater.us-central1.run.app",
];

function stripNoProxyEntryPort(entry: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(entry)) {
    try {
      return new URL(entry).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    } catch {
      return entry;
    }
  }
  if (entry.startsWith("[")) {
    return entry.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1");
  }
  if (/^[^:/]+:\d+$/.test(entry)) {
    return entry.replace(/:\d+$/, "");
  }
  return entry;
}

/**
 * Returns true when a user-supplied NO_PROXY entry would bypass the local seat bridge for any
 * intercepted Google API, stubbed asset, swallowed telemetry, blocked privacy, or auto-updater
 * host (including wildcard `*` and parent domain suffixes such as `.googleapis.com`,
 * `googleapis.com`, `.googleusercontent.com`, `.gstatic.com`, `.run.app`).
 */
export function isBlockedSeatNoProxyEntry(rawEntry: string): boolean {
  const trimmed = rawEntry.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "*" || trimmed === ".*" || trimmed === "*.") return true;

  const hostPart = stripNoProxyEntryPort(trimmed).replace(/\.+$/, "");
  if (!hostPart) return true;

  if (hostPart.includes("*")) {
    if (/^[*.]+$/.test(hostPart)) return true;
    const escaped = hostPart
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    const globRe = new RegExp(`^${escaped}$`);
    const suffixCandidate = hostPart.replace(/^\*+\.?/, "");
    const checkList = [...ALL_BRIDGE_MANAGED_HOSTS, ...SYNTHETIC_AUTO_UPDATE_HOSTS];
    for (const managed of checkList) {
      if (globRe.test(managed)) return true;
      if (
        suffixCandidate &&
        !suffixCandidate.includes("*") &&
        (managed === suffixCandidate || managed.endsWith(`.${suffixCandidate}`))
      ) {
        return true;
      }
    }
    return false;
  }

  const domain = hostPart.replace(/^\.+/, "");
  if (!domain) return true;

  if (isBlockedAutoUpdateHost(domain)) return true;
  for (const managed of ALL_BRIDGE_MANAGED_HOSTS) {
    if (managed === domain || managed.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

export function splitHostPort(authority: string): { host: string; port: number } {
  const trimmed = authority.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx > 0 && !trimmed.endsWith("]")) {
    const port = Number(trimmed.slice(idx + 1));
    if (Number.isFinite(port) && port > 0) {
      return { host: trimmed.slice(0, idx).toLowerCase(), port };
    }
  }
  return { host: trimmed.toLowerCase(), port: 443 };
}

/**
 * Rewrites `access_token` query values to the URL-encoded active lease token and strips any
 * client-injected `key` (Google API key) query parameters on intercepted hosts.
 */
export function sanitizeInterceptedPathAndQuery(
  pathAndQuery: string,
  leaseToken?: string,
): { fullPath: string; pathOnly: string } {
  const qIdx = pathAndQuery.indexOf("?");
  if (qIdx === -1) {
    return { fullPath: pathAndQuery, pathOnly: pathAndQuery };
  }
  const pathPart = pathAndQuery.slice(0, qIdx);
  const queryPart = pathAndQuery.slice(qIdx + 1);
  const encodedLease = leaseToken ? encodeURIComponent(leaseToken) : undefined;
  const kept: string[] = [];

  for (const part of queryPart.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const rawKey = eq > 0 ? part.slice(0, eq) : part;
    const lowerKey = rawKey.toLowerCase();
    if (lowerKey === "key") {
      // Strip personal Google API keys from intercepted seat traffic
      continue;
    }
    if (lowerKey === "access_token" && encodedLease !== undefined) {
      kept.push(`${rawKey}=${encodedLease}`);
      continue;
    }
    kept.push(part);
  }

  return {
    fullPath: kept.length > 0 ? `${pathPart}?${kept.join("&")}` : pathPart,
    pathOnly: pathPart,
  };
}

export function isOAuthTokenRefreshEndpoint(targetHost: string, method: string, pathOnly: string): boolean {
  if (targetHost !== "oauth2.googleapis.com") return false;
  if (method.toUpperCase() !== "POST") return false;
  const clean = pathOnly.replace(/\/+$/, "");
  return clean === "/token" || clean === "/oauth2/v4/token";
}
