import { truncatePreview } from "../../mesh/protocol";
import { fileUriToLocalPath } from "../ide-paths";
import { timestampMs } from "../parser-utils";
import type { openSqliteReadonly } from "../sqlite-source";
import type { ToolStepStatus } from "../types";

export const MAX_CURSOR_COMPOSERS = 80;
export const CURSOR_INFLIGHT_WINDOW_MS = 120_000;
export const CURSOR_PENDING_WINDOW_MS = 30 * 60_000;
export const CURSOR_WORKSPACE_CACHE_TTL_MS = 30_000;
export const MAX_CURSOR_BUBBLE_CHARS = 128_000;
export const MAX_CURSOR_SESSION_CHARS = 2_000_000;
export const CURSOR_RESUME_HINT = "Cursor 会话支持实时只读监控与检索，请在 Cursor IDE 内继续对话。";

export function safeJsonParse(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function hasSqliteTable(
  db: ReturnType<typeof openSqliteReadonly>,
  tableName: string,
): boolean {
  if (!db) return false;
  try {
    const row = db
      .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName);
    return Boolean(row);
  } catch {
    return false;
  }
}

export function normalizeCursorTimestamp(value: unknown): number | undefined {
  const ts = timestampMs(value);
  if (ts === undefined) return undefined;
  if (ts > 0 && ts < 1_000_000_000_000) return ts * 1000;
  return ts;
}

function boundBubbleString(text: string): string {
  if (text.length <= MAX_CURSOR_BUBBLE_CHARS) return text;
  return `${text.slice(0, MAX_CURSOR_BUBBLE_CHARS - 1)}…`;
}

function extractRichTextStrings(node: unknown, out: string[], budget: { remaining: number }): void {
  if (!node || typeof node !== "object" || budget.remaining <= 0) return;
  if (Array.isArray(node)) {
    for (const child of node) {
      if (budget.remaining <= 0) break;
      extractRichTextStrings(child, out, budget);
    }
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.text === "string" && obj.text.trim()) {
    const slice = obj.text.slice(0, budget.remaining);
    out.push(slice);
    budget.remaining -= slice.length;
  }
  if (Array.isArray(obj.children) && budget.remaining > 0) {
    extractRichTextStrings(obj.children, out, budget);
  }
  if (obj.root && typeof obj.root === "object" && budget.remaining > 0) {
    extractRichTextStrings(obj.root, out, budget);
  }
}

export function extractBubbleText(bubble: Record<string, any>): string {
  for (const candidate of [bubble.text, bubble.rawText, bubble.content, bubble.message]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return boundBubbleString(candidate.trim());
    }
  }
  if (typeof bubble.richText === "string" && bubble.richText.trim()) {
    const parsed = safeJsonParse(bubble.richText);
    if (parsed) {
      const parts: string[] = [];
      extractRichTextStrings(parsed, parts, { remaining: MAX_CURSOR_BUBBLE_CHARS });
      const joined = parts.join(" ").trim();
      if (joined) return boundBubbleString(joined);
    }
  }
  return "";
}

export function extractThinkingText(bubble: Record<string, any>): string | undefined {
  const thinking = bubble.thinking ?? bubble.reasoning;
  if (typeof thinking === "string" && thinking.trim()) return boundBubbleString(thinking.trim());
  if (thinking && typeof thinking === "object") {
    const text = (thinking as Record<string, unknown>).text ?? (thinking as Record<string, unknown>).content;
    if (typeof text === "string" && text.trim()) return boundBubbleString(text.trim());
  }
  return undefined;
}

export function parseObjectLike(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.length > MAX_CURSOR_BUBBLE_CHARS) {
      return { raw: `${trimmed.slice(0, 1024)}…` };
    }
    const parsed = safeJsonParse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { raw: trimmed };
  }
  return {};
}

export function extractToolOutputPreview(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (trimmed.length <= MAX_CURSOR_BUBBLE_CHARS) {
      const parsed = safeJsonParse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        for (const key of ["output", "stdout", "stderr", "content", "contents", "text", "error", "message"]) {
          if (typeof obj[key] === "string" && (obj[key] as string).trim()) {
            return truncatePreview(obj[key] as string, 600);
          }
        }
      }
    }
    return truncatePreview(trimmed, 600);
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const key of ["output", "stdout", "stderr", "content", "contents", "text", "error", "message"]) {
      if (typeof obj[key] === "string" && (obj[key] as string).trim()) {
        return truncatePreview(obj[key] as string, 600);
      }
    }
    try {
      const serialized = JSON.stringify(raw);
      if (serialized && serialized !== "{}" && serialized !== "[]") {
        return truncatePreview(serialized, 600);
      }
    } catch {}
  }
  return undefined;
}

export function mapCursorToolStatus(raw: unknown): ToolStepStatus {
  const lower = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (lower === "error" || lower === "failed" || lower === "cancelled" || lower === "canceled") {
    return "error";
  }
  if (lower === "waiting_approval" || lower === "pending" || lower === "pending_approval") {
    return "waiting_approval";
  }
  if (lower === "running" || lower === "loading" || lower === "in_progress") {
    return "running";
  }
  return "done";
}

