import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  diffNewAgyConversationId,
  isAgyEnvelopeObject,
  parseAgyHeadlessOutput,
  snapshotAgyBrainIds,
} from "./agy-launch-output";
import { diffNewCodexSessionId, snapshotCodexRolloutFiles } from "./codex-launch-output";
import { loadMeshConfig } from "./config";
import { diffNewGrokSessionId, snapshotGrokSessionFiles } from "./grok-launch-output";
import {
  detectWorkBuddyAuthRequiredError,
  resolveWorkBuddyCliEntry,
  resolveWorkBuddyEffectiveModel,
  resolveWorkBuddyNodeBinary,
} from "./live-probe";
import { spawnDetachedManagedRun, type ManagedWorkerSpawner } from "./managed-runs";
import { validateMeshModelId } from "./protocol";
import { diffNewPiSessionId, snapshotPiSessionFiles } from "./pi-launch-output";
import { resolveCrossPlatformSpawn, spawnSafe } from "./spawn-safe";
import { registerWorkBuddyDesktopSession } from "./workbuddy-desktop";
import { createIsolatedWorktree, resolveGitRepoRoot, sanitizeWorktreeSlug } from "./worktree";
export {
  createIsolatedWorktree,
  diffNewAgyConversationId,
  diffNewCodexSessionId,
  diffNewGrokSessionId,
  diffNewPiSessionId,
  isAgyEnvelopeObject,
  parseAgyHeadlessOutput,
  registerWorkBuddyDesktopSession,
  resolveCrossPlatformSpawn,
  resolveGitRepoRoot,
  sanitizeWorktreeSlug,
  snapshotAgyBrainIds,
  snapshotCodexRolloutFiles,
  snapshotGrokSessionFiles,
  snapshotPiSessionFiles,
};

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
  async?: boolean;
  wait?: boolean;
  dbPath?: string;
  idWaitMs?: number;
  workerSpawner?: ManagedWorkerSpawner;
}

const SWITCH_AUTO_ASYNC_NAME_RE = /^task-[0-9a-f]{8}$/i;

/**
 * Determines whether a headless launch should use the detached async managed runner.
 * - Explicit `wait: true` always forces synchronous execution.
 * - Explicit `async: true` or `wait: false` enables async managed launch.
 * - Backwards-compatible Switch fast-path: unnamed wait/async with Switch's `task-<8hex>` name
 *   AND `!worktreeCreated` (so old Switch versions never prematurely delete an active worktree).
 * - All other calls default to synchronous (`false`) for 100% backwards compatibility.
 */
export function shouldUseAsyncManagedLaunch(
  req: Pick<MeshLaunchRequest, "async" | "wait" | "name">,
  worktreeCreated: boolean,
): boolean {
  if (req.wait === true) return false;
  if (req.async === true || req.wait === false) return true;
  if (req.wait === undefined && req.async === undefined) {
    if (!worktreeCreated && typeof req.name === "string" && SWITCH_AUTO_ASYNC_NAME_RE.test(req.name.trim())) {
      return true;
    }
  }
  return false;
}

export const SUPPORTED_HEADLESS_LAUNCH_CLIENTS = new Set([
  "agy",
  "claude",
  "codex",
  "workbuddy",
  "grok",
  "pi",
]);

export const UNSUPPORTED_HEADLESS_LAUNCH_CLIENTS = new Set([
  "gemini",
  "dsh-tako",
  "traex",
]);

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
  antigravity: "agy",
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

export function normalizeMeshClient(client: string): string {
  const lowered = (client || "").trim().toLowerCase();
  if (lowered === "antigravity") return "agy";
  if (lowered === "claude-code") return "claude";
  return lowered;
}

export function unsupportedHeadlessLaunchMessage(client: string): string {
  return `客户端「${client}」暂不支持远程 headless launch，请改用 chat 接管已有会话。`;
}

