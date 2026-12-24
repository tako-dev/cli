import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { existsSync as fsExistsSync, readFileSync as fsReadFileSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";

export interface ResolvedSpawnSpec {
  cmd: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export interface CrossPlatformSpawnResolveOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  readFileSync?: (p: string, enc: "utf8") => string;
}

const WIN_EXECUTABLE_EXTS = [".exe", ".cmd", ".bat", ".com"];
const WIN_BATCH_EXT_RE = /\.(cmd|bat)$/i;
const WIN_KNOWN_EXT_RE = /\.(exe|cmd|bat|com)$/i;
const WIN_JS_EXT_RE = /\.(mjs|cjs|js)$/i;
const WIN_RUNTIME_BASENAME_RE = /^(?:node|bun)(?:\.exe)?$/i;
const CMD_EXE_META_RE = /[&|<>()^%!"]/g;
const CMD_PATH_FORBIDDEN_RE = /[\r\n\0"%!&|<>^]/;

function getEnvPathKey(env: NodeJS.ProcessEnv): string {
  return env.PATH ?? env.Path ?? env.path ?? "";
}

function resolveWindowsExecutable(
  cmd: string,
  env: NodeJS.ProcessEnv,
  existsFn: (p: string) => boolean,
): string | undefined {
  const trimmed = cmd.trim();
  if (!trimmed) return undefined;
  const hasSep = trimmed.includes("\\") || trimmed.includes("/");

  if (hasSep) {
    if (WIN_KNOWN_EXT_RE.test(trimmed)) {
      return existsFn(trimmed) ? trimmed : undefined;
    }
    for (const ext of WIN_EXECUTABLE_EXTS) {
      const candidate = `${trimmed}${ext}`;
      if (existsFn(candidate)) return candidate;
    }
    return existsFn(trimmed) ? trimmed : undefined;
  }

  const dirs = getEnvPathKey(env)
    .split(";")
    .map((d) => d.trim().replace(/^"+|"+$/g, ""))
    .filter(Boolean);

  // Follow Windows PATH directory precedence, preferring native .exe before .cmd/.bat within each directory.
  const hasKnownExt = WIN_KNOWN_EXT_RE.test(trimmed);
  for (const dir of dirs) {
    if (hasKnownExt) {
      const candidate = win32Path.join(dir, trimmed);
      if (existsFn(candidate)) return candidate;
      continue;
    }
    for (const ext of WIN_EXECUTABLE_EXTS) {
      const candidate = win32Path.join(dir, `${trimmed}${ext}`);
      if (existsFn(candidate)) return candidate;
    }
  }
  return undefined;
}

function tokenizeWinCmdSegment(segment: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function splitCmdOperatorsOutsideQuotes(line: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (!inQuotes && (ch === "&" || ch === "|")) {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      if (line[i + 1] === ch) i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function expandShimDirToken(token: string, shimDir: string, pathLib: typeof win32Path | typeof posixPath): string {
  const m = token.match(/^(?:%~dp0|%(?:dp0|basedir)%)[\\/]?(.*)$/i);
  if (m) {
    const rel = m[1] ?? "";
    return rel ? pathLib.resolve(shimDir, rel) : shimDir;
  }
  return token;
}

function extractPreferredShimProg(
  lines: string[],
  shimDir: string,
  pathLib: typeof win32Path | typeof posixPath,
  existsFn: (p: string) => boolean,
): string | undefined {
  for (const line of lines) {
    if (/^\s*(?:@?rem\b|::)/i.test(line)) continue;
    const setMatch = line.match(/^\s*@?set\s+"?_prog=([^"\r\n]+)"?/i);
    if (!setMatch?.[1]) continue;
    const expanded = expandShimDirToken(setMatch[1].trim(), shimDir, pathLib);
    if (WIN_RUNTIME_BASENAME_RE.test(pathLib.basename(expanded)) && existsFn(expanded)) {
      return expanded;
    }
  }
  return undefined;
}

function unwrapWindowsCmdShim(
  shimPath: string,
  env: NodeJS.ProcessEnv,
  existsFn: (p: string) => boolean,
  readFn: (p: string, enc: "utf8") => string,
): { cmd: string; prefixArgs: string[] } | null {
  let content: string;
  try {
    content = readFn(shimPath, "utf8");
  } catch {
    return null;
  }
  if (!content || content.length > 65_536) return null;

  const isWinStylePath = /^[A-Za-z]:[\\/]/.test(shimPath) || shimPath.includes("\\");
  const pathLib = isWinStylePath ? win32Path : posixPath;
  const shimDir = pathLib.dirname(shimPath);
  const rawLines = content.split(/\r?\n/);

  // Locate non-comment execution lines containing %* (bottom-up so the final dispatch line wins)
  const execLines = rawLines
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^(?:@?rem\b|::)/i.test(l) && /%\*/.test(l))
    .reverse();
  if (execLines.length === 0) return null;

  const preferredProg = extractPreferredShimProg(rawLines, shimDir, pathLib, existsFn);

  for (const line of execLines) {
    const segments = splitCmdOperatorsOutsideQuotes(line).filter((s) => /%\*/.test(s));
    for (const seg of segments) {
      const cleanedSeg = seg
        .replace(/^@(?:call\s+)?|^call\s+/i, "")
        .replace(/\s*%\*\s*$/, "")
        .trim();
      const tokens = tokenizeWinCmdSegment(cleanedSeg).filter((t) => t !== "%*");
      if (tokens.length === 0) continue;

      const rawFirst = tokens[0];
      const expandedFirst = expandShimDirToken(rawFirst, shimDir, pathLib);
      const firstBase = pathLib.basename(expandedFirst);

      // 1) Native .exe wrapper .cmd (e.g. `"%~dp0\vendor\codex.exe" %*`) -> direct exec without cmd.exe
      if (/\.exe$/i.test(firstBase) && !WIN_RUNTIME_BASENAME_RE.test(firstBase) && existsFn(expandedFirst)) {
        const prefixArgs = tokens.slice(1).map((t) => expandShimDirToken(t, shimDir, pathLib));
        return { cmd: expandedFirst, prefixArgs };
      }

      // 2) Node / Bun JS shim: preserve runtime flags (e.g. --no-warnings) & honor explicit absolute runtime path
      const scriptIdx = tokens.findIndex((t, idx) => {
        if (idx === 0) return false;
        const exp = expandShimDirToken(t, shimDir, pathLib);
        return WIN_JS_EXT_RE.test(exp) && existsFn(exp);
      });
      if (scriptIdx === -1) continue;

      const scriptPath = expandShimDirToken(tokens[scriptIdx], shimDir, pathLib);
      const runtimeFlags = tokens.slice(1, scriptIdx);
      const postScriptArgs = tokens.slice(scriptIdx + 1).map((t) => expandShimDirToken(t, shimDir, pathLib));

      let runtime: string | undefined;
      if (WIN_RUNTIME_BASENAME_RE.test(firstBase) && (expandedFirst.includes("\\") || expandedFirst.includes("/"))) {
        if (existsFn(expandedFirst)) {
          runtime = expandedFirst;
        }
      }
      if (!runtime && /^%_prog%$/i.test(rawFirst) && preferredProg) {
        runtime = preferredProg;
      }
      if (!runtime) {
        const wantsBun =
          /^bun(?:\.exe)?$/i.test(firstBase) ||
          (/^%_prog%$/i.test(rawFirst) && /\bbun(?:\.exe)?\b/i.test(content) && !/\bnode(?:\.exe)?\b/i.test(content));
        const exeName = wantsBun ? "bun.exe" : "node.exe";
        const localBin = pathLib.join(shimDir, exeName);
        runtime = existsFn(localBin)
          ? localBin
          : resolveWindowsExecutable(exeName, env, existsFn) ?? (wantsBun ? "bun" : "node");
      }

      return {
        cmd: runtime,
        prefixArgs: [...runtimeFlags, scriptPath, ...postScriptArgs],
      };
    }
  }

  return null;
}

export function escapeCmdExeCommandPath(cmdPath: string): string {
  if (!cmdPath || CMD_PATH_FORBIDDEN_RE.test(cmdPath)) {
    throw new Error(
      `Refusing to execute Windows batch path containing forbidden cmd.exe characters: '${cmdPath}'`,
    );
  }
  return /[\s()]/.test(cmdPath) ? `"${cmdPath}"` : cmdPath;
}

export function escapeCmdExeArg(arg: string): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error(
      "Refusing to execute Windows batch shim with multiline or NUL argument via cmd.exe; install a native .exe or Node/Bun JS shim instead.",
    );
  }
  // 1. Apply unconditional Windows CRT double-quote argument escaping so spaces/commas/semicolons
  //    and embedded quotes are preserved faithfully by the target process.
  const crtQuoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  // 2. Escape cmd.exe metacharacters (including quotes, %, and !) with ^ (standard cross-spawn two-stage algorithm).
  return crtQuoted.replace(CMD_EXE_META_RE, "^$&");
}

/**
 * Resolves a cross-platform subprocess invocation safely with `shell: false`.
 * - On POSIX (macOS/Linux): returns `{ cmd, args }` untouched.
 * - On Windows:
 *   1. Native `.exe` binaries run directly (`shell: false`).
 *   2. `.cmd`/`.bat` shims wrapping a native `.exe` or Node/Bun JS entrypoint are unwrapped and executed
 *      directly (`shell: false`), completely bypassing `cmd.exe` so multiline prompts and metacharacters
 *      are immune to command injection while preserving shim runtime flags.
 *   3. Non-JS/non-exe custom `.cmd`/`.bat` scripts fall back to `cmd.exe /d /s /c` with separate
 *      command-path quoting (`escapeCmdExeCommandPath`) and argument escaping (`escapeCmdExeArg`,
 *      `windowsVerbatimArguments: true`), rejecting multiline/NUL arguments.
 */
export function resolveCrossPlatformSpawn(
  cmd: string,
  args: string[],
  opts?: CrossPlatformSpawnResolveOptions,
): ResolvedSpawnSpec {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "win32") {
    return { cmd, args };
  }

  const env = opts?.env ?? process.env;
  const existsFn = opts?.existsSync ?? fsExistsSync;
  const readFn = opts?.readFileSync ?? ((p: string, enc: "utf8") => fsReadFileSync(p, enc));
  const resolved = resolveWindowsExecutable(cmd, env, existsFn);

  if (!resolved || !WIN_BATCH_EXT_RE.test(resolved)) {
    return { cmd: resolved ?? cmd, args };
  }

  const unwrapped = unwrapWindowsCmdShim(resolved, env, existsFn, readFn);
  if (unwrapped) {
    return {
      cmd: unwrapped.cmd,
      args: [...unwrapped.prefixArgs, ...args],
    };
  }

  // Safe fallback for custom batch wrappers: quote command path without ^ and escape arguments with cross-spawn rules.
  const comspec = env.ComSpec?.trim() || env.COMSPEC?.trim() || "cmd.exe";
  const escapedParts = [escapeCmdExeCommandPath(resolved), ...args.map(escapeCmdExeArg)];
  return {
    cmd: comspec,
    args: ["/d", "/s", "/c", `"${escapedParts.join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

export function spawnSafe(
  cmd: string,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  const resolved = resolveCrossPlatformSpawn(cmd, args, { env: options.env ?? process.env });
  return spawn(resolved.cmd, resolved.args, {
    ...options,
    shell: false,
    ...(process.platform === "win32" ? { windowsHide: true } : {}),
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
}
