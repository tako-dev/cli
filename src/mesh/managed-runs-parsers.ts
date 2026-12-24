import { extractText, timestampMs } from "../sessions/parser-utils";
import {
  ANSI_CSI_RE,
  ANSI_OSC_RE,
  ANSI_SINGLE_RE,
  CONTROL_CHARS_RE,
  type ManagedStreamEvent,
} from "./managed-runs-types";
import { singleLinePreview, summarizeToolCall, truncatePreview } from "./protocol";

// ---------------------------------------------------------------------------
// Pure Real-Time Stream Parsers
// ---------------------------------------------------------------------------

function mapClaudeSystemStatus(rawStatus: unknown, rawMessage: unknown): string | undefined {
  if (typeof rawStatus === "string" && rawStatus.trim()) {
    const s = rawStatus.trim().toLowerCase();
    if (s === "requesting") return "正在请求模型…";
    if (s === "compacting") return "正在压缩上下文…";
    if (s === "thinking") return "正在思考…";
    return rawStatus.trim();
  }
  if (typeof rawMessage === "string" && rawMessage.trim()) {
    return singleLinePreview(rawMessage.trim(), 120);
  }
  return undefined;
}

function extractToolResultPreview(
  record: Record<string, any>,
  block: Record<string, any>,
): { outputPreview?: string; exitCode?: number } {
  const parts: string[] = [];
  let exitCode: number | undefined;

  const toolUseResult = record.tool_use_result ?? record.toolUseResult;
  if (toolUseResult && typeof toolUseResult === "object" && !Array.isArray(toolUseResult)) {
    const stdout = typeof toolUseResult.stdout === "string" ? toolUseResult.stdout.trim() : "";
    const stderr = typeof toolUseResult.stderr === "string" ? toolUseResult.stderr.trim() : "";
    if (stdout) parts.push(stdout);
    if (stderr) parts.push(stdout ? `[stderr]\n${stderr}` : stderr);
    if (parts.length === 0 && typeof toolUseResult.content === "string" && toolUseResult.content.trim()) {
      parts.push(toolUseResult.content.trim());
    }
    const rawCode = toolUseResult.exitCode ?? toolUseResult.exit_code;
    if (typeof rawCode === "number" && Number.isFinite(rawCode)) exitCode = rawCode;
  } else if (typeof toolUseResult === "string" && toolUseResult.trim()) {
    parts.push(toolUseResult.trim());
  }

  if (parts.length === 0) {
    if (typeof block.content === "string" && block.content.trim()) {
      parts.push(block.content.trim());
    } else if (Array.isArray(block.content)) {
      const extracted = extractText(block.content).join("\n").trim();
      if (extracted) parts.push(extracted);
    }
  }

  if (exitCode === undefined && typeof block.exit_code === "number" && Number.isFinite(block.exit_code)) {
    exitCode = block.exit_code;
  }

  const combined = parts.join("\n").trim();
  return {
    ...(combined ? { outputPreview: truncatePreview(combined, 600) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

/**
 * Parses a single JSONL line from Claude Code
 * (`--output-format stream-json --verbose --include-partial-messages`).
 */
export function parseClaudeStreamJsonLine(line: string, nowTs = Date.now()): ManagedStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];
  let obj: Record<string, any>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    obj = parsed as Record<string, any>;
  } catch {
    return [];
  }

  const ts = timestampMs(obj.timestamp) ?? nowTs;
  const events: ManagedStreamEvent[] = [];

  if (obj.type === "system") {
    if (obj.subtype === "status") {
      const activity = mapClaudeSystemStatus(obj.status, obj.message);
      if (activity) events.push({ type: "status", activity, ts });
    }
    return events;
  }

  if (obj.type === "stream_event") {
    const ev = obj.event;
    if (!ev || typeof ev !== "object") return events;

    if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
      if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string" && ev.delta.text.length > 0) {
        events.push({ type: "assistant_delta", text: ev.delta.text, ts });
      } else if (ev.delta.type === "thinking_delta") {
        events.push({ type: "status", activity: "正在思考…", ts });
      }
      return events;
    }

    if (ev.type === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
      const block = ev.content_block as Record<string, any>;
      if (block.type === "tool_use") {
        const toolName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
        const callId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : undefined;
        const input =
          block.input && typeof block.input === "object" && !Array.isArray(block.input)
            ? (block.input as Record<string, unknown>)
            : undefined;
        const { summary, argsPreview } = summarizeToolCall(toolName, input);
        events.push({
          type: "tool_start",
          ...(callId ? { callId } : {}),
          toolName,
          summary,
          ...(argsPreview ? { argsPreview } : {}),
          ts,
        });
      } else if (block.type === "thinking") {
        events.push({ type: "status", activity: "正在思考…", ts });
      }
    }
    return events;
  }

  if (obj.type === "assistant") {
    const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
    const model = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim() : undefined;
    const messageId = typeof msg.id === "string" && msg.id.trim() ? msg.id.trim() : undefined;
    const content = msg.content;
    if (typeof content === "string" && content.trim()) {
      events.push({
        type: "assistant",
        text: content,
        ...(model ? { model } : {}),
        ...(messageId ? { messageId } : {}),
        ts,
      });
      return events;
    }
    if (Array.isArray(content)) {
      const textParts: string[] = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          textParts.push(block.text);
        }
      }
      const joined = textParts.join("");
      if (joined.trim()) {
        events.push({
          type: "assistant",
          text: joined,
          ...(model ? { model } : {}),
          ...(messageId ? { messageId } : {}),
          ts,
        });
      }
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use") {
          const toolName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
          const callId = typeof block.id === "string" && block.id.trim() ? block.id.trim() : undefined;
          const input =
            block.input && typeof block.input === "object" && !Array.isArray(block.input)
              ? (block.input as Record<string, unknown>)
              : undefined;
          const { summary, argsPreview } = summarizeToolCall(toolName, input);
          events.push({
            type: "tool_start",
            ...(callId ? { callId } : {}),
            toolName,
            summary,
            ...(argsPreview ? { argsPreview } : {}),
            ts,
          });
        }
      }
    }
    return events;
  }

  if (obj.type === "user") {
    const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
        const callId =
          typeof block.tool_use_id === "string" && block.tool_use_id.trim()
            ? block.tool_use_id.trim()
            : undefined;
        const toolName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
        const isErr = block.is_error === true;
        const { outputPreview, exitCode } = extractToolResultPreview(obj, block);
        events.push({
          type: "tool_done",
          ...(callId ? { callId } : {}),
          toolName,
          status: isErr ? "error" : "done",
          ...(outputPreview ? { outputPreview } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ts,
        });
      }
    }
    return events;
  }

  if (obj.type === "result") {
    const isErr =
      obj.is_error === true ||
      obj.subtype === "error" ||
      obj.subtype === "error_during_execution";
    const text =
      typeof obj.result === "string" && obj.result.trim()
        ? obj.result.trim()
        : typeof obj.error === "string" && obj.error.trim()
          ? obj.error.trim()
          : Array.isArray(obj.errors) && obj.errors.length > 0
            ? obj.errors.map((e: unknown) => (typeof e === "string" ? e : JSON.stringify(e))).join("; ")
            : undefined;
    if (isErr) {
      events.push({ type: "error", message: text || "Claude execution failed", ts });
    } else {
      events.push({ type: "done", ...(text ? { replyText: text } : {}), exitCode: 0, ts });
    }
    return events;
  }

  return events;
}

