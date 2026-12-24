import {
  formatToolStepText,
  summarizeToolCall,
} from "../../mesh/protocol";
import { fileUriToLocalPath } from "../ide-paths";
import {
  firstLine,
  isBoilerplateUserText,
  makeMessage,
  projectNameFromCwd,
} from "../parser-utils";
import { parseVirtualSourcePath } from "../sqlite-source";
import type {
  LastTurnStopReason,
  LastTurnSummary,
  ParsedNativeSession,
  PendingInteraction,
  SessionRuntimeHint,
  ToolStepMeta,
} from "../types";
import {
  CURSOR_INFLIGHT_WINDOW_MS,
  CURSOR_PENDING_WINDOW_MS,
  CURSOR_RESUME_HINT,
  MAX_CURSOR_SESSION_CHARS,
  extractBubbleText,
  extractCursorDataCwd,
  extractThinkingText,
  extractToolOutputPreview,
  getBubbleSortTimestamp,
  mapCursorToolStatus,
  normalizeCursorTimestamp,
  parseObjectLike,
  safeJsonParse,
} from "./cursor-helpers";
import {
  clearCursorWorkspaceCache,
  discoverCursorSessions,
  readSingleCursorSqliteEntry,
} from "./cursor-sqlite";

export {
  clearCursorWorkspaceCache,
  discoverCursorSessions,
  readSingleCursorSqliteEntry,
};

export const PARSER_VERSION = 1;

