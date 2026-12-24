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
  PendingInteractionKind,
  UnifiedSession,
} from "../sessions/types";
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
import {
  normalizeQuestionsArray,
  singleLinePreview,
  summarizeToolCall,
  truncatePreview,
  type InteractionAction,
  type InteractionDecision,
  type MeshSessionInteractResult,
} from "./protocol";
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

function buildDiffPreviewFromToolInput(toolInput: Record<string, unknown>): string | undefined {
  const oldStr =
    typeof toolInput.old_string === "string"
      ? toolInput.old_string
      : typeof toolInput.Target === "string"
        ? toolInput.Target
        : undefined;
  const newStr =
    typeof toolInput.new_string === "string"
      ? toolInput.new_string
      : typeof toolInput.Replacement === "string"
        ? toolInput.Replacement
        : undefined;
  if (oldStr !== undefined || newStr !== undefined) {
    const removed = (oldStr ?? "")
      .split(/\r?\n/)
      .slice(0, 8)
      .map((l) => `- ${l}`)
      .join("\n");
    const added = (newStr ?? "")
      .split(/\r?\n/)
      .slice(0, 8)
      .map((l) => `+ ${l}`)
      .join("\n");
    const combined = [removed, added].filter(Boolean).join("\n");
    return combined ? truncatePreview(combined, 600) : undefined;
  }
  if (typeof toolInput.content === "string" && toolInput.content.trim()) {
    return truncatePreview(toolInput.content, 600);
  }
  return undefined;
}

export function buildPendingInteractionFromHook(
  payload: Record<string, any>,
  canRespondRemotely: boolean,
): PendingInteraction {
  const toolName =
    typeof payload.tool_name === "string" && payload.tool_name.trim()
      ? payload.tool_name.trim()
      : typeof payload.toolName === "string" && payload.toolName.trim()
        ? payload.toolName.trim()
        : undefined;
  const rawInput = payload.tool_input ?? payload.toolInput;
  const toolInput: Record<string, unknown> =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const lower = (toolName ?? "").toLowerCase();

  let kind: PendingInteractionKind = "permission";
  if (lower === "bash" || lower === "run_command" || lower === "exec_command" || lower === "execute_command") {
    kind = "run_command";
  } else if (
    lower === "edit" ||
    lower === "write" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "write_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "write_to_file"
  ) {
    kind = "file_edit";
  } else if (lower === "askuserquestion" || lower === "ask_question") {
    kind = "ask_question";
  }

  const command =
    kind === "run_command"
      ? typeof toolInput.command === "string"
        ? toolInput.command
        : typeof toolInput.CommandLine === "string"
          ? toolInput.CommandLine
          : typeof toolInput.cmd === "string"
            ? toolInput.cmd
            : undefined
      : undefined;

  const filePath =
    typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
        ? toolInput.path
        : typeof toolInput.Path === "string"
          ? toolInput.Path
          : typeof toolInput.TargetFile === "string"
            ? toolInput.TargetFile
            : undefined;

  const diffPreview = kind === "file_edit" ? buildDiffPreviewFromToolInput(toolInput) : undefined;
  const questions =
    kind === "ask_question" ? normalizeQuestionsArray(toolInput.questions ?? payload.questions) : undefined;

  let summary: string;
  if (typeof payload.summary === "string" && payload.summary.trim()) {
    summary = singleLinePreview(payload.summary, 160);
  } else if (command) {
    summary = singleLinePreview(command, 160);
  } else if (kind === "file_edit" && filePath) {
    summary = singleLinePreview(`${toolName ?? "edit"} ${filePath}`, 160);
  } else if (questions && questions.length > 0) {
    summary = singleLinePreview(questions[0].question, 160);
  } else if (typeof payload.message === "string" && payload.message.trim()) {
    summary = singleLinePreview(payload.message, 160);
  } else if (toolName) {
    summary = summarizeToolCall(toolName, toolInput).summary;
  } else {
    summary = "请求权限确认";
  }

  const id =
    typeof payload.interaction_id === "string" && payload.interaction_id.trim()
      ? payload.interaction_id.trim()
      : typeof payload.tool_use_id === "string" && payload.tool_use_id.trim()
        ? payload.tool_use_id.trim()
        : `perm-${crypto.randomUUID().slice(0, 12)}`;

  return {
    id,
    kind,
    ...(toolName ? { toolName } : {}),
    summary,
    ...(command ? { command } : {}),
    ...(filePath ? { filePath } : {}),
    ...(diffPreview ? { diffPreview } : {}),
    ...(questions && questions.length > 0 ? { questions } : {}),
    canRespondRemotely,
    createdAt: Date.now(),
  };
}

export function formatAskQuestionReply(
  interaction: PendingInteraction,
  answers?: Record<string, string | string[]> | string[],
  message?: string,
): string {
  const parts: string[] = [];
  if (Array.isArray(answers) && answers.length > 0) {
    for (let i = 0; i < answers.length; i++) {
      const ans = String(answers[i] ?? "").trim();
      if (!ans) continue;
      const q = interaction.questions?.[i]?.question;
      parts.push(q ? `A${i + 1} (${singleLinePreview(q, 80)}): ${ans}` : `A${i + 1}: ${ans}`);
    }
  } else if (answers && typeof answers === "object") {
    for (const [key, val] of Object.entries(answers)) {
      const formattedVal = Array.isArray(val) ? val.join(", ") : String(val ?? "").trim();
      if (!formattedVal) continue;
      const numericIdx = /^\d+$/.test(key) ? Number.parseInt(key, 10) : -1;
      if (numericIdx >= 0 && interaction.questions?.[numericIdx]) {
        parts.push(`A${numericIdx + 1}: ${formattedVal}`);
      } else {
        parts.push(`${key}: ${formattedVal}`);
      }
    }
  }
  if (message && message.trim()) {
    parts.push(message.trim());
  }
  return parts.join("\n").trim();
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
  answers?: Record<string, string | string[]> | string[];
  wait?: boolean;
  callerPid?: number;
  callerSessionId?: string;
  targetSession: UnifiedSession | null;
  liveRow: LiveSessionRecord | null;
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
