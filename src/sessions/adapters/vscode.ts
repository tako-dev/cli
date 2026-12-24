import { existsSync, type Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  formatToolStepText,
  singleLinePreview,
  summarizeToolCall,
  truncatePreview,
} from "../../mesh/protocol";
import { readVscodeWorkspaceCwd, resolveVscodeUserDirs } from "../ide-paths";
import type { SessionIndexCandidate } from "../indexer";
import {
  firstLine,
  isBoilerplateUserText,
  makeMessage,
  projectNameFromCwd,
  timestampMs,
} from "../parser-utils";
import type {
  LastTurnStopReason,
  LastTurnSummary,
  ParsedNativeSession,
  PendingInteraction,
  SessionRuntimeHint,
  ToolStepMeta,
  ToolStepStatus,
} from "../types";

export const PARSER_VERSION = 1;
const VSCODE_INFLIGHT_WINDOW_MS = 120_000;
const VSCODE_PENDING_WINDOW_MS = 30 * 60_000;
const VSCODE_RESUME_HINT =
  "VS Code Copilot Chat 会话支持实时只读监控与检索，请在 VS Code 内继续对话。";

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractMarkdownString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      const text = extractMarkdownString(item);
      if (text.trim()) parts.push(text.trim());
    }
    return parts.join("\n");
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.value === "string") return obj.value;
    if (typeof obj.text === "string") return obj.text;
    if (obj.value && typeof obj.value === "object") return extractMarkdownString(obj.value);
  }
  return "";
}

function extractRequestUserText(message: unknown): string {
  if (typeof message === "string") return message.trim();
  if (!message || typeof message !== "object") return "";
  const obj = message as Record<string, unknown>;
  if (typeof obj.text === "string" && obj.text.trim()) {
    return obj.text.trim();
  }
  if (Array.isArray(obj.parts)) {
    const parts: string[] = [];
    for (const part of obj.parts) {
      if (typeof part === "string" && part.trim()) {
        parts.push(part.trim());
      } else if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) {
          parts.push(text.trim());
        }
      }
    }
    return parts.join(" ").trim();
  }
  return "";
}

function inferVscodeSessionId(sourcePath: string, parsed: Record<string, any>): string | undefined {
  if (typeof parsed.sessionId === "string" && parsed.sessionId.trim()) {
    return parsed.sessionId.trim();
  }
  if (typeof parsed.id === "string" && parsed.id.trim()) {
    return parsed.id.trim();
  }
  const file = basename(sourcePath);
  if (file.toLowerCase() === "state.json") {
    const parent = basename(dirname(sourcePath));
    if (parent && parent !== "." && parent !== "chatEditingSessions") return parent;
  }
  if (file.toLowerCase().endsWith(".json")) {
    const stem = file.slice(0, -5).trim();
    if (stem) return stem;
  }
  return undefined;
}

/**
 * Discovers VS Code and VS Code Insiders Copilot Chat (`chatSessions/<id>.json` and
 * `chatEditingSessions/<id>/state.json`) sessions across platforms.
 * Deduplicates `chatEditingSessions/<id>/state.json` when a primary `chatSessions/<id>.json`
 * already exists for the same session ID.
 */
