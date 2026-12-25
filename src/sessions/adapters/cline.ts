import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  formatToolStepText,
  singleLinePreview,
  summarizeToolCall,
  truncatePreview,
} from "../../mesh/protocol";
import { resolveAllExtensionHostUserDirs } from "../ide-paths";
import type { SessionIndexCandidate } from "../indexer";
import {
  extractText,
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
  SessionRuntimeHint,
  ToolStepMeta,
} from "../types";
import {
  CLINE_EXTENSION_ID,
  CLINE_INFLIGHT_WINDOW_MS,
  ROO_EXTENSION_ID,
  detectPendingAskFromUiMessages,
  extractCwdFromEnvironmentDetails,
  extractMetadataCwdAndModel,
  extractModelFromUiMessages,
  readSiblingJsonSync,
  safeJsonParse,
  stripClineUserWrappers,
  type ClineFamilySource,
} from "./cline-helpers";

export const PARSER_VERSION = 1;

/**
 * Discovers both Cline (`saoudrizwan.claude-dev`) and Roo Code (`rooveterinaryinc.roo-cline`)
 * tasks across all installed host IDEs (VS Code, Insiders, Cursor, Windsurf, Trae, Trae CN).
 * Deduplicates identical `(source, taskId)` across hosts by keeping the newest `mtimeMs`,
 * and preserves the real primary file `size` (never combining sibling file sizes).
 */
