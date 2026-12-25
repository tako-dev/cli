import {
  formatToolStepText,
  singleLinePreview,
  truncatePreview,
} from "../../mesh/protocol";
import { extractText, makeMessage } from "../parser-utils";
import type {
  PendingInteractionQuestion,
  ToolStepMeta,
  ToolStepStatus,
} from "../types";

const AGY_TRANSCRIPT_PATH_RE =
  /[\\/]brain[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]\.system_generated[\\/]logs[\\/]transcript\.jsonl$/i;

export function isAgyTranscriptPath(path: string): boolean {
  return AGY_TRANSCRIPT_PATH_RE.test(path);
}

export function agyConversationIdFromPath(path: string): string | undefined {
  return path.match(AGY_TRANSCRIPT_PATH_RE)?.[1];
}

export function stripAgyUserEnvelope(raw: string): string {
  const userMatches = [...raw.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g)];
  if (userMatches.length > 0) {
    return userMatches
      .map((match) => match[1].trim())
      .filter(Boolean)
      .join("\n\n")
      .trim();
  }

  let cleaned = raw;
  if (cleaned.includes("<SYSTEM_MESSAGE>")) {
    cleaned = cleaned.replace(
      /The following is a <SYSTEM_MESSAGE> not actually sent by the user\.[^\r\n]*/g,
      "",
    );
  }
  return cleaned
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, "")
    .trim();
}

export function extractCwdFromAgyText(raw: string): string | undefined {
  const cmdMatch = raw.match(/Command Working Directory:\s*([^\r\n]+)/);
  if (cmdMatch?.[1]?.trim()) return cmdMatch[1].trim();
  const wsMatch = raw.match(/Active Workspaces:\s*\r?\n-\s*([^\r\n]+)/);
  if (wsMatch?.[1]?.trim()) return wsMatch[1].trim();
  return undefined;
}

function unwrapAgyArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null"
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

export function normalizeAgyArgs(rawArgs: unknown): Record<string, unknown> {
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return normalizeAgyArgs(parsed);
      }
    } catch {}
    return rawArgs.trim() ? { raw: rawArgs.trim() } : {};
  }
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
    out[k] = unwrapAgyArgValue(v);
  }
  return out;
}

export function parseDurationLabelToSec(label: string): number | undefined {
  let total = 0;
  let matched = false;
  for (const m of label.matchAll(/(\d+)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes|s|sec|secs|second|seconds)\b/gi)) {
    const val = Number.parseInt(m[1], 10);
    if (!Number.isFinite(val)) continue;
    const unit = m[2].toLowerCase();
    matched = true;
    if (unit.startsWith("h")) total += val * 3600;
    else if (unit.startsWith("m")) total += val * 60;
    else total += val;
  }
  return matched ? total : undefined;
}

export function formatRemainingTimerCn(remSec: number): string {
  const s = Math.max(0, Math.ceil(remSec));
  if (s < 60) return `${s} 秒`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  return rem > 0 ? `${m} 分 ${rem} 秒` : `${m} 分钟`;
}

