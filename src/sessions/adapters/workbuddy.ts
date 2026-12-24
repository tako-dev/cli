import { existsSync, statSync } from "node:fs";
import { basename } from "node:path";
import type {
  LastTurnStopReason,
  LastTurnSummary,
  ParsedNativeSession,
  SessionRuntimeHint,
  ToolStepMeta,
  ToolStepStatus,
} from "../types";
import {
  formatToolStepText,
  stripInternalModelPrefixes,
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

export const PARSER_VERSION = 4;
const UUID_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const WORKBUDDY_INFLIGHT_MTIME_WINDOW_MS = 120_000;

export function workbuddyIdFromPath(sourcePath: string): string | undefined {
  return basename(sourcePath).match(UUID_FILE_RE)?.[1];
}

function parseWorkBuddyToolArgs(rawArgs: unknown): Record<string, unknown> {
  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { raw: trimmed };
    }
  }
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  return {};
}

function extractWorkBuddyToolOutput(record: Record<string, any>): string | undefined {
  const output = record.output;
  if (typeof output === "string" && output.trim()) {
    return truncatePreview(output, 600);
  }
  if (output && typeof output === "object" && !Array.isArray(output)) {
    if (typeof output.text === "string" && output.text.trim()) {
      return truncatePreview(output.text, 600);
    }
    const extracted = extractText([output]).join("\n").trim();
    if (extracted) return truncatePreview(extracted, 600);
    try {
      const serialized = JSON.stringify(output);
      if (serialized && serialized !== "{}") return truncatePreview(serialized, 600);
    } catch {}
  }
  if (Array.isArray(output)) {
    const extracted = extractText(output).join("\n").trim();
    if (extracted) return truncatePreview(extracted, 600);
  }
  const fallback = record.providerData?.toolResult?.content;
  if (typeof fallback === "string" && fallback.trim()) {
    return truncatePreview(fallback, 600);
  }
  return undefined;
}

interface PendingWorkBuddyCall {
  messageIndex: number;
  callId: string;
  toolName: string;
  summary: string;
  startedAt?: number;
}

