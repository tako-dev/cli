import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  classifyStopLevel1,
  containsAny,
  evaluateStopGuard,
  resolveJudgeEndpointWith,
  sha256Prefix,
  type Level1Verdict,
  type TranscriptSummary,
} from "./stop-guard-core";

export { classifyStopLevel1, resolveJudgeEndpointWith, type Level1Verdict, type TranscriptSummary };

const TRANSCRIPT_TAIL_MAX_BYTES = 2 * 1024 * 1024;

export interface StopHookInput {
  conversationId?: string;
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  error?: string;
  lastUserInput?: string;
  modelName?: string;
  transcriptPath?: string;
  artifactDirectoryPath?: string;
}

export interface StopHookOutput {
  decision: "allow" | "continue";
  reason?: string;
}

export interface ClaudeStopHookInput {
  session_id?: string;
  transcript_path?: string;
  prompt_id?: string;
  model?: string;
  last_assistant_message?: string;
}

export interface ClaudeStopHookOutput {
  decision?: "block";
  reason?: string;
}

function recordToolName(summary: TranscriptSummary, rawName: string): void {
  const name = rawName.toLowerCase();
  if (
    containsAny(name, [
      "edit",
      "write",
      "replace",
      "patch",
      "delete",
      "create",
      "multi_replace",
      "notebookedit",
    ])
  ) {
    summary.hadWriteTools = true;
  }
  if (containsAny(name, ["read", "view", "list", "grep", "find", "search", "glob"])) {
    summary.hadReadTools = true;
  }
  if (name) summary.recentTools.push(name);
}

export function parseTranscriptText(raw: string): TranscriptSummary {
  const steps: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        steps.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip partial JSONL line.
    }
  }

  let lastUserIdx = 0;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].type === "USER_INPUT") lastUserIdx = i;
  }
  const rawStepIdx = steps[lastUserIdx]?.step_index;
  const lastUserStepIndex =
    typeof rawStepIdx === "number" && Number.isFinite(rawStepIdx) ? rawStepIdx : lastUserIdx;

  const summary: TranscriptSummary = {
    lastReply: "",
    turnToolCalls: 0,
    hadWriteTools: false,
    hadReadTools: false,
    lastExitCode: null,
    lastErrorSig: "",
    recentTools: [],
    lastUserStepIndex,
    lastModel: "",
  };

  for (const st of steps.slice(lastUserIdx)) {
    if (st.type === "PLANNER_RESPONSE") {
      const tcs = Array.isArray(st.tool_calls) ? st.tool_calls : [];
      if (tcs.length > 0) {
        summary.turnToolCalls += tcs.length;
        for (const tc of tcs) {
          recordToolName(summary, String((tc as Record<string, unknown>)?.name ?? ""));
        }
        summary.lastReply = "";
        continue;
      }
      if (typeof st.content === "string" && st.content.trim()) {
        summary.lastReply = st.content;
      }
    }
    if (typeof st.exit_code === "number" && Number.isFinite(st.exit_code)) {
      summary.lastExitCode = st.exit_code;
      if (st.exit_code !== 0) {
        const tail = typeof st.content === "string" ? st.content.slice(-160) : "";
        summary.lastErrorSig = sha256Prefix(`${st.exit_code}:${tail}`, 12);
      } else {
        summary.lastErrorSig = "";
      }
    }
  }
  return summary;
}

export function parseClaudeTranscriptText(
  raw: string,
  authoritativeReply = "",
): { lastUserInput: string; summary: TranscriptSummary } {
  const entries: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip partial line.
    }
  }

  let lastUserIdx = 0;
  let lastUserInput = "";
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    if (item.type === "user") {
      const msg = item.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      if (typeof content === "string") {
        const trimmed = content.trim();
        if (trimmed && !trimmed.startsWith("Stop hook feedback:")) {
          lastUserIdx = i;
          lastUserInput = content;
        }
      } else if (Array.isArray(content)) {
        const hasToolResult = content.some(
          (b) => (b as Record<string, unknown>)?.type === "tool_result",
        );
        if (!hasToolResult) {
          const joined = content
            .filter((b) => (b as Record<string, unknown>)?.type === "text")
            .map((b) => String((b as Record<string, unknown>)?.text ?? ""))
            .join("\n");
          const trimmed = joined.trim();
          if (trimmed && !trimmed.startsWith("Stop hook feedback:")) {
            lastUserIdx = i;
            lastUserInput = joined;
          }
        }
      }
    }
  }

  const summary: TranscriptSummary = {
    lastReply: "",
    turnToolCalls: 0,
    hadWriteTools: false,
    hadReadTools: false,
    lastExitCode: null,
    lastErrorSig: "",
    recentTools: [],
    lastUserStepIndex: lastUserIdx,
    lastModel: "",
  };
  let transcriptLastReply = "";

  for (const item of entries.slice(lastUserIdx)) {
    const msg = item.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    if (item.type === "assistant") {
      if (typeof msg?.model === "string" && msg.model.trim()) {
        summary.lastModel = msg.model.trim();
      }
      if (Array.isArray(content)) {
        const textParts: string[] = [];
        let hadToolUse = false;
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b?.type === "tool_use") {
            hadToolUse = true;
            summary.turnToolCalls += 1;
            recordToolName(summary, String(b.name ?? ""));
          } else if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) {
            textParts.push(b.text);
          }
        }
        if (hadToolUse) {
          // Real Claude Code JSONL splits ['text'] and ['tool_use'] across lines;
          // a subsequent tool_use invalidates earlier narration as a stop reply.
          transcriptLastReply = "";
        } else if (textParts.length > 0) {
          transcriptLastReply = textParts.join("\n");
        }
      }
    } else if (item.type === "user" && Array.isArray(content)) {
      for (const block of content) {
        const b = block as Record<string, unknown>;
        if (b?.type === "tool_result") {
          transcriptLastReply = "";
          if (b.is_error === true) {
            summary.lastExitCode = 1;
            summary.lastErrorSig = sha256Prefix(JSON.stringify(b.content ?? ""), 12);
          } else {
            summary.lastExitCode = 0;
            summary.lastErrorSig = "";
          }
        }
      }
    }
  }

  // Authoritative stdin `last_assistant_message` always wins when non-empty.
  summary.lastReply = authoritativeReply.trim() ? authoritativeReply : transcriptLastReply;
  return { lastUserInput, summary };
}

