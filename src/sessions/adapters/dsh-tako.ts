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
const DSH_SESSION_PATH_RE = /[\\/]session-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[\\/]/i;

export function dshSessionIdFromPath(sourcePath: string): string | undefined {
  return sourcePath.match(DSH_SESSION_PATH_RE)?.[1];
}

export function isDshSessionPath(sourcePath: string): boolean {
  return /[\\/]session-[0-9a-f-]+[\\/]session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/i.test(sourcePath);
}

export function parseDshTakoSessionText(
  text: string,
  sourcePath: string,
  fallbackCwd?: string,
): ParsedNativeSession | null {
  const records = parseJsonLines(text) as Record<string, any>[];
  let nativeId = dshSessionIdFromPath(sourcePath);
  let cwd = fallbackCwd?.trim() || undefined;
  let title: string | undefined;
  let createdAt: number | undefined;
  let updatedAt = 0;
  let model: string | undefined;
  const messages: ReturnType<typeof makeMessage>[] = [];

  for (const record of records) {
    if (!record || typeof record !== "object") continue;

    if (record.type === "session") {
      if (typeof record.id === "string" && record.id.trim()) {
        nativeId = record.id.trim().replace(/^session-/, "");
      }
      if (typeof record.cwd === "string" && record.cwd.trim()) {
        cwd = record.cwd.trim();
      }
      const ts = timestampMs(record.createdAt);
      if (ts !== undefined) {
        createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
        updatedAt = Math.max(updatedAt, ts);
      }
      continue;
    }

    const ts = timestampMs(record.time ?? record.timestamp ?? record.createdAt);
    if (ts !== undefined) {
      createdAt = createdAt === undefined ? ts : Math.min(createdAt, ts);
      updatedAt = Math.max(updatedAt, ts);
    }

    const data = record.data && typeof record.data === "object" ? record.data : {};
    if (record.type === "model/selection" && typeof data.model === "string" && data.model.trim()) {
      model = data.model.trim();
      continue;
    }
    if (record.type === "session/title" && typeof data.title === "string" && data.title.trim()) {
      title = firstLine(data.title);
      continue;
    }
    if (record.type === "user/message") {
      for (const val of extractText(data.content ?? data.text)) {
        if (!isBoilerplateUserText(val)) {
          messages.push(makeMessage(messages.length, "user", val, ts));
        }
      }
      continue;
    }
    if (record.type === "assistant/message") {
      const content = data.message?.content ?? data.content ?? data.text;
      for (const val of extractText(content)) {
        messages.push(makeMessage(messages.length, "assistant", val, ts));
      }
    }
  }

  if (!nativeId || messages.length === 0) return null;
  const userMessageCount = messages.filter((m) => m.role === "user").length;
  if (userMessageCount === 0) return null;
  const assistantMessageCount = messages.filter((m) => m.role === "assistant").length;
  const firstUser = messages.find((m) => m.role === "user")?.text;
  const assistant = [...messages].reverse().find((m) => m.role === "assistant")?.text;

  return {
    parserVersion: PARSER_VERSION,
    messages,
    session: {
      key: `dsh-tako:${nativeId}`,
      nativeId,
      source: "dsh-tako",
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
      resumeHint: "DSH Tako desktop sessions can be searched and viewed, or resumed inside DSH Tako.app.",
    },
  };
}
