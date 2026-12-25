import type {
  LastTurnStopReason,
  LastTurnSummary,
  ParsedNativeSession,
  PendingInteraction,
  PendingInteractionQuestion,
  SessionRuntimeHint,
  ToolPermissionDecision,
  ToolStepMeta,
} from "../types";
import {
  formatToolStepText,
  normalizeQuestionsArray,
  summarizeToolCall,
  truncatePreview,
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

export const PARSER_VERSION = 3;

function extractClaudeToolResultOutput(
  record: Record<string, any>,
  item: Record<string, any>,
): { outputPreview?: string; exitCode?: number } {
  const parts: string[] = [];
  let exitCode: number | undefined;

  const toolUseResult = record.toolUseResult;
  if (toolUseResult && typeof toolUseResult === "object" && !Array.isArray(toolUseResult)) {
    const stdout = typeof toolUseResult.stdout === "string" ? toolUseResult.stdout.trim() : "";
    const stderr = typeof toolUseResult.stderr === "string" ? toolUseResult.stderr.trim() : "";
    if (stdout) parts.push(stdout);
    if (stderr) parts.push(stdout ? `[stderr]\n${stderr}` : stderr);
    if (parts.length === 0 && typeof toolUseResult.content === "string" && toolUseResult.content.trim()) {
      parts.push(toolUseResult.content.trim());
    }
    const rawCode = toolUseResult.exitCode ?? toolUseResult.exit_code;
    if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
      exitCode = rawCode;
    }
  } else if (typeof toolUseResult === "string" && toolUseResult.trim()) {
    parts.push(toolUseResult.trim());
  }

  if (parts.length === 0) {
    if (typeof item.content === "string" && item.content.trim()) {
      parts.push(item.content.trim());
    } else if (Array.isArray(item.content)) {
      const extracted = extractText(item.content).join("\n").trim();
      if (extracted) parts.push(extracted);
    }
  }

  const combined = parts.join("\n").trim();
  if (exitCode === undefined && combined) {
    const codeMatch = combined.match(/Error:\s*Exit code\s+(\d+)/i);
    if (codeMatch?.[1]) {
      const parsed = Number.parseInt(codeMatch[1], 10);
      if (Number.isFinite(parsed)) exitCode = parsed;
    }
  }

  return {
    ...(combined ? { outputPreview: truncatePreview(combined, 600) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function extractPermissionDecision(raw: unknown): ToolPermissionDecision | undefined {
  if (!raw) return undefined;
  if (typeof raw === "string" && raw.trim()) {
    return { decision: raw.trim() };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    const decision = typeof obj.decision === "string" ? obj.decision.trim() : "";
    if (!decision) return undefined;
    return {
      decision,
      ...(typeof obj.source === "string" && obj.source.trim() ? { source: obj.source.trim() } : {}),
      ...(typeof obj.reasonType === "string" && obj.reasonType.trim()
        ? { reasonType: obj.reasonType.trim() }
        : {}),
    };
  }
  return undefined;
}

interface PendingClaudeTool {
  messageIndex: number;
  callId: string;
  toolName: string;
  summary: string;
  startedAt?: number;
}

export function parseClaudeSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { fallbackNativeId?: string; tailOnly?: boolean; lineNumberOffset?: number },
): ParsedNativeSession | null {
  const indexedRecords = parseJsonLinesIndexed(text);
  const useStableOrdinal = typeof meta?.lineNumberOffset === "number";
  const lineNumberOffset = meta?.lineNumberOffset ?? 0;
  let nativeId: string | undefined = meta?.fallbackNativeId?.trim() || undefined;
  let cwd: string | undefined = fallbackCwd?.trim() || undefined;
  let gitBranch: string | undefined;
  let title: string | undefined;
  let createdAt: number | undefined;
  let updatedAt = 0;
  let model: string | undefined;
  const messages: ReturnType<typeof makeMessage>[] = [];
  let lastAssignedOrdinal = -1;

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

  const toolByCallId = new Map<string, PendingClaudeTool>();
  const unmatchedToolIds = new Set<string>();
  let pendingAskQuestion: {
    callId: string;
    questions: PendingInteractionQuestion[];
    createdAt: number;
  } | null = null;

  let turnStartedAt: number | undefined;
  let turnToolCount = 0;
  let turnLastTs = 0;
  let lastStopReason: string | undefined;

  for (const entry of indexedRecords) {
    const record = entry.record as Record<string, any>;
    if (!record || typeof record !== "object") continue;
    const stableBase = useStableOrdinal
      ? (lineNumberOffset + entry.lineIndex + 1) * 100
      : undefined;
    let recordSubIdx = 0;
    if (typeof record.sessionId === "string" && record.sessionId.trim()) nativeId ??= record.sessionId.trim();
    if (typeof record.cwd === "string" && record.cwd.trim()) cwd ??= record.cwd.trim();
    if (typeof record.gitBranch === "string" && record.gitBranch.trim()) gitBranch = record.gitBranch.trim();

    const recModel =
      typeof record.model === "string" && record.model.trim()
        ? record.model.trim()
        : typeof record.message?.model === "string" && record.message.model.trim()
          ? record.message.model.trim()
          : undefined;
    if (recModel) model = recModel;

    const ts = timestampMs(record.timestamp);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
      turnLastTs = Math.max(turnLastTs, ts);
    }

    if (record.type === "ai-title") {
      const candidate = record.title ?? record.content ?? record.message?.content;
      if (typeof candidate === "string" && candidate.trim()) title = firstLine(candidate);
      continue;
    }

    if (record.type !== "user" && record.type !== "assistant") continue;
    const role = record.type;
    const content = record.message?.content ?? record.content;

    if (role === "user") {
      const permissionDecision = extractPermissionDecision(record.permissionDecision);
      let addedHumanText = false;

      if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== "object") {
            for (const value of extractText([item])) {
              if (!isBoilerplateUserText(value)) {
                messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "user", value, ts));
                addedHumanText = true;
              }
            }
            continue;
          }

          if (item.type === "tool_result") {
            const callId = typeof item.tool_use_id === "string" ? item.tool_use_id : undefined;
            const isError = Boolean(item.is_error);
            const { outputPreview, exitCode } = extractClaudeToolResultOutput(record, item);
            const status = isError ? "error" : "done";

            if (callId && toolByCallId.has(callId)) {
              const entry = toolByCallId.get(callId)!;
              const targetMsg = messages[entry.messageIndex];
              const durationMs =
                ts !== undefined && entry.startedAt !== undefined && ts >= entry.startedAt
                  ? ts - entry.startedAt
                  : undefined;
              if (targetMsg?.tool) {
                const updatedMeta: ToolStepMeta = {
                  ...targetMsg.tool,
                  status,
                  ...(exitCode !== undefined ? { exitCode } : {}),
                  ...(durationMs !== undefined ? { durationMs } : {}),
                  ...(outputPreview ? { outputPreview } : {}),
                  ...(permissionDecision ? { permissionDecision } : {}),
                };
                targetMsg.tool = updatedMeta;
                targetMsg.text = formatToolStepText(updatedMeta);
              }
              unmatchedToolIds.delete(callId);
              if (pendingAskQuestion?.callId === callId) {
                pendingAskQuestion = null;
              }
            } else {
              const orphanMeta: ToolStepMeta = {
                toolName: "tool",
                ...(callId ? { callId } : {}),
                summary: callId ? `result:${callId}` : "tool_result",
                status,
                ...(exitCode !== undefined ? { exitCode } : {}),
                ...(outputPreview ? { outputPreview } : {}),
                ...(permissionDecision ? { permissionDecision } : {}),
              };
              messages.push(
                makeMessage(allocOrdinal(stableBase, recordSubIdx++), "tool", formatToolStepText(orphanMeta), ts, orphanMeta),
              );
            }
            continue;
          }

          for (const value of extractText([item])) {
            if (!isBoilerplateUserText(value)) {
              messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "user", value, ts));
              addedHumanText = true;
            }
          }
        }
      } else {
        for (const value of extractText(content)) {
          if (!isBoilerplateUserText(value)) {
            messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "user", value, ts));
            addedHumanText = true;
          }
        }
      }

      if (addedHumanText) {
        // New user prompt starts a fresh turn; finalize any unclosed or interrupted tools from previous turn
        for (const staleId of unmatchedToolIds) {
          const entry = toolByCallId.get(staleId);
          const msg = entry ? messages[entry.messageIndex] : undefined;
          if (msg?.tool && (msg.tool.status === "running" || msg.tool.status === "waiting_approval")) {
            msg.tool = { ...msg.tool, status: "done" };
            msg.text = formatToolStepText(msg.tool);
          }
        }
        unmatchedToolIds.clear();
        pendingAskQuestion = null;
        turnStartedAt = ts;
        turnToolCount = 0;
        turnLastTs = ts ?? turnLastTs;
        lastStopReason = undefined;
      }
      continue;
    }

    // assistant record
    if (turnStartedAt === undefined && ts !== undefined) {
      turnStartedAt = ts;
    }
    if (typeof record.message?.stop_reason === "string" && record.message.stop_reason.trim()) {
      lastStopReason = record.message.stop_reason.trim();
    }

    if (Array.isArray(content)) {
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim()) {
          messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "reasoning", item.thinking.trim(), ts));
        } else if (item.type === "tool_use") {
          const callId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
          const toolName =
            typeof item.name === "string" && item.name.trim() ? item.name.trim() : "tool";
          const input =
            item.input && typeof item.input === "object" && !Array.isArray(item.input)
              ? (item.input as Record<string, unknown>)
              : {};
          const { summary, argsPreview } = summarizeToolCall(toolName, input);
          const isAsk = toolName === "AskUserQuestion" || toolName === "ask_question";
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
          turnToolCount++;
          const trackId = callId ?? `claude-tool-${msgIndex}`;
          toolByCallId.set(trackId, {
            messageIndex: msgIndex,
            callId: trackId,
            toolName,
            summary,
            startedAt: ts,
          });
          unmatchedToolIds.add(trackId);
          if (isAsk) {
            pendingAskQuestion = {
              callId: trackId,
              questions: normalizeQuestionsArray(input.questions),
              createdAt: ts ?? updatedAt,
            };
          }
        } else {
          for (const value of extractText([item])) {
            messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "assistant", value, ts));
          }
        }
      }
    } else {
      for (const value of extractText(content)) {
        messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "assistant", value, ts));
      }
    }
  }

  if (!nativeId) return null;
  const firstUser = messages.find((message) => message.role === "user")?.text;
  const assistant = [...messages].reverse().find((message) => message.role === "assistant")?.text;

  const unmatchedEntries = [...unmatchedToolIds]
    .map((id) => toolByCallId.get(id))
    .filter((entry): entry is PendingClaudeTool => Boolean(entry));

  let pendingInteraction: PendingInteraction | undefined;
  if (pendingAskQuestion && unmatchedToolIds.has(pendingAskQuestion.callId)) {
    const firstQ = pendingAskQuestion.questions[0]?.question ?? "需要回答问题";
    pendingInteraction = {
      id: `claude-q-${pendingAskQuestion.callId}`,
      kind: "ask_question",
      toolName: "AskUserQuestion",
      summary: firstQ,
      questions: pendingAskQuestion.questions,
      canRespondRemotely: true,
      createdAt: pendingAskQuestion.createdAt || updatedAt || createdAt || 0,
    };
  }

  let inFlightActivity: string | undefined;
  if (!pendingInteraction && unmatchedEntries.length > 0 && (lastStopReason === "tool_use" || lastStopReason === undefined)) {
    const active = unmatchedEntries[unmatchedEntries.length - 1];
    inFlightActivity = `正在执行 ${active.toolName}: ${active.summary}`;
  }

  let stopReason: LastTurnStopReason | undefined;
  if (pendingInteraction) {
    stopReason = "waiting_approval";
  } else if (inFlightActivity) {
    stopReason = "running";
  } else if (
    lastStopReason === "end_turn" ||
    lastStopReason === "stop_sequence" ||
    lastStopReason === "max_tokens" ||
    messages.some((m) => m.role === "assistant" || m.role === "tool")
  ) {
    stopReason = "completed";
  }

  const completedAt = turnLastTs || updatedAt || createdAt || 0;
  const durationMs =
    turnStartedAt !== undefined && completedAt >= turnStartedAt
      ? completedAt - turnStartedAt
      : undefined;
  const lastTurnSummary: LastTurnSummary | undefined = stopReason
    ? {
        completedAt,
        ...(durationMs !== undefined ? { durationMs } : {}),
        toolCount: turnToolCount,
        stopReason,
        ...(model ? { model } : {}),
      }
    : undefined;

  const runtimeHint: SessionRuntimeHint | undefined =
    inFlightActivity || pendingInteraction || lastTurnSummary || gitBranch
      ? {
          ...(inFlightActivity ? { inFlightActivity } : {}),
          ...(pendingInteraction ? { pendingInteraction } : {}),
          ...(lastTurnSummary ? { lastTurnSummary } : {}),
          ...(gitBranch ? { gitBranch } : {}),
        }
      : undefined;

  return {
    parserVersion: PARSER_VERSION,
    messages,
    ...(runtimeHint ? { runtimeHint } : {}),
    session: {
      key: `claude:${nativeId}`,
      nativeId,
      source: "claude",
      title: title ?? (firstUser ? firstLine(firstUser) : undefined),
      cwd,
      projectName: projectNameFromCwd(cwd),
      createdAt,
      updatedAt: updatedAt || createdAt || 0,
      model,
      userMessageCount: messages.filter((message) => message.role === "user").length,
      assistantMessageCount: messages.filter((message) => message.role === "assistant").length,
      preview: assistant ?? firstUser ?? "",
      sourcePath,
      resumeCapability: "direct",
    },
  };
}
