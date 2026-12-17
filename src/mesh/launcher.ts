import { Database } from "bun:sqlite";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { loadMeshConfig, resolveGitRepoInfo } from "./config";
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
  takoHome?: string;
}

export const ALLOWED_LAUNCH_CLIENTS: ReadonlySet<string> = new Set([
  "claude",
  "claude-code",
  "claude-desktop",
  "workbuddy",
  "codex",
  "agy",
  "antigravity",
  "grok",
  "pi",
  "dsh-tako",
]);

export const TERMINAL_LAUNCH_CLIENTS: Readonly<Record<string, string>> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  agy: "agy",
  grok: "grok",
  pi: "pi",
};

export function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildMacTerminalCommand(targetCwd: string, client: string): string | null {
  const cliFlag = TERMINAL_LAUNCH_CLIENTS[client];
  if (!cliFlag) return null;
  if (/[\r\n\0]/.test(targetCwd)) return null;
  return `cd ${quotePosixShellArg(targetCwd)} && tako ${cliFlag}`;
}

export const MAC_TERMINAL_OSASCRIPT = [
  "on run argv",
  "  set shellCmd to item 1 of argv",
  '  tell application "Terminal"',
  "    do script shellCmd",
  "    activate",
  "  end tell",
  "end run",
].join("\n");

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
  const rawSlug = (nameHint || shortId).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "").slice(0, 32);
  const slug = rawSlug || shortId;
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
    const egress = env.EGRESS_PROXY?.trim();
    const stripPatterns = (env.TAKO_MESH_STRIP_PROXY_PATTERNS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
      const val = env[k] || "";
      if ((egress && val === egress) || stripPatterns.some((pattern) => val.includes(pattern))) {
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

export function buildHeadlessLaunchCommand(
  client: string,
  prompt: string,
  model?: string,
  opts?: { allowSkipPermissions?: boolean },
): { cmd: string; args: string[]; sessionKeyPrefix: string; preAssignedId?: string } | null {
  const modelArgs = model ? ["--model", model] : [];
  const skipPerms = opts?.allowSkipPermissions === true;
  switch (client) {
    case "claude":
    case "claude-code": {
      const sid = crypto.randomUUID();
      return {
        cmd: "claude",
        args: ["--session-id", sid, ...(skipPerms ? ["--dangerously-skip-permissions"] : []), ...modelArgs, "-p", prompt],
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
        args: [wb, "--session-id", sid, ...(skipPerms ? ["-y"] : []), ...wbModelArgs, ...wbMcpArgs, "-p", prompt],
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

    const existing = db.query("SELECT 1 FROM sessions WHERE id = ? LIMIT 1").get(opts.sessionId);
    if (existing) return true;

    // Inspect all UNIQUE indexes and composite primary-key columns on sessions so we never clone UNIQUE values from templateRow.
    const uniqueCols = new Set<string>();
    for (const col of cols) {
      if (col.pk > 0 && col.name !== "id") uniqueCols.add(col.name);
    }
    const indexes = db.query("PRAGMA index_list(sessions)").all() as Array<{
      name: string;
      unique: number;
    }>;
    for (const idx of indexes) {
      if (idx.unique !== 1 || !idx.name) continue;
      const escapedIdx = idx.name.replace(/"/g, '""');
      const idxCols = db.query(`PRAGMA index_info("${escapedIdx}")`).all() as Array<{ name: string | null }>;
      for (const ic of idxCols) {
        if (ic.name && ic.name !== "id") uniqueCols.add(ic.name);
      }
    }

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
      permission_mode: templateRow.permission_mode ?? "default",
      use_sandbox_cli: templateRow.use_sandbox_cli ?? 1,
      addon_selection:
        templateRow.addon_selection ??
        JSON.stringify({
          version: 1,
          welcomeMode: "working",
          interactionMode: "craft",
          permissionMode: "default",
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
      } else if (uniqueCols.has(col.name)) {
        // Never clone UNIQUE column values from an existing user session.
        if (col.dflt_value !== null) {
          continue;
        }
        if (col.notnull === 1) {
          const upperType = (col.type || "").toUpperCase();
          val =
            upperType.includes("INT") || upperType.includes("NUM") || upperType.includes("REAL")
              ? now + Math.floor(Math.random() * 100_000)
              : `mesh-${opts.sessionId}-${col.name}`;
        } else {
          val = null;
        }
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
    const result = db
      .query(`INSERT OR IGNORE INTO sessions (${insertCols.join(", ")}) VALUES (${placeholders})`)
      .run(...insertVals);
    return result.changes > 0;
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
  if (!ALLOWED_LAUNCH_CLIENTS.has(req.client)) {
    return {
      ok: false,
      client: req.client,
      mode: req.mode ?? "headless",
      cwd: baseCwd,
      error: `Unsupported or disallowed client '${req.client}'. Allowed clients: ${[...ALLOWED_LAUNCH_CLIENTS].join(", ")}`,
    };
  }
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
    const shellCmd = buildMacTerminalCommand(targetCwd, req.client);
    if (!shellCmd) {
      return {
        ok: false,
        client: req.client,
        mode,
        cwd: targetCwd,
        error: `Unsupported terminal client '${req.client}'. Supported terminal clients: ${Object.keys(TERMINAL_LAUNCH_CLIENTS).join(", ")}`,
      };
    }
    if (process.platform === "darwin") {
      try {
        execFileSync("osascript", ["-e", MAC_TERMINAL_OSASCRIPT, "--", shellCmd], { timeout: 10_000 });
        return { ok: true, client: req.client, mode, cwd: targetCwd, worktreeCreated, branchName };
      } catch (err) {
        return { ok: false, client: req.client, mode, cwd: targetCwd, error: (err as Error).message };
      }
    }
    return { ok: false, client: req.client, mode, cwd: targetCwd, error: `Visible terminal spawn is currently supported on macOS; use mode='headless' instead.` };
  }

  // Headless collaborator launch
  const initialPrompt = req.prompt?.trim() || "Acknowledge session ready with a short one-line greeting.";
  const meshConfig = await loadMeshConfig(req.takoHome);
  const spec = buildHeadlessLaunchCommand(req.client, initialPrompt, req.model, {
    allowSkipPermissions: meshConfig.allowSkipPermissions === true,
  });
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
