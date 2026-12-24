import { execFileSync } from "node:child_process";
import type { StringDecoder } from "node:string_decoder";
import { openSessionDatabase, refreshSessionIndex } from "../sessions";
import type { LastTurnStopReason, LastTurnSummary, LiveSessionStatus } from "../sessions/types";
import {
  diffNewAgyConversationId,
  parseAgyHeadlessOutput,
  snapshotAgyBrainIds,
} from "./agy-launch-output";
import { diffNewCodexSessionId, snapshotCodexRolloutFiles } from "./codex-launch-output";
import { diffNewGrokSessionId, snapshotGrokSessionFiles } from "./grok-launch-output";
import { detectWorkBuddyAuthRequiredError } from "./live-probe";
import { parsePlainTextChunk } from "./managed-runs-parsers";
import {
  appendManagedStreamEventSync,
  collectOtherBoundSessionIds,
  upsertManagedLiveSession,
  writeManagedRunMetaSync,
} from "./managed-runs-store";
import {
  MAX_RAW_STDERR_BYTES,
  type ManagedRunMeta,
  type ManagedRunStatus,
  type ManagedStreamEvent,
} from "./managed-runs-types";
import { diffNewPiSessionId, snapshotPiSessionFiles } from "./pi-launch-output";
import { registerWorkBuddyDesktopSession } from "./workbuddy-desktop";

export interface ManagedWorkerRuntimeState {
  cancelled: boolean;
  timedOut: boolean;
  emittedDone: boolean;
  emittedError: boolean;
  lastErrorMessage?: string;
  toolCount: number;
  lastAssistantText: string;
  stdoutLineBuf: string;
  rawStdout: string;
  rawStdoutTruncated: boolean;
  rawStderr: string;
}

export interface NativeSessionSnapshots {
  agyBeforeIds?: Set<string>;
  codexBeforeFiles?: ReturnType<typeof snapshotCodexRolloutFiles>;
  grokBeforeFiles?: ReturnType<typeof snapshotGrokSessionFiles>;
  piBeforeFiles?: ReturnType<typeof snapshotPiSessionFiles>;
}

export function captureClientNativeSnapshots(client: string): NativeSessionSnapshots {
  return {
    agyBeforeIds: client === "agy" ? snapshotAgyBrainIds() : undefined,
    codexBeforeFiles: client === "codex" ? snapshotCodexRolloutFiles() : undefined,
    grokBeforeFiles: client === "grok" ? snapshotGrokSessionFiles() : undefined,
    piBeforeFiles: client === "pi" ? snapshotPiSessionFiles() : undefined,
  };
}

export function probeNativeSessionKey(
  meta: ManagedRunMeta,
  runsDir: string,
  snapshots: NativeSessionSnapshots,
): string | undefined {
  if (meta.client === "agy" && snapshots.agyBeforeIds) {
    const detected = diffNewAgyConversationId(snapshots.agyBeforeIds, { cwd: meta.cwd });
    return detected ? `agy:${detected}` : undefined;
  }
  if (meta.client === "codex" && snapshots.codexBeforeFiles) {
    const detected = diffNewCodexSessionId(snapshots.codexBeforeFiles, { cwd: meta.cwd });
    return detected ? `codex:${detected}` : undefined;
  }
  if (meta.client === "grok" && snapshots.grokBeforeFiles) {
    const excludeIds = collectOtherBoundSessionIds(runsDir, meta);
    const detected = diffNewGrokSessionId(snapshots.grokBeforeFiles, {
      cwd: meta.cwd,
      prompt: meta.prompt,
      excludeIds,
    });
    return detected ? `grok:${detected}` : undefined;
  }
  if (meta.client === "pi" && snapshots.piBeforeFiles) {
    const excludeIds = collectOtherBoundSessionIds(runsDir, meta);
    const detected = diffNewPiSessionId(snapshots.piBeforeFiles, {
      cwd: meta.cwd,
      prompt: meta.prompt,
      excludeIds,
    });
    return detected ? `pi:${detected}` : undefined;
  }
  return undefined;
}

export function finalizePreCancelledWorkerRun(
  meta: ManagedRunMeta,
  ctx: { dbPath: string; streamPath: string; persistMetaSafely: () => void },
): ManagedRunMeta {
  const now = Date.now();
  appendManagedStreamEventSync(ctx.streamPath, { type: "done", exitCode: -1, ts: now });
  meta.endedAt = now;
  meta.exitCode = -1;
  meta.updatedAt = now;
  ctx.persistMetaSafely();
  upsertManagedLiveSession({
    dbPath: ctx.dbPath,
    sessionKey: meta.aliasedSessionKey ?? meta.sessionKey,
    client: meta.client,
    cwd: meta.cwd,
    pid: undefined,
    clearPid: true,
    status: "idle_online",
    title: meta.title,
    model: meta.model,
    workerPid: undefined,
    startedAt: meta.startedAt,
    lastTurnSummary: {
      completedAt: now,
      durationMs: Math.max(0, now - meta.startedAt),
      toolCount: 0,
      stopReason: "cancelled",
      ...(meta.model ? { model: meta.model } : {}),
    },
  });
  return meta;
}

