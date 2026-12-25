import {
  formatToolStepText,
  summarizeToolCall,
  truncatePreview,
} from "../../mesh/protocol";
import {
  extractText,
  firstLine,
  isBoilerplateUserText,
  makeMessage,
  projectNameFromCwd,
} from "../parser-utils";
import { parseVirtualSourcePath } from "../sqlite-source";
import type {
  LastTurnSummary,
  ParsedNativeSession,
  SessionRuntimeHint,
  ToolStepMeta,
} from "../types";
import {
  cwdFromKiroKey,
  discoverKiroSessions,
  normalizeTs,
  readSingleKiroSqliteEntry,
  safeJsonParse,
} from "./kiro-sqlite";

export { discoverKiroSessions, readSingleKiroSqliteEntry };

export const PARSER_VERSION = 1;
const KIRO_RESUME_HINT =
  "Kiro CLI 会话支持实时只读监控与检索，请在 Kiro CLI 内继续对话。";

function extractKiroToolResultText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string" && item.trim()) {
        parts.push(item.trim());
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, any>;
        if (typeof obj.Text === "string" && obj.Text.trim()) parts.push(obj.Text.trim());
        else if (typeof obj.text === "string" && obj.text.trim()) parts.push(obj.text.trim());
        else if (obj.Json !== undefined) {
          try {
            parts.push(JSON.stringify(obj.Json));
          } catch {}
        }
      }
    }
    return parts.join("\n").trim();
  }
  if (content && typeof content === "object") {
    try {
      return JSON.stringify(content);
    } catch {
      return "";
    }
  }
  return "";
}

