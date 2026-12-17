import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface MeshPrivacyConfig {
  /** If non-empty, ONLY sessions whose git remote org/owner is in this allowlist (case-insensitive) may leave localhost via Hub uplink. */
  allowedGitOrgs?: string[];
  /** Glob/substring patterns that are unconditionally blocked from leaving localhost via Hub uplink. */
  excludePathPatterns?: string[];
}

export interface MeshHubEndpointConfig {
  /** Standard Mesh Hub base URL (e.g. Tako Cloud Relay or a self-hosted Hub endpoint). */
  url: string;
  /** Path to a 0600 file containing the Bearer token (zero plaintext token in mesh.json). */
  tokenFile?: string;
  /** Environment variable name holding the Bearer token if tokenFile is not used. */
  tokenEnv?: string;
  /** Poll interval in milliseconds for remote mailbox & heartbeat. */
  pollIntervalMs?: number;
}

export interface TakoMeshConfig {
  enabled: boolean;
  deviceId: string;
  maxHops?: number;
  privacy?: MeshPrivacyConfig;
  hub?: MeshHubEndpointConfig;
}

export function resolveMeshDir(takoHome?: string): string {
  const base = takoHome?.trim() || process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
  return join(base, "mesh");
}

export function resolveMeshConfigPath(takoHome?: string): string {
  const base = takoHome?.trim() || process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
  return join(base, "mesh.json");
}

export function defaultDeviceId(takoHome?: string): string {
  const base = takoHome?.trim() || process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
  const switchDevicePath = join(base, "switch", "device-id");
  try {
    if (existsSync(switchDevicePath)) {
      const id = readFileSync(switchDevicePath, "utf8").trim();
      if (id) return `${hostname().split(".")[0]}-${id}`;
    }
  } catch {}
  return hostname().split(".")[0] || "local-device";
}

export async function loadMeshConfig(takoHome?: string): Promise<TakoMeshConfig> {
  const cfgPath = resolveMeshConfigPath(takoHome);
  const fallback: TakoMeshConfig = {
    enabled: true,
    deviceId: defaultDeviceId(takoHome),
    maxHops: 3,
  };
  try {
    if (!existsSync(cfgPath)) return fallback;
    const raw = JSON.parse(await readFile(cfgPath, "utf8"));
    if (!raw || typeof raw !== "object") return fallback;
    return {
      enabled: raw.enabled !== false,
      deviceId: typeof raw.deviceId === "string" && raw.deviceId.trim() ? raw.deviceId.trim() : fallback.deviceId,
      maxHops: typeof raw.maxHops === "number" && raw.maxHops > 0 ? raw.maxHops : 3,
      privacy: raw.privacy && typeof raw.privacy === "object" ? raw.privacy : undefined,
      hub: raw.hub && typeof raw.hub === "object" && typeof raw.hub.url === "string" ? raw.hub : undefined,
    };
  } catch {
    return fallback;
  }
}

export async function saveMeshConfig(config: TakoMeshConfig, takoHome?: string): Promise<void> {
  const cfgPath = resolveMeshConfigPath(takoHome);
  await mkdir(dirname(cfgPath), { recursive: true, mode: 0o700 });
  await writeFile(cfgPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export interface GitRepoInfo {
  gitRoot?: string;
  gitRemote?: string;
  gitOrg?: string;
  gitRepo?: string;
}

export function parseGitOrgAndRepo(remoteUrl: string): { org?: string; repo?: string } {
  const trimmed = remoteUrl.trim().replace(/\.git$/i, "");
  // git@github.com:org/repo or ssh://git@host/org/repo or https://host/org/repo
  const sshMatch = trimmed.match(/^[^@]+@[^:]+:([^/]+)\/([^/]+)$/);
  if (sshMatch) {
    return { org: sshMatch[1], repo: `${sshMatch[1]}/${sshMatch[2]}` };
  }
  try {
    const u = new URL(trimmed);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length >= 2) {
      return { org: parts[0], repo: `${parts[0]}/${parts[1]}` };
    }
  } catch {}
  return {};
}

export function resolveGitRepoInfo(cwd?: string): GitRepoInfo {
  if (!cwd || !existsSync(cwd)) return {};
  let dir = resolve(cwd);
  for (let depth = 0; depth < 10; depth++) {
    const gitEntry = join(dir, ".git");
    if (existsSync(gitEntry)) {
      try {
        let gitDir = gitEntry;
        const raw = existsSync(join(gitEntry, "config")) ? null : readFileSync(gitEntry, "utf8").trim();
        if (raw && raw.startsWith("gitdir:")) {
          const rel = raw.slice("gitdir:".length).trim();
          gitDir = resolve(dir, rel);
          // Worktree gitdir points to <repo>/.git/worktrees/<name>; common config lives 2 levels up
          if (!existsSync(join(gitDir, "config")) && existsSync(join(gitDir, "..", "..", "config"))) {
            gitDir = resolve(gitDir, "..", "..");
          }
        }
        const configPath = join(gitDir, "config");
        if (existsSync(configPath)) {
          const cfgText = readFileSync(configPath, "utf8");
          const urlMatch = cfgText.match(/\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(.+)$/m)
            ?? cfgText.match(/^\s*url\s*=\s*(.+)$/m);
          const remoteUrl = urlMatch?.[1]?.trim();
          if (remoteUrl) {
            const { org, repo } = parseGitOrgAndRepo(remoteUrl);
            return { gitRoot: dir, gitRemote: remoteUrl, gitOrg: org, gitRepo: repo };
          }
        }
      } catch {}
      return { gitRoot: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {};
}

function matchesExcludePattern(targetPath: string, pattern: string): boolean {
  const normPath = targetPath.replace(/\\/g, "/").toLowerCase();
  const cleanPattern = pattern.replace(/\\/g, "/").replace(/^\*\*\/|\*\*$/g, "").replace(/\*/g, "").toLowerCase();
  return Boolean(cleanPattern) && normPath.includes(cleanPattern);
}

/**
 * Physical egress privacy gate: determines whether a local session is allowed to leave localhost via Hub Uplink.
 * Note: Local 127.0.0.1 MCP peer-to-peer chat is unaffected; this gate strictly governs remote Hub synchronization.
 */
export function isSessionAllowedForUplink(
  session: { cwd?: string; gitOrg?: string },
  privacy?: MeshPrivacyConfig,
): boolean {
  if (!privacy) return true;
  if (session.cwd && Array.isArray(privacy.excludePathPatterns)) {
    for (const pat of privacy.excludePathPatterns) {
      if (matchesExcludePattern(session.cwd, pat)) return false;
    }
  }
  if (Array.isArray(privacy.allowedGitOrgs) && privacy.allowedGitOrgs.length > 0) {
    const allow = new Set(privacy.allowedGitOrgs.map((o) => o.trim().toLowerCase()).filter(Boolean));
    const resolvedOrg = (session.gitOrg ?? resolveGitRepoInfo(session.cwd).gitOrg ?? "").toLowerCase();
    if (!resolvedOrg || !allow.has(resolvedOrg)) {
      return false;
    }
  }
  return true;
}

const SECRET_REDACTION_PATTERNS: RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi,
];

export function redactSecretsForUplink(text: string): string {
  let out = text;
  for (const re of SECRET_REDACTION_PATTERNS) {
    out = out.replace(re, (_m, prefix) => (typeof prefix === "string" && prefix.toLowerCase().startsWith("bearer") ? `${prefix}[REDACTED]` : "[REDACTED]"));
  }
  return out;
}
