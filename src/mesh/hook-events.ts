import { existsSync } from "node:fs";
import { openSessionDatabase } from "../sessions";
import { readSessionRuntimeHintFast } from "../sessions/indexer";
import { firstLine } from "../sessions/parser-utils";
import { SESSION_PARSERS } from "../sessions/registry";
import { resolvePhysicalSourcePath } from "../sessions/sqlite-source";
import type {
  LastTurnStopReason,
  LastTurnSummary,
  LiveSessionRecord,
  LiveSessionStatus,
  PendingInteraction,
  UnifiedSession,
} from "../sessions/types";
import { executeAgyUserInteraction, type RespondAgyUserInteractionFn } from "./agy-interact";
import { resolveGitRepoInfo } from "./config";
import {
  clearPendingInteraction,
  readPendingInteraction,
  registerPendingInteraction,
  resolvePendingInteraction,
} from "./interaction-bridge";
import { isProcessAlive } from "./live-probe";
import { resolveManagedRunAlias } from "./managed-runs";
import { pauseOrCancelSession } from "./pause-session";
import { buildPendingInteractionFromHook, formatAskQuestionReply } from "./hook-formatters";
import {
  singleLinePreview,
  summarizeToolCall,
  type InteractionAction,
  type InteractionAnswers,
  type InteractionDecision,
  type MeshSessionInteractResult,
} from "./protocol";
export { buildPendingInteractionFromHook, formatAskQuestionReply };
import { drainHookMailboxMessages, type WakeDeliveryResult } from "./wakers";

export interface LiveSessionMeta {
  currentActivity?: string;
  pendingInteraction?: PendingInteraction;
  lastTurnSummary?: LastTurnSummary;
  turnStartedAt?: number;
  toolCount?: number;
  gitBranch?: string;
  model?: string;
}

export function normalizeHookClientSource(client: string): string {
  const lower = client.trim().toLowerCase();
  if (lower === "claude-code" || lower === "claude") return "claude";
  if (lower === "antigravity" || lower === "agy") return "agy";
  return lower || "claude";
}

export function extractLiveMeta(live?: LiveSessionRecord): LiveSessionMeta {
  if (!live?.meta || typeof live.meta !== "object") return {};
  return live.meta as LiveSessionMeta;
}

export function isLiveRecordAlive(live?: LiveSessionRecord): boolean {
  if (!live) return false;
  return (!live.pid || isProcessAlive(live.pid)) && Date.now() - live.heartbeatAt < 10 * 60_000;
}

