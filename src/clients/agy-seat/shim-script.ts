import { AGY_SHIM_BYPASS_ENV_VAR, SEAT_ACTIVE_COMPAT_ENV_VARS } from "./constants";

export const AGY_SHIM_MARKER = "# TAKO-AGY-SEAT-SHIM-V1";
export const AGY_SHIM_WIN_MARKER = "REM TAKO-AGY-SEAT-SHIM-V1";

export const AGY_SHIM_PASSTHROUGH_ARGS = [
  "--version",
  "-v",
  "--help",
  "-h",
  "mcp",
  "acp",
  "login",
  "logout",
  "update",
  "auth",
  "doctor",
  "config",
] as const;

export const AGY_SHIM_BYPASS_ENV_VARS = [
  AGY_SHIM_BYPASS_ENV_VAR,
  ...SEAT_ACTIVE_COMPAT_ENV_VARS,
] as const;

const UNSAFE_WIN_CMD_CHARS = /[\r\n\0"%!&|<>^]/;

export function shellSingleQuote(value: string): string {
  if (value.includes("\0")) {
    throw new Error("Invalid path containing null byte");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function isSafeWindowsCmdValue(value: string): boolean {
  return value.length > 0 && !UNSAFE_WIN_CMD_CHARS.test(value);
}

export function renderPosixShimScript(realBinaryPath: string, takoCommand = "tako"): string {
  const quotedReal = shellSingleQuote(realBinaryPath);
  const quotedTako = shellSingleQuote(takoCommand);
  const passthroughCase = AGY_SHIM_PASSTHROUGH_ARGS.join("|");
  const bypassCond = AGY_SHIM_BYPASS_ENV_VARS.map((k) => `[ "\${${k}:-}" = "1" ]`).join(" || ");

  return [
    "#!/bin/sh",
    AGY_SHIM_MARKER,
    "# Managed by Tako CLI Cloud Seat Mode. Restored automatically when switching back.",
    "set -eu",
    "",
    `REAL_BIN=${quotedReal}`,
    `TAKO_BIN=${quotedTako}`,
    "",
    'if [ ! -x "$REAL_BIN" ]; then',
    '  echo "Tako agy shim error: real agy binary not found or not executable: $REAL_BIN" >&2',
    '  echo "Run \'tako agy seat shim restore\' or reinstall agy." >&2',
    "  exit 127",
    "fi",
    "",
    "# Recursion guard: prevent agy -> tako -> agy loops",
    `if ${bypassCond}; then`,
    '  exec "$REAL_BIN" "$@"',
    "fi",
    "",
    "# Zero-overhead passthrough for probe and management subcommands/flags",
    'if [ "$#" -gt 0 ]; then',
    '  case "$1" in',
    `    ${passthroughCase})`,
    '      exec "$REAL_BIN" "$@"',
    "      ;;",
    "  esac",
    "fi",
    "",
    "# Degrade gracefully to the real agy binary if tako is no longer installed",
    'if [ "$TAKO_BIN" = "tako" ]; then',
    "  if ! command -v tako >/dev/null 2>&1; then",
    '    exec "$REAL_BIN" "$@"',
    "  fi",
    'elif [ ! -x "$TAKO_BIN" ]; then',
    "  if command -v tako >/dev/null 2>&1; then",
    '    TAKO_BIN="tako"',
    "  else",
    '    exec "$REAL_BIN" "$@"',
    "  fi",
    "fi",
    "",
    'export AGY_PATH="$REAL_BIN"',
    `export ${AGY_SHIM_BYPASS_ENV_VAR}=1`,
    'exec "$TAKO_BIN" agy --seat -- "$@"',
    "",
  ].join("\n");
}

export function renderWindowsShimCmd(realBinaryPath: string, takoCommand = "tako"): string {
  if (!isSafeWindowsCmdValue(realBinaryPath)) {
    throw new Error("Unsafe characters detected in Windows agy binary path");
  }
  if (!isSafeWindowsCmdValue(takoCommand)) {
    throw new Error("Unsafe characters detected in Windows tako command path");
  }
  const passthroughList = AGY_SHIM_PASSTHROUGH_ARGS.join(" ");
  const bypassLines = AGY_SHIM_BYPASS_ENV_VARS.map((k) => `if "%${k}%"=="1" goto :passthrough`);

  return [
    "@echo off",
    AGY_SHIM_WIN_MARKER,
    "setlocal DisableDelayedExpansion",
    `set "REAL_BIN=${realBinaryPath}"`,
    `set "TAKO_BIN=${takoCommand}"`,
    'if not exist "%REAL_BIN%" goto :missing_real',
    ...bypassLines,
    'if "%1"=="" goto :launch',
    `for %%F in (${passthroughList}) do if /i %1==%%F goto :passthrough`,
    `for %%F in (${passthroughList}) do if /i %1=="%%F" goto :passthrough`,
    ":launch",
    'if /i "%TAKO_BIN%"=="tako" goto :check_path_tako',
    'if exist "%TAKO_BIN%" goto :run_tako',
    ":check_path_tako",
    "where tako >nul 2>nul || goto :passthrough",
    'set "TAKO_BIN=tako"',
    ":run_tako",
    'set "AGY_PATH=%REAL_BIN%"',
    `set "${AGY_SHIM_BYPASS_ENV_VAR}=1"`,
    '"%TAKO_BIN%" agy --seat -- %*',
    "exit /b %ERRORLEVEL%",
    ":passthrough",
    '"%REAL_BIN%" %*',
    "exit /b %ERRORLEVEL%",
    ":missing_real",
    'echo Tako agy shim error: real agy binary not found: "%REAL_BIN%" 1>&2',
    "exit /b 127",
    "",
  ].join("\r\n");
}
