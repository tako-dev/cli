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
} from "../types";
import { parseClaudeSessionText } from "./claude";
import { parseCodexSessionText } from "./codex";

export const PARSER_VERSION = 3;
const TRAE_RESUME_HINT = "Trae sessions can be searched and viewed, or resumed inside Trae.";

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
 * Collision-free composite entry ID encoding for Trae `ItemTable` `(rowKey, subId)`.
 */
export function encodeTraeSqliteEntryId(rowKey: string, subId: string): string {
  return `trae2:${encodeURIComponent(rowKey)}:${encodeURIComponent(subId)}`;
}

export function decodeTraeSqliteEntryId(
  entryId: string,
): { rowKey: string; subId?: string } | null {
  if (entryId.startsWith("trae2:")) {
    const rest = entryId.slice("trae2:".length);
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
  if (entryId.startsWith("trae-item:")) {
    const rest = entryId.slice("trae-item:".length);
    const splitIdx = rest.lastIndexOf("::");
    const rowKey = splitIdx > 0 ? rest.slice(0, splitIdx) : rest;
    const subId = splitIdx > 0 ? rest.slice(splitIdx + 2) : undefined;
    return rowKey ? { rowKey, subId } : null;
  }
  return null;
}

export function extractTraeCwd(obj: Record<string, any>): string | undefined {
  for (const val of [obj.cwd, obj.workspacePath, obj.workspaceUri, obj.projectPath, obj.folder]) {
    const resolved = fileUriToLocalPath(val);
    if (resolved) return resolved;
  }
  return undefined;
}

export function parseTraeDesktopJsonPayload(
  parsed: Record<string, any>,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number },
): ParsedNativeSession | null {
  const virtualEntry = parseVirtualSourcePath(sourcePath)?.entryId;
  const decodedVirtual = virtualEntry ? decodeTraeSqliteEntryId(virtualEntry) : null;
  const virtualId = decodedVirtual?.subId ?? decodedVirtual?.rowKey;
  const physicalPath = resolvePhysicalSourcePath(sourcePath);
  const fileStem = basename(physicalPath).replace(/\.json$/i, "").trim();

  const nativeId =
    (typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : undefined) ??
    (typeof parsed.sessionId === "string" && parsed.sessionId.trim()
      ? parsed.sessionId.trim()
      : undefined) ??
    (typeof parsed.composerId === "string" && parsed.composerId.trim()
      ? parsed.composerId.trim()
      : undefined) ??
    virtualId ??
    fileStem;
  if (!nativeId) return null;

  const cwd = fallbackCwd?.trim() || extractTraeCwd(parsed);
  const title =
    meta?.title?.trim() ||
    (typeof parsed.customTitle === "string" && parsed.customTitle.trim()
      ? firstLine(parsed.customTitle)
      : undefined) ||
    (typeof parsed.title === "string" && parsed.title.trim() ? firstLine(parsed.title) : undefined) ||
    (typeof parsed.name === "string" && parsed.name.trim() ? firstLine(parsed.name) : undefined);

  let createdAt = normalizeTs(parsed.creationDate ?? parsed.createdAt);
  let updatedAt =
    normalizeTs(parsed.lastMessageDate ?? parsed.lastUpdatedAt ?? parsed.updatedAt) ??
    createdAt ??
    0;
  let model =
    typeof parsed.model === "string" && parsed.model.trim()
      ? parsed.model.trim()
      : typeof parsed.modelId === "string" && parsed.modelId.trim()
        ? parsed.modelId.trim()
        : undefined;

  const messages: ReturnType<typeof makeMessage>[] = [];
  let turnToolCount = 0;

  // 1) VS Code / Trae `requests[]` schema
  if (Array.isArray(parsed.requests)) {
    for (const rawReq of parsed.requests) {
      if (!rawReq || typeof rawReq !== "object") continue;
      const req = rawReq as Record<string, any>;
      const ts = normalizeTs(req.timestamp ?? req.requestTimestamp ?? req.createdAt);
      if (ts !== undefined) {
        createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
        updatedAt = Math.max(updatedAt, ts);
      }
      if (typeof req.modelId === "string" && req.modelId.trim()) model = req.modelId.trim();

      const userText =
        typeof req.message === "string"
          ? req.message.trim()
          : typeof req.message?.text === "string"
            ? req.message.text.trim()
            : extractText(req.message?.parts ?? req.prompt).join(" ").trim();
      if (userText && !isBoilerplateUserText(userText)) {
        messages.push(makeMessage(messages.length, "user", userText, ts));
        turnToolCount = 0;
      }

      const respList = Array.isArray(req.response) ? req.response : [];
      const assistantParts: string[] = [];
      for (const item of respList) {
        if (typeof item === "string" && item.trim()) {
          assistantParts.push(item);
        } else if (item && typeof item === "object") {
          const obj = item as Record<string, any>;
          if (obj.kind === "toolInvocationSerialized" || obj.toolId || obj.toolName) {
            if (assistantParts.length > 0) {
              const joined = assistantParts.join("").trim();
              assistantParts.length = 0;
              if (joined) messages.push(makeMessage(messages.length, "assistant", joined, ts));
            }
            const toolName = String(obj.toolId ?? obj.toolName ?? "tool").trim() || "tool";
            const summary =
              typeof obj.invocationMessage === "string"
                ? obj.invocationMessage.trim()
                : typeof obj.invocationMessage?.value === "string"
                  ? obj.invocationMessage.value.trim()
                  : toolName;
            const toolMeta: ToolStepMeta = { toolName, summary, status: "done" };
            messages.push(
              makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
            );
            turnToolCount++;
          } else if (typeof obj.value === "string") {
            assistantParts.push(obj.value);
          } else if (typeof obj.value?.value === "string") {
            assistantParts.push(obj.value.value);
          } else if (typeof obj.text === "string") {
            assistantParts.push(obj.text);
          }
        }
      }
      if (assistantParts.length > 0) {
        const joined = assistantParts.join("").trim();
        if (joined) messages.push(makeMessage(messages.length, "assistant", joined, ts));
      }
    }
  }

  // 2) Generic `messages[]` / `turns[]` / `conversation[]` / `bubbles[]`
  const list =
    (Array.isArray(parsed.messages) ? parsed.messages : null) ??
    (Array.isArray(parsed.turns) ? parsed.turns : null) ??
    (Array.isArray(parsed.conversation) ? parsed.conversation : null) ??
    (Array.isArray(parsed.bubbles) ? parsed.bubbles : null) ??
    [];
  for (const rawMsg of list) {
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const msg = rawMsg as Record<string, any>;
    const ts = normalizeTs(msg.timestamp ?? msg.createdAt ?? msg.time);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
    if (typeof msg.model === "string" && msg.model.trim()) model = msg.model.trim();

    const roleRaw = msg.role ?? msg.sender ?? msg.type;
    const isUser = roleRaw === "user" || roleRaw === 1 || roleRaw === "human";
    const isAssistant =
      roleRaw === "assistant" || roleRaw === "ai" || roleRaw === "bot" || roleRaw === 2;
    const isTool = roleRaw === "tool";
    const text = extractText(msg.content ?? msg.text ?? msg.rawText ?? msg.message).join("\n").trim();

    if (isUser) {
      if (text && !isBoilerplateUserText(text)) {
        messages.push(makeMessage(messages.length, "user", text, ts));
        turnToolCount = 0;
      }
    } else if (isAssistant) {
      if (text) {
        messages.push(makeMessage(messages.length, "assistant", text, ts));
      }
    } else if (isTool) {
      const toolName = String(msg.toolName ?? msg.name ?? "tool").trim() || "tool";
      const argsObj =
        msg.args && typeof msg.args === "object" && !Array.isArray(msg.args)
          ? (msg.args as Record<string, unknown>)
          : undefined;
      const { summary, argsPreview } = summarizeToolCall(toolName, argsObj);
      const toolMeta: ToolStepMeta = {
        toolName,
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        status: msg.isError ? "error" : "done",
        ...(text ? { outputPreview: truncatePreview(text, 600) } : {}),
      };
      messages.push(
        makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
      );
      turnToolCount++;
    }
  }

  // Strictly drop empty shells with no real user/assistant conversation content
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  if (messages.length === 0 || (userMessageCount === 0 && assistantMessageCount === 0)) {
    return null;
  }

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
      key: `traex:${nativeId}`,
      nativeId,
      source: "traex",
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
      resumeHint: TRAE_RESUME_HINT,
    },
  };
}

