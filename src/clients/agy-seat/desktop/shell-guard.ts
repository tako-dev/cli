import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteFile } from "../fs-util";

const STANDARD_POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SHELL_GUARD_MARKER = "TAKO_SEAT_SHELL_GUARD_V1";
const FALLBACK_POSIX_SHELLS = ["/bin/zsh", "/bin/bash", "/bin/sh"] as const;

const GUARD_RESTORE_SNIPPET = [
  'if [ -n "${TAKO_SEAT_REAL_SHELL:-}" ]; then export SHELL="$TAKO_SEAT_REAL_SHELL"; fi',
  'if [ -n "${TAKO_SEAT_GUARD_PROXY:-}" ]; then export HTTPS_PROXY="$TAKO_SEAT_GUARD_PROXY" https_proxy="$TAKO_SEAT_GUARD_PROXY" HTTP_PROXY="$TAKO_SEAT_GUARD_PROXY" http_proxy="$TAKO_SEAT_GUARD_PROXY"; fi',
  'if [ -n "${TAKO_SEAT_GUARD_NO_PROXY:-}" ]; then export NO_PROXY="$TAKO_SEAT_GUARD_NO_PROXY" no_proxy="$TAKO_SEAT_GUARD_NO_PROXY"; fi',
  'if [ -n "${TAKO_SEAT_GUARD_CA_CERT:-}" ]; then export NODE_EXTRA_CA_CERTS="$TAKO_SEAT_GUARD_CA_CERT" AGY_CA_CERT="$TAKO_SEAT_GUARD_CA_CERT" AGY_LLM_GATEWAY_CA_CERT="$TAKO_SEAT_GUARD_CA_CERT"; fi',
  'if [ -n "${TAKO_SEAT_GUARD_CA_BUNDLE:-}" ]; then export SSL_CERT_FILE="$TAKO_SEAT_GUARD_CA_BUNDLE" REQUESTS_CA_BUNDLE="$TAKO_SEAT_GUARD_CA_BUNDLE" CURL_CA_BUNDLE="$TAKO_SEAT_GUARD_CA_BUNDLE"; fi',
  "export TAKO_SEAT_ACTIVE=1 TAKO_AGY_SEAT_ACTIVE=1 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
  "unset ALL_PROXY all_proxy AGY_LLM_GATEWAY_URL AGY_LLM_GATEWAY_API_KEY AGY_LLM_GATEWAY_MODELS AGY_LLM_GATEWAY_EXTRA_MODELS AGY_LLM_GATEWAY_WIRE_PROTOCOL AGY_LLM_GATEWAY_PROXY_URL WIRE_PROTOCOL GOOGLE_GEMINI_BASE_URL GEMINI_API_KEY GOOGLE_API_KEY AICODE_ENDPOINT_URL AGY_ADC_AUTH ANTIGRAVITY_SERVER_URL TAKO_SEAT_API_KEY TAKO_API_KEY TAKO_SEAT_REAL_SHELL TAKO_SEAT_GUARD_PROXY TAKO_SEAT_GUARD_NO_PROXY TAKO_SEAT_GUARD_CA_CERT TAKO_SEAT_GUARD_CA_BUNDLE",
].join("; ");

const WRAPPER_SCRIPT = `#!/bin/sh
# ${SHELL_GUARD_MARKER}
REAL_SHELL="\${TAKO_SEAT_REAL_SHELL:-}"
case "$REAL_SHELL" in
  ""|*/shell-wrap/*)
    REAL_SHELL=""
    ;;
esac
if [ -z "$REAL_SHELL" ] || [ "$REAL_SHELL" = "$0" ]; then
  if [ -x /bin/zsh ]; then
    REAL_SHELL="/bin/zsh"
  elif [ -x /bin/bash ]; then
    REAL_SHELL="/bin/bash"
  else
    REAL_SHELL="/bin/sh"
  fi
fi
if [ "\${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" != "1" ] && [ "\${VSCODE_RESOLVING_ENVIRONMENT:-}" != "1" ]; then
  export SHELL="$REAL_SHELL"
  unset TAKO_SEAT_REAL_SHELL TAKO_SEAT_GUARD_PROXY TAKO_SEAT_GUARD_NO_PROXY TAKO_SEAT_GUARD_CA_CERT TAKO_SEAT_GUARD_CA_BUNDLE
  exec "$REAL_SHELL" "$@"
fi

RESTORE_SNIPPET='${GUARD_RESTORE_SNIPPET}'
COUNT=$#
REWRITTEN=0
EXPECT_CMD=0
i=0
while [ "$i" -lt "$COUNT" ]; do
  ARG=$1
  shift
  if [ "$EXPECT_CMD" -eq 1 ]; then
    set -- "$@" "$RESTORE_SNIPPET; $ARG"
    EXPECT_CMD=0
    REWRITTEN=1
  else
    set -- "$@" "$ARG"
    if [ "$REWRITTEN" -eq 0 ]; then
      case "$ARG" in
        -c|-ic|-lc|-ilc|-lic|-ci|-cl|-cil|-cli)
          EXPECT_CMD=1
          ;;
      esac
    fi
  fi
  i=$((i + 1))
done

if [ "$REWRITTEN" -eq 0 ]; then
  export SHELL="$REAL_SHELL"
  unset TAKO_SEAT_REAL_SHELL TAKO_SEAT_GUARD_PROXY TAKO_SEAT_GUARD_NO_PROXY TAKO_SEAT_GUARD_CA_CERT TAKO_SEAT_GUARD_CA_BUNDLE
fi
exec "$REAL_SHELL" "$@"
`;