export async function discoverClineAndRooSessions(
  home = homedir(),
): Promise<SessionIndexCandidate[]> {
  const hostUserDirs = resolveAllExtensionHostUserDirs(home);
  const byTaskKey = new Map<string, SessionIndexCandidate>();

  const specs: Array<{ source: ClineFamilySource; extId: string }> = [
    { source: "cline", extId: CLINE_EXTENSION_ID },
    { source: "roo", extId: ROO_EXTENSION_ID },
  ];

  for (const userDir of hostUserDirs) {
    const globalStorage = join(userDir, "globalStorage");
    if (!existsSync(globalStorage)) continue;

    for (const { source, extId } of specs) {
      const tasksDir = join(globalStorage, extId, "tasks");
      let taskEntries;
      try {
        taskEntries = await readdir(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }

      await Promise.all(
        taskEntries.map(async (entry) => {
          if (!entry.isDirectory()) return;
          const taskId = entry.name;
          const taskDir = join(tasksDir, taskId);
          const apiHistoryPath = join(taskDir, "api_conversation_history.json");
          const uiMessagesPath = join(taskDir, "ui_messages.json");

          const primaryPath = existsSync(apiHistoryPath)
            ? apiHistoryPath
            : existsSync(uiMessagesPath)
              ? uiMessagesPath
              : null;
          if (!primaryPath) return;

          try {
            const primaryStat = await stat(primaryPath);
            let latestMtime = primaryStat.mtimeMs;
            // Drive cache invalidation via latestMtime (never forge an inflated combined size)
            if (primaryPath !== uiMessagesPath && existsSync(uiMessagesPath)) {
              try {
                const uiStat = await stat(uiMessagesPath);
                latestMtime = Math.max(latestMtime, uiStat.mtimeMs);
              } catch {}
            }
            const taskKey = `${source}:${taskId}`;
            const candidate: SessionIndexCandidate = {
              source,
              path: primaryPath,
              size: primaryStat.size,
              mtimeMs: latestMtime,
            };
            const existing = byTaskKey.get(taskKey);
            if (!existing || candidate.mtimeMs > existing.mtimeMs) {
              byTaskKey.set(taskKey, candidate);
            }
          } catch {}
        }),
      );
    }
  }

  return [...byTaskKey.values()];
}

function parseClineFamilySessionText(
  source: ClineFamilySource,
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number },
): ParsedNativeSession | null {
  const parsedPrimary = safeJsonParse(text);
  if (!Array.isArray(parsedPrimary)) return null;

  const taskDir = dirname(sourcePath);
  const fileName = basename(sourcePath);
  const dirName = basename(taskDir);
  const nativeId =
    dirName && dirName !== "." && dirName !== "tasks"
      ? dirName
      : fileName.replace(/\.json$/i, "").trim();
  if (!nativeId) return null;

  const isUiPrimary = fileName === "ui_messages.json";
  const uiMessagesRaw = isUiPrimary
    ? parsedPrimary
    : readSiblingJsonSync(taskDir, "ui_messages.json");
  const uiMessages: Record<string, any>[] = Array.isArray(uiMessagesRaw)
    ? uiMessagesRaw.filter((m): m is Record<string, any> => Boolean(m && typeof m === "object"))
    : [];

  const taskMetadata = readSiblingJsonSync(taskDir, "task_metadata.json");
  const metaExtracted = extractMetadataCwdAndModel(taskMetadata);

  let cwd = fallbackCwd?.trim() || metaExtracted.cwd;
  let model = metaExtracted.model ?? extractModelFromUiMessages(uiMessages);
  let createdAt: number | undefined;
  let updatedAt = 0;

  // Task directory IDs in Cline/Roo are often Unix millisecond timestamps
  if (/^\d{13}$/.test(nativeId)) {
    const idTs = Number(nativeId);
    if (Number.isFinite(idTs) && idTs > 1_500_000_000_000) {
      createdAt = idTs;
      updatedAt = idTs;
    }
  }

  for (const uiMsg of uiMessages) {
    const ts = timestampMs(uiMsg.ts);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }
  }

  const messages: ReturnType<typeof makeMessage>[] = [];
  const toolIndexByCallId = new Map<string, number>();
  const unclosedTools = new Map<string, { messageIndex: number; toolName: string; summary: string }>();
  let turnToolCount = 0;

  if (!isUiPrimary) {
    for (const item of parsedPrimary) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, any>;
      const role = record.role;
      if (role !== "user" && role !== "assistant") continue;
      const ts = timestampMs(record.ts ?? record.timestamp);
      if (ts !== undefined) {
        createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
        updatedAt = Math.max(updatedAt, ts);
      }

      const content = record.content;
      if (typeof content === "string") {
        if (!cwd) cwd = extractCwdFromEnvironmentDetails(content);
        if (role === "user") {
          const cleaned = stripClineUserWrappers(content);
          if (cleaned && !isBoilerplateUserText(cleaned)) {
            messages.push(makeMessage(messages.length, "user", cleaned, ts));
            turnToolCount = 0;
          }
        } else if (content.trim()) {
          messages.push(makeMessage(messages.length, "assistant", content.trim(), ts));
        }
        continue;
      }

      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (typeof block === "string") {
          if (!cwd) cwd = extractCwdFromEnvironmentDetails(block);
          if (role === "user") {
            const cleaned = stripClineUserWrappers(block);
            if (cleaned && !isBoilerplateUserText(cleaned)) {
              messages.push(makeMessage(messages.length, "user", cleaned, ts));
              turnToolCount = 0;
            }
          } else if (block.trim()) {
            messages.push(makeMessage(messages.length, "assistant", block.trim(), ts));
          }
          continue;
        }
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, any>;

        if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          messages.push(makeMessage(messages.length, "reasoning", b.thinking.trim(), ts));
          continue;
        }

        if (b.type === "tool_use") {
          const toolName =
            typeof b.name === "string" && b.name.trim() ? b.name.trim() : "tool";
          const callId =
            typeof b.id === "string" && b.id.trim() ? b.id.trim() : `tool-${messages.length}`;
          const input =
            b.input && typeof b.input === "object" && !Array.isArray(b.input)
              ? (b.input as Record<string, unknown>)
              : undefined;
          const { summary, argsPreview } = summarizeToolCall(toolName, input);
          const toolMeta: ToolStepMeta = {
            toolName,
            callId,
            summary,
            ...(argsPreview ? { argsPreview } : {}),
            status: "running",
          };
          const msgIdx = messages.length;
          messages.push(
            makeMessage(msgIdx, "tool", formatToolStepText(toolMeta), ts, toolMeta),
          );
          toolIndexByCallId.set(callId, msgIdx);
          unclosedTools.set(callId, { messageIndex: msgIdx, toolName, summary });
          turnToolCount++;
          continue;
        }

        if (b.type === "tool_result") {
          const callId =
            typeof b.tool_use_id === "string" && b.tool_use_id.trim()
              ? b.tool_use_id.trim()
              : undefined;
          const rawResultText = extractText(b.content).join("\n").trim();
          if (!cwd && rawResultText) cwd = extractCwdFromEnvironmentDetails(rawResultText);
          const outputPreview = rawResultText ? truncatePreview(rawResultText, 600) : undefined;
          const status = b.is_error === true ? "error" : "done";

          if (callId && toolIndexByCallId.has(callId)) {
            const idx = toolIndexByCallId.get(callId)!;
            const target = messages[idx];
            if (target?.tool) {
              const updatedMeta: ToolStepMeta = {
                ...target.tool,
                status,
                ...(outputPreview ? { outputPreview } : {}),
              };
              target.tool = updatedMeta;
              target.text = formatToolStepText(updatedMeta);
            }
            unclosedTools.delete(callId);
          } else if (outputPreview) {
            const orphanMeta: ToolStepMeta = {
              toolName: "tool_result",
              ...(callId ? { callId } : {}),
              summary: callId ? `result:${callId}` : "tool_result",
              status,
              outputPreview,
            };
            messages.push(
              makeMessage(messages.length, "tool", formatToolStepText(orphanMeta), ts, orphanMeta),
            );
          }
          continue;
        }

        if (b.type === "text" && typeof b.text === "string") {
          if (!cwd) cwd = extractCwdFromEnvironmentDetails(b.text);
          if (role === "user") {
            const cleaned = stripClineUserWrappers(b.text);
            if (cleaned && !isBoilerplateUserText(cleaned)) {
              messages.push(makeMessage(messages.length, "user", cleaned, ts));
              turnToolCount = 0;
            }
          } else if (b.text.trim()) {
            messages.push(makeMessage(messages.length, "assistant", b.text.trim(), ts));
          }
        }
      }
    }
  }

  // Fallback to ui_messages.json if api_conversation_history is absent or empty
  if (messages.length === 0 && uiMessages.length > 0) {
    for (const uiMsg of uiMessages) {
      const ts = timestampMs(uiMsg.ts);
      const textVal = typeof uiMsg.text === "string" ? uiMsg.text.trim() : "";
      if (!textVal) continue;
      if (uiMsg.type === "say") {
        if (uiMsg.say === "task" || uiMsg.say === "user_feedback") {
          const cleaned = stripClineUserWrappers(textVal);
          if (cleaned && !isBoilerplateUserText(cleaned)) {
            messages.push(makeMessage(messages.length, "user", cleaned, ts));
          }
        } else if (uiMsg.say === "text" || uiMsg.say === "completion_result") {
          messages.push(makeMessage(messages.length, "assistant", textVal, ts));
        } else if (uiMsg.say === "reasoning") {
          messages.push(makeMessage(messages.length, "reasoning", textVal, ts));
        } else if (uiMsg.say === "command" || uiMsg.say === "tool") {
          const toolMeta: ToolStepMeta = {
            toolName: uiMsg.say,
            summary: singleLinePreview(textVal, 160),
            status: "done",
          };
          messages.push(
            makeMessage(messages.length, "tool", formatToolStepText(toolMeta), ts, toolMeta),
          );
          turnToolCount++;
        }
      }
    }
  }

  if (messages.length === 0) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  if (userMessageCount === 0 && assistantMessageCount === 0) return null;

  const effectiveUpdatedAt = updatedAt || createdAt || meta?.mtimeMs || 0;
  const nowMs = meta?.nowMs ?? Date.now();
  const pendingInteraction = detectPendingAskFromUiMessages(
    source,
    nativeId,
    uiMessages,
    nowMs,
    meta?.mtimeMs,
  );
  if (pendingInteraction) {
    for (const openTool of unclosedTools.values()) {
      const target = messages[openTool.messageIndex];
      if (target?.tool && target.tool.status === "running") {
        target.tool = { ...target.tool, status: "waiting_approval" };
        target.text = formatToolStepText(target.tool);
      }
    }
  }

  const isFresh =
    meta?.mtimeMs !== undefined
      ? nowMs - meta.mtimeMs < CLINE_INFLIGHT_WINDOW_MS
      : effectiveUpdatedAt > 0 && nowMs - effectiveUpdatedAt < CLINE_INFLIGHT_WINDOW_MS;

  const unclosedList = [...unclosedTools.values()];
  const inFlightActivity =
    !pendingInteraction && unclosedList.length > 0 && isFresh
      ? `正在执行 ${unclosedList[unclosedList.length - 1].toolName}: ${unclosedList[unclosedList.length - 1].summary}`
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

  const firstUser = messages.find((m) => m.role === "user")?.text;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;
  const label = source === "roo" ? "Roo Code" : "Cline";

  return {
    parserVersion: PARSER_VERSION,
    messages,
    runtimeHint,
    session: {
      key: `${source}:${nativeId}`,
      nativeId,
      source,
      title: meta?.title?.trim() || (firstUser ? firstLine(firstUser) : undefined),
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
      resumeHint: `${label} 会话支持实时只读监控与检索，请在 IDE 的 ${label} 面板内继续对话。`,
    },
  };
}

export function parseClineSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number },
): ParsedNativeSession | null {
  return parseClineFamilySessionText("cline", text, sourcePath, fallbackCwd, meta);
}

export function parseRooSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
  meta?: { title?: string; mtimeMs?: number; nowMs?: number },
): ParsedNativeSession | null {
  return parseClineFamilySessionText("roo", text, sourcePath, fallbackCwd, meta);
}