export function parseCursorSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number },
): ParsedNativeSession | null {
  const parsed = safeJsonParse(text) as Record<string, any> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const virtualEntry = parseVirtualSourcePath(sourcePath)?.entryId;
  const fallbackIdFromVirtual = virtualEntry
    ? virtualEntry.replace(/^(?:kv|ws-composer|ws-aichat):/, "")
    : undefined;

  const nativeId =
    (typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : undefined) ??
    (typeof parsed.composerId === "string" && parsed.composerId.trim()
      ? parsed.composerId.trim()
      : undefined) ??
    (typeof parsed.tabId === "string" && parsed.tabId.trim() ? parsed.tabId.trim() : undefined) ??
    fallbackIdFromVirtual;
  if (!nativeId) return null;

  const cwd =
    fallbackCwd?.trim() ||
    fileUriToLocalPath(parsed.cwd) ||
    extractCursorDataCwd(parsed) ||
    undefined;
  const title =
    meta?.title?.trim() ||
    (typeof parsed.title === "string" && parsed.title.trim() ? firstLine(parsed.title) : undefined) ||
    (typeof parsed.name === "string" && parsed.name.trim() ? firstLine(parsed.name) : undefined) ||
    (typeof parsed.chatTitle === "string" && parsed.chatTitle.trim()
      ? firstLine(parsed.chatTitle)
      : undefined);

  let createdAt = normalizeCursorTimestamp(parsed.createdAt);
  let updatedAt =
    normalizeCursorTimestamp(parsed.updatedAt ?? parsed.lastUpdatedAt ?? parsed.lastSendTime) ??
    createdAt ??
    0;
  let model =
    typeof parsed.model === "string" && parsed.model.trim()
      ? parsed.model.trim()
      : typeof parsed.modelConfig?.modelName === "string" && parsed.modelConfig.modelName.trim()
        ? parsed.modelConfig.modelName.trim()
        : undefined;

  const rawBubbles: unknown[] = Array.isArray(parsed.bubbles)
    ? parsed.bubbles
    : Array.isArray(parsed.conversation)
      ? parsed.conversation
      : [];

  const messages: ReturnType<typeof makeMessage>[] = [];
  let turnToolCount = 0;
  const runningTools = new Map<string, string>();
  const waitingTools = new Map<string, PendingInteraction>();
  let totalMessageChars = 0;

  for (const item of rawBubbles) {
    if (!item || typeof item !== "object") continue;
    const bubble = item as Record<string, any>;
    const ts = getBubbleSortTimestamp(bubble);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }

    const bubbleModel =
      bubble.modelInfo?.modelName ?? bubble.modelName ?? bubble.modelType ?? bubble.model;
    if (typeof bubbleModel === "string" && bubbleModel.trim()) {
      model = bubbleModel.trim();
    }

    const isUser = bubble.type === 1 || bubble.type === "user" || bubble.role === "user";
    const isAssistant =
      bubble.type === 2 ||
      bubble.type === "assistant" ||
      bubble.type === "ai" ||
      bubble.role === "assistant";

    if (isUser) {
      const userText = extractBubbleText(bubble);
      if (userText && !isBoilerplateUserText(userText)) {
        if (totalMessageChars + userText.length <= MAX_CURSOR_SESSION_CHARS) {
          messages.push(makeMessage(messages.length, "user", userText, ts));
          totalMessageChars += userText.length;
        }
        turnToolCount = 0;
        runningTools.clear();
        waitingTools.clear();
      }
      continue;
    }

    if (!isAssistant && !bubble.toolFormerData) continue;

    const thinkingText = extractThinkingText(bubble);
    if (thinkingText && totalMessageChars + thinkingText.length <= MAX_CURSOR_SESSION_CHARS) {
      messages.push(makeMessage(messages.length, "reasoning", thinkingText, ts));
      totalMessageChars += thinkingText.length;
    }

    const assistantText = extractBubbleText(bubble);
    if (assistantText && totalMessageChars + assistantText.length <= MAX_CURSOR_SESSION_CHARS) {
      messages.push(makeMessage(messages.length, "assistant", assistantText, ts));
      totalMessageChars += assistantText.length;
    }

    const toolData = bubble.toolFormerData;
    if (toolData && typeof toolData === "object") {
      const toolName =
        typeof toolData.name === "string" && toolData.name.trim()
          ? toolData.name.trim()
          : typeof toolData.toolName === "string" && toolData.toolName.trim()
            ? toolData.toolName.trim()
            : "tool";
      const args = parseObjectLike(toolData.rawArgs ?? toolData.params ?? toolData.args);
      const { summary, argsPreview } = summarizeToolCall(toolName, args);
      const status = mapCursorToolStatus(toolData.status);
      const outputPreview = extractToolOutputPreview(toolData.result ?? toolData.output);
      const callId =
        typeof toolData.toolCallId === "string" && toolData.toolCallId.trim()
          ? toolData.toolCallId.trim()
          : typeof toolData.id === "string" && toolData.id.trim()
            ? toolData.id.trim()
            : `cursor-tool-${messages.length}`;
      const toolMeta: ToolStepMeta = {
        toolName,
        callId,
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        status,
        ...(outputPreview ? { outputPreview } : {}),
      };
      const toolText = formatToolStepText(toolMeta);
      if (totalMessageChars + toolText.length <= MAX_CURSOR_SESSION_CHARS) {
        messages.push(makeMessage(messages.length, "tool", toolText, ts, toolMeta));
        totalMessageChars += toolText.length;
      }
      turnToolCount++;

      // Track parallel tool calls independently so a later finished tool never clobbers an active one
      if (status === "running") {
        runningTools.set(callId, `正在执行 ${toolName}: ${summary}`);
        waitingTools.delete(callId);
      } else if (status === "waiting_approval") {
        runningTools.delete(callId);
        waitingTools.set(callId, {
          id: `cursor-tool-${callId}`,
          kind: /run_command|terminal|bash|exec/i.test(toolName)
            ? "run_command"
            : /edit|write|replace/i.test(toolName)
              ? "file_edit"
              : "permission",
          toolName,
          summary,
          canRespondRemotely: false,
          createdAt: ts ?? updatedAt ?? meta?.mtimeMs ?? 0,
        });
      } else {
        runningTools.delete(callId);
        waitingTools.delete(callId);
      }
    }
  }

  if (messages.length === 0) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  if (userMessageCount === 0 && assistantMessageCount === 0) return null;

  const firstUser = messages.find((m) => m.role === "user")?.text;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;
  const effectiveUpdatedAt = updatedAt || createdAt || meta?.mtimeMs || 0;

  const nowMs = meta?.nowMs ?? Date.now();
  // Prefer the session's own timestamp over shared multi-session DB mtimeMs so unrelated UI writes never revive zombie sessions
  const freshnessTs = updatedAt || createdAt || meta?.mtimeMs || 0;
  const isFreshForInFlight = freshnessTs > 0 && nowMs - freshnessTs < CURSOR_INFLIGHT_WINDOW_MS;
  const isFreshForPending = freshnessTs > 0 && nowMs - freshnessTs < CURSOR_PENDING_WINDOW_MS;

  const waitingList = [...waitingTools.values()];
  const pendingInteraction =
    waitingList.length > 0 && isFreshForPending ? waitingList[waitingList.length - 1] : undefined;
  const runningList = [...runningTools.values()];
  const inFlightActivity =
    !pendingInteraction && runningList.length > 0 && isFreshForInFlight
      ? runningList[runningList.length - 1]
      : undefined;

  const stopReason: LastTurnStopReason = pendingInteraction
    ? "waiting_approval"
    : inFlightActivity
      ? "running"
      : "completed";
  const lastTurnSummary: LastTurnSummary = {
    completedAt: effectiveUpdatedAt,
    toolCount: turnToolCount,
    stopReason,
    ...(model ? { model } : {}),
  };
  const runtimeHint: SessionRuntimeHint = {
    ...(pendingInteraction ? { pendingInteraction } : {}),
    ...(inFlightActivity ? { inFlightActivity } : {}),
    lastTurnSummary,
  };

  return {
    parserVersion: PARSER_VERSION,
    messages,
    runtimeHint,
    session: {
      key: `cursor:${nativeId}`,
      nativeId,
      source: "cursor",
      title: title ?? (firstUser ? firstLine(firstUser) : undefined),
      cwd,
      projectName: projectNameFromCwd(cwd),
      createdAt,
      updatedAt: effectiveUpdatedAt,
      model,
      userMessageCount,
      assistantMessageCount,
      preview: lastAssistant ?? firstUser ?? "",
      sourcePath,
      resumeCapability: "unsupported",
      resumeHint: CURSOR_RESUME_HINT,
    },
  };
}
