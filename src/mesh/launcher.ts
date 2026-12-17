import { Database } from "bun:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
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

export function registerWorkBuddyDesktopSession(opts: {
  sessionId: string;
  cwd: string;
  prompt: string;
  model?: string;
  home?: string;
}): boolean {
  const wbHome = join(opts.home ?? homedir(), ".workbuddy");
  const projectsDir = join(wbHome, "projects");
  if (existsSync(projectsDir)) {
    try {
      for (const slug of readdirSync(projectsDir)) {
        const dir = join(projectsDir, slug);
        const jsonlPath = join(dir, `${opts.sessionId}.jsonl`);
        if (existsSync(jsonlPath)) {
          writeFileSync(
            join(dir, `${opts.sessionId}.acp-session.json`),
            JSON.stringify({ acpSessionId: opts.sessionId }) + "\n",
            "utf8",
          );
          break;
        }
      }
    } catch {}
  }

  const dbPath = join(wbHome, "workbuddy.db");
  if (!existsSync(dbPath)) return false;
  let db: Database | null = null;
  try {
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 3000");

    const cols = db.query("PRAGMA table_info(sessions)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    if (!Array.isArray(cols) || cols.length === 0) return false;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("id")) return false;

    const orderCol = colNames.has("updated_at") ? "updated_at" : "rowid";
    const templateRow = (db
      .query(`SELECT * FROM sessions ORDER BY ${orderCol} DESC LIMIT 1`)
      .get() ?? {}) as Record<string, unknown>;

    const effectiveModel = resolveWorkBuddyEffectiveModel(opts.model, opts.home ?? homedir()) ?? null;
    const title = opts.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "Tako Mesh Session";
    const now = Date.now();
    const overrides: Record<string, unknown> = {
      id: opts.sessionId,
      cwd: opts.cwd,
      user_id:
        typeof templateRow.user_id === "string" && templateRow.user_id.trim()
          ? templateRow.user_id
          : "anonymous",
      title,
      custom_title: null,
      status: "active",
      created_at: now,
      updated_at: now,
      last_activity_at: now,
      deleted_at: null,
      is_playground: 0,
      is_background_automation: null,
      source_mode: templateRow.source_mode ?? "craft",
      mode: templateRow.mode ?? "craft",
      model: effectiveModel ?? (templateRow.model as string | null) ?? null,
      permission_mode: templateRow.permission_mode ?? "bypassPermissions",
      use_sandbox_cli: templateRow.use_sandbox_cli ?? 1,
      addon_selection:
        templateRow.addon_selection ??
        JSON.stringify({
          version: 1,
          welcomeMode: "working",
          interactionMode: "craft",
          permissionMode: "bypassPermissions",
        }),
      thought_level: templateRow.thought_level ?? "medium",
      transport: "local",
      unread: 0,
      space_id: null,
      group_id: null,
      group_title: null,
      released_from_automation_id: null,
    };

    const insertCols: string[] = [];
    const insertVals: any[] = [];
    for (const col of cols) {
      let val: unknown;
      if (Object.prototype.hasOwnProperty.call(overrides, col.name)) {
        val = overrides[col.name];
      } else if (Object.prototype.hasOwnProperty.call(templateRow, col.name)) {
        val = templateRow[col.name];
      } else {
        val = undefined;
      }

      if (val === undefined || val === null) {
        if (col.dflt_value !== null) {
          // Let SQLite populate its own column DEFAULT
          continue;
        }
        if (col.notnull === 1) {
          const upperType = (col.type || "").toUpperCase();
          val = upperType.includes("INT") || upperType.includes("NUM") || upperType.includes("REAL") ? 0 : "";
        } else {
          val = null;
        }
      }

      insertCols.push(`"${col.name.replace(/"/g, '""')}"`);
      insertVals.push(val);
    }

    const placeholders = insertCols.map(() => "?").join(", ");
    db.query(`INSERT OR REPLACE INTO sessions (${insertCols.join(", ")}) VALUES (${placeholders})`).run(
      ...insertVals,
    );
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {}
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
      if (req.client === "workbuddy" && spec.preAssignedId) {
        registerWorkBuddyDesktopSession({
          sessionId: spec.preAssignedId,
          cwd: targetCwd,
          prompt: initialPrompt,
          model: req.model,
        });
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
