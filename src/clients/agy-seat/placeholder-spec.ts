import {
  DEFAULT_PLACEHOLDER_EMAIL,
  FALLBACK_PLACEHOLDER_TOKEN,
  PLACEHOLDER_ACCESS_PREFIX,
  PLACEHOLDER_AUTH_METHOD,
  PLACEHOLDER_EXPIRES_IN,
  PLACEHOLDER_EXPIRY,
  PLACEHOLDER_REFRESH_TOKEN,
} from "./constants";
import { readOptionalText, type TokenPaths } from "./storage";

export type PlaceholderFileHealth = "healthy" | "needs_write" | "protected_personal";

export interface PlaceholderTargetSpec {
  key: "cli_token" | "cli_unified_token" | "hub_token";
  bakName: string;
  unified: boolean;
  restoreFlag: "restoredCli" | "restoredHub";
  resolvePath(paths: TokenPaths): string;
}

/**
 * Single declarative definition of the 3 Antigravity OAuth placeholder files:
 * legacy CLI, agy 1.6.3+ unified CLI, and standalone Hub/IDE.
 */
export const PLACEHOLDER_TARGETS: readonly PlaceholderTargetSpec[] = [
  {
    key: "cli_token",
    bakName: "antigravity-oauth-token.bak",
    unified: false,
    restoreFlag: "restoredCli",
    resolvePath: (p) => p.cliTokenPath,
  },
  {
    key: "cli_unified_token",
    bakName: "antigravity-oauth-token-unified.bak",
    unified: true,
    restoreFlag: "restoredCli",
    resolvePath: (p) => p.cliUnifiedTokenPath,
  },
  {
    key: "hub_token",
    bakName: "jetski-standalone-oauth-token.bak",
    unified: false,
    restoreFlag: "restoredHub",
    resolvePath: (p) => p.hubTokenPath,
  },
];

export function buildPlaceholderTokenPayload(opts: {
  leaseToken?: string;
  accountEmail?: string;
  unified?: boolean;
}): string {
  const effectiveToken = opts.leaseToken?.startsWith(PLACEHOLDER_ACCESS_PREFIX)
    ? opts.leaseToken
    : FALLBACK_PLACEHOLDER_TOKEN;
  const base: Record<string, unknown> = {
    token: {
      access_token: effectiveToken,
      token_type: "Bearer",
      refresh_token: PLACEHOLDER_REFRESH_TOKEN,
      expiry: PLACEHOLDER_EXPIRY,
      expires_in: PLACEHOLDER_EXPIRES_IN,
    },
    auth_method: PLACEHOLDER_AUTH_METHOD,
    id_token_email: opts.accountEmail?.trim() || DEFAULT_PLACEHOLDER_EMAIL,
    aicode_scope_sign_out_attempted_at: 1798600000,
  };
  if (opts.unified) base.unified = true;
  return JSON.stringify(base, null, 2) + "\n";
}

export function inspectPlaceholderFile(
  filePath: string,
  expectUnified: boolean,
): PlaceholderFileHealth {
  const raw = readOptionalText(filePath);
  if (!raw || !raw.trim()) return "needs_write";
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "needs_write";
    const tok = parsed.token && typeof parsed.token === "object"
      ? (parsed.token as Record<string, unknown>)
      : null;
    const access = (
      typeof tok?.access_token === "string"
        ? tok.access_token
        : typeof parsed.access_token === "string"
          ? parsed.access_token
          : ""
    ).trim();
    const refresh = typeof tok?.refresh_token === "string" ? tok.refresh_token.trim() : "";

    // Protect any real personal Google OAuth token (even if id_token_email is missing).
    if (access && !access.startsWith(PLACEHOLDER_ACCESS_PREFIX)) return "protected_personal";
    if (!tok || (!access.startsWith(PLACEHOLDER_ACCESS_PREFIX) && refresh !== PLACEHOLDER_REFRESH_TOKEN)) {
      return "needs_write";
    }
    const emailOk = typeof parsed.id_token_email === "string" && parsed.id_token_email.trim().length > 0;
    const expiryOk = typeof tok.expiry === "string" && tok.expiry.trim().length > 0;
    const expiresInOk = tok.expires_in === PLACEHOLDER_EXPIRES_IN;
    const authMethodOk = parsed.auth_method === PLACEHOLDER_AUTH_METHOD;
    const unifiedOk = expectUnified ? parsed.unified === true : !("unified" in parsed);
    const signOutAttemptedOk =
      typeof parsed.aicode_scope_sign_out_attempted_at === "number" &&
      parsed.aicode_scope_sign_out_attempted_at > 0;
    return emailOk && expiryOk && expiresInOk && authMethodOk && unifiedOk && signOutAttemptedOk
      ? "healthy"
      : "needs_write";
  } catch {
    return "needs_write";
  }
}
