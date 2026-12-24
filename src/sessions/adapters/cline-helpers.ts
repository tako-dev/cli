import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  normalizeQuestionsArray,
  singleLinePreview,
  truncatePreview,
} from "../../mesh/protocol";
import { timestampMs } from "../parser-utils";
import type {
  PendingInteraction,
  PendingInteractionKind,
} from "../types";

export const CLINE_EXTENSION_ID = "saoudrizwan.claude-dev";
export const ROO_EXTENSION_ID = "rooveterinaryinc.roo-cline";
export const CLINE_INFLIGHT_WINDOW_MS = 120_000;
export const CLINE_PENDING_ASK_WINDOW_MS = 30 * 60_000;
const MAX_SIBLING_JSON_BYTES = 8 * 1024 * 1024;

export type ClineFamilySource = "cline" | "roo";

const TERMINAL_NON_BLOCKING_ASKS = new Set([
  "completion_result",
  "resume_task",
  "resume_completed_task",
  "new_task",
  "condense",
  "api_req_failed",
  "mistake_limit_reached",
  "auto_approval_max_req_reached",
]);

export function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function readSiblingJsonSync(dir: string, fileName: string): unknown {
  const target = join(dir, fileName);
  if (!existsSync(target)) return null;
  try {
    const info = statSync(target);
    if (!info.isFile() || info.size === 0 || info.size > MAX_SIBLING_JSON_BYTES) {
      return null;
    }
    return JSON.parse(readFileSync(target, "utf8"));
  } catch {
    return null;
  }
}