async function readTailUtf8(path: string): Promise<string> {
  try {
    const st = await stat(path);
    if (st.size <= TRANSCRIPT_TAIL_MAX_BYTES) {
      return await readFile(path, "utf8");
    }
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(TRANSCRIPT_TAIL_MAX_BYTES);
      const { bytesRead } = await fh.read(
        buf,
        0,
        TRANSCRIPT_TAIL_MAX_BYTES,
        st.size - TRANSCRIPT_TAIL_MAX_BYTES,
      );
      const text = buf.subarray(0, bytesRead).toString("utf8");
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : text;
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

export async function evaluateStopHookInput(
  input: StopHookInput,
  opts?: {
    env?: Record<string, string | undefined>;
    judgeFn?: (
      userGoal: string,
      summary: TranscriptSummary,
    ) => Promise<{ shouldContinue: boolean; reason: string } | null>;
  },
): Promise<StopHookOutput> {
  const term = input.terminationReason ?? "";
  const fullyIdle = input.fullyIdle ?? true;
  const err = (input.error ?? "").trim();
  if (term !== "NO_TOOL_CALL" || !fullyIdle || err) {
    return { decision: "allow" };
  }
  const rawTranscript = input.transcriptPath ? await readTailUtf8(input.transcriptPath) : "";
  const summary = parseTranscriptText(rawTranscript);
  const stateDir = input.artifactDirectoryPath?.trim()
    ? join(input.artifactDirectoryPath.trim(), "scratch")
    : undefined;
  const decision = await evaluateStopGuard({
    disableEnvKey: "TAKO_AGY_STOP_GUARD",
    sessionId: input.conversationId ?? "",
    stateDir,
    executionNum: typeof input.executionNum === "number" ? input.executionNum : 0,
    turnNonce: `agy-step:${summary.lastUserStepIndex}`,
    lastUserInput: input.lastUserInput ?? "",
    modelName: input.modelName,
    nativeClaudeFastAllow: false,
    summary,
    env: opts?.env,
    judgeFn: opts?.judgeFn,
  });
  return decision.shouldContinue && decision.reason
    ? { decision: "continue", reason: decision.reason }
    : { decision: "allow" };
}

export async function evaluateClaudeStopHookInput(
  input: ClaudeStopHookInput,
  opts?: {
    stateDir?: string;
    env?: Record<string, string | undefined>;
    judgeFn?: (
      userGoal: string,
      summary: TranscriptSummary,
    ) => Promise<{ shouldContinue: boolean; reason: string } | null>;
  },
): Promise<ClaudeStopHookOutput> {
  const env = opts?.env ?? process.env;
  const rawTranscript = input.transcript_path ? await readTailUtf8(input.transcript_path) : "";
  const { lastUserInput, summary } = parseClaudeTranscriptText(
    rawTranscript,
    input.last_assistant_message ?? "",
  );
  const turnNonce = input.prompt_id?.trim()
    ? input.prompt_id.trim()
    : `cc-user:${summary.lastUserStepIndex}`;
  const resolvedModel =
    input.model?.trim() || summary.lastModel || env.ANTHROPIC_MODEL?.trim() || "";
  const decision = await evaluateStopGuard({
    disableEnvKey: "TAKO_CLAUDE_STOP_GUARD",
    sessionId: `cc:${input.session_id ?? ""}`,
    stateDir: opts?.stateDir,
    turnNonce,
    lastUserInput,
    modelName: resolvedModel,
    nativeClaudeFastAllow: true,
    summary,
    env,
    judgeFn: opts?.judgeFn,
  });
  return decision.shouldContinue && decision.reason
    ? { decision: "block", reason: decision.reason }
    : {};
}

export async function runAgyStopHookCommand(): Promise<number> {
  try {
    const raw = await new Response(Bun.stdin.stream()).text();
    const output = await evaluateStopHookInput(JSON.parse(raw) as StopHookInput);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
  }
  return 0;
}

export async function runClaudeStopHookCommand(): Promise<number> {
  try {
    const raw = await new Response(Bun.stdin.stream()).text();
    const output = await evaluateClaudeStopHookInput(JSON.parse(raw) as ClaudeStopHookInput);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    process.stdout.write("{}\n");
  }
  return 0;
}