export interface LoginShellGuardResult {
  wrapped: boolean;
  wrapperPath?: string;
  realShell?: string;
}

export function isSeatShellGuardScript(filePath: string): boolean {
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (/[\/\\]shell-wrap[\/\\]/.test(trimmed)) return true;

  let resolved = trimmed;
  try {
    resolved = realpathSync(trimmed);
  } catch {
    // ignore realpath failure
  }
  if (/[\/\\]shell-wrap[\/\\]/.test(resolved)) return true;

  try {
    const fd = openSync(resolved, "r");
    try {
      const buf = Buffer.alloc(128);
      const bytesRead = readSync(fd, buf, 0, 128, 0);
      if (bytesRead > 0 && buf.subarray(0, bytesRead).toString("utf8").includes(SHELL_GUARD_MARKER)) {
        return true;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // ignore unreadable or missing file
  }
  return false;
}

function resolveFallbackPosixShell(): string {
  for (const cand of FALLBACK_POSIX_SHELLS) {
    if (existsSync(cand) && !isSeatShellGuardScript(cand)) return cand;
  }
  return "/bin/sh";
}

/**
 * Guards macOS/Linux desktop Electron apps (Antigravity Hub & Antigravity IDE) against login-shell
 * environment resolution (`SHELL -ilc ...` under `ANTIGRAVITY_RESOLVING_ENVIRONMENT=1` or
 * `VSCODE_RESOLVING_ENVIRONMENT=1`) clobbering seat proxy / CA env vars with `~/.zshrc` exports
 * (such as `HTTPS_PROXY=http://127.0.0.1:7890`, `ALL_PROXY`, `GEMINI_API_KEY`, or `AGY_LLM_GATEWAY_URL`)
 * while preserving 100% of the user's normal PATH, Homebrew, NVM, Bun, Cargo, and SSH_AUTH_SOCK.
 */
export function applyDesktopLoginShellGuard(
  stateDir: string,
  childEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): LoginShellGuardResult {
  if (platform !== "darwin" && platform !== "linux") {
    return { wrapped: false };
  }

  const wrapDir = join(stateDir, "shell-wrap");
  let realShell = childEnv.SHELL?.trim() || resolveFallbackPosixShell();
  if (isSeatShellGuardScript(realShell)) {
    const envCandidate = childEnv.TAKO_SEAT_REAL_SHELL?.trim();
    if (envCandidate && existsSync(envCandidate) && !isSeatShellGuardScript(envCandidate)) {
      realShell = envCandidate;
    } else {
      realShell = resolveFallbackPosixShell();
    }
  }

  const shellName = basename(realShell).toLowerCase();
  if (!STANDARD_POSIX_SHELLS.has(shellName) || !existsSync(realShell) || isSeatShellGuardScript(realShell)) {
    return { wrapped: false };
  }

  mkdirSync(wrapDir, { recursive: true, mode: 0o700 });
  const wrapperPath = join(wrapDir, basename(realShell));

  let pointsToWrapper = realShell === wrapperPath;
  if (!pointsToWrapper) {
    try {
      pointsToWrapper = realpathSync(realShell) === realpathSync(wrapperPath);
    } catch {
      // wrapperPath may not exist yet
    }
  }
  if (pointsToWrapper) {
    return { wrapped: false };
  }

  atomicWriteFile(wrapperPath, WRAPPER_SCRIPT, 0o700);
  try {
    chmodSync(wrapperPath, 0o700);
  } catch {
    // ignore chmod failure on exotic fs
  }

  childEnv.TAKO_SEAT_REAL_SHELL = realShell;
  if (childEnv.HTTPS_PROXY) childEnv.TAKO_SEAT_GUARD_PROXY = childEnv.HTTPS_PROXY;
  if (childEnv.NO_PROXY) childEnv.TAKO_SEAT_GUARD_NO_PROXY = childEnv.NO_PROXY;
  if (childEnv.AGY_CA_CERT) childEnv.TAKO_SEAT_GUARD_CA_CERT = childEnv.AGY_CA_CERT;
  if (childEnv.SSL_CERT_FILE) childEnv.TAKO_SEAT_GUARD_CA_BUNDLE = childEnv.SSL_CERT_FILE;
  childEnv.SHELL = wrapperPath;

  return { wrapped: true, wrapperPath, realShell };
}