export async function recordMeshHookEvent(opts: {
  dbPath: string;
  takoHome?: string;
  client: string;
  event: string;
  sessionId?: string;
  cwd?: string;
  pid?: number;
  payload?: Record<string, any>;
  canRespondRemotely?: boolean;
  waitTimeoutMs?: number;
}): Promise<{
  queuedMessages: Array<{ id: string; from?: string; message: string; ts: number }>;
  sessionKey?: string;
  pendingInteraction?: PendingInteraction;
  status?: LiveSessionStatus;
}> {
  const db = openSessionDatabase(opts.dbPath);
  try {
    const sourcePrefix = normalizeHookClientSource(opts.client);
    const key = opts.sessionId
      ? opts.sessionId.includes(":")
        ? opts.sessionId
        : `${sourcePrefix}:${opts.sessionId}`
      : undefined;
    if (!key) {
      return { queuedMessages: [] };
    }

    const now = Date.now();
    const payload = opts.payload ?? {};
    const git = resolveGitRepoInfo(opts.cwd);
    const existing = db.getLiveSession(key);
    const prevMeta = extractLiveMeta(existing ?? undefined);
    const nextMeta: LiveSessionMeta = { ...prevMeta };
    if (git.gitBranch) nextMeta.gitBranch = git.gitBranch;
    if (typeof payload.model === "string" && payload.model.trim()) {
      nextMeta.model = payload.model.trim();
    }

    let status: LiveSessionStatus = "running";
    let pendingInteraction: PendingInteraction | undefined;

    if (opts.event === "SessionStart") {
      status = "idle_online";
      delete nextMeta.currentActivity;
      delete nextMeta.pendingInteraction;
      await clearPendingInteraction(key, undefined, opts.takoHome);
    } else if (opts.event === "UserPromptSubmit" || opts.event === "PreInvocation") {
      status = "running";
      nextMeta.turnStartedAt = now;
      nextMeta.toolCount = 0;
      const promptText = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
      nextMeta.currentActivity = promptText
        ? `处理请求: ${firstLine(promptText, 80)}`
        : "正在处理请求";
      delete nextMeta.pendingInteraction;
      await clearPendingInteraction(key, undefined, opts.takoHome);
    } else if (opts.event === "PreToolUse") {
      status = "running";
      if (nextMeta.turnStartedAt === undefined) nextMeta.turnStartedAt = now;
      const toolName =
        typeof payload.tool_name === "string"
          ? payload.tool_name
          : typeof payload.toolName === "string"
            ? payload.toolName
            : "tool";
      const rawInput = payload.tool_input ?? payload.toolInput;
      const toolInput =
        rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : undefined;
      const { summary } = summarizeToolCall(toolName, toolInput);
      nextMeta.currentActivity = `正在执行 ${toolName}: ${summary}`;
      delete nextMeta.pendingInteraction;
      await clearPendingInteraction(key, undefined, opts.takoHome);
    } else if (opts.event === "PostToolUse" || opts.event === "PostToolUseFailure") {
      status = "running";
      nextMeta.toolCount = (prevMeta.toolCount ?? 0) + 1;
      delete nextMeta.currentActivity;
      delete nextMeta.pendingInteraction;
      await clearPendingInteraction(key, undefined, opts.takoHome);
    } else if (opts.event === "PermissionRequest") {
      status = "waiting_approval";
      if (nextMeta.turnStartedAt === undefined) nextMeta.turnStartedAt = now;
      const canRespond = opts.canRespondRemotely === true;
      pendingInteraction = buildPendingInteractionFromHook(payload, canRespond);
      nextMeta.pendingInteraction = pendingInteraction;
      nextMeta.currentActivity = `等待确认: ${pendingInteraction.summary}`;
      if (canRespond) {
        await registerPendingInteraction(key, pendingInteraction, opts.takoHome, {
          ownerPid: process.pid,
          ttlMs: (opts.waitTimeoutMs ?? 120_000) + 10_000,
        });
      } else {
        await clearPendingInteraction(key, undefined, opts.takoHome);
      }
    } else if (opts.event === "Stop" || opts.event === "AfterAgent") {
      status = "idle_online";
      const rawStop = typeof payload.stop_reason === "string" ? payload.stop_reason.toLowerCase() : "";
      const stopReason: LastTurnStopReason =
        rawStop === "error"
          ? "error"
          : rawStop === "cancelled" || rawStop === "canceled"
            ? "cancelled"
            : "completed";
      const durationMs =
        prevMeta.turnStartedAt !== undefined && now >= prevMeta.turnStartedAt
          ? now - prevMeta.turnStartedAt
          : undefined;
      nextMeta.lastTurnSummary = {
        completedAt: now,
        ...(durationMs !== undefined ? { durationMs } : {}),
        toolCount: prevMeta.toolCount ?? 0,
        stopReason,
        ...(nextMeta.model ? { model: nextMeta.model } : {}),
      };
      delete nextMeta.currentActivity;
      delete nextMeta.pendingInteraction;
      delete nextMeta.turnStartedAt;
      nextMeta.toolCount = 0;
      await clearPendingInteraction(key, undefined, opts.takoHome);
    } else {
      status = "running";
    }

    db.upsertLiveSession({
      sessionKey: key,
      clientId: opts.client,
      formFactor: opts.client === "workbuddy" ? "ide" : "cli",
      pid: opts.pid ?? process.ppid,
      cwd: opts.cwd,
      gitRemote: git.gitRemote,
      gitOrg: git.gitOrg,
      status,
      heartbeatAt: now,
      meta: nextMeta as Record<string, unknown>,
    });

    if (status === "idle_online" && (opts.event === "Stop" || opts.event === "AfterAgent")) {
      const queuedMessages = await drainHookMailboxMessages(key, opts.takoHome);
      return { queuedMessages, sessionKey: key, status };
    }
    return {
      queuedMessages: [],
      sessionKey: key,
      ...(pendingInteraction ? { pendingInteraction } : {}),
      status,
    };
  } finally {
    db.close();
  }
}