export function parseTraexSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number },
): ParsedNativeSession | null {
  // Desktop Trae / Trae CN JSON payloads (from state.vscdb virtual shard or chatSessions/<id>.json)
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const maybeObj = safeJsonParse(trimmed);
    if (maybeObj && typeof maybeObj === "object" && !Array.isArray(maybeObj)) {
      const obj = maybeObj as Record<string, any>;
      const looksLikeDesktopTrae =
        obj.format === "trae-desktop-v1" ||
        Array.isArray(obj.requests) ||
        Array.isArray(obj.messages) ||
        Array.isArray(obj.turns) ||
        Array.isArray(obj.conversation) ||
        Array.isArray(obj.bubbles) ||
        parseVirtualSourcePath(sourcePath) !== null;
      if (looksLikeDesktopTrae) {
        return parseTraeDesktopJsonPayload(obj, sourcePath, fallbackCwd, meta);
      }
    }
  }

  // Legacy/CLI `~/.trae/sessions/*.jsonl` compatibility (Codex or Claude JSONL format)
  const parsed = parseCodexSessionText(text, sourcePath) ?? parseClaudeSessionText(text, sourcePath);
  if (!parsed) return null;
  return {
    parserVersion: PARSER_VERSION,
    messages: parsed.messages,
    ...(parsed.runtimeHint ? { runtimeHint: parsed.runtimeHint } : {}),
    session: {
      ...parsed.session,
      key: `traex:${parsed.session.nativeId}`,
      source: "traex",
      cwd: parsed.session.cwd ?? fallbackCwd,
      projectName: parsed.session.projectName ?? projectNameFromCwd(fallbackCwd),
      resumeCapability: "unsupported",
      resumeHint: TRAE_RESUME_HINT,
    },
  };
}