function summarizeCodexFileChanges(item: Record<string, any>): { summary: string; preview?: string } {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  const paths: string[] = [];
  const lines: string[] = [];
  for (const ch of changes) {
    if (!ch || typeof ch !== "object") continue;
    const p = typeof ch.path === "string" ? ch.path.trim() : "";
    const kind = typeof ch.kind === "string" ? ch.kind.trim() : "edit";
    if (p) {
      paths.push(p);
      lines.push(`${kind}: ${p}`);
    }
  }
  if (paths.length === 0) {
    const single =
      typeof item.path === "string"
        ? item.path.trim()
        : typeof item.file_path === "string"
          ? item.file_path.trim()
          : "";
    if (single) {
      paths.push(single);
      lines.push(single);
    }
  }
  return {
    summary: paths.length > 0 ? singleLinePreview(paths.join(", "), 160) : "file_change",
    preview: lines.length > 0 ? truncatePreview(lines.join("\n"), 600) : undefined,
  };
}

/**
 * Parses a single JSONL line from `codex exec --json`.
 */
export function parseCodexJsonLine(line: string, nowTs = Date.now()): ManagedStreamEvent[] {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return [];
  let obj: Record<string, any>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    obj = parsed as Record<string, any>;
  } catch {
    return [];
  }

  const ts = timestampMs(obj.timestamp) ?? nowTs;
  const events: ManagedStreamEvent[] = [];

  if (obj.type === "thread.started") {
    const rawId =
      typeof obj.thread_id === "string"
        ? obj.thread_id.trim()
        : typeof obj.threadId === "string"
          ? obj.threadId.trim()
          : "";
    if (rawId && !/[\r\n\s]/.test(rawId)) {
      events.push({ type: "session_alias", realSessionKey: `codex:${rawId}`, ts });
    }
    return events;
  }

  if (obj.type === "turn.started") {
    events.push({ type: "status", activity: "正在思考…", ts });
    return events;
  }

  if (obj.type === "item.started" || obj.type === "item.updated") {
    const item = obj.item;
    if (!item || typeof item !== "object") return events;
    const callId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;

    if (item.type === "command_execution") {
      const command = typeof item.command === "string" ? item.command.trim() : "";
      const { summary, argsPreview } = summarizeToolCall(
        "exec_command",
        command ? { command } : undefined,
      );
      events.push({
        type: "tool_start",
        ...(callId ? { callId } : {}),
        toolName: "exec_command",
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        ts,
      });
    } else if (item.type === "mcp_tool_call") {
      const server = typeof item.server === "string" && item.server.trim() ? item.server.trim() : undefined;
      const tool =
        typeof item.tool === "string" && item.tool.trim()
          ? item.tool.trim()
          : typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : "mcp_tool";
      const toolName = server ? `${server}.${tool}` : tool;
      const argsObj =
        item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
          ? (item.arguments as Record<string, unknown>)
          : undefined;
      const { summary, argsPreview } = summarizeToolCall("call_mcp_tool", {
        ...(server ? { server } : {}),
        tool,
        ...(argsObj ?? {}),
      });
      events.push({
        type: "tool_start",
        ...(callId ? { callId } : {}),
        toolName,
        summary,
        ...(argsPreview ? { argsPreview } : {}),
        ts,
      });
    } else if (item.type === "file_change") {
      const { summary } = summarizeCodexFileChanges(item);
      events.push({
        type: "tool_start",
        ...(callId ? { callId } : {}),
        toolName: "file_change",
        summary,
        ts,
      });
    } else if (item.type === "web_search") {
      const query = typeof item.query === "string" && item.query.trim() ? item.query.trim() : "web_search";
      events.push({
        type: "tool_start",
        ...(callId ? { callId } : {}),
        toolName: "web_search",
        summary: singleLinePreview(query, 160),
        ts,
      });
    } else if (item.type === "reasoning") {
      events.push({ type: "status", activity: "正在思考…", ts });
    } else if (item.type === "agent_message" && typeof item.text === "string" && item.text.length > 0) {
      if (obj.type === "item.updated" && callId) {
        events.push({ type: "assistant", text: item.text, messageId: callId, partial: true, ts });
      } else {
        events.push({ type: "assistant_delta", text: item.text, ts });
      }
    }
    return events;
  }

  if (obj.type === "item.completed") {
    const item = obj.item;
    if (!item || typeof item !== "object") return events;
    const callId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;

    if (item.type === "agent_message") {
      const text =
        typeof item.text === "string" && item.text.trim()
          ? item.text
          : extractText(item.content).join("\n").trim();
      if (text) {
        events.push({ type: "assistant", text, ...(callId ? { messageId: callId } : {}), ts });
      }
    } else if (item.type === "command_execution") {
      const exitCode =
        typeof item.exit_code === "number" && Number.isFinite(item.exit_code)
          ? item.exit_code
          : typeof item.exitCode === "number" && Number.isFinite(item.exitCode)
            ? item.exitCode
            : undefined;
      const isErr =
        item.status === "failed" ||
        item.status === "error" ||
        (exitCode !== undefined && exitCode !== 0);
      const rawOut =
        typeof item.aggregated_output === "string"
          ? item.aggregated_output
          : typeof item.output === "string"
            ? item.output
            : "";
      const outputPreview = rawOut.trim() ? truncatePreview(rawOut, 600) : undefined;
      events.push({
        type: "tool_done",
        ...(callId ? { callId } : {}),
        toolName: "exec_command",
        status: isErr ? "error" : "done",
        ...(outputPreview ? { outputPreview } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ts,
      });
    } else if (item.type === "mcp_tool_call") {
      const server = typeof item.server === "string" && item.server.trim() ? item.server.trim() : undefined;
      const tool =
        typeof item.tool === "string" && item.tool.trim()
          ? item.tool.trim()
          : typeof item.name === "string" && item.name.trim()
            ? item.name.trim()
            : "mcp_tool";
      const toolName = server ? `${server}.${tool}` : tool;
      const isErr = item.status === "failed" || item.status === "error" || Boolean(item.error);
      let rawOut = "";
      if (typeof item.error === "string") rawOut = item.error;
      else if (item.error && typeof item.error === "object") {
        rawOut = typeof item.error.message === "string" ? item.error.message : JSON.stringify(item.error);
      } else if (typeof item.result === "string") {
        rawOut = item.result;
      } else if (item.result !== undefined && item.result !== null) {
        try {
          rawOut = JSON.stringify(item.result);
        } catch {}
      }
      const outputPreview = rawOut.trim() ? truncatePreview(rawOut, 600) : undefined;
      events.push({
        type: "tool_done",
        ...(callId ? { callId } : {}),
        toolName,
        status: isErr ? "error" : "done",
        ...(outputPreview ? { outputPreview } : {}),
        ts,
      });
    } else if (item.type === "file_change") {
      const isErr = item.status === "failed" || item.status === "error";
      const { preview } = summarizeCodexFileChanges(item);
      events.push({
        type: "tool_done",
        ...(callId ? { callId } : {}),
        toolName: "file_change",
        status: isErr ? "error" : "done",
        ...(preview ? { outputPreview: preview } : {}),
        ts,
      });
    } else if (item.type === "web_search") {
      const isErr = item.status === "failed" || item.status === "error";
      events.push({
        type: "tool_done",
        ...(callId ? { callId } : {}),
        toolName: "web_search",
        status: isErr ? "error" : "done",
        ts,
      });
    } else if (item.type === "reasoning") {
      events.push({ type: "status", activity: "正在思考…", ts });
    }
    return events;
  }

  if (obj.type === "turn.failed" || obj.type === "error") {
    const errObj = obj.error;
    const msg =
      typeof errObj === "string" && errObj.trim()
        ? errObj.trim()
        : errObj && typeof errObj === "object" && typeof errObj.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : typeof obj.message === "string" && obj.message.trim()
            ? obj.message.trim()
            : "Codex execution failed";
    events.push({ type: "error", message: msg, ts });
    return events;
  }

  return events;
}

/**
 * Cleans a raw stdout chunk from plain-text clients (`workbuddy` / `grok` / `pi`)
 * into an `assistant_delta` event, stripping ANSI escapes and control characters.
 */
export function parsePlainTextChunk(text: string, nowTs = Date.now()): ManagedStreamEvent[] {
  if (!text) return [];
  const cleaned = text
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_SINGLE_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "")
    .replace(CONTROL_CHARS_RE, "");
  if (!cleaned) return [];
  return [{ type: "assistant_delta", text: cleaned, ts: nowTs }];
}
