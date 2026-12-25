import type {
  LastTurnStopReason,
  LastTurnSummary,
  ParsedNativeSession,
  PendingInteraction,
  SessionRuntimeHint,
  ToolStepMeta,
} from "../types";
import {
  formatToolStepText,
  normalizeQuestionsArray,
  singleLinePreview,
  summarizeToolCall,
} from "../../mesh/protocol";
import {
  extractText,
  firstLine,
  isBoilerplateUserText,
  makeMessage,
  parseJsonLinesIndexed,
  projectNameFromCwd,
  timestampMs,
} from "../parser-utils";
import {
  agyConversationIdFromPath,
  extractCwdFromAgyText,
  formatRemainingTimerCn,
  isAgyTranscriptPath,
  normalizeAgyArgs,
  processAgyGenericRecord,
  processAgySystemMessage,
  stripAgyUserEnvelope,
  type ActiveAgyBackgroundTask,
  type AgyGenericProcessContext,
  type PendingAgyTool,
} from "./agy-helpers";

export {
  agyConversationIdFromPath,
  isAgyTranscriptPath,
  stripAgyUserEnvelope,
};

export const PARSER_VERSION = 2;

export function parseAgySessionText(
  text: string,
  sourcePath: string,
  cwd?: string,
  summaryMeta?: { title?: string; tailOnly?: boolean; lineNumberOffset?: number; nowMs?: number },
): ParsedNativeSession | null {
  const indexedRecords = parseJsonLinesIndexed(text);
  const useStableOrdinal = Boolean(
    summaryMeta?.tailOnly || typeof summaryMeta?.lineNumberOffset === "number",
  );
  const lineNumberOffset = summaryMeta?.lineNumberOffset ?? 0;
  let nativeId = agyConversationIdFromPath(sourcePath);
  let resolvedCwd = cwd?.trim() || undefined;
  let createdAt: number | undefined;
  let model: string | undefined;
  let lastAssignedOrdinal = -1;

  const state: AgyGenericProcessContext = {
    messages: [],
    pendingTools: [],
    activeBackgroundTasks: new Map<string, ActiveAgyBackgroundTask>(),
    lastAskQuestion: null,
    lastGenericRunning: null,
    updatedAt: 0,
    turnLastTs: 0,
  };
  const { messages, pendingTools, activeBackgroundTasks } = state;

  const allocOrdinal = (stableBase: number | undefined, subIdx: number): number => {
    if (stableBase !== undefined) {
      const next = Math.max(lastAssignedOrdinal + 1, stableBase + subIdx);
      lastAssignedOrdinal = next;
      return next;
    }
    const next = messages.length;
    lastAssignedOrdinal = next;
    return next;
  };

  let turnStartedAt: number | undefined;
  let turnToolCount = 0;
  let lastRecordType: string | undefined;
  let lastRecordStatus: string | undefined;

  for (let recordIdx = 0; recordIdx < indexedRecords.length; recordIdx++) {
    const entry = indexedRecords[recordIdx];
    const record = entry.record as Record<string, any>;
    if (!record || typeof record !== "object") continue;

    const stableBase = useStableOrdinal
      ? (lineNumberOffset + entry.lineIndex + 1) * 100
      : undefined;
    let recordSubIdx = 0;

    if (!nativeId && typeof record.conversation_id === "string" && record.conversation_id.trim()) {
      nativeId = record.conversation_id.trim();
    }

    const ts = timestampMs(record.created_at ?? record.timestamp);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      state.updatedAt = Math.max(state.updatedAt, ts);
      state.turnLastTs = Math.max(state.turnLastTs, ts);
    }

    if (typeof record.model === "string" && record.model.trim()) {
      model = record.model.trim();
    }

    if (!resolvedCwd) {
      if (typeof record.cwd === "string" && record.cwd.trim()) {
        resolvedCwd = record.cwd.trim();
      } else {
        for (const candidateText of [
          ...extractText(record.content ?? record.message?.content),
          typeof record.system_prompt === "string" ? record.system_prompt : "",
        ]) {
          if (!candidateText) continue;
          const extracted = extractCwdFromAgyText(candidateText);
          if (extracted) {
            resolvedCwd = extracted;
            break;
          }
        }
      }
    }

    if (typeof record.type === "string") {
      lastRecordType = record.type;
    }
    if (typeof record.status === "string") {
      lastRecordStatus = record.status.toUpperCase();
    }

    if (record.type === "USER_INPUT" || record.source === "USER_EXPLICIT") {
      let addedUser = false;
      for (const rawContent of extractText(record.content ?? record.message?.content)) {
        const cleaned = stripAgyUserEnvelope(rawContent);
        if (cleaned && !isBoilerplateUserText(cleaned)) {
          messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "user", cleaned, ts));
          addedUser = true;
        }
      }
      if (addedUser) {
        for (const pending of pendingTools.splice(0)) {
          const msg = messages[pending.messageIndex];
          if (msg?.tool && (msg.tool.status === "running" || msg.tool.status === "waiting_approval")) {
            msg.tool = { ...msg.tool, status: "done" };
            msg.text = formatToolStepText(msg.tool);
          }
        }
        state.lastAskQuestion = null;
        state.lastGenericRunning = null;
        turnStartedAt = ts;
        turnToolCount = 0;
        state.turnLastTs = ts ?? state.turnLastTs;
      }
      continue;
    }

    if (record.type === "SYSTEM_MESSAGE") {
      processAgySystemMessage(record, activeBackgroundTasks);
      continue;
    }

    if (record.type === "GENERIC") {
      processAgyGenericRecord(record, ts, state);
      continue;
    }

    if (record.type === "ERROR_MESSAGE") {
      state.lastGenericRunning = null;
      continue;
    }

    if (
      record.type === "PLANNER_RESPONSE" ||
      (record.source === "MODEL" && record.type !== "GENERIC")
    ) {
      // A new planner step supersedes any earlier ask_question, in-flight generic status,
      // and any unclosed tool calls from previous planner steps (prevents stale FIFO head drift).
      for (const stale of pendingTools.splice(0)) {
        const msg = messages[stale.messageIndex];
        if (msg?.tool && (msg.tool.status === "running" || msg.tool.status === "waiting_approval")) {
          msg.tool = { ...msg.tool, status: "done" };
          msg.text = formatToolStepText(msg.tool);
        }
      }
      state.lastAskQuestion = null;
      state.lastGenericRunning = null;
      if (turnStartedAt === undefined && ts !== undefined) {
        turnStartedAt = ts;
      }

      if (typeof record.thinking === "string" && record.thinking.trim()) {
        messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "reasoning", record.thinking.trim(), ts));
      }
      for (const value of extractText(record.content ?? record.message?.content)) {
        messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "assistant", value, ts));
      }

      if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
        const stepIndex =
          typeof record.step_index === "number" ? record.step_index : recordIdx;
        for (const tc of record.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const toolName =
            typeof tc.name === "string" && tc.name.trim() ? tc.name.trim() : "tool";
          const callId =
            typeof tc.id === "string" && tc.id.trim()
              ? tc.id.trim()
              : typeof tc.call_id === "string" && tc.call_id.trim()
                ? tc.call_id.trim()
                : undefined;
          const args = normalizeAgyArgs(tc.args ?? tc.arguments ?? tc.input);
          if (toolName === "manage_task") {
            const action = typeof args.Action === "string" ? args.Action : typeof args.action === "string" ? args.action : "";
            const killId = typeof args.TaskId === "string" ? args.TaskId : typeof args.task_id === "string" ? args.task_id : "";
            if (action.toLowerCase() === "kill" && killId.trim()) {
              activeBackgroundTasks.delete(killId.trim());
            }
          }
          let scheduleMeta: PendingAgyTool["scheduleMeta"];
          if (toolName === "schedule") {
            const rawDur = args.DurationSeconds ?? args.duration_seconds;
            const parsedDur =
              typeof rawDur === "number"
                ? rawDur
                : typeof rawDur === "string" && rawDur.trim()
                  ? Number.parseInt(rawDur.trim(), 10)
                  : Number.NaN;
            const cronExpr =
              typeof args.CronExpression === "string" && args.CronExpression.trim()
                ? args.CronExpression.trim()
                : undefined;
            const promptText =
              typeof args.Prompt === "string" && args.Prompt.trim()
                ? args.Prompt.trim()
                : undefined;
            const timerCond =
              typeof args.TimerCondition === "string" && args.TimerCondition.trim()
                ? args.TimerCondition.trim()
                : undefined;
            scheduleMeta = {
              ...(Number.isFinite(parsedDur) && parsedDur > 0 ? { durationSec: parsedDur } : {}),
              ...(cronExpr ? { cronExpression: cronExpr } : {}),
              ...(promptText ? { prompt: promptText } : {}),
              ...(timerCond ? { timerCondition: timerCond } : {}),
            };
          }
          const isDaemonFlag =
            args.IsDaemon === true ||
            args.is_daemon === true ||
            String(args.IsDaemon ?? args.is_daemon ?? "").toLowerCase() === "true";
          const { summary, argsPreview } = summarizeToolCall(toolName, args);
          const isAsk = toolName === "ask_question";
          const questions = isAsk ? normalizeQuestionsArray(args.questions) : undefined;
          const toolMeta: ToolStepMeta = {
            toolName,
            ...(callId ? { callId } : {}),
            summary,
            ...(argsPreview ? { argsPreview } : {}),
            status: isAsk ? "waiting_approval" : "running",
          };
          const msgIndex = messages.length;
          messages.push(
            makeMessage(allocOrdinal(stableBase, recordSubIdx++), "tool", formatToolStepText(toolMeta), ts, toolMeta),
          );
          pendingTools.push({
            messageIndex: msgIndex,
            toolName,
            summary,
            stepIndex,
            startedAt: ts,
            isAskQuestion: isAsk,
            ...(isDaemonFlag ? { isDaemon: true } : {}),
            ...(scheduleMeta ? { scheduleMeta } : {}),
          });
          turnToolCount++;

          if (isAsk) {
            state.lastAskQuestion = {
              stepIndex,
              questions: questions ?? [],
              createdAt: ts ?? state.updatedAt,
              answered: false,
            };
          }
        }
      }
    }
  }

  if (!nativeId) return null;

  const userMessageCount = messages.filter((message) => message.role === "user").length;
  if (
    userMessageCount === 0 &&
    !(summaryMeta?.tailOnly && (messages.length > 0 || activeBackgroundTasks.size > 0))
  ) {
    return null;
  }

  const assistantMessageCount = messages.filter((message) => message.role === "assistant").length;
  const firstUser = messages.find((message) => message.role === "user")?.text;
  const assistant = [...messages].reverse().find((message) => message.role === "assistant")?.text;

  let pendingInteraction: PendingInteraction | undefined;
  if (state.lastAskQuestion && !state.lastAskQuestion.answered) {
    const firstQuestion = state.lastAskQuestion.questions[0]?.question ?? "需要回答问题";
    pendingInteraction = {
      id: `agy-q-${state.lastAskQuestion.stepIndex}`,
      kind: "ask_question",
      toolName: "ask_question",
      summary: firstQuestion,
      questions: state.lastAskQuestion.questions,
      canRespondRemotely: true,
      createdAt: state.lastAskQuestion.createdAt || state.updatedAt || createdAt || 0,
    };
  }

  const nowMs = summaryMeta?.nowMs ?? Date.now();
  const liveBgTasks: ActiveAgyBackgroundTask[] = [];
  for (const bg of activeBackgroundTasks.values()) {
    if (bg.kind === "timer") {
      if (bg.fireAtMs !== undefined && nowMs <= bg.fireAtMs + 45_000) {
        liveBgTasks.push(bg);
      }
    } else if (bg.kind === "cron") {
      if (bg.createdAtMs > 0 && nowMs - bg.createdAtMs <= 24 * 60 * 60_000) {
        liveBgTasks.push(bg);
      }
    } else if (bg.kind === "command") {
      if (bg.createdAtMs > 0 && nowMs - bg.createdAtMs <= 30 * 60_000) {
        liveBgTasks.push(bg);
      }
    }
  }

  let inFlightActivity: string | undefined;
  let hasActiveBackgroundTask = false;
  if (!pendingInteraction) {
    if (state.lastGenericRunning) {
      inFlightActivity = `正在执行 ${state.lastGenericRunning.toolName}: ${state.lastGenericRunning.summary}`;
    } else if (pendingTools.length > 0) {
      const latestPending = pendingTools[pendingTools.length - 1];
      if (!latestPending.isAskQuestion) {
        inFlightActivity = `正在执行 ${latestPending.toolName}: ${latestPending.summary}`;
      }
    } else if (liveBgTasks.length > 0) {
      hasActiveBackgroundTask = true;
      // Prefer soonest active timer, then cron, then background command
      const sortedBg = [...liveBgTasks].sort((a, b) => {
        const prio = (k: ActiveAgyBackgroundTask["kind"]) => (k === "timer" ? 0 : k === "cron" ? 1 : 2);
        const pd = prio(a.kind) - prio(b.kind);
        if (pd !== 0) return pd;
        if (a.fireAtMs !== undefined && b.fireAtMs !== undefined) return a.fireAtMs - b.fireAtMs;
        return b.createdAtMs - a.createdAtMs;
      });
      const primary = sortedBg[0];
      const snippet = primary.prompt
        ? singleLinePreview(primary.prompt, 72)
        : primary.description
          ? singleLinePreview(primary.description, 72)
          : "";
      const suffix = snippet ? ` · ${snippet}` : "";
      const multiSuffix = liveBgTasks.length > 1 ? `（共 ${liveBgTasks.length} 项）` : "";
      if (primary.kind === "timer" && primary.fireAtMs !== undefined) {
        const remSec = Math.max(0, Math.ceil((primary.fireAtMs - nowMs) / 1000));
        inFlightActivity =
          remSec > 0
            ? `定时等待中 · ${formatRemainingTimerCn(remSec)}后触发${multiSuffix}${suffix}`
            : `定时任务即将触发${multiSuffix}${suffix}`;
      } else if (primary.kind === "cron") {
        const expr = primary.cronExpression ? `（${primary.cronExpression}）` : "";
        inFlightActivity = `周期定时中${expr}${multiSuffix}${suffix}`;
      } else {
        inFlightActivity = `后台任务运行中${multiSuffix}${suffix}`;
      }
    }
  }

  let stopReason: LastTurnStopReason;
  if (pendingInteraction) {
    stopReason = "waiting_approval";
  } else if (inFlightActivity) {
    stopReason = "running";
  } else if (lastRecordStatus === "CANCELLED" || lastRecordStatus === "CANCELED") {
    stopReason = "cancelled";
  } else if (lastRecordType === "ERROR_MESSAGE") {
    stopReason = "error";
  } else {
    stopReason = "completed";
  }

  const completedAt = state.turnLastTs || state.updatedAt || createdAt || 0;
  const durationMs =
    turnStartedAt !== undefined && completedAt >= turnStartedAt
      ? completedAt - turnStartedAt
      : undefined;
  const lastTurnSummary: LastTurnSummary = {
    completedAt,
    ...(durationMs !== undefined ? { durationMs } : {}),
    toolCount: turnToolCount,
    stopReason,
    ...(model ? { model } : {}),
  };

  const runtimeHint: SessionRuntimeHint = {
    ...(inFlightActivity ? { inFlightActivity } : {}),
    ...(hasActiveBackgroundTask ? { hasActiveBackgroundTask: true } : {}),
    ...(pendingInteraction ? { pendingInteraction } : {}),
    lastTurnSummary,
  };

  return {
    parserVersion: PARSER_VERSION,
    messages,
    runtimeHint,
    session: {
      key: `agy:${nativeId}`,
      nativeId,
      source: "agy",
      title: summaryMeta?.title?.trim() || (firstUser ? firstLine(firstUser) : undefined),
      cwd: resolvedCwd,
      projectName: projectNameFromCwd(resolvedCwd),
      createdAt,
      updatedAt: state.updatedAt || createdAt || 0,
      model,
      userMessageCount,
      assistantMessageCount,
      preview: assistant ?? firstUser ?? "",
      sourcePath,
      resumeCapability: "direct",
    },
  };
}