export async function discoverVscodeSessions(home = homedir()): Promise<SessionIndexCandidate[]> {
  const userDirs = resolveVscodeUserDirs(home);
  const candidates: SessionIndexCandidate[] = [];
  const seenPaths = new Set<string>();
  const seenChatSessionIds = new Set<string>();

  const pushFile = async (filePath: string, cwd?: string): Promise<boolean> => {
    if (seenPaths.has(filePath)) return false;
    seenPaths.add(filePath);
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size === 0) return false;
      candidates.push({
        source: "vscode",
        path: filePath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        cwd,
      });
      return true;
    } catch {
      return false;
    }
  };

  for (const userDir of userDirs) {
    if (!existsSync(userDir)) continue;

    // 1. workspaceStorage/<hash>/chatSessions/<id>.json first, then chatEditingSessions/<id>/state.json
    const wsRoot = join(userDir, "workspaceStorage");
    let wsEntries: Dirent[] = [];
    try {
      wsEntries = await readdir(wsRoot, { withFileTypes: true });
    } catch {
      wsEntries = [];
    }

    await Promise.all(
      wsEntries.map(async (wsEntry) => {
        if (!wsEntry.isDirectory()) return;
        const wsDir = join(wsRoot, wsEntry.name);
        const cwd = await readVscodeWorkspaceCwd(wsDir);

        // Primary: chatSessions/<id>.json
        const chatDir = join(wsDir, "chatSessions");
        try {
          const files = await readdir(chatDir, { withFileTypes: true });
          await Promise.all(
            files.map(async (f) => {
              if (!f.isFile() || !f.name.endsWith(".json")) return;
              const added = await pushFile(join(chatDir, f.name), cwd);
              if (added) {
                const stem = f.name.slice(0, -5).trim();
                if (stem) seenChatSessionIds.add(stem);
              }
            }),
          );
        } catch {}

        // Secondary: chatEditingSessions/<id>/state.json (skip if same ID exists in chatSessions)
        const editDir = join(wsDir, "chatEditingSessions");
        try {
          const dirs = await readdir(editDir, { withFileTypes: true });
          await Promise.all(
            dirs.map(async (d) => {
              if (!d.isDirectory()) return;
              if (seenChatSessionIds.has(d.name.trim())) return;
              const statePath = join(editDir, d.name, "state.json");
              if (existsSync(statePath)) {
                await pushFile(statePath, cwd);
              }
            }),
          );
        } catch {}
      }),
    );

    // 2. globalStorage/emptyWindowChatSessions/<id>.json
    const emptyChatDir = join(userDir, "globalStorage", "emptyWindowChatSessions");
    try {
      const files = await readdir(emptyChatDir, { withFileTypes: true });
      await Promise.all(
        files.map(async (f) => {
          if (!f.isFile() || !f.name.endsWith(".json")) return;
          const stem = f.name.slice(0, -5).trim();
          if (stem && seenChatSessionIds.has(stem)) return;
          const added = await pushFile(join(emptyChatDir, f.name), undefined);
          if (added && stem) seenChatSessionIds.add(stem);
        }),
      );
    } catch {}
  }

  return candidates;
}

