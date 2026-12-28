import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { LastTurnSummary, LiveSessionStatus } from "../sessions/types";
import { buildCleanCrossClientEnv } from "./launcher";
import {
  parseClaudeStreamJsonLine,
  parseCodexJsonLine,
  parsePlainTextChunk,
} from "./managed-runs-parsers";
import {
  appendManagedStreamEventSync,
  cleanupExpiredManagedRuns,
  getManagedRunStreamPath,
  readManagedRunMeta,
  resolveDefaultDbPath,
  safeRunFileId,
  upsertManagedLiveSession,
  writeManagedRunMetaSync,
} from "./managed-runs-store";
import {
  ACTIVITY_THROTTLE_MS,
  DEFAULT_CANCEL_KILL_DELAY_MS,
  DEFAULT_CANCEL_TERM_DELAY_MS,
  DEFAULT_EXIT_CLOSE_GRACE_MS,
  DEFAULT_MANAGED_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  MAX_RAW_STDERR_BYTES,
  MAX_RAW_STDOUT_BYTES,
  type ManagedRunMeta,
  type ManagedStreamEvent,
  type ManagedWorkerOptions,
} from "./managed-runs-types";
import {
  captureClientNativeSnapshots,
  finalizeManagedWorkerRun,
  finalizePreCancelledWorkerRun,
  finalizeSpawnFailedWorkerRun,
  probeNativeSessionKey,
  type ManagedWorkerRuntimeState,
} from "./managed-runs-worker-finalize";
import { spawnSafe } from "./spawn-safe";

/**
 * Executed by `tako mesh _run-worker --run-file <path>` in an isolated detached process.
 */
