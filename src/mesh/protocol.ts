export type LiveSessionStatus =
  | "running"
  | "waiting_approval"
  | "idle_online"
  | "offline_resumable";

export type ToolStepStatus = "running" | "done" | "error" | "waiting_approval";

export interface ToolPermissionDecision {
  decision: string;
  source?: string;
  reasonType?: string;
}

export interface ToolStepMeta {
  toolName: string;
  callId?: string;
  summary: string;
  argsPreview?: string;
  status: ToolStepStatus;
  exitCode?: number;
  durationMs?: number;
  outputPreview?: string;
  permissionDecision?: ToolPermissionDecision;
}

export type PendingInteractionKind =
  | "permission"
  | "run_command"
  | "file_edit"
  | "ask_question";

export interface PendingInteractionQuestion {
  question: string;
  options: string[];
  multiSelect?: boolean;
}

export interface PendingInteraction {
  id: string;
  kind: PendingInteractionKind;
  toolName?: string;
  summary: string;
  command?: string;
  filePath?: string;
  diffPreview?: string;
  questions?: PendingInteractionQuestion[];
  canRespondRemotely: boolean;
  createdAt: number;
}

export type LastTurnStopReason =
  | "completed"
  | "error"
  | "cancelled"
  | "waiting_approval"
  | "running";

export interface LastTurnSummary {
  completedAt: number;
  durationMs?: number;
  toolCount: number;
  stopReason: LastTurnStopReason;
  model?: string;
}

export interface SessionRuntimeHint {
  inFlightActivity?: string;
  hasActiveBackgroundTask?: boolean;
  pendingInteraction?: PendingInteraction;
  lastTurnSummary?: LastTurnSummary;
  gitBranch?: string;
}

export type InteractionAction = "approve" | "reject" | "answer" | "pause" | "cancel";

export type InteractionAnswers =
  | Record<string, string | string[]>
  | Array<string | string[]>
  | string;

export interface InteractionDecision {
  interactionId?: string;
  action: InteractionAction;
  message?: string;
  answers?: InteractionAnswers;
  decidedAt?: number;
}

export interface MeshSessionTurn {
  turn: number;
  role: string;
  text: string;
  timestamp?: number;
  tool?: ToolStepMeta;
}

export interface MeshSessionReadResult {
  ok: boolean;
  sessionId: string;
  title?: string;
  cwd?: string;
  status?: LiveSessionStatus;
  currentActivity?: string;
  pendingInteraction?: PendingInteraction;
  lastTurnSummary?: LastTurnSummary;
  gitBranch?: string;
  nextTurn: number;
  hasMore?: boolean;
  hasOlder?: boolean;
  cursorReset?: boolean;
  turns: MeshSessionTurn[];
  error?: string;
}

export interface MeshSessionInteractResult {
  ok: boolean;
  sessionId: string;
  interactionId?: string;
  action: InteractionAction;
  driver?: "interaction_bridge" | "local_rpc" | "pty_socket" | "hook_mailbox" | "headless_resume" | "process_signal";
  resolved?: boolean;
  replyText?: string;
  queued?: boolean;
  error?: string;
}

export const MAX_MESH_MODEL_CHARS = 128;
const SAFE_MESH_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,127}$/;

/**
 * Validates a user/dispatch-supplied model identifier to block CLI flag injection
 * (leading `-`), path traversal (`..`, leading `/` or `.`, `//`), whitespace/newlines,
 * control characters, and oversized strings.
 */
export function validateMeshModelId(
  raw: unknown,
): { ok: true; model?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, model: undefined };
  }
  if (typeof raw !== "string") {
    return { ok: false, error: "模型标识必须为字符串" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, model: undefined };
  }
  if (trimmed.length > MAX_MESH_MODEL_CHARS) {
    return { ok: false, error: `模型标识长度不能超过 ${MAX_MESH_MODEL_CHARS} 个字符` };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "模型标识不能以 '-' 开头" };
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith(".") ||
    trimmed.includes("..") ||
    trimmed.includes("//")
  ) {
    return { ok: false, error: "模型标识包含非法路径片段" };
  }
  if (!SAFE_MESH_MODEL_ID_RE.test(trimmed)) {
    return { ok: false, error: "模型标识包含非法字符" };
  }
  return { ok: true, model: trimmed };
}

/**
 * Sanitizes an optional model identifier for passing to headless CLI `--model` / `-m` flags.
 * Strips internal gateway channel prefixes and rejects synthetic/default/unsafe values.
 */
export function sanitizeCliResumeModel(
  raw?: string,
  opts?: { stripCustomLocal?: boolean },
): string | undefined {
  const stripped = stripInternalModelPrefixes(raw, opts);
  if (!stripped || stripped.toLowerCase() === "default") return undefined;
  const validated = validateMeshModelId(stripped);
  return validated.ok ? validated.model : undefined;
}

export const INTERNAL_CHANNEL_MODEL_PREFIX_RE =
  /^(?:(?:workbuddy-ai|tako-internal|antigravity-internal)[/:])+/i;

export const INTERNAL_MODEL_PREFIX_RE =
  /^(?:(?:workbuddy-ai|custom-local|tako-internal|antigravity-internal)[/:])+/i;

/**
 * Strips known internal gateway/channel prefixes (`workbuddy-ai/`, `tako-internal/`,
 * `antigravity-internal/`, and by default `custom-local:`) from a model identifier.
 * Preserves legitimate provider/model IDs such as `kiro/claude-opus-5.5` or `tako/grok-4.6`.
 */