export function finalizeSpawnFailedWorkerRun(
  meta: ManagedRunMeta,
  err: unknown,
  ctx: {
    streamPath: string;
    persistMetaSafely: () => void;
    flushLiveNow: (
      status: LiveSessionStatus,
      activity?: string,
      extra?: { lastTurnSummary?: LastTurnSummary; deleteOldKey?: string },
    ) => boolean;
  },
): ManagedRunMeta {
  const errMsg = (err as Error)?.message || String(err);
  const now = Date.now();
  appendManagedStreamEventSync(ctx.streamPath, { type: "error", message: errMsg, ts: now });
  appendManagedStreamEventSync(ctx.streamPath, { type: "done", exitCode: -1, ts: now });
  meta.status = "error";
  meta.error = errMsg;
  meta.exitCode = -1;
  meta.endedAt = now;
  meta.updatedAt = now;
  ctx.persistMetaSafely();
  ctx.flushLiveNow("idle_online", undefined, {
    lastTurnSummary: {
      completedAt: now,
      durationMs: Math.max(0, now - meta.startedAt),
      toolCount: 0,
      stopReason: "error",
      ...(meta.model ? { model: meta.model } : {}),
    },
  });
  return meta;
}

export interface FinalizeManagedWorkerContext {
  meta: ManagedRunMeta;
  state: ManagedWorkerRuntimeState;
  effectiveHome?: string;
  runFilePath: string;
  dbPath: string;
  streamPath: string;
  effectiveTimeoutMs: number;
  isJsonLineClient: boolean;
  captureRawStdout: boolean;
  maxCapturedStdoutBytes: number;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  agyBeforeIds?: Set<string>;
  isCancelledOnDisk: () => boolean;
  processCompleteLine: (line: string) => void;
  recordParsedEvents: (events: ManagedStreamEvent[]) => void;
  bindRealSessionKey: (realKey: string, ts: number, alreadyEmittedEvent?: boolean) => void;
  probeNativeSessionKey: () => string | undefined;
  flushLiveNow: (
    status: LiveSessionStatus,
    activity?: string,
    extra?: { lastTurnSummary?: LastTurnSummary; deleteOldKey?: string },
  ) => boolean;
  refreshIndexFn?: (dbPath: string) => Promise<void>;
}