export function parseAgyGenericContent(rawContent: string): {
  createdAtMs?: number;
  durationMs?: number;
  completedAtMs?: number;
  outputPreview?: string;
  backgroundTaskId?: string;
  taskDescription?: string;
} {
  if (!rawContent) return {};
  const createdMatch = rawContent.match(/^Created At:\s*([^\r\n]+)/m);
  const completedMatch = rawContent.match(/^Completed At:\s*([^\r\n]+)/m);
  const createdAtMs = createdMatch?.[1] ? Date.parse(createdMatch[1].trim()) : Number.NaN;
  const completedAtMs = completedMatch?.[1] ? Date.parse(completedMatch[1].trim()) : Number.NaN;
  const durationMs =
    Number.isFinite(createdAtMs) && Number.isFinite(completedAtMs) && completedAtMs >= createdAtMs
      ? completedAtMs - createdAtMs
      : undefined;

  const bgTaskMatch = rawContent.match(/Tool is running as a background task with task id:\s*([^\s\r\n]+)/i);
  const descMatch = rawContent.match(/^Task Description:\s*([^\r\n]+)/m);

  const lines = rawContent.split(/\r?\n/);
  let bodyStart = 0;
  while (bodyStart < lines.length) {
    const line = lines[bodyStart];
    if (
      /^Created At:\s*/i.test(line) ||
      /^Completed At:\s*/i.test(line) ||
      /^Duration:\s*/i.test(line)
    ) {
      bodyStart++;
      continue;
    }
    break;
  }
  const body = lines.slice(bodyStart).join("\n").trim();
  return {
    ...(Number.isFinite(createdAtMs) ? { createdAtMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(Number.isFinite(completedAtMs) ? { completedAtMs } : {}),
    ...(body ? { outputPreview: truncatePreview(body, 600) } : {}),
    ...(bgTaskMatch?.[1]?.trim() ? { backgroundTaskId: bgTaskMatch[1].trim() } : {}),
    ...(descMatch?.[1]?.trim() ? { taskDescription: descMatch[1].trim() } : {}),
  };
}

export interface PendingAgyTool {
  messageIndex: number;
  toolName: string;
  summary: string;
  stepIndex: number;
  startedAt?: number;
  isAskQuestion: boolean;
  isDaemon?: boolean;
  scheduleMeta?: {
    durationSec?: number;
    cronExpression?: string;
    prompt?: string;
    timerCondition?: string;
  };
}

export interface ActiveAgyBackgroundTask {
  taskId: string;
  kind: "timer" | "cron" | "command";
  createdAtMs: number;
  fireAtMs?: number;
  cronExpression?: string;
  prompt?: string;
  description?: string;
  timerCondition?: string;
}

export interface AgyGenericProcessContext {
  messages: ReturnType<typeof makeMessage>[];
  pendingTools: PendingAgyTool[];
  activeBackgroundTasks: Map<string, ActiveAgyBackgroundTask>;
  lastAskQuestion: {
    stepIndex: number;
    questions: PendingInteractionQuestion[];
    createdAt: number;
    answered: boolean;
  } | null;
  lastGenericRunning: { toolName: string; summary: string } | null;
  updatedAt: number;
  turnLastTs: number;
}

export function processAgySystemMessage(
  record: Record<string, any>,
  activeBackgroundTasks: Map<string, ActiveAgyBackgroundTask>,
): void {
  const sysText = extractText(record.content ?? record.message?.content).join("\n");
  if (sysText && activeBackgroundTasks.size > 0) {
    const senders = new Set<string>();
    const terminatedIds = new Set<string>();
    for (const m of sysText.matchAll(/\bsender=([^\s\]\r\n]+)/g)) {
      if (m[1]) senders.add(m[1]);
    }
    for (const m of sysText.matchAll(/Task id "([^"]+)" (?:finished|was cancel(?:ed|led))/gi)) {
      if (m[1]) {
        terminatedIds.add(m[1]);
        senders.add(m[1]);
      }
    }
    if (senders.size > 0 || terminatedIds.size > 0) {
      for (const [taskId, bg] of [...activeBackgroundTasks.entries()]) {
        // Explicit termination/cancellation clears ALL kinds including cron
        if (terminatedIds.has(taskId)) {
          activeBackgroundTasks.delete(taskId);
          continue;
        }
        // Normal firing notification clears one-shot timers and commands, keeps recurring crons
        if (senders.has(taskId) && bg.kind !== "cron") {
          activeBackgroundTasks.delete(taskId);
          continue;
        }
        if (
          bg.kind === "timer" &&
          bg.timerCondition &&
          bg.timerCondition !== "never" &&
          (bg.timerCondition === "any" || senders.has(bg.timerCondition))
        ) {
          activeBackgroundTasks.delete(taskId);
        }
      }
    }
  }
}