export function stripInternalModelPrefixes(
  model?: string,
  opts?: { stripCustomLocal?: boolean },
): string | undefined {
  const trimmed = typeof model === "string" ? model.trim() : "";
  if (!trimmed || trimmed === "<synthetic>") return undefined;
  const re =
    opts?.stripCustomLocal === false
      ? INTERNAL_CHANNEL_MODEL_PREFIX_RE
      : INTERNAL_MODEL_PREFIX_RE;
  const cleaned = trimmed.replace(re, "").trim();
  if (!cleaned || cleaned === "<synthetic>") return undefined;
  return cleaned;
}

export function truncatePreview(text: string, maxLength = 600): string {
  const normalized = text.trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function singleLinePreview(text: string, maxLength = 160): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function normalizeQuestionsArray(raw: unknown): PendingInteractionQuestion[] {
  let source: unknown = raw;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];
  const out: PendingInteractionQuestion[] = [];
  for (const item of source) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    if (!question) continue;
    const rawOptions = Array.isArray(obj.options) ? obj.options : [];
    const options: string[] = [];
    for (const opt of rawOptions) {
      if (typeof opt === "string" && opt.trim()) {
        options.push(opt.trim());
      } else if (opt && typeof opt === "object") {
        const label = (opt as Record<string, unknown>).label ?? (opt as Record<string, unknown>).text;
        if (typeof label === "string" && label.trim()) options.push(label.trim());
      }
    }
    const multiFlag = obj.multiSelect ?? obj.is_multi_select ?? obj.multi_select;
    out.push({
      question,
      options,
      ...(typeof multiFlag === "boolean" ? { multiSelect: multiFlag } : {}),
    });
  }
  return out;
}

function firstStringField(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function summarizeToolCall(
  toolName: string,
  args?: Record<string, unknown>,
): { summary: string; argsPreview?: string } {
  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : undefined;
  let argsPreview: string | undefined;
  if (safeArgs && Object.keys(safeArgs).length > 0) {
    try {
      argsPreview = truncatePreview(JSON.stringify(safeArgs), 300);
    } catch {}
  }

  if (!safeArgs) {
    return { summary: toolName || "tool", argsPreview };
  }

  const lower = toolName.toLowerCase();
  if (lower === "run_command" || lower === "bash" || lower === "exec_command" || lower === "execute_command") {
    const cmd = firstStringField(safeArgs, ["CommandLine", "command", "cmd", "toolSummary", "description"]);
    if (cmd) return { summary: singleLinePreview(cmd, 160), argsPreview };
  }

  if (
    lower === "read_file" ||
    lower === "edit_file" ||
    lower === "write_file" ||
    lower === "view_file" ||
    lower === "write_to_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "read" ||
    lower === "edit" ||
    lower === "write" ||
    lower === "multiedit"
  ) {
    const filePath = firstStringField(safeArgs, ["Path", "file_path", "path", "TargetFile", "AbsolutePath"]);
    if (filePath) return { summary: singleLinePreview(filePath, 160), argsPreview };
  }

  if (lower === "call_mcp_tool") {
    const server = firstStringField(safeArgs, ["ServerName", "serverName", "server"]);
    const tool = firstStringField(safeArgs, ["ToolName", "toolName", "tool"]);
    if (server && tool) return { summary: `${server}.${tool}`, argsPreview };
    if (tool) return { summary: tool, argsPreview };
  }

  if (lower === "ask_question" || lower === "askuserquestion") {
    const questions = normalizeQuestionsArray(safeArgs.questions);
    if (questions.length > 0) {
      return { summary: singleLinePreview(questions[0].question, 160), argsPreview };
    }
  }

  if (lower === "grep" || lower === "grep_search" || lower === "glob" || lower === "find_by_name") {
    const pattern = firstStringField(safeArgs, ["pattern", "Query", "Pattern", "query"]);
    const target = firstStringField(safeArgs, ["path", "SearchPath", "SearchDirectory"]);
    if (pattern && target) return { summary: singleLinePreview(`${pattern} (${target})`, 160), argsPreview };
    if (pattern) return { summary: singleLinePreview(pattern, 160), argsPreview };
  }

  if (lower === "search_web" || lower === "websearch" || lower === "webfetch" || lower === "read_url_content") {
    const q = firstStringField(safeArgs, ["query", "url", "Url"]);
    if (q) return { summary: singleLinePreview(q, 160), argsPreview };
  }

  const generic = firstStringField(safeArgs, [
    "description",
    "toolSummary",
    "summary",
    "command",
    "CommandLine",
    "file_path",
    "Path",
    "path",
    "query",
    "url",
    "prompt",
    "message",
  ]);
  if (generic) {
    return { summary: singleLinePreview(generic, 160), argsPreview };
  }

  if (argsPreview) {
    return { summary: singleLinePreview(argsPreview, 120), argsPreview };
  }
  return { summary: toolName || "tool", argsPreview };
}

export function formatToolStepText(meta: ToolStepMeta): string {
  const header = `[${meta.toolName}] ${meta.summary}`;
  const statusTag =
    meta.status === "error"
      ? meta.exitCode !== undefined
        ? ` (error, exit ${meta.exitCode})`
        : " (error)"
      : meta.status === "running"
        ? " (running)"
        : meta.status === "waiting_approval"
          ? " (waiting_approval)"
          : "";
  if (meta.outputPreview) {
    return `${header}${statusTag}\n${truncatePreview(meta.outputPreview, 320)}`;
  }
  return `${header}${statusTag}`;
}
