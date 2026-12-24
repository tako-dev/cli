import { spawn } from "node:child_process";
import { firstLine } from "../sessions/parser-utils";
import type { MeshLaunchResult } from "./launcher";
import {
  parseClaudeStreamJsonLine,
  parseCodexJsonLine,
  parsePlainTextChunk,
} from "./managed-runs-parsers";
import {
  appendManagedStreamEventSync,
  cleanupExpiredManagedRuns,
  ensureRunsDirSync,
  getManagedRunMetaPath,
  getManagedRunStreamPath,
  getManagedRunWorkerPidPath,
  listRecentCompletedManagedRuns,
  readManagedRunMeta,
  resolveCliEntryForWorker,
  resolveDefaultDbPath,
  resolveManagedRunsDir,
  resolveManagedRunAlias,
  safeRunFileId,
  upsertManagedLiveSession,
  writeAtomicSecureFileSync,
  writeAtomicSecureJsonSync,
  writeManagedRunMetaSync,
} from "./managed-runs-store";
import {
  nativeAlignsWithManaged,
  readManagedRunTurns,
} from "./managed-runs-stream";
import {
  DEFAULT_MANAGED_TIMEOUT_MS,
  type ManagedRunMeta,
  type ManagedRunStatus,
  type ManagedRunTurnsResult,
  type ManagedStreamEvent,
  type ManagedWorkerOptions,
  type ManagedWorkerSpawner,
  type SpawnManagedRunOptions,
} from "./managed-runs-types";
import { runManagedLaunchWorker } from "./managed-runs-worker";

export type {
  ManagedRunMeta,
  ManagedRunStatus,
  ManagedRunTurnsResult,
  ManagedStreamEvent,
  ManagedWorkerOptions,
  ManagedWorkerSpawner,
  SpawnManagedRunOptions,
};

export {
  appendManagedStreamEventSync,
  cleanupExpiredManagedRuns,
  getManagedRunMetaPath,
  getManagedRunStreamPath,
  getManagedRunWorkerPidPath,
  listRecentCompletedManagedRuns,
  nativeAlignsWithManaged,
  parseClaudeStreamJsonLine,
  parseCodexJsonLine,
  parsePlainTextChunk,
  readManagedRunMeta,
  readManagedRunTurns,
  resolveCliEntryForWorker,
  resolveManagedRunAlias,
  resolveManagedRunsDir,
  runManagedLaunchWorker,
  safeRunFileId,
  writeManagedRunMetaSync,
};

/**
 * Persists initial run metadata + user prompt stream + `live_sessions` record in 0ms,
 * spawns a detached `_run-worker` process, and returns immediately (<100ms for claude/workbuddy,
 * or up to `idWaitMs` default 1500ms waiting for native ID capture on agy/codex).
 */