export function extractCwdFromEnvironmentDetails(text: string): string | undefined {
  const headerMatch = text.match(/#\s*Current Working Directory\s*\(([^)\r\n]+)\)\s*Files/i);
  if (headerMatch?.[1]?.trim()) return headerMatch[1].trim();
  const lineMatch = text.match(/Current Working Directory:\s*([^\r\n]+)/i);
  if (lineMatch?.[1]?.trim()) return lineMatch[1].trim();
  return undefined;
}

export function stripClineUserWrappers(raw: string): string {
  let cleaned = raw.replace(/<environment_details>[\s\S]*?<\/environment_details>/gi, "").trim();
  const taskMatch = cleaned.match(/<task>([\s\S]*?)<\/task>/i);
  if (taskMatch?.[1]?.trim()) {
    cleaned = taskMatch[1].trim();
  }
  const feedbackMatch = cleaned.match(/<feedback>([\s\S]*?)<\/feedback>/i);
  if (feedbackMatch?.[1]?.trim()) {
    cleaned = feedbackMatch[1].trim();
  }
  return cleaned.trim();
}

export function extractMetadataCwdAndModel(metadata: unknown): { cwd?: string; model?: string } {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return {};
  const obj = metadata as Record<string, any>;
  let cwd: string | undefined;
  for (const key of ["cwd", "workspace", "workspaceDir", "workspacePath", "rootPath"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      cwd = obj[key].trim();
      break;
    }
  }
  let model: string | undefined;
  for (const key of ["model", "modelId", "apiModelId"]) {
    if (typeof obj[key] === "string" && obj[key].trim()) {
      model = obj[key].trim();
      break;
    }
  }
  if (!model && Array.isArray(obj.model_usage) && obj.model_usage.length > 0) {
    for (let i = obj.model_usage.length - 1; i >= 0; i--) {
      const item = obj.model_usage[i];
      const m = item?.model_id ?? item?.modelId ?? item?.model;
      if (typeof m === "string" && m.trim()) {
        model = m.trim();
        break;
      }
    }
  }
  return { cwd, model };
}

export function extractModelFromUiMessages(uiMessages: Record<string, any>[]): string | undefined {
  for (let i = uiMessages.length - 1; i >= 0; i--) {
    const msg = uiMessages[i];
    if (msg?.type === "say" && msg?.say === "api_req_started" && typeof msg.text === "string") {
      const info = safeJsonParse(msg.text) as Record<string, any> | null;
      const m = info?.model ?? info?.modelId ?? info?.apiModelId;
      if (typeof m === "string" && m.trim()) return m.trim();
    }
  }
  return undefined;
}

function buildPendingInteractionFromUiAsk(
  source: ClineFamilySource,
  nativeId: string,
  askMsg: Record<string, any>,
  askTs: number,
): PendingInteraction | undefined {
  const askKind = typeof askMsg.ask === "string" ? askMsg.ask.trim() : "";
  if (!askKind || TERMINAL_NON_BLOCKING_ASKS.has(askKind)) return undefined;

  const text = typeof askMsg.text === "string" ? askMsg.text.trim() : "";
  const id = `${source}-ask-${askMsg.ts ?? nativeId}`;

  if (askKind === "command") {
    return {
      id,
      kind: "run_command",
      toolName: "execute_command",
      summary: singleLinePreview(text || "等待批准执行命令", 160),
      ...(text ? { command: text } : {}),
      canRespondRemotely: false,
      createdAt: askTs,
    };
  }

  if (askKind === "followup") {
    const parsed = safeJsonParse(text) as Record<string, any> | null;
    const questionText =
      typeof parsed?.question === "string" && parsed.question.trim()
        ? parsed.question.trim()
        : text || "等待用户回答问题";
    const options = Array.isArray(parsed?.options)
      ? parsed.options
          .map((o: unknown) =>
            typeof o === "string"
              ? o.trim()
              : o && typeof o === "object" && typeof (o as Record<string, unknown>).text === "string"
                ? ((o as Record<string, unknown>).text as string).trim()
                : "",
          )
          .filter(Boolean)
      : [];
    const questions =
      parsed && Array.isArray(parsed.questions)
        ? normalizeQuestionsArray(parsed.questions)
        : [{ question: questionText, options }];
    return {
      id,
      kind: "ask_question",
      toolName: "ask_followup_question",
      summary: singleLinePreview(questionText, 160),
      ...(questions.length > 0 ? { questions } : {}),
      canRespondRemotely: false,
      createdAt: askTs,
    };
  }

  if (askKind === "tool") {
    const parsed = safeJsonParse(text) as Record<string, any> | null;
    const toolName =
      typeof parsed?.tool === "string" && parsed.tool.trim() ? parsed.tool.trim() : "tool";
    const filePath =
      typeof parsed?.path === "string" && parsed.path.trim() ? parsed.path.trim() : undefined;
    const lowerTool = toolName.toLowerCase();
    const isFileEdit =
      lowerTool.includes("edit") ||
      lowerTool.includes("write") ||
      lowerTool.includes("newfile") ||
      lowerTool.includes("replace");
    const kind: PendingInteractionKind = isFileEdit ? "file_edit" : "permission";
    const diffRaw =
      typeof parsed?.diff === "string" && parsed.diff.trim()
        ? parsed.diff
        : typeof parsed?.content === "string" && parsed.content.trim()
          ? parsed.content
          : undefined;
    const summary = filePath
      ? singleLinePreview(`${toolName} ${filePath}`, 160)
      : singleLinePreview(text || `等待确认 ${toolName}`, 160);
    return {
      id,
      kind,
      toolName,
      summary,
      ...(filePath ? { filePath } : {}),
      ...(diffRaw ? { diffPreview: truncatePreview(diffRaw, 600) } : {}),
      canRespondRemotely: false,
      createdAt: askTs,
    };
  }

  // Generic approval prompts (use_mcp_server, browser_action_launch, command_output, etc.)
  return {
    id,
    kind: "permission",
    toolName: askKind,
    summary: singleLinePreview(text || `等待确认 (${askKind})`, 160),
    canRespondRemotely: false,
    createdAt: askTs,
  };
}

export function detectPendingAskFromUiMessages(
  source: ClineFamilySource,
  nativeId: string,
  uiMessages: Record<string, any>[],
  nowMs: number,
  fallbackMtimeMs?: number,
): PendingInteraction | undefined {
  for (let i = uiMessages.length - 1; i >= 0; i--) {
    const msg = uiMessages[i];
    if (!msg || typeof msg !== "object") continue;
    if (msg.type === "say") {
      // Ignore trailing passive checkpoint/telemetry markers; real say entries mean the prior ask was answered.
      if (msg.say === "checkpoint_created" || msg.say === "api_req_finished") {
        continue;
      }
      return undefined;
    }
    if (msg.type === "ask") {
      // Ignore incomplete streaming asks
      if (msg.partial === true) continue;
      const askTs = timestampMs(msg.ts) ?? fallbackMtimeMs;
      // Never synthesize Date.now() for undated/ancient asks; enforce 30-minute active window
      if (askTs === undefined || nowMs - askTs > CLINE_PENDING_ASK_WINDOW_MS) {
        return undefined;
      }
      return buildPendingInteractionFromUiAsk(source, nativeId, msg, askTs);
    }
  }
  return undefined;
}
