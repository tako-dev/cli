import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, posix as posixPath, resolve } from "node:path";

export interface MeshPrivacyConfig {
  /** If true, explicitly allows sessions with a valid cwd without an allowedGitOrgs/allowedPathPatterns match (still subject to excludePathPatterns). Default: false (fail-closed). */
  allowAll?: boolean;
  /** Explicit allowlist of git remote orgs/owners (case-insensitive) allowed to leave localhost via Hub uplink. */
  allowedGitOrgs?: string[];
  /** Explicit allowlist of path glob patterns allowed to leave localhost via Hub uplink. */
  allowedPathPatterns?: string[];
  /** Glob patterns that are unconditionally blocked from leaving localhost via Hub uplink. */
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
  /** Explicitly opt in to passing permission-bypass flags (--dangerously-skip-permissions / -y) in headless mesh launches/resumes. Default: false. */
  allowSkipPermissions?: boolean;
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
    allowSkipPermissions: false,
  };
  try {
    if (!existsSync(cfgPath)) return fallback;
    const raw = JSON.parse(await readFile(cfgPath, "utf8"));
    if (!raw || typeof raw !== "object") return fallback;
    return {
      enabled: raw.enabled !== false,
      deviceId: typeof raw.deviceId === "string" && raw.deviceId.trim() ? raw.deviceId.trim() : fallback.deviceId,
      maxHops: typeof raw.maxHops === "number" && raw.maxHops > 0 ? raw.maxHops : 3,
      allowSkipPermissions: raw.allowSkipPermissions === true,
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
  gitBranch?: string;
}

function readGitBranchFromDir(headDir: string): string | undefined {
  try {
    const headPath = join(headDir, "HEAD");
    if (!existsSync(headPath)) return undefined;
    const headText = readFileSync(headPath, "utf8").trim();
    if (!headText) return undefined;
    if (headText.startsWith("ref: refs/heads/")) {
      return headText.slice("ref: refs/heads/".length).trim() || undefined;
    }
    if (headText.startsWith("ref:")) {
      return headText.slice("ref:".length).trim() || undefined;
    }
    if (/^[0-9a-f]{7,40}$/i.test(headText)) {
      return headText.slice(0, 8);
    }
  } catch {}
  return undefined;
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
        let headDir = gitEntry;
        let gitDir = gitEntry;
        const raw = existsSync(join(gitEntry, "config")) ? null : readFileSync(gitEntry, "utf8").trim();
        if (raw && raw.startsWith("gitdir:")) {
          const rel = raw.slice("gitdir:".length).trim();
          headDir = resolve(dir, rel);
          gitDir = headDir;
          // Worktree gitdir points to <repo>/.git/worktrees/<name>; common config lives 2 levels up
          if (!existsSync(join(gitDir, "config")) && existsSync(join(gitDir, "..", "..", "config"))) {
            gitDir = resolve(gitDir, "..", "..");
          }
        }
        const gitBranch = readGitBranchFromDir(headDir);
        const configPath = join(gitDir, "config");
        if (existsSync(configPath)) {
          const cfgText = readFileSync(configPath, "utf8");
          const urlMatch = cfgText.match(/\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(.+)$/m)
            ?? cfgText.match(/^\s*url\s*=\s*(.+)$/m);
          const remoteUrl = urlMatch?.[1]?.trim();
          if (remoteUrl) {
            const { org, repo } = parseGitOrgAndRepo(remoteUrl);
            return {
              gitRoot: dir,
              gitRemote: remoteUrl,
              gitOrg: org,
              gitRepo: repo,
              ...(gitBranch ? { gitBranch } : {}),
            };
          }
        }
        return { gitRoot: dir, ...(gitBranch ? { gitBranch } : {}) };
      } catch {}
      return { gitRoot: dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return {};
}

function expandTildePath(value: string, home = homedir()): string {
  const trimmed = value.trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return `${home.replace(/[\\/]+$/, "")}/${trimmed.slice(2)}`;
  }
  return trimmed;
}

