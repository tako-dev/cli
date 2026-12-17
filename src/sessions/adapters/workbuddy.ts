import { basename } from "node:path";
import type { ParsedNativeSession } from "../types";
import {
  extractText,
  firstLine,
  isBoilerplateUserText,
  makeMessage,
  parseJsonLines,
  projectNameFromCwd,
  timestampMs,
} from "../parser-utils";

const PARSER_VERSION = 2;
const UUID_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export function workbuddyIdFromPath(sourcePath: string): string | undefined {
  return basename(sourcePath).match(UUID_FILE_RE)?.[1];
}

export function parseWorkBuddySessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
): ParsedNativeSession | null {
  const records = parseJsonLines(text) as Record<string, any>[];
  let nativeId = workbuddyIdFromPath(sourcePath);
  let cwd = fallbackCwd?.trim() || undefined;
  let title: string | undefined;
  let createdAt: number | undefined;
  let updatedAt = 0;
  let model: string | undefined;
  const messages: ReturnType<typeof makeMessage>[] = [];

  for (const record of records) {
    if (!record || typeof record !== "object") continue;
    if (typeof record.sessionId === "string" && record.sessionId.trim()) {
      nativeId ??= record.sessionId.trim();
    }
    if (typeof record.cwd === "string" && record.cwd.trim()) {
      cwd ??= record.cwd.trim();
    }
    const recModel =
      typeof record.model === "string"
        ? record.model
        : typeof record.providerData?.model === "string"
          ? record.providerData.model
          : undefined;
    if (recModel && recModel.trim()) {
      model = recModel.trim();
    }

    const ts = timestampMs(record.timestamp ?? record.createdAt);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }

    if (record.type === "ai-title" || record.type === "session-title") {
      const candidate = record.title ?? record.content ?? record.message?.content;
      if (typeof candidate === "string" && candidate.trim()) {
        title = firstLine(candidate);
      }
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
      for (const value of extractText(content)) {
        if (!isBoilerplateUserText(value)) {
          messages.push(makeMessage(messages.length, "user", value, ts));
        }
      }
      continue;
    }

    if (Array.isArray(content)) {
      for (const item of content) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "thinking" && typeof item.thinking === "string" && item.thinking.trim()) {
          messages.push(makeMessage(messages.length, "reasoning", item.thinking.trim(), ts));
        } else {
          for (const value of extractText([item])) {
            messages.push(makeMessage(messages.length, "assistant", value, ts));
          }
        }
      }
    } else {
      for (const value of extractText(content)) {
        messages.push(makeMessage(messages.length, "assistant", value, ts));
      }
    }
  }

  if (!nativeId) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  if (userMessageCount === 0 && messages.length === 0) return null;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  const firstUser = messages.find((m) => m.role === "user")?.text;
  const assistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;

  return {
    parserVersion: PARSER_VERSION,
    messages,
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