export function parseVscodeSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number },
): ParsedNativeSession | null {
  const parsed = safeJsonParse(text) as Record<string, any> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const nativeId = inferVscodeSessionId(sourcePath, parsed);
  if (!nativeId) return null;

  const cwd = fallbackCwd?.trim() || undefined;
  const title =
    meta?.title?.trim() ||
    (typeof parsed.customTitle === "string" && parsed.customTitle.trim()
      ? firstLine(parsed.customTitle)
      : undefined) ||
    (typeof parsed.title === "string" && parsed.title.trim() ? firstLine(parsed.title) : undefined);

  let createdAt = timestampMs(parsed.creationDate ?? parsed.createdAt);
  let updatedAt = timestampMs(parsed.lastMessageDate ?? parsed.updatedAt) ?? createdAt ?? 0;
  let model =
    typeof parsed.selectedModel?.identifier === "string" && parsed.selectedModel.identifier.trim()
      ? parsed.selectedModel.identifier.trim()
      : typeof parsed.modelId === "string" && parsed.modelId.trim()
        ? parsed.modelId.trim()
        : undefined;

  const messages: ReturnType<typeof makeMessage>[] = [];
  let turnToolCount = 0;
  const runningTools = new Map<string, string>();
  const waitingTools = new Map<string, PendingInteraction>();
  let lastCanceled = false;

  const requests = Array.isArray(parsed.requests) ? parsed.requests : [];
  for (const rawReq of requests) {
    if (!rawReq || typeof rawReq !== "object") continue;
    const req = rawReq as Record<string, any>;
    const ts = timestampMs(req.timestamp ?? req.requestTimestamp ?? req.createdAt);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }

    const reqModel = req.modelId ?? req.result?.metadata?.modelId ?? req.model;
    if (typeof reqModel === "string" && reqModel.trim()) {
      model = reqModel.trim();
    }

    const userText = extractRequestUserText(req.message);
    if (userText && !isBoilerplateUserText(userText)) {
      messages.push(makeMessage(messages.length, "user", userText, ts));
      turnToolCount = 0;
      runningTools.clear();
      waitingTools.clear();
      lastCanceled = Boolean(req.isCanceled);
    }

    const responseItems = Array.isArray(req.response) ? req.response : [];
    let pendingAssistantChunks: string[] = [];
    const flushAssistant = () => {
      if (pendingAssistantChunks.length === 0) return;
      const joined = pendingAssistantChunks.join("").trim();
      pendingAssistantChunks = [];
      if (joined) {
        messages.push(makeMessage(messages.length, "assistant", joined, ts));
      }
    };

    for (const rawItem of responseItems) {
      if (typeof rawItem === "string") {
        if (rawItem) pendingAssistantChunks.push(rawItem);
        continue;
      }
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, any>;
      const kind = typeof item.kind === "string" ? item.kind : "";

      if (kind === "toolInvocationSerialized" || item.toolId || item.toolName) {
        flushAssistant();
        const toolName =
          (typeof item.toolId === "string" && item.toolId.trim() ? item.toolId.trim() : undefined) ??
          (typeof item.toolName === "string" && item.toolName.trim()
            ? item.toolName.trim()
            : undefined) ??
          "tool";
        const rawInput =
          item.toolSpecificData && typeof item.toolSpecificData === "object"
            ? (item.toolSpecificData as Record<string, unknown>)
            : item.input && typeof item.input === "object"
              ? (item.input as Record<string, unknown>)
              : undefined;
        const msgSummary =
          extractMarkdownString(item.pastTenseMessage) ||
          extractMarkdownString(item.invocationMessage);
        const summarized = summarizeToolCall(toolName, rawInput);
        const summary = msgSummary ? singleLinePreview(msgSummary, 160) : summarized.summary;
        const callId =
          typeof item.toolCallId === "string" && item.toolCallId.trim()
            ? item.toolCallId.trim()
            : `vscode-tool-${messages.length}`;
        let status: ToolStepStatus = "done";
        if (item.isComplete === false) {
          status = item.isConfirmed === false ? "waiting_approval" : "running";
        } else if (item.isError === true) {
          status = "error";
        }
        // Supports both string/object and array-form `resultDetails.output`
        const outputText = extractMarkdownString(item.resultDetails?.output ?? item.result);
        const toolMeta: ToolStepMeta = {
          toolName,
          callId,
          summary,
          ...(summarized.argsPreview ? { argsPreview: summarized.argsPreview } : {}),
          status,
          ...(outputText.trim() ? { outputPreview: truncatePreview(outputText, 600) } : {}),
        };
        messages.push(
          makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
        );
        turnToolCount++;

        // Track concurrent tool invocations independently so completed tools never clobber running/waiting ones
        if (status === "running") {
          runningTools.set(callId, `正在执行 ${toolName}: ${summary}`);
          waitingTools.delete(callId);
        } else if (status === "waiting_approval") {
          runningTools.delete(callId);
          waitingTools.set(callId, {
            id: `vscode-tool-${callId}`,
            kind: /terminal|command|bash|run/i.test(toolName)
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
        continue;
      }

      if (kind === "thinking") {
        flushAssistant();
        const thought = extractMarkdownString(item.value ?? item.text).trim();
        if (thought) {
          messages.push(makeMessage(messages.length, "reasoning", thought, ts));
        }
        continue;
      }

      if (
        kind === "prepareToolInvocation" ||
        kind === "progressMessage" ||
        kind === "inlineReference" ||
        kind === "codeblockUri" ||
        kind === "textEditGroup"
      ) {
        continue;
      }

      const md = extractMarkdownString(item.value ?? item.markdown ?? item.text);
      if (md) {
        pendingAssistantChunks.push(md);
      }
    }
    flushAssistant();

    if (responseItems.length === 0 && req.result) {
      const fallbackText = extractMarkdownString(req.result?.details ?? req.result?.message).trim();
      if (fallbackText) {
        messages.push(makeMessage(messages.length, "assistant", fallbackText, ts));
      }
    }
  }

  // Copilot Edits state.json fallback (linearHistory entries when `requests` is absent)
  if (messages.length === 0 && Array.isArray(parsed.linearHistory)) {
    for (const entry of parsed.linearHistory) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, any>;
      const prompt = typeof obj.prompt === "string" ? obj.prompt.trim() : "";
      if (prompt && !isBoilerplateUserText(prompt)) {
        messages.push(makeMessage(messages.length, "user", prompt));
      }
      const responseText =
        typeof obj.response === "string"
          ? obj.response.trim()
          : extractMarkdownString(obj.summary).trim();
      if (responseText) {
        messages.push(makeMessage(messages.length, "assistant", responseText));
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
  const freshnessTs = meta?.mtimeMs !== undefined ? Math.max(meta.mtimeMs, effectiveUpdatedAt) : effectiveUpdatedAt;
  const isFreshForInFlight = freshnessTs > 0 && nowMs - freshnessTs < VSCODE_INFLIGHT_WINDOW_MS;
  const isFreshForPending = freshnessTs > 0 && nowMs - freshnessTs < VSCODE_PENDING_WINDOW_MS;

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
      : lastCanceled
        ? "cancelled"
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
      key: `vscode:${nativeId}`,
      nativeId,
      source: "vscode",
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
      resumeHint: VSCODE_RESUME_HINT,
    },
  };
}