function normalizePosixPath(value: string): string {
  const replaced = value.replace(/\\/g, "/");
  const driveMatch = replaced.match(/^([A-Za-z]:)(\/.*)?$/);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = posixPath.normalize(driveMatch[2] || "/").replace(/\/+$/, "");
    return `${drive}${rest || "/"}`;
  }
  const normalized = posixPath.normalize(replaced);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function globToRegExpSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "/" && glob[i + 1] === "*" && glob[i + 2] === "*" && i + 3 === glob.length) {
      out += "(?:/.*)?";
      i += 2;
      continue;
    }
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        while (glob[i + 1] === "*") i++;
        if (glob[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function matchesExcludePattern(targetPath: string, pattern: string, home = homedir()): boolean {
  const rawPat = pattern.trim();
  if (!rawPat || !targetPath.trim()) return false;
  const normPath = normalizePosixPath(expandTildePath(targetPath, home)).toLowerCase();
  const rawNormPat = expandTildePath(rawPat, home).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (!rawNormPat) return false;

  const isAbsolutePat = rawNormPat.startsWith("/") || /^[a-z]:\//.test(rawNormPat);
  if (isAbsolutePat) {
    const normPat = normalizePosixPath(rawNormPat);
    const re = new RegExp(`^${globToRegExpSource(normPat)}(?:/.*)?$`);
    return re.test(normPath);
  }

  const stripped = rawNormPat.replace(/^(?:\*\*\/)+/, "");
  if (!stripped) return true;
  const re = new RegExp(`(?:^|/)${globToRegExpSource(stripped)}(?:/.*)?$`);
  return re.test(normPath);
}

/**
 * Physical egress privacy gate: determines whether a local session is allowed to leave localhost via Hub Uplink.
 * Fail-closed by default: sessions without a cwd or without an explicit allow policy (allowedGitOrgs,
 * allowedPathPatterns, or allowAll: true) are never uploaded to a remote Hub.
 * Note: Local 127.0.0.1 MCP peer-to-peer chat is unaffected; this gate strictly governs remote Hub synchronization.
 */
export function isSessionAllowedForUplink(
  session: { cwd?: string; gitOrg?: string },
  privacy?: MeshPrivacyConfig,
  opts?: { home?: string },
): boolean {
  if (!privacy) return false;
  if (!session.cwd || !session.cwd.trim()) return false;

  const home = opts?.home ?? homedir();
  if (Array.isArray(privacy.excludePathPatterns)) {
    for (const pat of privacy.excludePathPatterns) {
      if (typeof pat === "string" && matchesExcludePattern(session.cwd, pat, home)) {
        return false;
      }
    }
  }

  const allowedOrgs = Array.isArray(privacy.allowedGitOrgs)
    ? privacy.allowedGitOrgs.map((o) => o.trim().toLowerCase()).filter(Boolean)
    : [];
  const allowedPaths = Array.isArray(privacy.allowedPathPatterns)
    ? privacy.allowedPathPatterns.map((p) => p.trim()).filter(Boolean)
    : [];

  if (allowedOrgs.length === 0 && allowedPaths.length === 0) {
    return privacy.allowAll === true;
  }

  if (allowedOrgs.length > 0) {
    const allow = new Set(allowedOrgs);
    const resolvedOrg = (session.gitOrg ?? resolveGitRepoInfo(session.cwd).gitOrg ?? "").toLowerCase();
    if (resolvedOrg && allow.has(resolvedOrg)) {
      return true;
    }
  }

  if (allowedPaths.length > 0) {
    if (allowedPaths.some((pat) => matchesExcludePattern(session.cwd!, pat, home))) {
      return true;
    }
  }

  return false;
}

const SECRET_REDACTION_PATTERNS: Array<{ re: RegExp; replace: (...args: any[]) => string }> = [
  { re: /\b(sk-[A-Za-z0-9_-]{16,})\b/g, replace: () => "[REDACTED]" },
  { re: /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, replace: () => "[REDACTED]" },
  { re: /\b(AIza[0-9A-Za-z_-]{30,})\b/g, replace: () => "[REDACTED]" },
  {
    re: /(Authorization\s*:\s*(?:Basic|Bearer|Token)\s+)[^\s'",;}\]]+/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    re: /(:\/\/[^:\s/@'"]+:)(?!\[REDACTED\])[^@\s/'"]+@/g,
    replace: (_m, prefix: string) => `${prefix}[REDACTED]@`,
  },
  {
    re: /(--(?:password|passwd|api[-_]?key|secret|token|csrf[-_]?token)(?:=|\s+))([^\s'"]+)/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    re: /(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|API_KEY|SECRET|TOKEN)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s'";&|]+)/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED]`,
  },
  {
    re: /((?:x-[a-z0-9-]*-csrf-token|csrf[-_]?token)\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED]`,
  },
];

export function redactSecretsForUplink(text: string): string {
  let out = text;
  for (const { re, replace } of SECRET_REDACTION_PATTERNS) {
    out = out.replace(re, replace);
  }
  return out;
}