export function extractCursorDataCwd(data: Record<string, any>): string | undefined {
  for (const candidate of [data.cwd, data.workspacePath, data.workspaceUri, data.projectRoot]) {
    const resolved = fileUriToLocalPath(candidate);
    if (resolved) return resolved;
  }
  const folders = data.context?.folderSelections ?? data.workspaceFolders;
  if (Array.isArray(folders)) {
    for (const f of folders) {
      const uri = typeof f === "string" ? f : f?.uri?.path ?? f?.uri?.fsPath ?? f?.uri ?? f?.path;
      const resolved = fileUriToLocalPath(uri);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

export function getBubbleSortTimestamp(bubble: Record<string, any>): number | undefined {
  return normalizeCursorTimestamp(
    bubble.createdAt ??
      bubble.timestamp ??
      bubble.timingInfo?.clientRpcSendTime ??
      bubble.timingInfo?.clientEndTime,
  );
}

/**
 * Strips huge embedded blobs (e.g. base64 screenshots or oversized code snippets) from
 * Cursor bubbles before serializing normalized single-entry JSON so memory stays bounded.
 */
function compactCursorBubbleForTransport(bubble: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  if (bubble.type !== undefined) out.type = bubble.type;
  if (bubble.role !== undefined) out.role = bubble.role;
  if (bubble.createdAt !== undefined) out.createdAt = bubble.createdAt;
  if (bubble.timestamp !== undefined) out.timestamp = bubble.timestamp;
  if (bubble.timingInfo && typeof bubble.timingInfo === "object") {
    out.timingInfo = {
      ...(bubble.timingInfo.clientRpcSendTime !== undefined
        ? { clientRpcSendTime: bubble.timingInfo.clientRpcSendTime }
        : {}),
      ...(bubble.timingInfo.clientEndTime !== undefined
        ? { clientEndTime: bubble.timingInfo.clientEndTime }
        : {}),
    };
  }
  if (bubble.modelInfo?.modelName) out.modelInfo = { modelName: bubble.modelInfo.modelName };
  if (typeof bubble.modelName === "string") out.modelName = bubble.modelName;
  if (typeof bubble.modelType === "string") out.modelType = bubble.modelType;
  if (typeof bubble.model === "string") out.model = bubble.model;

  const text = extractBubbleText(bubble);
  if (text) out.text = text;
  const thinking = extractThinkingText(bubble);
  if (thinking) out.thinking = thinking;

  if (bubble.toolFormerData && typeof bubble.toolFormerData === "object") {
    const td = bubble.toolFormerData as Record<string, any>;
    const rawArgs =
      typeof td.rawArgs === "string" && td.rawArgs.length > MAX_CURSOR_BUBBLE_CHARS
        ? `${td.rawArgs.slice(0, 2048)}…`
        : td.rawArgs;
    const result =
      typeof td.result === "string" && td.result.length > MAX_CURSOR_BUBBLE_CHARS
        ? `${td.result.slice(0, 2048)}…`
        : td.result;
    out.toolFormerData = {
      ...(td.toolCallId !== undefined ? { toolCallId: td.toolCallId } : {}),
      ...(td.id !== undefined ? { id: td.id } : {}),
      ...(td.name !== undefined ? { name: td.name } : {}),
      ...(td.toolName !== undefined ? { toolName: td.toolName } : {}),
      ...(rawArgs !== undefined ? { rawArgs } : {}),
      ...(td.params !== undefined && rawArgs === undefined ? { params: td.params } : {}),
      ...(td.args !== undefined && rawArgs === undefined ? { args: td.args } : {}),
      ...(result !== undefined ? { result } : {}),
      ...(td.output !== undefined && result === undefined ? { output: td.output } : {}),
      ...(td.status !== undefined ? { status: td.status } : {}),
    };
  }
  return out;
}

export function buildNormalizedCursorPayload(params: {
  id: string;
  title?: string;
  cwd?: string;
  createdAt?: number;
  updatedAt?: number;
  model?: string;
  bubbles: Record<string, any>[];
}): string {
  const boundedBubbles: Record<string, any>[] = [];
  let totalChars = 0;
  // Keep newest bubbles if a giant conversation exceeds MAX_CURSOR_SESSION_CHARS
  const compacted = params.bubbles.map(compactCursorBubbleForTransport);
  for (let i = compacted.length - 1; i >= 0; i--) {
    const b = compacted[i];
    const est =
      (typeof b.text === "string" ? b.text.length : 0) +
      (typeof b.thinking === "string" ? b.thinking.length : 0) +
      256;
    if (totalChars + est > MAX_CURSOR_SESSION_CHARS && boundedBubbles.length > 0) {
      break;
    }
    totalChars += est;
    boundedBubbles.push(b);
  }
  boundedBubbles.reverse();

  return JSON.stringify({
    format: "cursor-composer-v1",
    id: params.id,
    ...(params.title ? { title: params.title } : {}),
    ...(params.cwd ? { cwd: params.cwd } : {}),
    ...(params.createdAt !== undefined ? { createdAt: params.createdAt } : {}),
    ...(params.updatedAt !== undefined ? { updatedAt: params.updatedAt } : {}),
    ...(params.model ? { model: params.model } : {}),
    bubbles: boundedBubbles,
  });
}