export function parseWorkBuddySessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number; tailOnly?: boolean; lineNumberOffset?: number },
): ParsedNativeSession | null {
  const indexedRecords = parseJsonLinesIndexed(text);
  const useStableOrdinal = typeof meta?.lineNumberOffset === "number";
  const lineNumberOffset = meta?.lineNumberOffset ?? 0;
  let nativeId = workbuddyIdFromPath(sourcePath);
  let cwd = fallbackCwd?.trim() || undefined;
  let title = meta?.title?.trim() || undefined;
  let createdAt: number | undefined;
  let updatedAt = 0;
  let requestModel: string | undefined;
  let fallbackModel: string | undefined;
  let turnRequestModel: string | undefined;
  let turnFallbackModel: string | undefined;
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

  const callMap = new Map<string, PendingWorkBuddyCall>();
  const unclosedCalls = new Map<string, PendingWorkBuddyCall>();

  let turnStartedAt: number | undefined;
  let turnToolCount = 0;
  let turnLastTs = 0;
  let lastMeaningfulType: "user" | "assistant" | "function_call" | "function_call_result" | undefined;
  let lastAssistantStatus: string | undefined;

  for (const entry of indexedRecords) {
    const record = entry.record as Record<string, any>;
    if (!record || typeof record !== "object") continue;
    const stableBase = useStableOrdinal
      ? (lineNumberOffset + entry.lineIndex + 1) * 100
      : undefined;
    let recordSubIdx = 0;
    if (typeof record.sessionId === "string" && record.sessionId.trim()) {
      nativeId ??= record.sessionId.trim();
    }
    if (typeof record.cwd === "string" && record.cwd.trim()) {
      cwd ??= record.cwd.trim();
    }
    const recordRole =
      record.type === "user" || record.type === "assistant"
        ? record.type
        : record.type === "message" && (record.role === "user" || record.role === "assistant")
          ? record.role
          : undefined;
    if (recordRole === "user") {
      const userTexts = extractText(record.message?.content ?? record.content);
      if (userTexts.some((value) => !isBoilerplateUserText(value))) {
        turnRequestModel = undefined;
        turnFallbackModel = undefined;
      }
    }

    const requestModelCandidates = [
      record.providerData?.requestModelId,
      record.requestModelId,
    ];
    for (const rawCandidate of requestModelCandidates) {
      if (typeof rawCandidate !== "string") continue;
      const cleanedModel = stripInternalModelPrefixes(rawCandidate);
      if (cleanedModel) {
        requestModel = cleanedModel;
        turnRequestModel = cleanedModel;
        break;
      }
    }
    const fallbackModelCandidates = [record.model, record.providerData?.model];
    for (const rawCandidate of fallbackModelCandidates) {
      if (typeof rawCandidate !== "string") continue;
      const cleanedModel = stripInternalModelPrefixes(rawCandidate);
      if (cleanedModel) {
        fallbackModel = cleanedModel;
        turnFallbackModel = cleanedModel;
        break;
      }
    }

    const ts = timestampMs(record.timestamp ?? record.createdAt);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
      turnLastTs = Math.max(turnLastTs, ts);
    }

    if (record.type === "ai-title" || record.type === "session-title") {
      const candidate = record.title ?? record.content ?? record.message?.content;
      if (typeof candidate === "string" && candidate.trim()) {
        title = firstLine(candidate);
      }
      continue;
    }

    if (record.type === "function_call") {
      if (turnStartedAt === undefined && ts !== undefined) {
        turnStartedAt = ts;
      }
      const callId =
        typeof record.callId === "string" && record.callId.trim()
          ? record.callId.trim()
          : typeof record.call_id === "string" && record.call_id.trim()
            ? record.call_id.trim()
            : undefined;
      const toolName =
        typeof record.name === "string" && record.name.trim() ? record.name.trim() : "tool";
      const parsedArgs = parseWorkBuddyToolArgs(record.arguments ?? record.input);
      const { summary, argsPreview } = summarizeToolCall(toolName, parsedArgs);
      const toolMeta: ToolStepMeta = {
        toolName,
        ...(callId ? { callId } : {}),
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        status: "running",
      };
      const msgIndex = messages.length;
      messages.push(
        makeMessage(allocOrdinal(stableBase, recordSubIdx++), "tool", formatToolStepText(toolMeta), ts, toolMeta),
      );
      const trackId = callId ?? `wb-call-${msgIndex}`;
      const entry: PendingWorkBuddyCall = {
        messageIndex: msgIndex,
        callId: trackId,
        toolName,
        summary,
        startedAt: ts,
      };
      callMap.set(trackId, entry);
      unclosedCalls.set(trackId, entry);
      turnToolCount++;
      lastMeaningfulType = "function_call";
      continue;
    }

    if (record.type === "function_call_result") {
      const callId =
        typeof record.callId === "string" && record.callId.trim()
          ? record.callId.trim()
          : typeof record.call_id === "string" && record.call_id.trim()
            ? record.call_id.trim()
            : undefined;
      const rawStatus = typeof record.status === "string" ? record.status.toLowerCase() : "completed";
      const status: ToolStepStatus =
        rawStatus === "error" || rawStatus === "failed" || rawStatus === "incomplete"
          ? "error"
          : rawStatus === "running" || rawStatus === "in_progress"
            ? "running"
            : "done";
      const outputPreview = extractWorkBuddyToolOutput(record);

      if (callId && callMap.has(callId)) {
        const entry = callMap.get(callId)!;
        const targetMsg = messages[entry.messageIndex];
        const durationMs =
          ts !== undefined && entry.startedAt !== undefined && ts >= entry.startedAt
            ? ts - entry.startedAt
            : undefined;
        if (targetMsg?.tool) {
          const updatedMeta: ToolStepMeta = {
            ...targetMsg.tool,
            status,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(outputPreview ? { outputPreview } : {}),
          };
          targetMsg.tool = updatedMeta;
          targetMsg.text = formatToolStepText(updatedMeta);
        }
        if (status !== "running") {
          unclosedCalls.delete(callId);
        }
      } else {
        const toolName =
          typeof record.name === "string" && record.name.trim() ? record.name.trim() : "tool";
        const orphanMeta: ToolStepMeta = {
          toolName,
          ...(callId ? { callId } : {}),
          summary: callId ? `result:${callId}` : toolName,
          status,
          ...(outputPreview ? { outputPreview } : {}),
        };
        messages.push(
          makeMessage(allocOrdinal(stableBase, recordSubIdx++), "tool", formatToolStepText(orphanMeta), ts, orphanMeta),
        );
      }
      lastMeaningfulType = "function_call_result";
      continue;
    }

    const role =
      record.type === "user" || record.type === "assistant"
        ? record.type
        : record.type === "message" && (record.role === "user" || record.role === "assistant")
          ? record.role
          : undefined;
    if (!role) continue;

    const content = record.message?.content ?? record.content;
    if (role === "user") {
      let addedUser = false;
      for (const value of extractText(content)) {
        if (!isBoilerplateUserText(value)) {
          messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "user", value, ts));
          addedUser = true;
        }
      }
      if (addedUser) {
        for (const stale of unclosedCalls.values()) {
          const msg = messages[stale.messageIndex];
          if (msg?.tool && msg.tool.status === "running") {
            msg.tool = { ...msg.tool, status: "done" };
            msg.text = formatToolStepText(msg.tool);
          }
        }
        unclosedCalls.clear();
        turnStartedAt = ts;
        turnToolCount = 0;
        turnLastTs = ts ?? turnLastTs;
        lastMeaningfulType = "user";
        lastAssistantStatus = undefined;
      }
      continue;
    }

    if (turnStartedAt === undefined && ts !== undefined) {
      turnStartedAt = ts;
    }
    if (typeof record.status === "string" && record.status.trim()) {
      lastAssistantStatus = record.status.trim().toLowerCase();
    } else {
      lastAssistantStatus = undefined;
    }
    lastMeaningfulType = "assistant";

    if (Array.isArray(content)) {
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim()) {
          messages.push(makeMessage(allocOrdinal(stableBase, recordSubIdx++), "reasoning", item.thinking.trim(), ts));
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

    if (lastAssistantStatus === "completed") {
      for (const stale of unclosedCalls.values()) {
        const msg = messages[stale.messageIndex];
        if (msg?.tool && msg.tool.status === "running") {
          msg.tool = { ...msg.tool, status: "done" };
          msg.text = formatToolStepText(msg.tool);
        }
      }
      unclosedCalls.clear();
    }
  }

  if (!nativeId) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  if (userMessageCount === 0 && messages.length === 0) return null;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  const firstUser = messages.find((m) => m.role === "user")?.text;
  const assistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;

  const nowMs = meta?.nowMs ?? Date.now();
  let fileFresh = true;
  if (meta?.mtimeMs !== undefined) {
    fileFresh = nowMs - meta.mtimeMs < WORKBUDDY_INFLIGHT_MTIME_WINDOW_MS;
  } else if (sourcePath && existsSync(sourcePath)) {
    try {
      fileFresh = nowMs - statSync(sourcePath).mtimeMs < WORKBUDDY_INFLIGHT_MTIME_WINDOW_MS;
    } catch {}
  }

  let inFlightActivity: string | undefined;
  const unclosedList = [...unclosedCalls.values()];
  if (unclosedList.length > 0 && fileFresh) {
    const active = unclosedList[unclosedList.length - 1];
    inFlightActivity = `正在执行 ${active.toolName}: ${active.summary}`;
  }

  let stopReason: LastTurnStopReason | undefined;
  if (inFlightActivity) {
    stopReason = "running";
  } else if (lastAssistantStatus === "completed") {
    stopReason = "completed";
  } else if (lastAssistantStatus === "cancelled" || lastAssistantStatus === "canceled") {
    stopReason = "cancelled";
  } else if (lastAssistantStatus === "error" || lastAssistantStatus === "failed" || lastAssistantStatus === "incomplete") {
    stopReason = "error";
  } else if (lastMeaningfulType === "assistant" && unclosedList.length === 0) {
    stopReason = "completed";
  }

  const model = turnRequestModel ?? turnFallbackModel ?? requestModel ?? fallbackModel;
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
    inFlightActivity || lastTurnSummary
      ? {
          ...(inFlightActivity ? { inFlightActivity } : {}),
          ...(lastTurnSummary ? { lastTurnSummary } : {}),
        }
      : undefined;

  return {
    parserVersion: PARSER_VERSION,
    messages,
    ...(runtimeHint ? { runtimeHint } : {}),
    session: {
      key: `workbuddy:${nativeId}`,
      nativeId,
      source: "workbuddy",
      title: title ?? (firstUser ? firstLine(firstUser) : undefined),
      cwd,
      projectName: projectNameFromCwd(cwd),
      createdAt,
      updatedAt: updatedAt || createdAt || 0,
      model,
      userMessageCount,
      assistantMessageCount,
      preview: assistant ?? firstUser ?? "",
      sourcePath,
      resumeCapability: "unsupported",
      resumeHint: "WorkBuddy sessions can be searched, viewed, and messaged via Tako Mesh, or resumed inside WorkBuddy Desktop.",
    },
  };
}