export function processAgyGenericRecord(
  record: Record<string, any>,
  ts: number | undefined,
  state: AgyGenericProcessContext,
): void {
  const rawStatus = typeof record.status === "string" ? record.status.toUpperCase() : "";
  const exitCode = typeof record.exit_code === "number" ? record.exit_code : undefined;
  const contentText = extractText(record.content ?? record.message?.content).join("\n");
  const parsedGeneric = parseAgyGenericContent(contentText);
  if (parsedGeneric.completedAtMs !== undefined) {
    state.updatedAt = Math.max(state.updatedAt, parsedGeneric.completedAtMs);
    state.turnLastTs = Math.max(state.turnLastTs, parsedGeneric.completedAtMs);
  }

  const bgTaskId = parsedGeneric.backgroundTaskId;
  const bgCreatedMs = parsedGeneric.createdAtMs ?? ts ?? state.updatedAt;
  const isStillRunning = rawStatus === "RUNNING" || rawStatus === "IN_PROGRESS";
  const isTerminalFailureOrCancel =
    rawStatus === "ERROR" ||
    rawStatus === "FAILED" ||
    rawStatus === "CANCELLED" ||
    rawStatus === "CANCELED";
  const desc = parsedGeneric.taskDescription ?? "";
  const descTimerMatch = desc.match(/^Timer:\s*([^,]+)(?:,\s*Prompt:\s*(.+))?$/i);
  const descCronMatch = desc.match(/^Cron:\s*([^,]+)(?:,\s*Prompt:\s*(.+))?$/i);

  if (state.pendingTools.length > 0) {
    // When a Timer/Cron GENERIC returns while another parallel tool is still ahead in FIFO, pair directly with schedule
    let pendingIdx = 0;
    if (bgTaskId && (descTimerMatch || descCronMatch) && state.pendingTools[0].toolName !== "schedule") {
      const schedIdx = state.pendingTools.findIndex((p) => p.toolName === "schedule");
      if (schedIdx >= 0) pendingIdx = schedIdx;
    }
    const isScheduleTool = state.pendingTools[pendingIdx].toolName === "schedule";
    // Schedule tool registers a background timer and completes immediately; remove it instead of leaving it stuck running
    const shouldRemove = !isStillRunning || Boolean(bgTaskId && isScheduleTool);
    const pending = shouldRemove
      ? state.pendingTools.splice(pendingIdx, 1)[0]
      : state.pendingTools[pendingIdx];
    const durationMs =
      parsedGeneric.durationMs ??
      (ts !== undefined && pending.startedAt !== undefined && ts >= pending.startedAt
        ? ts - pending.startedAt
        : undefined);

    if (bgTaskId) {
      if (isTerminalFailureOrCancel || (!isStillRunning && rawStatus !== "" && !isScheduleTool)) {
        state.activeBackgroundTasks.delete(bgTaskId);
      } else if ((isStillRunning || rawStatus === "") && !pending.isDaemon) {
        const isCron = Boolean(pending.scheduleMeta?.cronExpression || descCronMatch);
        const isTimer = Boolean(
          !isCron && (isScheduleTool || pending.scheduleMeta?.durationSec !== undefined || descTimerMatch),
        );
        const durationSec =
          pending.scheduleMeta?.durationSec ??
          (descTimerMatch?.[1] ? parseDurationLabelToSec(descTimerMatch[1]) : undefined);
        const cronExpression = pending.scheduleMeta?.cronExpression ?? descCronMatch?.[1]?.trim();
        const prompt =
          pending.scheduleMeta?.prompt ??
          descTimerMatch?.[2]?.trim() ??
          descCronMatch?.[2]?.trim();
        const effectiveDesc = desc || (!isTimer && !isCron ? pending.summary : "");
        state.activeBackgroundTasks.set(bgTaskId, {
          taskId: bgTaskId,
          kind: isCron ? "cron" : isTimer ? "timer" : "command",
          createdAtMs: bgCreatedMs,
          ...(isTimer && durationSec !== undefined && bgCreatedMs > 0
            ? { fireAtMs: bgCreatedMs + durationSec * 1000 }
            : {}),
          ...(cronExpression ? { cronExpression } : {}),
          ...(prompt ? { prompt } : {}),
          ...(effectiveDesc ? { description: effectiveDesc } : {}),
          ...(pending.scheduleMeta?.timerCondition
            ? { timerCondition: pending.scheduleMeta.timerCondition }
            : {}),
        });
      }
    }

    let status: ToolStepStatus;
    if (bgTaskId && isScheduleTool && !isTerminalFailureOrCancel) {
      status = "done";
    } else if (isStillRunning) {
      status = pending.isAskQuestion ? "waiting_approval" : "running";
    } else if (rawStatus === "WAITING_APPROVAL" || rawStatus === "PENDING_APPROVAL") {
      status = "waiting_approval";
    } else if (isTerminalFailureOrCancel || (exitCode !== undefined && exitCode !== 0)) {
      status = "error";
    } else {
      status = "done";
    }

    const targetMsg = state.messages[pending.messageIndex];
    if (targetMsg?.tool) {
      const updatedMeta: ToolStepMeta = {
        ...targetMsg.tool,
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(parsedGeneric.outputPreview ? { outputPreview: parsedGeneric.outputPreview } : {}),
      };
      targetMsg.tool = updatedMeta;
      targetMsg.text = formatToolStepText(updatedMeta);
    }

    if (pending.isAskQuestion && !isStillRunning && status !== "waiting_approval" && state.lastAskQuestion) {
      state.lastAskQuestion.answered = true;
    }
    if (status === "running") {
      state.lastGenericRunning = { toolName: pending.toolName, summary: pending.summary };
    } else {
      state.lastGenericRunning = null;
    }
  } else if (bgTaskId) {
    // Tail-only slice may start directly at a background GENERIC record without its preceding PLANNER_RESPONSE
    if (isTerminalFailureOrCancel || (!isStillRunning && rawStatus !== "")) {
      state.activeBackgroundTasks.delete(bgTaskId);
    } else {
      const isCron = Boolean(descCronMatch);
      const isTimer = Boolean(!isCron && descTimerMatch);
      const durationSec = descTimerMatch?.[1] ? parseDurationLabelToSec(descTimerMatch[1]) : undefined;
      state.activeBackgroundTasks.set(bgTaskId, {
        taskId: bgTaskId,
        kind: isCron ? "cron" : isTimer ? "timer" : "command",
        createdAtMs: bgCreatedMs,
        ...(isTimer && durationSec !== undefined && bgCreatedMs > 0
          ? { fireAtMs: bgCreatedMs + durationSec * 1000 }
          : {}),
        ...(descCronMatch?.[1]?.trim() ? { cronExpression: descCronMatch[1].trim() } : {}),
        ...(descTimerMatch?.[2]?.trim() || descCronMatch?.[2]?.trim()
          ? { prompt: (descTimerMatch?.[2] ?? descCronMatch?.[2])!.trim() }
          : {}),
        ...(desc ? { description: desc } : {}),
      });
    }
    state.lastGenericRunning = null;
  } else if (isStillRunning) {
    state.lastGenericRunning = {
      toolName: "tool",
      summary: singleLinePreview(parsedGeneric.outputPreview || "running", 120),
    };
  } else {
    state.lastGenericRunning = null;
  }
}
