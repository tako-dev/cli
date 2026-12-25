import type { PendingInteraction, PendingInteractionKind } from "../sessions/types";
import {
  normalizeQuestionsArray,
  singleLinePreview,
  summarizeToolCall,
  truncatePreview,
  type InteractionAnswers,
} from "./protocol";

function buildDiffPreviewFromToolInput(toolInput: Record<string, unknown>): string | undefined {
  const oldStr =
    typeof toolInput.old_string === "string"
      ? toolInput.old_string
      : typeof toolInput.Target === "string"
        ? toolInput.Target
        : undefined;
  const newStr =
    typeof toolInput.new_string === "string"
      ? toolInput.new_string
      : typeof toolInput.Replacement === "string"
        ? toolInput.Replacement
        : undefined;
  if (oldStr !== undefined || newStr !== undefined) {
    const removed = (oldStr ?? "")
      .split(/\r?\n/)
      .slice(0, 8)
      .map((l) => `- ${l}`)
      .join("\n");
    const added = (newStr ?? "")
      .split(/\r?\n/)
      .slice(0, 8)
      .map((l) => `+ ${l}`)
      .join("\n");
    const combined = [removed, added].filter(Boolean).join("\n");
    return combined ? truncatePreview(combined, 600) : undefined;
  }
  if (typeof toolInput.content === "string" && toolInput.content.trim()) {
    return truncatePreview(toolInput.content, 600);
  }
  return undefined;
}

export function buildPendingInteractionFromHook(
  payload: Record<string, any>,
  canRespondRemotely: boolean,
): PendingInteraction {
  const toolName =
    typeof payload.tool_name === "string" && payload.tool_name.trim()
      ? payload.tool_name.trim()
      : typeof payload.toolName === "string" && payload.toolName.trim()
        ? payload.toolName.trim()
        : undefined;
  const rawInput = payload.tool_input ?? payload.toolInput;
  const toolInput: Record<string, unknown> =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const lower = (toolName ?? "").toLowerCase();

  let kind: PendingInteractionKind = "permission";
  if (lower === "bash" || lower === "run_command" || lower === "exec_command" || lower === "execute_command") {
    kind = "run_command";
  } else if (
    lower === "edit" ||
    lower === "write" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "write_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "write_to_file"
  ) {
    kind = "file_edit";
  } else if (lower === "askuserquestion" || lower === "ask_question") {
    kind = "ask_question";
  }

  const command =
    kind === "run_command"
      ? typeof toolInput.command === "string"
        ? toolInput.command
        : typeof toolInput.CommandLine === "string"
          ? toolInput.CommandLine
          : typeof toolInput.cmd === "string"
            ? toolInput.cmd
            : undefined
      : undefined;

  const filePath =
    typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
        ? toolInput.path
        : typeof toolInput.Path === "string"
          ? toolInput.Path
          : typeof toolInput.TargetFile === "string"
            ? toolInput.TargetFile
            : undefined;

  const diffPreview = kind === "file_edit" ? buildDiffPreviewFromToolInput(toolInput) : undefined;
  const questions =
    kind === "ask_question" ? normalizeQuestionsArray(toolInput.questions ?? payload.questions) : undefined;

  let summary: string;
  if (typeof payload.summary === "string" && payload.summary.trim()) {
    summary = singleLinePreview(payload.summary, 160);
  } else if (command) {
    summary = singleLinePreview(command, 160);
  } else if (kind === "file_edit" && filePath) {
    summary = singleLinePreview(`${toolName ?? "edit"} ${filePath}`, 160);
  } else if (questions && questions.length > 0) {
    summary = singleLinePreview(questions[0].question, 160);
  } else if (typeof payload.message === "string" && payload.message.trim()) {
    summary = singleLinePreview(payload.message, 160);
  } else if (toolName) {
    summary = summarizeToolCall(toolName, toolInput).summary;
  } else {
    summary = "请求权限确认";
  }

  const id =
    typeof payload.interaction_id === "string" && payload.interaction_id.trim()
      ? payload.interaction_id.trim()
      : typeof payload.tool_use_id === "string" && payload.tool_use_id.trim()
        ? payload.tool_use_id.trim()
        : `perm-${crypto.randomUUID().slice(0, 12)}`;

  return {
    id,
    kind,
    ...(toolName ? { toolName } : {}),
    summary,
    ...(command ? { command } : {}),
    ...(filePath ? { filePath } : {}),
    ...(diffPreview ? { diffPreview } : {}),
    ...(questions && questions.length > 0 ? { questions } : {}),
    canRespondRemotely,
    createdAt: Date.now(),
  };
}

export function formatAskQuestionReply(
  interaction: PendingInteraction,
  answers?: InteractionAnswers,
  message?: string,
): string {
  const parts: string[] = [];
  if (typeof answers === "string" && answers.trim()) {
    const q = interaction.questions?.[0]?.question;
    parts.push(q ? `A1 (${singleLinePreview(q, 80)}): ${answers.trim()}` : `A1: ${answers.trim()}`);
  } else if (Array.isArray(answers) && answers.length > 0) {
    for (let i = 0; i < answers.length; i++) {
      const entry = answers[i];
      const ans = Array.isArray(entry)
        ? entry.map((v) => String(v ?? "").trim()).filter(Boolean).join(", ")
        : String(entry ?? "").trim();
      if (!ans) continue;
      const q = interaction.questions?.[i]?.question;
      parts.push(q ? `A${i + 1} (${singleLinePreview(q, 80)}): ${ans}` : `A${i + 1}: ${ans}`);
    }
  } else if (answers && typeof answers === "object") {
    for (const [key, val] of Object.entries(answers)) {
      const formattedVal = Array.isArray(val) ? val.join(", ") : String(val ?? "").trim();
      if (!formattedVal) continue;
      const numericIdx = /^\d+$/.test(key) ? Number.parseInt(key, 10) : -1;
      if (numericIdx >= 0 && interaction.questions?.[numericIdx]) {
        parts.push(`A${numericIdx + 1}: ${formattedVal}`);
      } else {
        parts.push(`${key}: ${formattedVal}`);
      }
    }
  }
  if (message && message.trim()) {
    parts.push(message.trim());
  }
  return parts.join("\n").trim();
}
