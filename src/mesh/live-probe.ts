import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { UnifiedSession } from "../sessions/types";
import { resolveMeshDir } from "./config";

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

/**
 * Resolves the effective WorkBuddy CLI `--model` identifier.
 * When Tako Switch manages WorkBuddy (`~/.workbuddy/models.json`), unauthenticated CLI runs
 * default to `auto` (requiring Tencent login) unless a `custom-local:<id>` model is passed.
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
    const req = requestedModel.trim();
    if (req.startsWith("custom-local:")) return req;
    if (localIds.includes(req)) return `custom-local:${req}`;
    return req;
  }

  if (localIds.length === 0) return undefined;
  const envPreferred = process.env.TAKO_WORKBUDDY_DEFAULT_MODEL?.trim();
  if (envPreferred) {
    if (envPreferred.startsWith("custom-local:")) return envPreferred;
    if (localIds.includes(envPreferred)) return `custom-local:${envPreferred}`;
    return envPreferred;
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
  cwd?: string;
}

function detectClientFromCommandLine(cmd: string): string | undefined {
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
  return undefined;
}

export function inspectCallerProcessChain(startPid = process.ppid): CallerProcessIdentity {
  const ancestorPids: number[] = [];
  let detectedClient: string | undefined;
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
        if (!detectedClient && !isTakoMeshSelf) {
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

  const explicitSessionId =
    process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
    process.env.CLAUDE_SESSION_ID?.trim() ||
    process.env.CODEX_THREAD_ID?.trim() ||
    process.env.CODEBUDDY_SESSION_ID?.trim() ||
    undefined;

  return {
    pid: startPid,
    ancestorPids,
    detectedClient: detectedClient || (process.env.ANTIGRAVITY_CONVERSATION_ID ? "agy" : undefined),
    explicitSessionId,
    cwd: process.cwd(),
  };
}

export function matchCallerToSession(
  caller: CallerProcessIdentity,
  sessions: UnifiedSession[],
  liveByKey: Map<string, { pid?: number; ppid?: number }>,
): UnifiedSession | undefined {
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
  const candidates = sessions
    .filter((s) => (!normalizedClient || s.source === normalizedClient) && (!caller.cwd || s.cwd === caller.cwd))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return candidates[0];
}