export function parseKiroSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number },
): ParsedNativeSession | null {
  const outer = safeJsonParse(text) as Record<string, any> | null;
  if (!outer || typeof outer !== "object" || Array.isArray(outer)) return null;

  const isWrapped = outer.format === "kiro-conversation-v1" && outer.value && typeof outer.value === "object";
  const payload = isWrapped ? (outer.value as Record<string, any>) : outer;

  const virtualEntry = parseVirtualSourcePath(sourcePath)?.entryId;
  const virtualId = virtualEntry?.replace(/^(?:v2|v2key|v1):/, "");

  const nativeId =
    (typeof outer.conversationId === "string" && outer.conversationId.trim()
      ? outer.conversationId.trim()
      : undefined) ??
    (typeof payload.conversation_id === "string" && payload.conversation_id.trim()
      ? payload.conversation_id.trim()
      : undefined) ??
    (typeof payload.id === "string" && payload.id.trim() ? payload.id.trim() : undefined) ??
    virtualId;
  if (!nativeId) return null;

  const cwd =
    fallbackCwd?.trim() ||
    cwdFromKiroKey(outer.key) ||
    cwdFromKiroKey(payload.cwd ?? payload.working_directory ?? payload.workspace) ||
    undefined;

  const title =
    meta?.title?.trim() ||
    (typeof payload.title === "string" && payload.title.trim() ? firstLine(payload.title) : undefined) ||
    (typeof payload.name === "string" && payload.name.trim() ? firstLine(payload.name) : undefined);

  let createdAt = normalizeTs(outer.createdAt ?? payload.created_at ?? payload.createdAt);
  let updatedAt = normalizeTs(outer.updatedAt ?? payload.updated_at ?? payload.updatedAt) ?? createdAt ?? 0;
  let model =
    (typeof payload.model_info?.model_id === "string" && payload.model_info.model_id.trim()
      ? payload.model_info.model_id.trim()
      : undefined) ??
    (typeof payload.model_info?.model_name === "string" && payload.model_info.model_name.trim()
      ? payload.model_info.model_name.trim()
      : undefined) ??
    (typeof payload.model === "string" && payload.model.trim() ? payload.model.trim() : undefined);

  const messages: ReturnType<typeof makeMessage>[] = [];
  const toolIdxByCallId = new Map<string, number>();
  let turnToolCount = 0;

  const registerToolUse = (
    toolName: string,
    callId: string | undefined,
    rawArgs: unknown,
    ts: number | undefined,
  ) => {
    const argsObj =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : typeof rawArgs === "string"
          ? (safeJsonParse(rawArgs) as Record<string, unknown> | null) ?? { raw: rawArgs }
          : undefined;
    const { summary, argsPreview } = summarizeToolCall(toolName, argsObj);
    const toolMeta: ToolStepMeta = {
      toolName,
      ...(callId ? { callId } : {}),
      summary,
      ...(argsPreview ? { argsPreview } : {}),
      status: "done",
    };
    const idx = messages.length;
    messages.push(makeMessage(idx, "tool", formatToolStepText(toolMeta), ts, toolMeta));
    if (callId) toolIdxByCallId.set(callId, idx);
    turnToolCount++;
  };

  const applyToolResult = (
    callId: string | undefined,
    content: unknown,
    isError: boolean,
    ts: number | undefined,
  ) => {
    const outputText = extractKiroToolResultText(content);
    const outputPreview = outputText ? truncatePreview(outputText, 600) : undefined;
    if (callId && toolIdxByCallId.has(callId)) {
      const idx = toolIdxByCallId.get(callId)!;
      const target = messages[idx];
      if (target?.tool) {
        const updatedMeta: ToolStepMeta = {
          ...target.tool,
          status: isError ? "error" : "done",
          ...(outputPreview ? { outputPreview } : {}),
        };
        target.tool = updatedMeta;
        target.text = formatToolStepText(updatedMeta);
      }
      return;
    }
    if (outputPreview) {
      const orphanMeta: ToolStepMeta = {
        toolName: "tool_result",
        ...(callId ? { callId } : {}),
        summary: callId ? `result:${callId}` : "tool_result",
        status: isError ? "error" : "done",
        outputPreview,
      };
      messages.push(
        makeMessage(messages.length, "tool", formatToolStepText(orphanMeta), ts, orphanMeta),
      );
    }
  };

  const history = Array.isArray(payload.history)
    ? payload.history
    : Array.isArray(payload.messages)
      ? payload.messages
      : [];

  for (const item of history) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, any>;

    // Request metadata model/timestamps (Kiro conversations_v2 turn pairs)
    const reqMeta = entry.request_metadata;
    if (reqMeta && typeof reqMeta === "object") {
      if (typeof reqMeta.model_id === "string" && reqMeta.model_id.trim()) {
        model = reqMeta.model_id.trim();
      }
      const startTs = normalizeTs(reqMeta.request_start_timestamp_ms);
      const endTs = normalizeTs(reqMeta.stream_end_timestamp_ms);
      if (startTs !== undefined) {
        createdAt = createdAt === undefined ? startTs : Math.min(createdAt, startTs);
        updatedAt = Math.max(updatedAt, startTs);
      }
      if (endTs !== undefined) {
        updatedAt = Math.max(updatedAt, endTs);
      }
    }

    // Format A: Kiro turn pair `{ user: ..., assistant: ... }`
    if (entry.user !== undefined || entry.assistant !== undefined) {
      if (entry.user && typeof entry.user === "object") {
        const u = entry.user as Record<string, any>;
        const uTs = normalizeTs(u.timestamp ?? reqMeta?.request_start_timestamp_ms);
        if (uTs !== undefined) {
          createdAt = createdAt === undefined ? uTs : Math.min(createdAt, uTs);
          updatedAt = Math.max(updatedAt, uTs);
        }
        const content = u.content;
        if (typeof content === "string" && content.trim()) {
          if (!isBoilerplateUserText(content)) {
            messages.push(makeMessage(messages.length, "user", content.trim(), uTs));
            turnToolCount = 0;
          }
        } else if (content && typeof content === "object") {
          if (typeof content.Prompt?.prompt === "string" && content.Prompt.prompt.trim()) {
            const promptText = content.Prompt.prompt.trim();
            if (!isBoilerplateUserText(promptText)) {
              messages.push(makeMessage(messages.length, "user", promptText, uTs));
              turnToolCount = 0;
            }
          } else if (Array.isArray(content.ToolUseResults?.tool_use_results)) {
            for (const res of content.ToolUseResults.tool_use_results) {
              if (!res || typeof res !== "object") continue;
              const isError =
                res.status === "Error" || res.status === "error" || res.is_error === true;
              applyToolResult(
                typeof res.tool_use_id === "string" ? res.tool_use_id : undefined,
                res.content,
                isError,
                uTs,
              );
            }
          } else {
            let addedUser = false;
            for (const t of extractText(content)) {
              if (!isBoilerplateUserText(t)) {
                messages.push(makeMessage(messages.length, "user", t, uTs));
                addedUser = true;
              }
            }
            if (addedUser) turnToolCount = 0;
          }
        }
      }

      if (entry.assistant && typeof entry.assistant === "object") {
        const a = entry.assistant as Record<string, any>;
        const aTs = normalizeTs(a.timestamp ?? reqMeta?.stream_end_timestamp_ms);
        if (aTs !== undefined) {
          createdAt = createdAt === undefined ? aTs : Math.min(createdAt, aTs);
          updatedAt = Math.max(updatedAt, aTs);
        }
        if (typeof a.Response?.content === "string" && a.Response.content.trim()) {
          messages.push(makeMessage(messages.length, "assistant", a.Response.content.trim(), aTs));
        } else if (a.ToolUse && typeof a.ToolUse === "object") {
          if (typeof a.ToolUse.content === "string" && a.ToolUse.content.trim()) {
            messages.push(makeMessage(messages.length, "assistant", a.ToolUse.content.trim(), aTs));
          }
          const toolUses = Array.isArray(a.ToolUse.tool_uses) ? a.ToolUse.tool_uses : [];
          for (const tu of toolUses) {
            if (!tu || typeof tu !== "object") continue;
            const toolName = String(tu.name ?? tu.orig_name ?? "tool").trim() || "tool";
            const callId = typeof tu.id === "string" ? tu.id.trim() : undefined;
            registerToolUse(toolName, callId, tu.args ?? tu.orig_args, aTs);
          }
        } else {
          for (const t of extractText(a.content ?? a.text)) {
            messages.push(makeMessage(messages.length, "assistant", t, aTs));
          }
        }
      }
      continue;
    }

    // Format B: Flat role-based message object `{ role, content, timestamp, tool_calls }`
    const role = typeof entry.role === "string" ? entry.role.toLowerCase() : "";
    const ts = normalizeTs(entry.timestamp ?? entry.createdAt ?? entry.created_at);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    if (typeof entry.model === "string" && entry.model.trim()) model = entry.model.trim();

    if (role === "user") {
      let addedUser = false;
      for (const t of extractText(entry.content ?? entry.text)) {
        if (!isBoilerplateUserText(t)) {
          messages.push(makeMessage(messages.length, "user", t, ts));
          addedUser = true;
        }
      }
      if (addedUser) turnToolCount = 0;
    } else if (role === "assistant") {
      for (const t of extractText(entry.content ?? entry.text)) {
        messages.push(makeMessage(messages.length, "assistant", t, ts));
      }
      if (Array.isArray(entry.tool_calls ?? entry.toolCalls)) {
        for (const tc of (entry.tool_calls ?? entry.toolCalls) as Record<string, any>[]) {
          if (!tc || typeof tc !== "object") continue;
          const toolName = String(tc.name ?? tc.function?.name ?? "tool").trim() || "tool";
          const callId = typeof tc.id === "string" ? tc.id.trim() : undefined;
          registerToolUse(toolName, callId, tc.args ?? tc.arguments ?? tc.function?.arguments, ts);
        }
      }
    } else if (role === "tool") {
      applyToolResult(
        typeof entry.tool_call_id === "string" ? entry.tool_call_id : undefined,
        entry.content ?? entry.text,
        Boolean(entry.is_error),
        ts,
      );
    }
  }

  if (messages.length === 0) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  if (userMessageCount === 0 && assistantMessageCount === 0) return null;

  const firstUser = messages.find((m) => m.role === "user")?.text;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;
  const effectiveUpdatedAt = updatedAt || createdAt || meta?.mtimeMs || 0;

  const lastTurnSummary: LastTurnSummary = {
    completedAt: effectiveUpdatedAt,
    toolCount: turnToolCount,
    stopReason: "completed",
    ...(model ? { model } : {}),
  };
  const runtimeHint: SessionRuntimeHint = { lastTurnSummary };

  return {
    parserVersion: PARSER_VERSION,
    messages,
    runtimeHint,
    session: {
      key: `kiro:${nativeId}`,
      nativeId,
      source: "kiro",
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
      resumeHint: KIRO_RESUME_HINT,
    },
  };
}
