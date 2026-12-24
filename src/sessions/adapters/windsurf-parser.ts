import { basename } from "node:path";
import {
  formatToolStepText,
  summarizeToolCall,
  truncatePreview,
} from "../../mesh/protocol";
import { fileUriToLocalPath } from "../ide-paths";
import {
  extractText,
  firstLine,
  isBoilerplateUserText,
  makeMessage,
  parseJsonLines,
  projectNameFromCwd,
  timestampMs,
} from "../parser-utils";
import {
  parseVirtualSourcePath,
  resolvePhysicalSourcePath,
} from "../sqlite-source";
import type {
  LastTurnSummary,
  ParsedNativeSession,
  SessionRuntimeHint,
  ToolStepMeta,
  ToolStepStatus,
} from "../types";

export const PARSER_VERSION = 1;
const WINDSURF_RESUME_HINT =
  "Windsurf Cascade 会话支持实时只读监控与检索，请在 Windsurf IDE 内继续对话。";

export function safeJsonParse(raw: string | null): unknown {
  if (!raw || raw.includes("\0")) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function normalizeTs(value: unknown): number | undefined {
  const ts = timestampMs(value);
  if (ts === undefined) return undefined;
  if (ts > 0 && ts < 1_000_000_000_000) return ts * 1000;
  return ts;
}

/**
 * Collision-free composite entry ID encoding for `(rowKey, subId)`.
 * Since `encodeURIComponent` encodes `:` as `%3A`, raw `:` delimiters never collide with
 * arbitrary `rowKey` or `subId` strings (including keys containing `::`).
 */
export function encodeWindsurfSqliteEntryId(rowKey: string, subId: string): string {
  return `item2:${encodeURIComponent(rowKey)}:${encodeURIComponent(subId)}`;
}

export function decodeWindsurfSqliteEntryId(
  entryId: string,
): { rowKey: string; subId?: string } | null {
  if (entryId.startsWith("item2:")) {
    const rest = entryId.slice("item2:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    try {
      const rowKey = decodeURIComponent(rest.slice(0, sep));
      const subId = decodeURIComponent(rest.slice(sep + 1));
      if (!rowKey || !subId) return null;
      return { rowKey, subId };
    } catch {
      return null;
    }
  }
  if (entryId.startsWith("item:")) {
    const rest = entryId.slice("item:".length);
    const splitIdx = rest.lastIndexOf("::");
    const rowKey = splitIdx > 0 ? rest.slice(0, splitIdx) : rest;
    const subId = splitIdx > 0 ? rest.slice(splitIdx + 2) : undefined;
    return rowKey ? { rowKey, subId } : null;
  }
  return null;
}

export function extractWindsurfCwd(obj: Record<string, any>): string | undefined {
  for (const val of [obj.cwd, obj.workspacePath, obj.workspaceUri, obj.projectRoot, obj.rootPath]) {
    const resolved = fileUriToLocalPath(val);
    if (resolved) return resolved;
  }
  const workspaces = obj.workspaceUris ?? obj.workspaces;
  if (Array.isArray(workspaces)) {
    for (const w of workspaces) {
      const resolved = fileUriToLocalPath(typeof w === "string" ? w : w?.uri ?? w?.path);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

function appendWindsurfStep(
  step: Record<string, any>,
  messages: ReturnType<typeof makeMessage>[],
  state: { createdAt?: number; updatedAt: number; model?: string; toolCount: number },
): void {
  const ts = normalizeTs(
    step.timestamp ?? step.createdAt ?? step.metadata?.createdAt ?? step.time,
  );
  if (ts !== undefined) {
    state.createdAt = state.createdAt === undefined ? ts : Math.min(state.createdAt, ts);
    state.updatedAt = Math.max(state.updatedAt, ts);
  }
  const m = step.model ?? step.modelName ?? step.metadata?.generatorModel;
  if (typeof m === "string" && m.trim()) {
    state.model = m.trim();
  }

  const stepType = typeof step.type === "string" ? step.type.toUpperCase() : "";
  const role = typeof step.role === "string" ? step.role.toLowerCase() : "";

  // 1) Cascade structured userInput
  if (step.userInput && typeof step.userInput === "object") {
    const ui = step.userInput as Record<string, any>;
    const texts: string[] = [];
    if (typeof ui.userResponse === "string" && ui.userResponse.trim()) {
      texts.push(ui.userResponse.trim());
    }
    if (Array.isArray(ui.items)) {
      for (const item of ui.items) {
        if (typeof item === "string" && item.trim()) texts.push(item.trim());
        else if (item && typeof item === "object" && typeof item.text === "string" && item.text.trim()) {
          texts.push(item.text.trim());
        }
      }
    }
    const combined = texts.join("\n").trim();
    if (combined && !isBoilerplateUserText(combined)) {
      messages.push(makeMessage(messages.length, "user", combined, ts));
      state.toolCount = 0;
    }
    return;
  }

  // 2) Cascade structured plannerResponse
  if (step.plannerResponse && typeof step.plannerResponse === "object") {
    const pr = step.plannerResponse as Record<string, any>;
    if (typeof pr.thinking === "string" && pr.thinking.trim()) {
      messages.push(makeMessage(messages.length, "reasoning", pr.thinking.trim(), ts));
    }
    const respText =
      (typeof pr.modifiedResponse === "string" && pr.modifiedResponse.trim()
        ? pr.modifiedResponse.trim()
        : undefined) ??
      (typeof pr.response === "string" && pr.response.trim() ? pr.response.trim() : undefined);
    if (respText) {
      messages.push(makeMessage(messages.length, "assistant", respText, ts));
    }
    const toolCalls = Array.isArray(pr.toolCalls) ? pr.toolCalls : [];
    for (const tc of toolCalls) {
      if (!tc || typeof tc !== "object") continue;
      const toolName = String(tc.name ?? tc.toolName ?? "tool").trim() || "tool";
      const rawArgs =
        typeof tc.argumentsJson === "string"
          ? safeJsonParse(tc.argumentsJson)
          : tc.arguments ?? tc.args ?? tc.input;
      const argsObj =
        rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : undefined;
      const { summary, argsPreview } = summarizeToolCall(toolName, argsObj);
      const toolMeta: ToolStepMeta = {
        toolName,
        ...(typeof tc.id === "string" ? { callId: tc.id } : {}),
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        status: "done",
      };
      messages.push(
        makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
      );
      state.toolCount++;
    }
    return;
  }

  // 3) Cascade explicit tool step objects (runCommand / viewFile / editFile / toolCall)
  for (const [field, fallbackName] of [
    ["runCommand", "run_command"],
    ["viewFile", "view_file"],
    ["editFile", "edit_file"],
    ["codeAction", "edit_file"],
    ["toolCall", "tool"],
  ] as const) {
    const payload = step[field];
    if (payload && typeof payload === "object") {
      const obj = payload as Record<string, any>;
      const toolName =
        typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : fallbackName;
      const args =
        obj.arguments && typeof obj.arguments === "object" && !Array.isArray(obj.arguments)
          ? (obj.arguments as Record<string, unknown>)
          : (obj as Record<string, unknown>);
      const { summary, argsPreview } = summarizeToolCall(toolName, args);
      const rawStatus = typeof step.status === "string" ? step.status.toLowerCase() : "";
      const status: ToolStepStatus =
        rawStatus.includes("error") || rawStatus.includes("fail")
          ? "error"
          : rawStatus.includes("running") || rawStatus.includes("progress")
            ? "running"
            : "done";
      const outRaw = obj.output ?? obj.combinedOutput?.full ?? obj.result;
      const outputPreview =
        typeof outRaw === "string" && outRaw.trim() ? truncatePreview(outRaw, 600) : undefined;
      const toolMeta: ToolStepMeta = {
        toolName,
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        status,
        ...(outputPreview ? { outputPreview } : {}),
      };
      messages.push(
        makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
      );
      state.toolCount++;
      return;
    }
  }

  // 4) Generic role-based messages (user / assistant / tool / reasoning)
  const textParts = extractText(step.content ?? step.text ?? step.message);
  const text = textParts.join("\n").trim();

  if (role === "user" || stepType.includes("USER_INPUT")) {
    if (text && !isBoilerplateUserText(text)) {
      messages.push(makeMessage(messages.length, "user", text, ts));
      state.toolCount = 0;
    }
    return;
  }

  if (role === "assistant" || role === "model" || role === "ai" || stepType.includes("PLANNER")) {
    if (typeof step.thinking === "string" && step.thinking.trim()) {
      messages.push(makeMessage(messages.length, "reasoning", step.thinking.trim(), ts));
    }
    if (text) {
      messages.push(makeMessage(messages.length, "assistant", text, ts));
    }
    if (Array.isArray(step.toolCalls ?? step.tool_calls)) {
      for (const tc of (step.toolCalls ?? step.tool_calls) as Record<string, any>[]) {
        if (!tc || typeof tc !== "object") continue;
        const toolName = String(tc.name ?? tc.function?.name ?? "tool").trim() || "tool";
        const rawArgs =
          typeof tc.arguments === "string"
            ? safeJsonParse(tc.arguments)
            : typeof tc.function?.arguments === "string"
              ? safeJsonParse(tc.function.arguments)
              : tc.arguments ?? tc.input ?? tc.args;
        const argsObj =
          rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : undefined;
        const { summary, argsPreview } = summarizeToolCall(toolName, argsObj);
        const toolMeta: ToolStepMeta = {
          toolName,
          ...(typeof tc.id === "string" ? { callId: tc.id } : {}),
          summary,
          ...(argsPreview ? { argsPreview } : {}),
          status: "done",
        };
        messages.push(
          makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
        );
        state.toolCount++;
      }
    }
    return;
  }

  if (role === "tool" || stepType.includes("TOOL") || stepType.includes("COMMAND")) {
    const toolName = String(step.toolName ?? step.name ?? "tool").trim() || "tool";
    const rawArgs = step.args ?? step.input ?? step.arguments;
    const argsObj =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : undefined;
    const { summary, argsPreview } = summarizeToolCall(toolName, argsObj);
    const toolMeta: ToolStepMeta = {
      toolName,
      summary: summary !== toolName ? summary : text ? firstLine(text, 160) : toolName,
      ...(argsPreview ? { argsPreview } : {}),
      status: step.isError ? "error" : "done",
      ...(text ? { outputPreview: truncatePreview(text, 600) } : {}),
    };
    messages.push(
      makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
    );
    state.toolCount++;
  }
}

export function parseWindsurfSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number },
): ParsedNativeSession | null {
  if (!text || text.includes("\0")) return null;

  const virtualEntry = parseVirtualSourcePath(sourcePath)?.entryId;
  const decodedVirtual = virtualEntry ? decodeWindsurfSqliteEntryId(virtualEntry) : null;
  const virtualId = decodedVirtual?.subId ?? decodedVirtual?.rowKey;
  const physicalPath = resolvePhysicalSourcePath(sourcePath);
  const fileStem = basename(physicalPath).replace(/\.jsonl?$/i, "").trim();

  const messages: ReturnType<typeof makeMessage>[] = [];
  const state: { createdAt?: number; updatedAt: number; model?: string; toolCount: number } = {
    updatedAt: 0,
    toolCount: 0,
  };

  let nativeId: string | undefined;
  let cwd = fallbackCwd?.trim() || undefined;
  let title = meta?.title?.trim() || undefined;

  const asJson = safeJsonParse(text);
  if (asJson && typeof asJson === "object" && !Array.isArray(asJson)) {
    const obj = asJson as Record<string, any>;
    nativeId =
      (typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : undefined) ??
      (typeof obj.cascadeId === "string" && obj.cascadeId.trim() ? obj.cascadeId.trim() : undefined) ??
      (typeof obj.trajectoryId === "string" && obj.trajectoryId.trim()
        ? obj.trajectoryId.trim()
        : undefined) ??
      (typeof obj.sessionId === "string" && obj.sessionId.trim() ? obj.sessionId.trim() : undefined) ??
      virtualId ??
      fileStem;

    cwd ??= extractWindsurfCwd(obj);
    title ??=
      (typeof obj.title === "string" && obj.title.trim() ? firstLine(obj.title) : undefined) ??
      (typeof obj.summary === "string" && obj.summary.trim() ? firstLine(obj.summary) : undefined) ??
      (typeof obj.name === "string" && obj.name.trim() ? firstLine(obj.name) : undefined);

    const objCreated = normalizeTs(obj.createdAt ?? obj.creationTime);
    const objUpdated = normalizeTs(obj.updatedAt ?? obj.lastModifiedTime ?? obj.lastUpdatedAt);
    if (objCreated !== undefined) state.createdAt = objCreated;
    if (objUpdated !== undefined) state.updatedAt = objUpdated;
    if (typeof obj.model === "string" && obj.model.trim()) state.model = obj.model.trim();

    const stepList =
      (Array.isArray(obj.steps) ? obj.steps : null) ??
      (Array.isArray(obj.messages) ? obj.messages : null) ??
      (Array.isArray(obj.turns) ? obj.turns : null) ??
      (Array.isArray(obj.conversation) ? obj.conversation : null) ??
      (Array.isArray(obj.bubbles) ? obj.bubbles : null) ??
      [];
    for (const step of stepList) {
      if (step && typeof step === "object") {
        appendWindsurfStep(step as Record<string, any>, messages, state);
      }
    }
  } else if (Array.isArray(asJson)) {
    nativeId = virtualId ?? fileStem;
    for (const step of asJson) {
      if (step && typeof step === "object") {
        appendWindsurfStep(step as Record<string, any>, messages, state);
      }
    }
  } else {
    // JSONL stream
    const records = parseJsonLines(text) as Record<string, any>[];
    if (records.length === 0) return null;
    for (const rec of records) {
      if (!rec || typeof rec !== "object") continue;
      if (!nativeId) {
        const candidateId = rec.cascadeId ?? rec.trajectoryId ?? rec.sessionId ?? rec.id;
        if (typeof candidateId === "string" && candidateId.trim()) nativeId = candidateId.trim();
      }
      if (!cwd) cwd = extractWindsurfCwd(rec);
      if (!title && typeof rec.title === "string" && rec.title.trim()) {
        title = firstLine(rec.title);
      }
      appendWindsurfStep(rec, messages, state);
    }
    nativeId ??= virtualId ?? fileStem;
  }

  if (!nativeId || messages.length === 0) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  if (userMessageCount === 0 && assistantMessageCount === 0) return null;

  const firstUser = messages.find((m) => m.role === "user")?.text;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;
  const effectiveUpdatedAt = state.updatedAt || state.createdAt || meta?.mtimeMs || 0;

  const lastTurnSummary: LastTurnSummary = {
    completedAt: effectiveUpdatedAt,
    toolCount: state.toolCount,
    stopReason: "completed",
    ...(state.model ? { model: state.model } : {}),
  };
  const runtimeHint: SessionRuntimeHint = { lastTurnSummary };

  return {
    parserVersion: PARSER_VERSION,
    messages,
    runtimeHint,
    session: {
      key: `windsurf:${nativeId}`,
      nativeId,
      source: "windsurf",
      title: title ?? (firstUser ? firstLine(firstUser) : undefined),
      cwd,
      projectName: projectNameFromCwd(cwd),
      createdAt: state.createdAt,
      updatedAt: effectiveUpdatedAt,
      model: state.model,
      userMessageCount,
      assistantMessageCount,
      preview: lastAssistant ?? firstUser ?? "",
      sourcePath,
      resumeCapability: "unsupported",
      resumeHint: WINDSURF_RESUME_HINT,
    },
  };
}
