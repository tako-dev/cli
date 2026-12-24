import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { NativeSessionSource, UnifiedSession } from "../sessions/types";
import { resolveMeshDir } from "./config";
import { stripInternalModelPrefixes } from "./protocol";

const RUNNING_IDES_CACHE_TTL_MS = 3_000;
let cachedRunningIdes: { at: number; value: Set<NativeSessionSource> } | null = null;

export interface AgyLiveDaemon {
  pid: number;
  httpPort: number;
  csrfToken: string;
  sourceDir: string;
}

export function isProcessAlive(pid?: number): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Reads live Antigravity CLI & Desktop daemon descriptors in memory.
 * Security invariant: csrfToken stays strictly in-process for localhost RPC and is NEVER persisted or returned over MCP.
 */
export function discoverAgyLiveDaemons(home = homedir()): AgyLiveDaemon[] {
  const dirs = [
    join(home, ".gemini", "antigravity-cli", "daemon"),
    join(home, ".gemini", "antigravity", "daemon"),
  ];
  const daemons: AgyLiveDaemon[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
          const pid = Number(raw?.pid);
          const httpPort = Number(raw?.httpPort ?? raw?.port);
          const csrfToken = typeof raw?.csrfToken === "string" ? raw.csrfToken : "";
          if (isProcessAlive(pid) && httpPort > 0 && csrfToken) {
            daemons.push({ pid, httpPort, csrfToken, sourceDir: dir });
          }
        } catch {}
      }
    } catch {}
  }
  return daemons;
}

export function discoverWorkBuddyLivePort(home = homedir()): number | undefined {
  const portFile = join(home, ".workbuddy", ".editor-sdk-recent-port.json");
  if (!existsSync(portFile)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(portFile, "utf8"));
    const port = Number(raw?.port);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
  } catch {
    return undefined;
  }
}

export function resolveWorkBuddyCliEntry(): string | undefined {
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs",
          join(homedir(), "Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs"),
        ]
      : process.platform === "win32"
        ? [
            join(process.env.LOCALAPPDATA || "", "Programs", "WorkBuddy", "resources", "app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs"),
            join(process.env.PROGRAMFILES || "C:\\Program Files", "WorkBuddy", "resources", "app.asar.unpacked", "cli", "dist", "codebuddy-lite-wb.mjs"),
          ]
        : [];
  return candidates.find((p) => existsSync(p));
}

export function resolveWorkBuddyNodeBinary(home = homedir()): string {
  const versionsDir = join(home, ".workbuddy", "binaries", "node", "versions");
  if (existsSync(versionsDir)) {
    try {
      const versions = readdirSync(versionsDir).sort().reverse();
      for (const ver of versions) {
        const bin =
          process.platform === "win32"
            ? join(versionsDir, ver, "node.exe")
            : join(versionsDir, ver, "bin", "node");
        if (existsSync(bin)) return bin;
      }
    } catch {}
  }
  return "node";
}

const WB_ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const WORKBUDDY_AUTH_REQUIRED_RE =
  /^(?:(?:error|warn|warning|fatal|✗|✖|×|!|\[[^\]]+\])[:\s-]*)?authentication required\.?\s+please use \/login command to sign in to your account[.!]?$/i;
