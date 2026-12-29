export const MAX_STDERR_DISPLAY_CHARS = 400;

const QUOTED_CREDENTIAL_KEYS = [
  "tako[_-]?seat[_-]?api[_-]?key",
  "tako[_-]?api[_-]?key",
  "tako[_-]?token",
  "invite[_-]?code",
  "x[_-]?goog[_-]?api[_-]?key",
  "x-tako-bridge-secret",
  "x-tako-handshake-token",
  "x-tako-token",
  "x-tako-api-key",
  "x-api-key",
  "x-invite-code",
  "x-lease-token",
  "x-bridge-token",
  "x-access-token",
  "x-refresh-token",
  "proxy[_-]?authorization",
  "authorization",
  "lease[_-]?token",
  "bridge[_-]?token",
  "access[_-]?token",
  "refresh[_-]?token",
  "id[_-]?token",
  "token",
  "api[_-]?key",
  "key",
  "bridge[_-]?secret",
  "client[_-]?secret",
  "secret",
  "password",
  "passwd",
  "pass",
].join("|");

const COLON_CREDENTIAL_KEYS = [
  "x-tako-bridge-secret",
  "x-tako-handshake-token",
  "x-tako-token",
  "x-tako-api-key",
  "x-api-key",
  "x[_-]?goog[_-]?api[_-]?key",
  "x-invite-code",
  "x-lease-token",
  "x-bridge-token",
  "x-access-token",
  "x-refresh-token",
  "tako[_-]?seat[_-]?api[_-]?key",
  "tako[_-]?api[_-]?key",
  "tako[_-]?token",
  "invite[_-]?code",
  "lease[_-]?token",
  "bridge[_-]?token",
  "access[_-]?token",
  "refresh[_-]?token",
  "id[_-]?token",
  "api[_-]?key",
  "bridge[_-]?secret",
  "client[_-]?secret",
  "secret",
  "password",
  "passwd",
].join("|");

const DOUBLE_QUOTED_KV_RE = new RegExp(
  `("(?:${QUOTED_CREDENTIAL_KEYS})"\\s*:\\s*")(?:[^"\\\\]|\\\\.)*"`,
  "gi",
);
const SINGLE_QUOTED_KV_RE = new RegExp(
  `('(?:${QUOTED_CREDENTIAL_KEYS})'\\s*:\\s*')(?:[^'\\\\]|\\\\.)*'`,
  "gi",
);
const AUTH_HEADER_RE =
  /(^|[\s,;{[(])((?:proxy-)?authorization)(\s*:\s*)(?:(?:Bearer|Basic|Token)\s+)?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;"'}\]]+)/gi;
const COLON_HEADER_OR_KEY_RE = new RegExp(
  `(^|[\\s,;{[(])(${COLON_CREDENTIAL_KEYS})(\\s*:\\s*)(?!\\/\\/)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s,;"}'\\]]+)`,
  "gi",
);
const EQUALS_KV_RE = new RegExp(
  `(^|[?&#\\s,;{[(])(${QUOTED_CREDENTIAL_KEYS})(\\s*=\\s*)(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s&,;"'\\]})]+)`,
  "gi",
);

export function redactSecretValues(raw: string, secrets: readonly string[] = []): string {
  let out = raw;
  const uniqueSecrets = [...new Set(secrets.map((s) => s.trim()).filter((s) => s.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && encoded.length >= 4 && out.includes(encoded)) {
      out = out.split(encoded).join("[REDACTED]");
    }
  }

  return out
    // URL embedded credentials: scheme://user:pass@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@?#]+):([^/\s@?#]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    // JSON / object quoted key-value pairs (must precede bare colon/header patterns)
    .replace(DOUBLE_QUOTED_KV_RE, '$1[REDACTED]"')
    .replace(SINGLE_QUOTED_KV_RE, "$1[REDACTED]'")
    // HTTP headers & colon-delimited key: value forms
    .replace(AUTH_HEADER_RE, "$1$2$3[REDACTED]")
    .replace(COLON_HEADER_OR_KEY_RE, "$1$2$3[REDACTED]")
    // Query string & key=value forms (bare, double-quoted, or single-quoted)
    .replace(EQUALS_KV_RE, "$1$2$3[REDACTED]")
    // Standalone bearer/basic schemes and well-known token prefixes
    .replace(/(Bearer|Basic)\s+[^\s,;"'}\]]+/gi, "$1 [REDACTED]")
    .replace(/ya29\.(?!tako-seat\.\[REDACTED\])(?!\[REDACTED\])(tako-seat\.)?[A-Za-z0-9._-]+/gi, (_m, seatPrefix) =>
      seatPrefix ? "ya29.tako-seat.[REDACTED]" : "ya29.[REDACTED]",
    )
    .replace(/sk-[A-Za-z0-9_-]{6,}/gi, "sk-[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, "AIza[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[JWT_REDACTED]");
}

export function sanitizeDaemonStderr(
  raw: string,
  opts?: { maxChars?: number; secrets?: readonly string[] },
): string {
  const maxChars = opts?.maxChars ?? MAX_STDERR_DISPLAY_CHARS;
  const cleaned = redactSecretValues(raw, opts?.secrets).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}...`;
}
