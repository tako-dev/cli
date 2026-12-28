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