export async function finalizeManagedWorkerRun(
  ctx: FinalizeManagedWorkerContext,
  code: number | null,
  signal?: NodeJS.Signals | null,
  spawnErr?: Error,
): Promise<ManagedRunMeta> {
  const { meta, state } = ctx;
  const tailOut = ctx.stdoutDecoder.end();
  const tailErr = ctx.stderrDecoder.end();
  if (ctx.captureRawStdout && tailOut) {
    if (state.rawStdout.length + tailOut.length > ctx.maxCapturedStdoutBytes) {
      state.rawStdoutTruncated = true;
    }
    if (state.rawStdout.length < ctx.maxCapturedStdoutBytes) {
      state.rawStdout += tailOut.slice(0, ctx.maxCapturedStdoutBytes - state.rawStdout.length);
    }
  }
  if (tailErr && state.rawStderr.length < MAX_RAW_STDERR_BYTES) {
    state.rawStderr += tailErr.slice(0, MAX_RAW_STDERR_BYTES - state.rawStderr.length);
  }
  if (ctx.isJsonLineClient) {
    state.stdoutLineBuf += tailOut;
    if (state.stdoutLineBuf.trim()) {
      ctx.processCompleteLine(state.stdoutLineBuf);
    }
  } else if (meta.client !== "agy" && tailOut) {
    ctx.recordParsedEvents(parsePlainTextChunk(tailOut));
  }

  const now = Date.now();
  if (!state.cancelled && ctx.isCancelledOnDisk()) {
    state.cancelled = true;
  }

  let agyParsed: ReturnType<typeof parseAgyHeadlessOutput> | undefined;
  if (meta.client === "agy") {
    agyParsed = parseAgyHeadlessOutput(state.rawStdout);
    const nativeId =
      agyParsed.conversationId ??
      (ctx.agyBeforeIds ? diffNewAgyConversationId(ctx.agyBeforeIds, { cwd: meta.cwd }) : undefined);
    if (nativeId && !meta.aliasedSessionKey) {
      ctx.bindRealSessionKey(`agy:${nativeId}`, now);
    }
  } else if (!meta.aliasedSessionKey) {
    const detectedKey = ctx.probeNativeSessionKey();
    if (detectedKey) {
      ctx.bindRealSessionKey(detectedKey, now);
    }
  }

  let effectiveError: string | undefined;
  let finalReplyText = state.lastAssistantText || undefined;

  if (spawnErr) {
    effectiveError = spawnErr.message;
  } else if (state.timedOut) {
    effectiveError = `Managed run timed out after ${ctx.effectiveTimeoutMs}ms`;
  } else if (!state.cancelled) {
    if (meta.client === "workbuddy" && code === 0 && !signal) {
      const authErr = detectWorkBuddyAuthRequiredError(state.rawStdout, state.rawStderr, {
        stdoutTruncated: state.rawStdoutTruncated,
      });
      if (authErr) {
        effectiveError = authErr;
      }
    }

    if (!effectiveError && meta.client === "workbuddy" && code === 0 && !signal && meta.preAssignedId) {
      try {
        registerWorkBuddyDesktopSession({
          sessionId: meta.preAssignedId,
          cwd: meta.cwd,
          prompt: meta.prompt,
          model: meta.model,
        });
      } catch {}
      if (meta.mode === "gui" && process.platform === "darwin") {
        try {
          execFileSync("open", [`workbuddy://chat/${encodeURIComponent(meta.preAssignedId)}`], {
            timeout: 10_000,
          });
        } catch {
          try {
            execFileSync("open", ["-a", "WorkBuddy", meta.cwd], { timeout: 10_000 });
          } catch {}
        }
      }
    }

    if (meta.client === "agy" && code === 0 && !signal && agyParsed) {
      if (agyParsed.isEnvelopeError && !agyParsed.replyText) {
        effectiveError = agyParsed.errorText || "Antigravity returned an error envelope.";
      } else if (agyParsed.replyText) {
        finalReplyText = agyParsed.replyText;
        ctx.recordParsedEvents([
          {
            type: "assistant",
            text: agyParsed.replyText,
            ...(meta.model ? { model: meta.model } : {}),
            ts: now,
          },
        ]);
      }
    }

    // Honor in-stream emittedError even if the process exited with code 0.
    if (!effectiveError && state.emittedError) {
      effectiveError = state.lastErrorMessage || "Agent reported an execution error";
    }
    if (!effectiveError && (code !== 0 || signal)) {
      effectiveError =
        state.lastErrorMessage ||
        state.rawStderr.trim() ||
        agyParsed?.errorText ||
        (signal ? `Process terminated by signal ${signal}` : `Process exited with code ${code ?? -1}`);
    }
  }

  const finalStatus: ManagedRunStatus = state.cancelled
    ? "cancelled"
    : effectiveError
      ? "error"
      : "done";
  const finalExitCode = state.cancelled
    ? (code ?? -1)
    : effectiveError
      ? (code && code !== 0 ? code : 1)
      : 0;

  if (finalStatus === "error" && effectiveError && !state.emittedError) {
    appendManagedStreamEventSync(ctx.streamPath, {
      type: "error",
      message: effectiveError,
      ts: now,
    });
  }
  if (!state.emittedDone) {
    appendManagedStreamEventSync(ctx.streamPath, {
      type: "done",
      ...(finalReplyText ? { replyText: finalReplyText } : {}),
      exitCode: finalExitCode,
      ts: now,
    });
  }

  meta.status = finalStatus;
  meta.endedAt = now;
  meta.updatedAt = now;
  meta.exitCode = finalExitCode;
  if (effectiveError) meta.error = effectiveError;
  writeManagedRunMetaSync(meta, ctx.effectiveHome, ctx.runFilePath);

  const stopReason: LastTurnStopReason =
    finalStatus === "cancelled"
      ? "cancelled"
      : finalStatus === "error"
        ? "error"
        : "completed";

  const summary: LastTurnSummary = {
    completedAt: now,
    durationMs: Math.max(0, now - meta.startedAt),
    toolCount: state.toolCount,
    stopReason,
    ...(meta.model ? { model: meta.model } : {}),
  };

  // Flip live_sessions to idle_online with one retry if SQLite was briefly contended.
  // Always clean up any synthetic `*:managed-*` live row once aliased so `mesh list` never duplicates.
  const staleSyntheticKey =
    meta.aliasedSessionKey &&
    meta.sessionKey.includes(":managed-") &&
    meta.aliasedSessionKey !== meta.sessionKey
      ? meta.sessionKey
      : undefined;
  const flushed = ctx.flushLiveNow("idle_online", undefined, {
    lastTurnSummary: summary,
    ...(staleSyntheticKey ? { deleteOldKey: staleSyntheticKey } : {}),
  });
  if (!flushed) {
    await Bun.sleep(150);
    ctx.flushLiveNow("idle_online", undefined, {
      lastTurnSummary: summary,
      ...(staleSyntheticKey ? { deleteOldKey: staleSyntheticKey } : {}),
    });
  }

  // Refresh session index once so the native transcript is immediately discoverable.
  try {
    if (ctx.refreshIndexFn) {
      await ctx.refreshIndexFn(ctx.dbPath);
    } else {
      let db: ReturnType<typeof openSessionDatabase> | null = null;
      try {
        db = openSessionDatabase(ctx.dbPath);
        await refreshSessionIndex(db, { lockWaitMs: 2_000 });
      } finally {
        try {
          db?.close();
        } catch {}
      }
    }
  } catch {
    // Non-fatal: next list/read will refresh index naturally
  }

  return meta;
}
