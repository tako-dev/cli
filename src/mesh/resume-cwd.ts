import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, win32 as win32Path } from "node:path";
import type { UnifiedSession } from "../sessions/types";
import { normalizeComparablePath } from "./path-normalize";

const SAFE_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isExistingDirectory(p: string): boolean {
  if (!p) return false;
  try {
    return existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isWithinDirectorySubtree(candidatePath: string, rootPath: string): boolean {
  const rootNorm = normalizeComparablePath(rootPath);
  const candidateNorm = normalizeComparablePath(candidatePath);
  if (!rootNorm || !candidateNorm) return false;
  if (candidateNorm === rootNorm) return true;
  const prefix = rootNorm.endsWith("/") ? rootNorm : `${rootNorm}/`;
  return candidateNorm.startsWith(prefix);
}

export function resolveMainRepoFromMeshWorktree(rawCwd: string): string | undefined {
  const normalized = rawCwd.replace(/\\/g, "/");
  const marker = "/.mesh-worktrees/";
  const idx = normalized.toLowerCase().lastIndexOf(marker);
  if (idx === -1) return undefined;

  let parentOfWorktrees = rawCwd.slice(0, idx) || "/";
  if (/^[A-Za-z]:$/.test(parentOfWorktrees)) {
    parentOfWorktrees = `${parentOfWorktrees}\\`;
  }
  const afterMarker = rawCwd.slice(idx + marker.length);
  const restSegments = afterMarker.split(/[\\/]+/).filter(Boolean);
  const wtDirName = restSegments[0];
  const subPathSegments = restSegments.slice(1);
  if (
    !wtDirName ||
    wtDirName === "." ||
    wtDirName === ".." ||
    !isExistingDirectory(parentOfWorktrees)
  ) {
    return undefined;
  }

  const candidates: Array<{ path: string; nameLen: number; hasGit: boolean }> = [];
  const seen = new Set<string>();

  const consider = (entryName: string) => {
    if (!entryName || entryName === ".mesh-worktrees") return;
    if (wtDirName !== entryName && !wtDirName.startsWith(`${entryName}-`)) return;
    const full = join(parentOfWorktrees, entryName);
    if (seen.has(full) || !isExistingDirectory(full)) return;
    seen.add(full);
    candidates.push({
      path: full,
      nameLen: entryName.length,
      hasGit: existsSync(join(full, ".git")),
    });
  };

  try {
    for (const entry of readdirSync(parentOfWorktrees, { withFileTypes: true })) {
      if (entry.isDirectory()) consider(entry.name);
    }
  } catch {
    // Fallback when parent dir cannot be enumerated: test dash-delimited prefixes
    const parts = wtDirName.split("-");
    for (let len = parts.length; len >= 1; len--) {
      consider(parts.slice(0, len).join("-"));
    }
  }

  if (candidates.length === 0) return undefined;
  // Prefer a real Git repo (.git present), then the longest matching directory name prefix
  candidates.sort((a, b) => Number(b.hasGit) - Number(a.hasGit) || b.nameLen - a.nameLen);
  const bestRepo = candidates[0].path;
  if (
    subPathSegments.length > 0 &&
    !subPathSegments.some((seg) => seg === "." || seg === "..")
  ) {
    const subCandidate = join(bestRepo, ...subPathSegments);
    if (isExistingDirectory(subCandidate) && isWithinDirectorySubtree(subCandidate, bestRepo)) {
      return subCandidate;
    }
  }
  return bestRepo;
}

/**
 * Resolves a guaranteed-existing working directory for resuming a session.
 * When a managed `.mesh-worktrees/<repo>-<slug>` directory has been cleaned up after merge,
 * recovers the corresponding main repo directory; otherwise walks up to the nearest existing
 * ancestor directory and ultimately falls back to `homedir()`.
 */
export function resolveEffectiveResumeCwd(rawCwd?: string, fallbackHome?: string): string {
  const trimmed = rawCwd?.trim();
  if (trimmed && isExistingDirectory(trimmed)) {
    const hasDotSegments = /(?:^|[\\/])\.\.?(?:[\\/]|$)/.test(trimmed);
    const candidate = hasDotSegments ? resolve(trimmed) : trimmed;
    if (!/[\\/]\.mesh-worktrees$/i.test(candidate)) {
      return candidate;
    }
  }

  if (trimmed) {
    const mainRepo = resolveMainRepoFromMeshWorktree(trimmed);
    if (mainRepo) return mainRepo;

    let cur = resolve(trimmed);
    if (isExistingDirectory(cur) && !/[\\/]\.mesh-worktrees$/i.test(cur)) {
      return cur;
    }
    for (let depth = 0; depth < 32; depth++) {
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
      if (isExistingDirectory(cur) && !/[\\/]\.mesh-worktrees$/i.test(cur)) {
        return cur;
      }
    }
  }

  const home = fallbackHome?.trim() || homedir();
  return isExistingDirectory(home) ? home : process.cwd();
}

export function encodeClaudeProjectDir(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = cwd.trim();
  const isWinStyle =
    platform === "win32" ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//?/");

  let target = trimmed;
  if (isWinStyle) {
    if (/^(?:\\\\\?\\|\/\/\?\/)unc[\\/]/i.test(target)) {
      target = `\\\\${target.slice(8)}`;
    } else if (/^(?:\\\\\?\\|\/\/\?\/)/.test(target)) {
      target = target.slice(4);
    }
    if (platform === "win32") {
      try {
        target = realpathSync(target);
        if (/^\\\\\?\\unc\\/i.test(target)) {
          target = `\\\\${target.slice(8)}`;
        } else if (target.startsWith("\\\\?\\")) {
          target = target.slice(4);
        }
      } catch {}
    }
    target = win32Path.normalize(target.replace(/\//g, "\\"));
    while (target.length > 1 && target.endsWith("\\") && !/^[A-Za-z]:\\$/.test(target) && target !== "\\\\") {
      target = target.slice(0, -1);
    }
  } else {
    target = resolve(trimmed);
    try {
      target = realpathSync(target);
    } catch {}
    if (target.length > 1) {
      target = target.replace(/\/+$/, "");
    }
  }

  return target.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * When Claude Code resumes in a fallback directory (e.g. main repo after worktree cleanup),
 * atomically copies (COPYFILE_EXCL, copy-not-move, 0600) the original session JSONL into
 * `<claudeConfigDir>/projects/<encodedEffectiveCwd>/<nativeId>.jsonl` so `claude --resume <sid>`
 * finds the full conversation history seamlessly without TOCTOU overwrite races.
 */
export function syncClaudeResumeSessionFile(opts: {
  session: Pick<UnifiedSession, "source" | "nativeId" | "cwd" | "sourcePath">;
  effectiveCwd: string;
  claudeConfigDir?: string;
}): string | undefined {
  const { session, effectiveCwd } = opts;
  if (session.source !== "claude") return undefined;
  const nativeId = session.nativeId?.trim();
  if (!nativeId || !SAFE_NATIVE_ID_RE.test(nativeId)) return undefined;
  if (!session.sourcePath || !existsSync(session.sourcePath)) return undefined;
  if (session.cwd && normalizeComparablePath(session.cwd) === normalizeComparablePath(effectiveCwd)) {
    return undefined;
  }

  const configDir =
    opts.claudeConfigDir?.trim() ||
    process.env.CLAUDE_CONFIG_DIR?.trim() ||
    join(homedir(), ".claude");
  const encodedDir = encodeClaudeProjectDir(effectiveCwd);
  const targetDir = join(configDir, "projects", encodedDir);
  const targetPath = join(targetDir, `${nativeId}.jsonl`);

  try {
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    try {
      copyFileSync(session.sourcePath, targetPath, constants.COPYFILE_EXCL);
      chmodSync(targetPath, 0o600);
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        return targetPath;
      }
      throw err;
    }
    return targetPath;
  } catch {
    return undefined;
  }
}