export async function markInteractionCompletedInLiveDb(
  dbPath: string,
  sessionKey: string,
  decision?: InteractionDecision,
): Promise<void> {
  const db = openSessionDatabase(dbPath);
  try {
    const existing = db.getLiveSession(sessionKey);
    if (!existing) return;
    const meta = { ...extractLiveMeta(existing) };
    delete meta.pendingInteraction;
    const paused = decision?.action === "pause" || decision?.action === "cancel";
    if (paused) {
      delete meta.currentActivity;
      delete meta.turnStartedAt;
      meta.toolCount = 0;
    } else {
      meta.currentActivity = decision?.action === "reject" ? "已拒绝权限请求" : "已批准，继续执行";
    }
    db.upsertLiveSession({
      ...existing,
      status: paused ? "idle_online" : "running",
      heartbeatAt: Date.now(),
      meta: meta as Record<string, unknown>,
    });
  } finally {
    db.close();
  }
}

export async function executeSessionInteraction(opts: {
  dbPath: string;
  takoHome?: string;
  sessionId: string;
  action: InteractionAction;
  interactionId?: string;
  message?: string;
  answers?: InteractionAnswers;
  wait?: boolean;
  callerPid?: number;
  callerSessionId?: string;
  targetSession: UnifiedSession | null;
  liveRow: LiveSessionRecord | null;
  respondAgyUserInteraction?: RespondAgyUserInteractionFn;
  chatFn: (params: {
    sessionId: string;
    message: string;
    wait?: boolean;
    callerPid?: number;
    callerSessionId?: string;
  }) => Promise<WakeDeliveryResult & { sessionId: string }>;
}): Promise<MeshSessionInteractResult> {
  const aliasedKey = resolveManagedRunAlias(opts.sessionId, opts.takoHome);
  const resolvedKey =
    opts.targetSession?.key ?? opts.liveRow?.sessionKey ?? aliasedKey ?? opts.sessionId;
  const candidateBridgeKeys = [
    ...new Set([
      resolvedKey,
      ...(aliasedKey ? [aliasedKey] : []),
      opts.sessionId,
      ...(opts.sessionId.includes(":") ? [] : [`claude:${opts.sessionId}`]),
    ]),
  ];

  // Dedicated pause/cancel flow delegated to pause-session.ts to keep modules lean (<= 600 lines).
  if (opts.action === "pause" || opts.action === "cancel") {
    return pauseOrCancelSession({
      dbPath: opts.dbPath,
      takoHome: opts.takoHome,
      resolvedKey,
      candidateBridgeKeys,
      action: opts.action,
      interactionId: opts.interactionId,
      message: opts.message,
      targetSession: opts.targetSession,
      liveRow: opts.liveRow,
      isLiveAlive: isLiveRecordAlive,
      markCompleted: markInteractionCompletedInLiveDb,
    });
  }

  for (const bridgeKey of candidateBridgeKeys) {
    const pending = await readPendingInteraction(bridgeKey, opts.takoHome);
    if (pending && pending.status === "pending") {
      const resolved = await resolvePendingInteraction(
        bridgeKey,
        {
          interactionId: opts.interactionId,
          action: opts.action,
          message: opts.message,
          answers: opts.answers,
        },
        opts.takoHome,
      );
      if (!resolved.ok) {
        return {
          ok: false,
          sessionId: bridgeKey,
          action: opts.action,
          driver: "interaction_bridge",
          error: resolved.error,
        };
      }
      await markInteractionCompletedInLiveDb(opts.dbPath, bridgeKey, resolved.record?.decision);
      return {
        ok: true,
        sessionId: bridgeKey,
        interactionId: resolved.record?.interaction.id,
        action: opts.action,
        driver: "interaction_bridge",
        resolved: true,
      };
    }
  }

  // Antigravity sessions resolve all waiting interactions authoritatively through local LanguageServer RPC
  // (`GetCascadeTrajectory` + `HandleCascadeUserInteraction`), never falling back to SendUserCascadeMessage.
  if (
    opts.targetSession?.source === "agy" &&
    (opts.action === "approve" || opts.action === "reject" || opts.action === "answer")
  ) {
    return executeAgyUserInteraction({
      sessionKey: opts.targetSession.key,
      nativeId: opts.targetSession.nativeId,
      action: opts.action,
      interactionId: opts.interactionId,
      answers: opts.answers,
      message: opts.message,
      dbPath: opts.dbPath,
      resolvedKey,
      respondFn: opts.respondAgyUserInteraction,
      markCompleted: markInteractionCompletedInLiveDb,
    });
  }

  // If no bridge file exists but live_sessions reports a non-blocking waiting_approval interaction,
  // reject explicitly instead of falsely succeeding or hiding the reason.
  const livePending = isLiveRecordAlive(opts.liveRow ?? undefined)
    ? extractLiveMeta(opts.liveRow ?? undefined).pendingInteraction
    : undefined;
  if (livePending && livePending.canRespondRemotely !== true) {
    return {
      ok: false,
      sessionId: resolvedKey,
      interactionId: livePending.id,
      action: opts.action,
      error: "This pending interaction cannot be approved remotely (hook is non-blocking).",
    };
  }
  if (livePending && opts.action === "answer" && livePending.kind !== "ask_question") {
    return {
      ok: false,
      sessionId: resolvedKey,
      interactionId: livePending.id,
      action: opts.action,
      error: "Action 'answer' is only supported for ask_question interactions; use 'approve' or 'reject'.",
    };
  }

  if (opts.action === "answer" && opts.targetSession) {
    const parser = SESSION_PARSERS[opts.targetSession.source];
    let pendingQuestion = extractLiveMeta(opts.liveRow ?? undefined).pendingInteraction;
    if (
      !pendingQuestion &&
      parser &&
      opts.targetSession.sourcePath &&
      existsSync(resolvePhysicalSourcePath(opts.targetSession.sourcePath))
    ) {
      const fast = await readSessionRuntimeHintFast(opts.targetSession.source, opts.targetSession.sourcePath, parser);
      pendingQuestion = fast?.runtimeHint?.pendingInteraction;
    }

    if (pendingQuestion?.kind === "ask_question") {
      if (opts.interactionId && opts.interactionId !== pendingQuestion.id) {
        return {
          ok: false,
          sessionId: opts.targetSession.key,
          action: opts.action,
          error: `Interaction ID mismatch: expected '${pendingQuestion.id}', got '${opts.interactionId}'.`,
        };
      }
      const replyPayload = formatAskQuestionReply(pendingQuestion, opts.answers, opts.message);
      if (!replyPayload) {
        return {
          ok: false,
          sessionId: opts.targetSession.key,
          interactionId: pendingQuestion.id,
          action: opts.action,
          error: "Answering ask_question requires --answers or --message.",
        };
      }
      const chatRes = await opts.chatFn({
        sessionId: opts.targetSession.key,
        message: replyPayload,
        wait: opts.wait ?? false,
        callerPid: opts.callerPid,
        callerSessionId: opts.callerSessionId,
      });
      return {
        ok: chatRes.ok,
        sessionId: opts.targetSession.key,
        interactionId: pendingQuestion.id,
        action: opts.action,
        driver: chatRes.driver,
        resolved: chatRes.ok,
        ...(chatRes.replyText ? { replyText: chatRes.replyText } : {}),
        ...(chatRes.queued !== undefined ? { queued: chatRes.queued } : {}),
        ...(chatRes.error ? { error: chatRes.error } : {}),
      };
    }
  }

  return {
    ok: false,
    sessionId: resolvedKey,
    action: opts.action,
    error: `No pending remote interaction found for session '${resolvedKey}'.`,
  };
}