export async function runManagedLaunchWorker(
  runFilePath: string,
  opts?: ManagedWorkerOptions,
): Promise<ManagedRunMeta | null> {
  let meta: ManagedRunMeta;
  try {
    meta = JSON.parse(readFileSync(runFilePath, "utf8")) as ManagedRunMeta;
  } catch {
    return null;
  }

  const runsDir = dirname(runFilePath);
  const protectIds = new Set<string>([safeRunFileId(meta.sessionKey)]);
  if (meta.aliasedSessionKey) protectIds.add(safeRunFileId(meta.aliasedSessionKey));
  cleanupExpiredManagedRuns(runsDir, protectIds);

  const effectiveHome = meta.takoHome;
  const dbPath = meta.dbPath ?? resolveDefaultDbPath(effectiveHome);
  const streamPath = meta.streamPath ?? getManagedRunStreamPath(meta.sessionKey, effectiveHome);

  const isCancelledOnDisk = (): boolean => {
    const primaryDisk = readManagedRunMeta(meta.sessionKey, effectiveHome);
    const aliasDisk = meta.aliasedSessionKey
      ? readManagedRunMeta(meta.aliasedSessionKey, effectiveHome)
      : null;
    return primaryDisk?.status === "cancelled" || aliasDisk?.status === "cancelled";
  };

  const state: ManagedWorkerRuntimeState = {
    cancelled: isCancelledOnDisk(),
    timedOut: false,
    emittedDone: false,
    emittedError: false,
    lastErrorMessage: undefined,
    toolCount: 0,
    lastAssistantText: "",
    stdoutLineBuf: "",
    rawStdout: "",
    rawStdoutTruncated: false,
    rawStderr: "",
  };

  // Register signal handlers BEFORE persisting workerPid/childPid so a pause/cancel SIGTERM
  // from another process can never hit the default terminate disposition during startup.
  let sigTermTimer: ReturnType<typeof setTimeout> | null = null;
  let sigKillTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelTermDelayMs = opts?.cancelTermDelayMs ?? DEFAULT_CANCEL_TERM_DELAY_MS;
  const cancelKillDelayMs = opts?.cancelKillDelayMs ?? DEFAULT_CANCEL_KILL_DELAY_MS;

  let child: ReturnType<typeof spawnSafe> | undefined;
  let cancelEscalationStarted = false;
  const isChildStillRunning = (): boolean =>
    child !== undefined && child.exitCode === null && child.signalCode === null;

  // Three-stage escalation: SIGINT -> cancelTermDelayMs SIGTERM -> cancelKillDelayMs SIGKILL.
  // Never checks `!child.killed` because Bun/Node sets `child.killed = true` on the very first kill().
  const startCancelEscalation = () => {
    if (cancelEscalationStarted || !isChildStillRunning()) return;
    cancelEscalationStarted = true;
    try {
      child?.kill("SIGINT");
    } catch {}
    sigTermTimer = setTimeout(() => {
      try {
        if (isChildStillRunning()) child?.kill("SIGTERM");
      } catch {}
      sigKillTimer = setTimeout(() => {
        try {
          if (isChildStillRunning()) child?.kill("SIGKILL");
        } catch {}
      }, cancelKillDelayMs);
      sigKillTimer.unref?.();
    }, cancelTermDelayMs);
    sigTermTimer.unref?.();
  };

  const persistMetaSafely = () => {
    let becameCancelled = false;
    if (!state.cancelled && isCancelledOnDisk()) {
      state.cancelled = true;
      becameCancelled = true;
    }
    if (state.cancelled && (meta.status === "starting" || meta.status === "running")) {
      meta.status = "cancelled";
    }
    writeManagedRunMetaSync(meta, effectiveHome, runFilePath);
    // Disk may have been marked cancelled by pause-session without us receiving its signal
    // (or the signal may arrive later); escalate as soon as we observe cancellation.
    if (becameCancelled) startCancelEscalation();
  };

  const onSignal = () => {
    if (!state.cancelled) {
      state.cancelled = true;
      meta.status = "cancelled";
      meta.updatedAt = Date.now();
      persistMetaSafely();
    }
    startCancelEscalation();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  meta.workerPid = process.pid;
  meta.status = state.cancelled ? "cancelled" : "running";
  meta.updatedAt = Date.now();
  persistMetaSafely();

  if (state.cancelled) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    return finalizePreCancelledWorkerRun(meta, { dbPath, streamPath, persistMetaSafely });
  }

  const snapshots = captureClientNativeSnapshots(meta.client);
  let activeSessionKey = meta.aliasedSessionKey ?? meta.sessionKey;
  let currentActivity: string | undefined = "正在启动本机 Agent…";
  let lastWrittenStatusActivity: string | undefined;
  let settled = false;
  let lastLiveFlushAt = 0;
  let liveFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let idProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutKillTimer: ReturnType<typeof setTimeout> | null = null;
  let exitGraceTimer: ReturnType<typeof setTimeout> | null = null;
  const seenToolCallIds = new Set<string>();

  const throttleMs = opts?.activityThrottleMs ?? ACTIVITY_THROTTLE_MS;
  const exitCloseGraceMs = opts?.exitCloseGraceMs ?? DEFAULT_EXIT_CLOSE_GRACE_MS;

  const flushLiveNow = (
    status: LiveSessionStatus,
    activity?: string,
    extra?: { lastTurnSummary?: LastTurnSummary; deleteOldKey?: string },
  ): boolean => {
    if (liveFlushTimer) {
      clearTimeout(liveFlushTimer);
      liveFlushTimer = null;
    }
    lastLiveFlushAt = Date.now();
    const isTerminalIdle = status === "idle_online" || status === "offline_resumable";
    return upsertManagedLiveSession({
      dbPath,
      sessionKey: activeSessionKey,
      client: meta.client,
      cwd: meta.cwd,
      pid: isTerminalIdle ? undefined : (meta.childPid ?? process.pid),
      clearPid: isTerminalIdle,
      status,
      title: meta.title,
      currentActivity: activity,
      model: meta.model,
      workerPid: isTerminalIdle ? undefined : process.pid,
      startedAt: meta.startedAt,
      lastTurnSummary: extra?.lastTurnSummary,
      deleteOldKey: extra?.deleteOldKey,
    });
  };

  const scheduleLiveActivityFlush = (activity: string | undefined) => {
    if (settled) return;
    currentActivity = activity;
    const elapsed = Date.now() - lastLiveFlushAt;
    if (elapsed >= throttleMs) {
      if (liveFlushTimer) {
        clearTimeout(liveFlushTimer);
        liveFlushTimer = null;
      }
      flushLiveNow("running", currentActivity);
    } else if (!liveFlushTimer) {
      liveFlushTimer = setTimeout(() => {
        liveFlushTimer = null;
        if (settled) return;
        flushLiveNow("running", currentActivity);
      }, throttleMs - elapsed);
      liveFlushTimer.unref?.();
    }
  };

  const bindRealSessionKey = (realKey: string, ts: number, alreadyEmittedEvent = false) => {
    if (!realKey || realKey === activeSessionKey) return;
    const oldSyntheticKey = meta.sessionKey.includes(":managed-") ? meta.sessionKey : undefined;
    meta.aliasedSessionKey = realKey;
    meta.updatedAt = ts;
    activeSessionKey = realKey;
    if (!alreadyEmittedEvent) {
      appendManagedStreamEventSync(streamPath, { type: "session_alias", realSessionKey: realKey, ts });
    }
    persistMetaSafely();
    flushLiveNow("running", currentActivity, {
      ...(oldSyntheticKey ? { deleteOldKey: oldSyntheticKey } : {}),
    });
  };

  const recordParsedEvents = (events: ManagedStreamEvent[]) => {
    for (const ev of events) {
      if (ev.type === "status") {
        if (ev.activity === lastWrittenStatusActivity) continue;
        lastWrittenStatusActivity = ev.activity;
      } else {
        lastWrittenStatusActivity = undefined;
      }

      appendManagedStreamEventSync(streamPath, ev);

      if (ev.type === "session_alias") {
        bindRealSessionKey(ev.realSessionKey, ev.ts, true);
      } else if (ev.type === "status") {
        scheduleLiveActivityFlush(ev.activity);
      } else if (ev.type === "tool_start") {
        if (!ev.callId || !seenToolCallIds.has(ev.callId)) {
          if (ev.callId) seenToolCallIds.add(ev.callId);
          state.toolCount++;
        }
        scheduleLiveActivityFlush(`正在执行 ${ev.toolName}: ${ev.summary}`);
      } else if (ev.type === "tool_done") {
        scheduleLiveActivityFlush("正在处理工具结果…");
      } else if (ev.type === "assistant_delta") {
        scheduleLiveActivityFlush("正在回复…");
      } else if (ev.type === "assistant") {
        if (ev.model && !meta.model) {
          meta.model = ev.model;
          meta.updatedAt = ev.ts;
          persistMetaSafely();
        }
        if (ev.text.trim()) state.lastAssistantText = ev.text.trim();
        scheduleLiveActivityFlush("正在回复…");
      } else if (ev.type === "error") {
        state.emittedError = true;
        if (ev.message && ev.message.trim()) state.lastErrorMessage = ev.message.trim();
      } else if (ev.type === "done") {
        state.emittedDone = true;
      }
    }
  };

  // Re-check cancellation right before spawning: snapshot scanning is synchronous but an
  // external pause may have marked the run cancelled on disk while it was running.
  if (state.cancelled || isCancelledOnDisk()) {
    state.cancelled = true;
    meta.status = "cancelled";
    meta.updatedAt = Date.now();
    persistMetaSafely();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    return finalizePreCancelledWorkerRun(meta, { dbPath, streamPath, persistMetaSafely });
  }

  try {
    child = spawnSafe(meta.cmd, meta.args, {
      cwd: meta.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCleanCrossClientEnv(meta.client),
    });
  } catch (err) {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    return finalizeSpawnFailedWorkerRun(meta, err, {
      streamPath,
      persistMetaSafely,
      flushLiveNow,
    });
  }

  meta.childPid = child.pid;
  meta.updatedAt = Date.now();
  persistMetaSafely();
  flushLiveNow("running", currentActivity);
  // Disk may have been marked cancelled between startup and spawn; escalate now.
  if (state.cancelled) startCancelEscalation();

  heartbeatTimer = setInterval(() => {
    flushLiveNow("running", currentActivity);
  }, opts?.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  const effectiveTimeoutMs =
    meta.timeoutMs && meta.timeoutMs > 0 ? meta.timeoutMs : DEFAULT_MANAGED_TIMEOUT_MS;
  timeoutTimer = setTimeout(() => {
    state.timedOut = true;
    try {
      if (isChildStillRunning()) child.kill("SIGTERM");
    } catch {}
    timeoutKillTimer = setTimeout(() => {
      try {
        if (isChildStillRunning()) child.kill("SIGKILL");
      } catch {}
    }, cancelKillDelayMs);
    timeoutKillTimer.unref?.();
  }, effectiveTimeoutMs);
  timeoutTimer.unref?.();

  const probeSessionKey = (): string | undefined =>
    probeNativeSessionKey(meta, runsDir, snapshots);

  if (
    !meta.aliasedSessionKey &&
    ((meta.client === "agy" && snapshots.agyBeforeIds) ||
      (meta.client === "grok" && snapshots.grokBeforeFiles) ||
      (meta.client === "pi" && snapshots.piBeforeFiles))
  ) {
    const probeStartedAt = Date.now();
    const scheduleNextProbe = () => {
      if (meta.aliasedSessionKey) {
        idProbeTimer = null;
        return;
      }
      const delayMs = Date.now() - probeStartedAt < 3_000 ? 100 : 1_500;
      idProbeTimer = setTimeout(() => {
        idProbeTimer = null;
        if (meta.aliasedSessionKey) return;
        const detectedKey = probeSessionKey();
        if (detectedKey) {
          bindRealSessionKey(detectedKey, Date.now());
          return;
        }
        scheduleNextProbe();
      }, delayMs);
      idProbeTimer.unref?.();
    };
    scheduleNextProbe();
  }

  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");
  const isJsonLineClient = meta.client === "claude" || meta.client === "codex";
  const captureRawStdout = meta.client === "agy" || meta.client === "workbuddy";
  const maxCapturedStdoutBytes = meta.client === "agy" ? MAX_RAW_STDOUT_BYTES : 4_096;

  const processCompleteLine = (line: string) => {
    if (meta.client === "claude") {
      recordParsedEvents(parseClaudeStreamJsonLine(line));
    } else if (meta.client === "codex") {
      recordParsedEvents(parseCodexJsonLine(line));
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    const str = stdoutDecoder.write(chunk);
    if (!str) return;
    if (captureRawStdout) {
      if (state.rawStdout.length + str.length > maxCapturedStdoutBytes) {
        state.rawStdoutTruncated = true;
      }
      if (state.rawStdout.length < maxCapturedStdoutBytes) {
        state.rawStdout += str.slice(0, maxCapturedStdoutBytes - state.rawStdout.length);
      }
    }

    if (isJsonLineClient) {
      state.stdoutLineBuf += str;
      let nlIdx = state.stdoutLineBuf.indexOf("\n");
      while (nlIdx !== -1) {
        const line = state.stdoutLineBuf.slice(0, nlIdx);
        state.stdoutLineBuf = state.stdoutLineBuf.slice(nlIdx + 1);
        processCompleteLine(line);
        nlIdx = state.stdoutLineBuf.indexOf("\n");
      }
    } else if (meta.client === "agy") {
      const idMatch = str.match(/"(?:conversation_id|session_id)"\s*:\s*"([A-Za-z0-9._-]{4,128})"/);
      if (idMatch?.[1] && !meta.aliasedSessionKey) {
        bindRealSessionKey(`agy:${idMatch[1]}`, Date.now());
      }
    } else {
      recordParsedEvents(parsePlainTextChunk(str));
    }
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    const str = stderrDecoder.write(chunk);
    if (!str) return;
    if (state.rawStderr.length < MAX_RAW_STDERR_BYTES) {
      state.rawStderr += str.slice(0, MAX_RAW_STDERR_BYTES - state.rawStderr.length);
    }
  });

  const cleanupTimersAndListeners = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (idProbeTimer) {
      clearTimeout(idProbeTimer);
      idProbeTimer = null;
    }
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (timeoutKillTimer) {
      clearTimeout(timeoutKillTimer);
      timeoutKillTimer = null;
    }
    if (sigTermTimer) {
      clearTimeout(sigTermTimer);
      sigTermTimer = null;
    }
    if (sigKillTimer) {
      clearTimeout(sigKillTimer);
      sigKillTimer = null;
    }
    if (exitGraceTimer) {
      clearTimeout(exitGraceTimer);
      exitGraceTimer = null;
    }
    if (liveFlushTimer) {
      clearTimeout(liveFlushTimer);
      liveFlushTimer = null;
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };

  return new Promise<ManagedRunMeta>((resolvePromise) => {
    const finalize = async (
      code: number | null,
      signal?: NodeJS.Signals | null,
      spawnErr?: Error,
    ) => {
      if (settled) return;
      settled = true;
      cleanupTimersAndListeners();
      const finalizedMeta = await finalizeManagedWorkerRun(
        {
          meta,
          state,
          effectiveHome,
          runFilePath,
          dbPath,
          streamPath,
          effectiveTimeoutMs,
          isJsonLineClient,
          captureRawStdout,
          maxCapturedStdoutBytes,
          stdoutDecoder,
          stderrDecoder,
          agyBeforeIds: snapshots.agyBeforeIds,
          isCancelledOnDisk,
          processCompleteLine,
          recordParsedEvents,
          bindRealSessionKey,
          probeNativeSessionKey: probeSessionKey,
          flushLiveNow,
          refreshIndexFn: opts?.refreshIndexFn,
        },
        code,
        signal,
        spawnErr,
      );
      resolvePromise(finalizedMeta);
    };

    // Guard against background grandchildren keeping stdout/stderr FDs open after main child exits.
    // Deliberately keep this short timer ref'd (cleared immediately on normal `close`) so an isolated
    // worker process cannot exit its event loop before `finalize()` runs.
    child.on("exit", (code, signal) => {
      if (settled || exitGraceTimer) return;
      exitGraceTimer = setTimeout(() => {
        exitGraceTimer = null;
        if (settled) return;
        try {
          child.stdout?.destroy();
        } catch {}
        try {
          child.stderr?.destroy();
        } catch {}
        void finalize(code, signal);
      }, exitCloseGraceMs);
    });

    child.on("close", (code, signal) => {
      void finalize(code, signal);
    });
    child.on("error", (err) => {
      void finalize(-1, null, err);
    });
  });
}
