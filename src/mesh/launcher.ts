import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveGitRepoInfo } from "./config";
import {
  resolveWorkBuddyCliEntry,
  resolveWorkBuddyEffectiveModel,
  resolveWorkBuddyNodeBinary,
} from "./live-probe";

export type LaunchFormMode = "headless" | "terminal" | "gui";

export interface MeshLaunchRequest {
  client: string;
  cwd: string;
  prompt?: string;
  mode?: LaunchFormMode;
  model?: string;
  isolateWorktree?: boolean;
  name?: string;
  timeoutMs?: number;
}

export interface MeshLaunchResult {
  ok: boolean;
  client: string;
  mode: LaunchFormMode;
  cwd: string;
  worktreeCreated?: boolean;
  branchName?: string;
  sessionId?: string;
  replyText?: string;
  pid?: number;
  error?: string;
}

export function createIsolatedWorktree(cwd: string, nameHint?: string): { worktreePath: string; branchName: string } {
  const gitInfo = resolveGitRepoInfo(cwd);
  if (!gitInfo.gitRoot) {
    throw new Error(`Directory '${cwd}' is not inside a Git repository; cannot create an isolated worktree.`);
  }
  const shortId = crypto.randomUUID().slice(0, 8);
  const slug = (nameHint || shortId).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 32);
  const branchName = `mesh/${slug}`;
  const parentDir = dirname(gitInfo.gitRoot);
  const repoBase = basename(gitInfo.gitRoot);
  const worktreePath = join(parentDir, `.mesh-worktrees`, `${repoBase}-${slug}`);
  execFileSync("git", ["-C", gitInfo.gitRoot, "worktree", "add", "-B", branchName, worktreePath, "HEAD"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  return { worktreePath, branchName };
}

function macAppBundleName(client: string): string | undefined {
  switch (client) {
    case "antigravity":
    case "agy":
      return "Antigravity";
    case "workbuddy":
      return "WorkBuddy";
    case "codex":
      return "Codex";
    case "claude":
    case "claude-desktop":
      return "Claude";
    case "dsh-tako":
      return "DSH Tako";
    default:
      return undefined;
  }
}

export function buildCleanCrossClientEnv(targetClient: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (targetClient !== "agy" && targetClient !== "antigravity") {
    const egress = env.EGRESS_PROXY;
    for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
      const val = env[k] || "";
      if ((egress && val === egress) || val.includes("agy-") || val.includes("127.0.0.1:7201")) {
        delete env[k];
      }
    }
    delete env.EGRESS_PROXY;
    for (const k of Object.keys(env)) {
      if (k.startsWith("ANTIGRAVITY_")) delete env[k];
    }
  }
  if (targetClient === "workbuddy") {
    const wbHome = join(homedir(), ".workbuddy");
    env.CODEBUDDY_CONFIG_DIR = wbHome;
    env.WORKBUDDY_CONFIG_DIR = wbHome;
    env.CODEBUDDY_HOST = "workbuddy-desktop";
  }
  return env;
}

function buildHeadlessLaunchCommand(
  client: string,
  prompt: string,
  model?: string,
): { cmd: string; args: string[]; sessionKeyPrefix: string; preAssignedId?: string } | null {
  const modelArgs = model ? ["--model", model] : [];
  switch (client) {
    case "claude":
    case "claude-code": {
      const sid = crypto.randomUUID();
      return {
        cmd: "claude",
        args: ["--session-id", sid, "--dangerously-skip-permissions", ...modelArgs, "-p", prompt],
        sessionKeyPrefix: "claude",
        preAssignedId: sid,
      };
    }
    case "workbuddy": {
      const wb = resolveWorkBuddyCliEntry();
      if (!wb) return null;
      const sid = crypto.randomUUID();
      const wbModel = resolveWorkBuddyEffectiveModel(model);
      const wbModelArgs = wbModel ? ["--model", wbModel] : [];
      const wbMcpPath = join(homedir(), ".workbuddy", "mcp.json");
      const wbMcpArgs = existsSync(wbMcpPath) ? ["--mcp-config", wbMcpPath] : [];
      return {
        cmd: resolveWorkBuddyNodeBinary(),
        args: [wb, "--session-id", sid, "-y", ...wbModelArgs, ...wbMcpArgs, "-p", prompt],
        sessionKeyPrefix: "workbuddy",
        preAssignedId: sid,
      };
    }
    case "codex":
      return {
        cmd: "codex",
        args: ["exec", ...modelArgs, prompt],
        sessionKeyPrefix: "codex",
      };
    case "agy":
      return {
        cmd: "agy",
        args: [...modelArgs, "-p", prompt],
        sessionKeyPrefix: "agy",
      };
    case "grok":
      return {
        cmd: "grok",
        args: [...modelArgs, "-p", prompt],
        sessionKeyPrefix: "grok",
      };
    case "pi":
      return {
        cmd: "pi",
        args: [...modelArgs, "-p", prompt],
        sessionKeyPrefix: "pi",
      };
    default:
      return null;
  }
}