export async function spawnDetachedManagedRun(
  opts: SpawnManagedRunOptions,
): Promise<MeshLaunchResult> {
  const now = Date.now();
  const sessionKey = opts.preAssignedId
    ? `${opts.sessionKeyPrefix}:${opts.preAssignedId}`
    : `${opts.sessionKeyPrefix}:managed-${crypto.randomUUID()}`;
  const title = firstLine(opts.prompt, 80) || `${opts.client} session`;
  const runsDir = resolveManagedRunsDir(opts.takoHome);
  const metaPath = getManagedRunMetaPath(sessionKey, opts.takoHome);
  const streamPath = getManagedRunStreamPath(sessionKey, opts.takoHome);
  const dbPath = opts.dbPath ?? resolveDefaultDbPath(opts.takoHome);

  const meta: ManagedRunMeta = {
    sessionKey,
    client: opts.client,
    cwd: opts.cwd,
    prompt: opts.prompt,
    title,
    ...(opts.model ? { model: opts.model } : {}),
    cmd: opts.cmd,
    args: opts.args,
    status: "starting",
    startedAt: now,
    updatedAt: now,
    streamPath,
    ...(opts.worktreeCreated !== undefined ? { worktreeCreated: opts.worktreeCreated } : {}),
    ...(opts.branchName ? { branchName: opts.branchName } : {}),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
    ...(opts.baseCommit ? { baseCommit: opts.baseCommit } : {}),
    ...(opts.takoHome ? { takoHome: opts.takoHome } : {}),
    dbPath,
    ...(opts.preAssignedId ? { preAssignedId: opts.preAssignedId } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
    timeoutMs: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_MANAGED_TIMEOUT_MS,
  };

  ensureRunsDirSync(runsDir);
  writeAtomicSecureJsonSync(metaPath, meta);
  appendManagedStreamEventSync(streamPath, { type: "user", text: opts.prompt, ts: now });
  appendManagedStreamEventSync(streamPath, {
    type: "status",
    activity: "正在启动本机 Agent…",
    ts: now,
  });

  // 0ms initial live registration so `tako mesh list` and `tako mesh read` see the new session instantly.
  // Parent NEVER mutates `metaPath` or `live_sessions` again after spawn (zero TOCTOU race with worker).
  upsertManagedLiveSession({
    dbPath,
    sessionKey,
    client: opts.client,
    cwd: opts.cwd,
    status: "running",
    title,
    currentActivity: "正在启动本机 Agent…",
    model: opts.model,
    startedAt: now,
  });

  let workerPid: number | undefined;
  try {
    if (opts.workerSpawner) {
      const spawned = opts.workerSpawner(metaPath, meta);
      workerPid = spawned?.pid;
    } else {
      const entry = resolveCliEntryForWorker();
      const spawnArgs = entry
        ? [entry, "mesh", "_run-worker", "--run-file", metaPath]
        : ["mesh", "_run-worker", "--run-file", metaPath];
      const worker = spawn(process.execPath, spawnArgs, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: opts.takoHome ? { ...process.env, TAKO_HOME: opts.takoHome } : process.env,
      });
      worker.on("error", () => {});
      worker.unref();
      workerPid = worker.pid;
    }
  } catch (err) {
    const errMsg = (err as Error)?.message || String(err);
    const failTs = Date.now();
    meta.status = "error";
    meta.error = errMsg;
    meta.endedAt = failTs;
    meta.updatedAt = failTs;
    writeAtomicSecureJsonSync(metaPath, meta);
    appendManagedStreamEventSync(streamPath, { type: "error", message: errMsg, ts: failTs });
    appendManagedStreamEventSync(streamPath, { type: "done", exitCode: -1, ts: failTs });
    upsertManagedLiveSession({
      dbPath,
      sessionKey,
      client: opts.client,
      cwd: opts.cwd,
      status: "idle_online",
      title,
      model: opts.model,
      startedAt: now,
    });
    return {
      ok: false,
      client: opts.client,
      mode: opts.mode ?? "headless",
      cwd: opts.cwd,
      worktreeCreated: opts.worktreeCreated,
      branchName: opts.branchName,
      repoRoot: opts.repoRoot,
      baseCommit: opts.baseCommit,
      error: errMsg,
    };
  }

  // Record workerPid to an isolated sidecar file (zero read-modify-write conflict with worker's meta.json / SQLite).
  if (workerPid !== undefined && Number.isInteger(workerPid) && workerPid > 0) {
    try {
      writeAtomicSecureFileSync(
        getManagedRunWorkerPidPath(sessionKey, opts.takoHome),
        `${workerPid}\n`,
      );
    } catch {}
  }

  let effectiveSessionId = sessionKey;
  let running = true;

  if (
    !opts.preAssignedId &&
    (opts.client === "agy" || opts.client === "codex" || opts.client === "grok" || opts.client === "pi")
  ) {
    const maxWaitMs = Math.max(0, Math.min(opts.idWaitMs ?? 1_500, 5_000));
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      const latest = readManagedRunMeta(sessionKey, opts.takoHome);
      if (latest?.aliasedSessionKey) {
        effectiveSessionId = latest.aliasedSessionKey;
        running = latest.status === "starting" || latest.status === "running";
        break;
      }
      if (
        latest &&
        (latest.status === "done" || latest.status === "error" || latest.status === "cancelled")
      ) {
        running = false;
        break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await Bun.sleep(Math.min(40, remaining));
    }
    const finalCheck = readManagedRunMeta(sessionKey, opts.takoHome);
    if (finalCheck?.aliasedSessionKey) {
      effectiveSessionId = finalCheck.aliasedSessionKey;
    }
    if (finalCheck) {
      running = finalCheck.status === "starting" || finalCheck.status === "running";
    }
  }

  return {
    ok: true,
    client: opts.client,
    mode: opts.mode ?? "headless",
    cwd: opts.cwd,
    async: true,
    running,
    sessionId: effectiveSessionId,
    pid: workerPid,
    streamLogPath: streamPath,
    ...(opts.worktreeCreated !== undefined ? { worktreeCreated: opts.worktreeCreated } : {}),
    ...(opts.branchName ? { branchName: opts.branchName } : {}),
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
    ...(opts.baseCommit ? { baseCommit: opts.baseCommit } : {}),
  };
}