const WORKBUDDY_CLI_DIAG_LINE_RE =
  /^(?:\(node:\d+\)|\(use `node --trace-warnings|\[(?:warn|warning|info|debug|error|mcp|workbuddy|codebuddy)[^\]]*\]|(?:warn|warning|error|fatal|info|debug|notice|deprecationwarning|experimentalwarning)(?:\s+\d+)?\s*[:|-]|⚠|ℹ|✗|✖)/i;
const MAX_WORKBUDDY_AUTH_STDOUT_CHARS = 2_048;

/**
 * Detects WorkBuddy CLI's silent exit-0 Tencent login wall output so callers fail loudly
 * instead of treating an unauthenticated rejection as a normal assistant reply.
 * Anchors the auth error to a standalone line and rejects stdout streams that are truncated
 * or contain non-diagnostic prose so normal coding replies quoting `/login` never false-positive.
 */
export function detectWorkBuddyAuthRequiredError(
  stdout?: string,
  stderr?: string,
  opts?: { stdoutTruncated?: boolean },
): string | undefined {
  const streams: Array<{ text?: string; isStderr: boolean }> = [
    ...(opts?.stdoutTruncated ? [] : [{ text: stdout, isStderr: false }]),
    { text: stderr, isStderr: true },
  ];
  for (const { text, isStderr } of streams) {
    if (!text || !text.trim()) continue;
    const cleaned = text.replace(WB_ANSI_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "");
    if (!isStderr && cleaned.length > MAX_WORKBUDDY_AUTH_STDOUT_CHARS) continue;
    const lines = cleaned
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    const matched = lines.find((line) => WORKBUDDY_AUTH_REQUIRED_RE.test(line));
    if (!matched) continue;
    if (isStderr) return matched;
    const otherLines = lines.filter((line) => line !== matched);
    if (otherLines.every((line) => WORKBUDDY_CLI_DIAG_LINE_RE.test(line))) {
      return matched;
    }
  }
  return undefined;
}

function normalizeWorkBuddyModelCandidate(raw: string, localIds: string[]): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "<synthetic>") return undefined;
  const bare = stripInternalModelPrefixes(trimmed);
  if (!bare) return undefined;
  const strippedPrefix = trimmed.slice(0, trimmed.length - bare.length);
  const hadCustomLocal = /(?:^|[/:])custom-local:/i.test(strippedPrefix);
  if (hadCustomLocal) return `custom-local:${bare}`;
  if (localIds.includes(bare)) return `custom-local:${bare}`;
  return bare;
}

/**
 * Resolves the effective WorkBuddy CLI `--model` identifier.
 * When Tako Switch manages WorkBuddy (`~/.workbuddy/models.json`), unauthenticated CLI runs
 * default to `auto` (requiring Tencent login) unless a `custom-local:<id>` model is passed.
 * Strips internal channel prefixes (`workbuddy-ai/`, `tako-internal/`, `antigravity-internal/`)
 * before matching `localIds` or normalizing `custom-local:` values.
 */
export function resolveWorkBuddyEffectiveModel(requestedModel?: string, home = homedir()): string | undefined {
  const modelsPath = join(home, ".workbuddy", "models.json");
  let localIds: string[] = [];
  try {
    if (existsSync(modelsPath)) {
      const parsed = JSON.parse(readFileSync(modelsPath, "utf8"));
      const arr = Array.isArray(parsed?.models) ? parsed.models : Array.isArray(parsed) ? parsed : [];
      localIds = arr
        .map((m: any) => (typeof m?.id === "string" ? m.id.trim() : ""))
        .filter(Boolean);
    }
  } catch {}

  if (requestedModel && requestedModel.trim()) {
    const normalized = normalizeWorkBuddyModelCandidate(requestedModel, localIds);
    if (normalized) return normalized;
  }

  if (localIds.length === 0) return undefined;
  const envPreferred = process.env.TAKO_WORKBUDDY_DEFAULT_MODEL?.trim();
  if (envPreferred) {
    const normalizedEnv = normalizeWorkBuddyModelCandidate(envPreferred, localIds);
    if (normalizedEnv) return normalizedEnv;
  }
  const preferred =
    localIds.find((id) => id.includes("claude-sonnet")) ??
    localIds.find((id) => id.includes("gemini")) ??
    localIds.find((id) => id.includes("gpt-")) ??
    localIds[0];
  return preferred ? `custom-local:${preferred}` : undefined;
}

export function isDshSessionLocked(sourcePath: string): boolean {
  try {
    return existsSync(join(dirname(sourcePath), "session.lock"));
  } catch {
    return false;
  }
}

export function resolveManagedPtySocket(sessionKey: string, takoHome?: string): string | undefined {
  const safeName = sessionKey.replace(/[^A-Za-z0-9._-]/g, "_");
  const sockPath = join(resolveMeshDir(takoHome), "pty", `${safeName}.sock`);
  return existsSync(sockPath) ? sockPath : undefined;
}

export interface CallerProcessIdentity {
  pid: number;
  ancestorPids: number[];
  detectedClient?: string;
  explicitSessionId?: string;
  isControlPlane?: boolean;
  cwd?: string;
}

const SHELL_OR_TOOL_BASENAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "csh",
  "tcsh",
  "ksh",
  "fish",
  "env",
  "node",
  "bun",
  "deno",
  "python",
  "python3",
  "ruby",
  "perl",
  "ps",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "tako",
  "cat",
  "less",
  "more",
  "vim",
  "nvim",
  "open",
  "xargs",
  "sudo",
  "tsserver",
  "eslint",
  "antigravity",
  "orca",
]);

/**
 * Extracts argv[0] from a Unix `ps -axo args=` line, preserving macOS `.app/Contents/...`
 * paths that contain spaces (e.g. `/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron`).
 * Rejects shell/interpreter wrapper lines so IDE paths appearing inside arguments never match.
 */
function extractUnixArgv0(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";

  const firstToken = trimmed.split(/\s+/, 1)[0] ?? "";
  const firstBase = (firstToken.split("/").pop() ?? firstToken).toLowerCase().replace(/^-/, "");
  if (SHELL_OR_TOOL_BASENAMES.has(firstBase) || /^python\d+(?:\.\d+)?$/.test(firstBase)) {
    return firstToken.toLowerCase();
  }

  // Match leading macOS `.app/Contents/(MacOS|Frameworks)/...` executable (preserving spaces & ` - ` in app bundle names)
  // Anchor on leading `/` and reject any preceding flag/path argument (` /`, ` --`, ` -x`) so tools inspecting an app bundle never match.
  const macAppMatch = trimmed.match(
    /^(\/[^]*?\.app\/Contents\/(?:MacOS|Frameworks)\/)([^]*)$/i,
  );
  if (macAppMatch) {
    const bundlePrefix = macAppMatch[1];
    if (!/\s\/|\s--|\s-[a-z0-9]/i.test(bundlePrefix)) {
      const execAndArgs = macAppMatch[2];
      const execName = execAndArgs.split(/\s+(?:-|\/)/, 1)[0]?.trim() ?? "";
      if (execName) {
        return `${bundlePrefix}${execName}`.toLowerCase();
      }
    }
  }

  return firstToken.toLowerCase();
}

function isLinuxSystemInstallDir(execPath: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((re) => re.test(execPath));
}

export function detectClientFromCommandLine(cmd: string): string | undefined {
  const lower = cmd.toLowerCase();
  if (lower.includes("workbuddy")) return "workbuddy";
  if (lower.includes("antigravity.app")) return "antigravity";
  if (/\bagy\b|antigravity-cli/.test(lower)) return "agy";
  if (/\bclaude\b/.test(lower)) return "claude";
  if (/\bcodex\b/.test(lower)) return "codex";
  if (/\bgrok\b/.test(lower)) return "grok";
  if (/\btrae/.test(lower)) return "traex";
  if (/\bdsh-tako|dsh tako/.test(lower)) return "dsh-tako";
  if (/\bpi\b|pi-coding-agent/.test(lower)) return "pi";

  const argv0 = extractUnixArgv0(cmd);
  const base = argv0.split("/").pop() ?? argv0;
  if (/\/cursor\.app\/contents\/(?:macos|frameworks)\//.test(argv0) || base === "cursor") {
    return "cursor";
  }
  if (/\/windsurf\.app\/contents\/(?:macos|frameworks)\//.test(argv0) || base === "windsurf") {
    return "windsurf";
  }
  if (
    /\/visual studio code(?:\s-\sinsiders)?\.app\/contents\/(?:macos|frameworks)\//.test(argv0) ||
    base === "code-insiders"
  ) {
    return "vscode";
  }
  if (base === "kiro-cli" || base === "kiro" || /\/kiro\.app\/contents\/(?:macos|frameworks)\//.test(argv0)) {
    return "kiro";
  }
  return undefined;
}

/**
 * Pure parser for `ps -axo args=` (Unix) or `tasklist /FO CSV /NH` (Windows) output
 * to identify currently running desktop IDE processes.
 * Anchors strictly on argv[0] / app bundle executable paths to eliminate false positives from
 * shell commands, language servers (`tsserver`/`eslint`), Antigravity/Orca, or project folders named `code`.
 */
export function parseRunningDesktopIdesFromProcessList(
  output: string,
  platform: NodeJS.Platform = process.platform,
): Set<NativeSessionSource> {
  const running = new Set<NativeSessionSource>();
  if (!output) return running;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (platform === "win32") {
      const lower = line.toLowerCase();
      const exeMatch = lower.match(/^"([^"]+)"/);
      const exe = exeMatch?.[1] ?? lower.split(",")[0]?.replace(/^"|"$/g, "") ?? "";
      if (exe === "cursor.exe") running.add("cursor");
      else if (exe === "code.exe" || exe === "code - insiders.exe") running.add("vscode");
      else if (exe === "windsurf.exe") running.add("windsurf");
      else if (exe === "trae.exe" || exe === "trae cn.exe") running.add("traex");
      else if (exe === "workbuddy.exe") running.add("workbuddy");
      continue;
    }

    const argv0 = extractUnixArgv0(line);
    if (!argv0) continue;

    // Explicitly exclude unrelated shells, runtimes, language servers, and Antigravity/Orca apps
    const base = (argv0.split("/").pop() ?? argv0).replace(/^-/, "");
    if (
      SHELL_OR_TOOL_BASENAMES.has(base) ||
      /^python\d+(?:\.\d+)?$/.test(base) ||
      argv0.includes("antigravity.app/") ||
      argv0.includes("orca.app/") ||
      argv0.includes("tsserver") ||
      argv0.includes("eslint")
    ) {
      continue;
    }

    // 1) Cursor
    if (
      /\/cursor\.app\/contents\/(?:macos|frameworks)\//.test(argv0) ||
      (!argv0.includes("/") && base === "cursor") ||
      isLinuxSystemInstallDir(argv0, [
        /^\/(?:usr\/(?:local\/)?(?:bin|share)|opt|snap|app\/bin)\/cursor(?:\/|$)/,
        /^\/tmp\/\.mount_cursor[^/]*\//,
      ])
    ) {
      running.add("cursor");
      continue;
    }

    // 2) Windsurf
    if (
      /\/windsurf\.app\/contents\/(?:macos|frameworks)\//.test(argv0) ||
      (!argv0.includes("/") && base === "windsurf") ||
      isLinuxSystemInstallDir(argv0, [
        /^\/(?:usr\/(?:local\/)?(?:bin|share)|opt|snap|app\/bin)\/windsurf(?:\/|$)/,
        /^\/tmp\/\.mount_windsurf[^/]*\//,
      ])
    ) {
      running.add("windsurf");
      continue;
    }

    // 3) Trae / Trae CN
    if (
      /\/trae(?:\scn)?\.app\/contents\/(?:macos|frameworks)\//.test(argv0) ||
      (!argv0.includes("/") && (base === "trae" || base === "trae-cn")) ||
      isLinuxSystemInstallDir(argv0, [
        /^\/(?:usr\/(?:local\/)?(?:bin|share)|opt|snap|app\/bin)\/trae(?:-cn)?(?:\/|$)/,
        /^\/tmp\/\.mount_trae[^/]*\//,
      ])
    ) {
      running.add("traex");
      continue;
    }

    // 4) VS Code / VS Code Insiders
    if (
      /\/visual studio code(?:\s-\sinsiders)?\.app\/contents\/(?:macos|frameworks)\//.test(argv0) ||
      (!argv0.includes("/") && (base === "code" || base === "code-insiders")) ||
      isLinuxSystemInstallDir(argv0, [
        /^\/usr\/share\/code(?:-insiders)?\/(?:bin\/)?code(?:-insiders)?$/,
        /^\/usr\/(?:local\/)?bin\/code(?:-insiders)?$/,
        /^\/opt\/visual-studio-code(?:-insiders)?\//,
        /^\/snap\/code(?:-insiders)?\//,
        /^\/app\/extra\/vscode\//,
      ])
    ) {
      running.add("vscode");
      continue;
    }

    // 5) WorkBuddy
    if (
      /\/workbuddy\.app\/contents\/(?:macos|frameworks)\//.test(argv0) ||
      (!argv0.includes("/") && base === "workbuddy")
    ) {
      running.add("workbuddy");
    }
  }

  return running;
}

/**
 * Probes currently running desktop IDE processes in a single lightweight OS query,
 * cached for 3 seconds to avoid repeated `ps` forks under rapid list calls.
 */
export function detectRunningDesktopIdes(opts?: {
  bypassCache?: boolean;
}): Set<NativeSessionSource> {
  const now = Date.now();
  if (!opts?.bypassCache && cachedRunningIdes && now - cachedRunningIdes.at < RUNNING_IDES_CACHE_TTL_MS) {
    return new Set(cachedRunningIdes.value);
  }

  let detected = new Set<NativeSessionSource>();
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: 800,
      });
      detected = parseRunningDesktopIdesFromProcessList(out, "win32");
    } else {
      const out = execFileSync("ps", ["-axo", "args="], {
        encoding: "utf8",
        timeout: 1000,
      });
      detected = parseRunningDesktopIdesFromProcessList(out, process.platform);
    }
  } catch {
    detected = new Set();
  }

  cachedRunningIdes = { at: now, value: detected };
  return new Set(detected);
}

export function readProcessCommandLine(pid: number): string | undefined {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "args="], {
      encoding: "utf8",
      timeout: 800,
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function inspectCallerProcessChain(startPid = process.ppid): CallerProcessIdentity {
  const ancestorPids: number[] = [];
  let detectedClient: string | undefined;
  let isControlPlane = false;
  let cur = startPid;

  if (process.platform !== "win32") {
    for (let depth = 0; depth < 8 && cur > 1; depth++) {
      ancestorPids.push(cur);
      try {
        const out = execFileSync("ps", ["-p", String(cur), "-o", "ppid=,args="], {
          encoding: "utf8",
          timeout: 1000,
        }).trim();
        if (!out) break;
        const match = out.match(/^(\d+)\s+(.*)$/);
        if (!match) break;
        const nextPpid = Number.parseInt(match[1], 10);
        const cmd = match[2];
        const isTakoMeshSelf = /\btako(?:\.exe|\.cmd)?\s+(?:mesh|mcp-server)\b/i.test(cmd);
        const isTakoSwitchControlPlane =
          (/(?:^|[\\/])tako-switch(?:\.exe)?(?:\s|$)|Tako Switch\.app/i.test(cmd)) &&
          !/\bmcp-server\b/i.test(cmd);
        if (isTakoSwitchControlPlane) {
          isControlPlane = true;
        }
        if (!detectedClient && !isTakoMeshSelf && !isTakoSwitchControlPlane) {
          detectedClient = detectClientFromCommandLine(cmd);
        }
        if (!nextPpid || nextPpid === cur) break;
        cur = nextPpid;
      } catch {
        break;
      }
    }
  } else if (cur > 0) {
    ancestorPids.push(cur);
  }

  // Control plane processes (e.g., Tako Switch GUI executing human remote chat) must never inherit
  // an agent conversation ID from whichever terminal happened to launch the desktop app.
  const explicitSessionId = isControlPlane
    ? undefined
    : process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
      process.env.CLAUDE_SESSION_ID?.trim() ||
      process.env.CODEX_THREAD_ID?.trim() ||
      process.env.CODEBUDDY_SESSION_ID?.trim() ||
      undefined;

  return {
    pid: startPid,
    ancestorPids,
    detectedClient: isControlPlane
      ? undefined
      : detectedClient || (process.env.ANTIGRAVITY_CONVERSATION_ID ? "agy" : undefined),
    explicitSessionId,
    ...(isControlPlane ? { isControlPlane: true } : {}),
    cwd: process.cwd(),
  };
}

export function matchCallerToSession(
  caller: CallerProcessIdentity,
  sessions: UnifiedSession[],
  liveByKey: Map<string, { pid?: number; ppid?: number }>,
): UnifiedSession | undefined {
  if (caller.isControlPlane) return undefined;
  if (caller.explicitSessionId) {
    const exact = sessions.find(
      (s) => s.nativeId === caller.explicitSessionId || s.key === caller.explicitSessionId,
    );
    if (exact) return exact;
  }
  const pidSet = new Set(caller.ancestorPids);
  for (const s of sessions) {
    const live = liveByKey.get(s.key);
    if ((live?.pid && pidSet.has(live.pid)) || (live?.ppid && pidSet.has(live.ppid))) {
      return s;
    }
  }
  const normalizedClient =
    caller.detectedClient === "antigravity" ? "agy" : caller.detectedClient;
  // Never blindly guess an unrelated agent session purely by cwd when no agent client was detected
  if (!normalizedClient) return undefined;
  const candidates = sessions
    .filter((s) => s.source === normalizedClient && (!caller.cwd || s.cwd === caller.cwd))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0];
}