export async function launchMeshSession(req: MeshLaunchRequest): Promise<MeshLaunchResult> {
  const baseCwd = resolve(req.cwd || process.cwd());
  if (!existsSync(baseCwd)) {
    return { ok: false, client: req.client, mode: req.mode ?? "headless", cwd: baseCwd, error: `Directory does not exist: ${baseCwd}` };
  }

  let targetCwd = baseCwd;
  let worktreeCreated = false;
  let branchName: string | undefined;
  if (req.isolateWorktree) {
    try {
      const wt = createIsolatedWorktree(baseCwd, req.name);
      targetCwd = wt.worktreePath;
      branchName = wt.branchName;
      worktreeCreated = true;
    } catch (err) {
      return {
        ok: false,
        client: req.client,
        mode: req.mode ?? "headless",
        cwd: baseCwd,
        error: (err as Error).message,
      };
    }
  }

  const mode: LaunchFormMode = req.mode ?? (["antigravity", "claude-desktop", "dsh-tako"].includes(req.client) ? "gui" : "headless");

  if (mode === "gui" && !(req.client === "workbuddy" && req.prompt?.trim())) {
    const appName = macAppBundleName(req.client);
    if (process.platform === "darwin" && appName) {
      try {
        execFileSync("open", ["-a", appName, targetCwd], { timeout: 10_000 });
        return { ok: true, client: req.client, mode, cwd: targetCwd, worktreeCreated, branchName };
      } catch (err) {
        return { ok: false, client: req.client, mode, cwd: targetCwd, error: (err as Error).message };
      }
    }
    return { ok: false, client: req.client, mode, cwd: targetCwd, error: `GUI launch not available for client '${req.client}' on ${process.platform}` };
  }

  if (mode === "terminal") {
    const cliFlag = req.client === "claude-code" ? "claude" : req.client;
    if (process.platform === "darwin") {
      const script = `tell application "Terminal" to do script "cd ${JSON.stringify(targetCwd)} && tako ${cliFlag}"`;
      try {
        execFileSync("osascript", ["-e", script], { timeout: 10_000 });
        return { ok: true, client: req.client, mode, cwd: targetCwd, worktreeCreated, branchName };
      } catch (err) {
        return { ok: false, client: req.client, mode, cwd: targetCwd, error: (err as Error).message };
      }
    }
    return { ok: false, client: req.client, mode, cwd: targetCwd, error: `Visible terminal spawn is currently supported on macOS; use mode='headless' instead.` };
  }

  // Headless collaborator launch
  const initialPrompt = req.prompt?.trim() || "Acknowledge session ready with a short one-line greeting.";
  const spec = buildHeadlessLaunchCommand(req.client, initialPrompt, req.model);
  if (!spec) {
    return { ok: false, client: req.client, mode, cwd: targetCwd, error: `Unsupported headless client '${req.client}'` };
  }

  return new Promise((resolvePromise) => {
    const child = spawn(spec.cmd, spec.args, {
      cwd: targetCwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCleanCrossClientEnv(req.client),
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, req.timeoutMs ?? 120_000);
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolvePromise({
          ok: false,
          client: req.client,
          mode,
          cwd: targetCwd,
          worktreeCreated,
          branchName,
          error: stderr.trim() || `Process exited with code ${code}`,
        });
        return;
      }
      if (mode === "gui" && req.client === "workbuddy" && process.platform === "darwin" && spec.preAssignedId) {
        try {
          execFileSync("open", [`workbuddy://chat/${encodeURIComponent(spec.preAssignedId)}`], {
            timeout: 10_000,
          });
        } catch {
          try {
            execFileSync("open", ["-a", "WorkBuddy", targetCwd], { timeout: 10_000 });
          } catch {}
        }
      }
      resolvePromise({
        ok: true,
        client: req.client,
        mode,
        cwd: targetCwd,
        worktreeCreated,
        branchName,
        sessionId: spec.preAssignedId ? `${spec.sessionKeyPrefix}:${spec.preAssignedId}` : undefined,
        replyText: stdout.trim(),
        pid: child.pid,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        client: req.client,
        mode,
        cwd: targetCwd,
        worktreeCreated,
        branchName,
        error: err.message,
      });
    });
  });
}