export interface MeshLaunchResult {
  ok: boolean;
  client: string;
  mode: LaunchFormMode;
  cwd: string;
  worktreeCreated?: boolean;
  branchName?: string;
  repoRoot?: string;
  baseCommit?: string;
  sessionId?: string;
  replyText?: string;
  pid?: number;
  async?: boolean;
  running?: boolean;
  streamLogPath?: string;
  error?: string;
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
  opts?: { allowSkipPermissions?: boolean; streamJson?: boolean },
): { cmd: string; args: string[]; sessionKeyPrefix: string; preAssignedId?: string } | null {
  const checkedModel = validateMeshModelId(model);
  const safeModel = checkedModel.ok ? checkedModel.model : undefined;
  const modelArgs = safeModel ? ["--model", safeModel] : [];
  const skipPerms = opts?.allowSkipPermissions === true;
  const streamJson = opts?.streamJson === true;
  switch (client) {
    case "claude":
    case "claude-code": {
      const sid = crypto.randomUUID();
      return {
        cmd: "claude",
        args: [
          "--session-id",
          sid,
          ...(skipPerms ? ["--dangerously-skip-permissions"] : []),
          ...modelArgs,
          ...(streamJson ? ["--output-format", "stream-json", "--verbose", "--include-partial-messages"] : []),
          "-p",
          prompt,
        ],
        sessionKeyPrefix: "claude",
        preAssignedId: sid,
      };
    }
    case "workbuddy": {
      const wb = resolveWorkBuddyCliEntry();
      if (!wb) return null;
      const sid = crypto.randomUUID();
      const wbModel = resolveWorkBuddyEffectiveModel(safeModel);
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
        args: [
          "exec",
          ...(streamJson ? ["--json"] : []),
          "--skip-git-repo-check",
          ...(skipPerms ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
          ...modelArgs,
          "--",
          prompt,
        ],
        sessionKeyPrefix: "codex",
      };
    case "agy":
      return {
        cmd: "agy",
        args: [...modelArgs, "--output-format", "json", "-p", prompt],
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
  const rawClient = (req.client || "").trim().toLowerCase();
  const normalizedClient = normalizeMeshClient(req.client);
  const baseCwd = resolve(req.cwd || process.cwd());
  const defaultMode: LaunchFormMode = ["claude-desktop", "dsh-tako"].includes(rawClient) ? "gui" : "headless";
  const mode: LaunchFormMode = req.mode ?? defaultMode;

  const modelCheck = validateMeshModelId(req.model);
  if (!modelCheck.ok) {
    return {
      ok: false,
      client: normalizedClient || req.client,
      mode,
      cwd: baseCwd,
      error: modelCheck.error,
    };
  }
  const validatedModel = modelCheck.model;

  if (!ALLOWED_LAUNCH_CLIENTS.has(rawClient) && !UNSUPPORTED_HEADLESS_LAUNCH_CLIENTS.has(normalizedClient)) {
    return {
      ok: false,
      client: normalizedClient || req.client,
      mode,
      cwd: baseCwd,
      error: `Unsupported or disallowed client '${req.client}'. Allowed clients: ${[...ALLOWED_LAUNCH_CLIENTS].join(", ")}`,
    };
  }
  if (!existsSync(baseCwd)) {
    return { ok: false, client: normalizedClient, mode, cwd: baseCwd, error: `Directory does not exist: ${baseCwd}` };
  }

  const willRunHeadless =
    mode === "headless" || (mode === "gui" && normalizedClient === "workbuddy" && Boolean(req.prompt?.trim()));
  const initialPrompt = req.prompt?.trim() || "Acknowledge session ready with a short one-line greeting.";
  let allowSkipPermissions = false;

  if (willRunHeadless) {
    if (
      UNSUPPORTED_HEADLESS_LAUNCH_CLIENTS.has(normalizedClient) ||
      !SUPPORTED_HEADLESS_LAUNCH_CLIENTS.has(normalizedClient) ||
      (normalizedClient === "workbuddy" && !resolveWorkBuddyCliEntry())
    ) {
      return {
        ok: false,
        client: normalizedClient,
        mode,
        cwd: baseCwd,
        error: unsupportedHeadlessLaunchMessage(normalizedClient),
      };
    }
    const meshConfig = await loadMeshConfig(req.takoHome);
    allowSkipPermissions = meshConfig.allowSkipPermissions === true;
  }

  let targetCwd = baseCwd;
  let worktreeCreated = false;
  let branchName: string | undefined;
  let repoRoot: string | undefined;
  let baseCommit: string | undefined;
  if (req.isolateWorktree) {
    const detectedGitRoot = resolveGitRepoRoot(baseCwd);
    if (detectedGitRoot) {
      try {
        const wt = createIsolatedWorktree(baseCwd, req.name, detectedGitRoot);
        targetCwd = wt.worktreePath;
        branchName = wt.branchName;
        repoRoot = wt.repoRoot;
        baseCommit = wt.baseCommit;
        worktreeCreated = true;
      } catch (err) {
        return {
          ok: false,
          client: normalizedClient,
          mode,
          cwd: baseCwd,
          error: (err as Error).message,
        };
      }
    }
    // Non-Git directories (e.g. ~/TakoWorkspace) degrade gracefully to direct execution with worktreeCreated=false.
  }

  if (mode === "gui" && !willRunHeadless) {
    const appName = macAppBundleName(normalizedClient);
    if (process.platform === "darwin" && appName) {
      try {
        execFileSync("open", ["-a", appName, targetCwd], { timeout: 10_000 });
        return { ok: true, client: normalizedClient, mode, cwd: targetCwd, worktreeCreated, branchName, repoRoot, baseCommit };
      } catch (err) {
        return { ok: false, client: normalizedClient, mode, cwd: targetCwd, worktreeCreated, branchName, repoRoot, baseCommit, error: (err as Error).message };
      }
    }
    return { ok: false, client: normalizedClient, mode, cwd: targetCwd, worktreeCreated, branchName, repoRoot, baseCommit, error: `GUI launch not available for client '${normalizedClient}' on ${process.platform}` };
  }

  if (mode === "terminal") {
    const shellCmd = buildMacTerminalCommand(targetCwd, rawClient) ?? buildMacTerminalCommand(targetCwd, normalizedClient);
    if (!shellCmd) {
      return {
        ok: false,
        client: normalizedClient,
        mode,
        cwd: targetCwd,
        worktreeCreated,
        branchName,
        repoRoot,
        baseCommit,
        error: `Unsupported terminal client '${req.client}'. Supported terminal clients: ${Object.keys(TERMINAL_LAUNCH_CLIENTS).join(", ")}`,
      };
    }
    if (process.platform === "darwin") {
      try {
        execFileSync("osascript", ["-e", MAC_TERMINAL_OSASCRIPT, "--", shellCmd], { timeout: 10_000 });
        return { ok: true, client: normalizedClient, mode, cwd: targetCwd, worktreeCreated, branchName, repoRoot, baseCommit };
      } catch (err) {
        return { ok: false, client: normalizedClient, mode, cwd: targetCwd, worktreeCreated, branchName, repoRoot, baseCommit, error: (err as Error).message };
      }
    }
    return { ok: false, client: normalizedClient, mode, cwd: targetCwd, worktreeCreated, branchName, repoRoot, baseCommit, error: `Visible terminal spawn is currently supported on macOS; use mode='headless' instead.` };
  }

  // Headless collaborator launch
  const useAsync = shouldUseAsyncManagedLaunch(req, worktreeCreated);
  const spec = buildHeadlessLaunchCommand(normalizedClient, initialPrompt, validatedModel, {
    allowSkipPermissions,
    streamJson: useAsync,
  });
  if (!spec) {
    return {
      ok: false,
      client: normalizedClient,
      mode,
      cwd: targetCwd,
      worktreeCreated,
      branchName,
      repoRoot,
      baseCommit,
      error: unsupportedHeadlessLaunchMessage(normalizedClient),
    };
  }

  if (useAsync) {
    return spawnDetachedManagedRun({
      client: normalizedClient,
      cwd: targetCwd,
      prompt: initialPrompt,
      model: validatedModel,
      cmd: spec.cmd,
      args: spec.args,
      sessionKeyPrefix: spec.sessionKeyPrefix,
      preAssignedId: spec.preAssignedId,
      mode,
      worktreeCreated,
      branchName,
      repoRoot,
      baseCommit,
      timeoutMs: req.timeoutMs,
      takoHome: req.takoHome,
      dbPath: req.dbPath,
      idWaitMs: req.idWaitMs,
      workerSpawner: req.workerSpawner,
    });
  }
  const agyBeforeIds = normalizedClient === "agy" ? snapshotAgyBrainIds() : undefined;
  const codexBeforeFiles = normalizedClient === "codex" ? snapshotCodexRolloutFiles() : undefined;
  const grokBeforeFiles = normalizedClient === "grok" ? snapshotGrokSessionFiles() : undefined;
  const piBeforeFiles = normalizedClient === "pi" ? snapshotPiSessionFiles() : undefined;
  const baseResult = {
    client: normalizedClient,
    mode,
    cwd: targetCwd,
    worktreeCreated,
    branchName,
    repoRoot,
    baseCommit,
  };

  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnSafe(spec.cmd, spec.args, {
        cwd: targetCwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildCleanCrossClientEnv(normalizedClient),
      });
    } catch (err) {
      resolvePromise({ ok: false, ...baseResult, error: (err as Error).message });
      return;
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, req.timeoutMs ?? 120_000);
    child.stdout?.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const parsedErr = normalizedClient === "agy" ? parseAgyHeadlessOutput(stdout).errorText : undefined;
        resolvePromise({
          ok: false,
          ...baseResult,
          error: stderr.trim() || parsedErr || `Process exited with code ${code}`,
        });
        return;
      }
      if (normalizedClient === "workbuddy") {
        const authErr = detectWorkBuddyAuthRequiredError(stdout, stderr);
        if (authErr) {
          resolvePromise({ ok: false, ...baseResult, pid: child.pid, error: authErr });
          return;
        }
      }
      if (normalizedClient === "workbuddy" && spec.preAssignedId) {
        registerWorkBuddyDesktopSession({
          sessionId: spec.preAssignedId,
          cwd: targetCwd,
          prompt: initialPrompt,
          model: validatedModel,
        });
      }
      if (mode === "gui" && normalizedClient === "workbuddy" && process.platform === "darwin" && spec.preAssignedId) {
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

      let resolvedNativeId = spec.preAssignedId;
      let replyText = stdout.trim();
      if (normalizedClient === "agy") {
        const parsedAgy = parseAgyHeadlessOutput(stdout);
        replyText = parsedAgy.replyText;
        resolvedNativeId =
          parsedAgy.conversationId ??
          (agyBeforeIds ? diffNewAgyConversationId(agyBeforeIds, { cwd: targetCwd }) : undefined);
        if (parsedAgy.isEnvelopeError && !replyText) {
          resolvePromise({
            ok: false,
            ...baseResult,
            sessionId: resolvedNativeId ? `${spec.sessionKeyPrefix}:${resolvedNativeId}` : undefined,
            pid: child.pid,
            error: parsedAgy.errorText || "Antigravity returned an error envelope.",
          });
          return;
        }
      } else if (normalizedClient === "codex" && !resolvedNativeId && codexBeforeFiles) {
        resolvedNativeId = diffNewCodexSessionId(codexBeforeFiles, { cwd: targetCwd });
      } else if (normalizedClient === "grok" && !resolvedNativeId && grokBeforeFiles) {
        resolvedNativeId = diffNewGrokSessionId(grokBeforeFiles, { cwd: targetCwd, prompt: initialPrompt });
      } else if (normalizedClient === "pi" && !resolvedNativeId && piBeforeFiles) {
        resolvedNativeId = diffNewPiSessionId(piBeforeFiles, { cwd: targetCwd, prompt: initialPrompt });
      }

      resolvePromise({
        ok: true,
        ...baseResult,
        sessionId: resolvedNativeId ? `${spec.sessionKeyPrefix}:${resolvedNativeId}` : undefined,
        replyText,
        pid: child.pid,
      });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ ok: false, ...baseResult, error: err.message });
    });
  });
}
