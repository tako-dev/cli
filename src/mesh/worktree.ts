import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveGitRepoInfo } from "./config";

function listCheckedOutBranches(repoRoot: string): Set<string> {
  const out = new Set<string>();
  try {
    const raw = execFileSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      timeout: 10_000,
    });
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("branch refs/heads/")) {
        out.add(line.slice("branch refs/heads/".length).trim());
      }
    }
  } catch {}
  return out;
}

function randomSuffix4(): string {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 4);
}

export function sanitizeWorktreeSlug(raw: string | undefined, fallback: string): string {
  const cleaned = (raw || "")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/@\{/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  let slug = cleaned.slice(0, 27);
  while (slug.endsWith(".lock") || slug.endsWith(".") || slug.endsWith("-")) {
    if (slug.endsWith(".lock")) {
      slug = slug.slice(0, -5);
    } else {
      slug = slug.slice(0, -1);
    }
  }
  slug = slug.replace(/^[.-]+/, "");
  return slug || fallback;
}

export function resolveGitRepoRoot(cwd: string): string | undefined {
  const gitInfo = resolveGitRepoInfo(cwd);
  if (gitInfo.gitRoot) return gitInfo.gitRoot;
  if (!cwd || !existsSync(cwd)) return undefined;
  try {
    const out = execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function createIsolatedWorktree(
  cwd: string,
  nameHint?: string,
  knownRepoRoot?: string,
): { worktreePath: string; branchName: string; repoRoot: string; baseCommit: string } {
  const repoRoot = knownRepoRoot?.trim() || resolveGitRepoRoot(cwd);
  if (!repoRoot) {
    throw new Error("当前目录不是 Git 仓库，为保障文件安全 V1 暂仅支持在 Git 仓库内执行远程修改");
  }
  let baseCommit = "";
  try {
    baseCommit = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error("当前 Git 仓库尚无初始提交（HEAD 不存在），请先执行至少一次 git commit 后再启用隔离修改。");
  }
  if (!baseCommit) {
    throw new Error("当前 Git 仓库尚无初始提交（HEAD 不存在），请先执行至少一次 git commit 后再启用隔离修改。");
  }

  const shortId = crypto.randomUUID().slice(0, 8);
  const baseSlug = sanitizeWorktreeSlug(nameHint, shortId);
  const parentDir = dirname(repoRoot);
  const repoBase = basename(repoRoot);
  const checkedOut = listCheckedOutBranches(repoRoot);

  let slug = baseSlug;
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    const branchName = `mesh/${slug}`;
    const worktreePath = join(parentDir, `.mesh-worktrees`, `${repoBase}-${slug}`);
    if (attempt === 0 && (checkedOut.has(branchName) || existsSync(worktreePath))) {
      slug = `${baseSlug}-${randomSuffix4()}`;
      continue;
    }
    try {
      execFileSync("git", ["-C", repoRoot, "worktree", "add", "-b", branchName, worktreePath, baseCommit], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { worktreePath, branchName, repoRoot, baseCommit };
    } catch (err) {
      lastError = err;
      const msg = `${(err as Error)?.message ?? ""}\n${(err as { stderr?: Buffer | string })?.stderr ?? ""}`;
      if (/already checked out|already used by worktree|already exists/i.test(msg)) {
        slug = `${baseSlug}-${randomSuffix4()}`;
        continue;
      }
      throw err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Failed to create isolated worktree for '${cwd}'`);
}
