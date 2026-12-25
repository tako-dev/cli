import {
  normalizeMeshClient,
  type LaunchFormMode,
  type MeshLaunchRequest,
} from "./launcher";
import { validateMeshModelId, type InteractionAction, type InteractionAnswers } from "./protocol";

export async function readStdinJsonPayload(): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("stdin JSON 参数必须是一个对象");
  }
  return parsed as Record<string, unknown>;
}

export function parseOptionalInt(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number.parseInt(val.trim(), 10);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

export function parseOptionalBool(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const s = val.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    if (s === "false" || s === "0" || s === "no") return false;
  }
  return undefined;
}

function readFlagValue(args: string[], i: number): { value: string; nextIdx: number } {
  const cur = args[i];
  const eq = cur.indexOf("=");
  if (eq !== -1) {
    return { value: cur.slice(eq + 1), nextIdx: i };
  }
  if (i + 1 < args.length) {
    return { value: args[i + 1], nextIdx: i + 1 };
  }
  return { value: "", nextIdx: i };
}

export function parseMeshLaunchArgs(
  args: string[],
  stdinObj: Record<string, unknown> = {},
): MeshLaunchRequest {
  let client = typeof stdinObj.client === "string" ? stdinObj.client : "";
  let cwd = typeof stdinObj.cwd === "string" ? stdinObj.cwd : process.cwd();
  let prompt = typeof stdinObj.prompt === "string" ? stdinObj.prompt : undefined;
  let mode = typeof stdinObj.mode === "string" && stdinObj.mode.trim()
    ? (stdinObj.mode.trim() as LaunchFormMode)
    : undefined;
  const stdinLaunchModel = validateMeshModelId(stdinObj.model);
  if (!stdinLaunchModel.ok) {
    throw new Error(stdinLaunchModel.error);
  }
  let model = stdinLaunchModel.model;
  let isolateWorktree =
    parseOptionalBool(stdinObj.isolateWorktree ?? stdinObj.isolate_worktree) ?? false;
  let name = typeof stdinObj.name === "string" ? stdinObj.name : undefined;
  let timeoutMs = parseOptionalInt(stdinObj.timeoutMs ?? stdinObj.timeout_ms);
  let asyncFlag = parseOptionalBool(stdinObj.async);
  let waitFlag = parseOptionalBool(stdinObj.wait);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--stdin-json") continue;
    if (a === "--client" || a.startsWith("--client=")) {
      const r = readFlagValue(args, i);
      client = r.value;
      i = r.nextIdx;
    } else if (a === "--cwd" || a.startsWith("--cwd=")) {
      const r = readFlagValue(args, i);
      cwd = r.value;
      i = r.nextIdx;
    } else if (a === "--prompt" || a.startsWith("--prompt=")) {
      const r = readFlagValue(args, i);
      prompt = r.value;
      i = r.nextIdx;
    } else if (a === "--mode" || a.startsWith("--mode=")) {
      const r = readFlagValue(args, i);
      mode = r.value.trim() ? (r.value.trim() as LaunchFormMode) : undefined;
      i = r.nextIdx;
    } else if (a === "--model" || a.startsWith("--model=")) {
      const r = readFlagValue(args, i);
      const checked = validateMeshModelId(r.value);
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      model = checked.model;
      i = r.nextIdx;
    } else if (a === "--isolate-worktree") {
      isolateWorktree = true;
    } else if (a.startsWith("--isolate-worktree=")) {
      isolateWorktree = parseOptionalBool(a.slice("--isolate-worktree=".length)) ?? true;
    } else if (a === "--name" || a.startsWith("--name=")) {
      const r = readFlagValue(args, i);
      name = r.value.trim() ? r.value : undefined;
      i = r.nextIdx;
    } else if (a === "--timeout-ms" || a.startsWith("--timeout-ms=")) {
      const r = readFlagValue(args, i);
      timeoutMs = parseOptionalInt(r.value);
      i = r.nextIdx;
    } else if (a === "--async") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        const parsed = parseOptionalBool(next);
        if (parsed !== undefined) {
          asyncFlag = parsed;
          i++;
          continue;
        }
      }
      asyncFlag = true;
    } else if (a.startsWith("--async=")) {
      asyncFlag = parseOptionalBool(a.slice("--async=".length)) ?? true;
    } else if (a === "--no-wait") {
      waitFlag = false;
    } else if (a === "--wait") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        const parsed = parseOptionalBool(next);
        if (parsed !== undefined) {
          waitFlag = parsed;
          i++;
          continue;
        }
      }
      waitFlag = true;
    } else if (a.startsWith("--wait=")) {
      waitFlag = parseOptionalBool(a.slice("--wait=".length)) ?? true;
    }
  }

  return {
    client: normalizeMeshClient(client),
    cwd,
    prompt,
    mode,
    model,
    isolateWorktree,
    name,
    timeoutMs,
    ...(asyncFlag !== undefined ? { async: asyncFlag } : {}),
    ...(waitFlag !== undefined ? { wait: waitFlag } : {}),
  };
}

export function parseMeshChatArgs(
  args: string[],
  stdinObj: Record<string, unknown> = {},
): {
  sessionId: string;
  message: string;
  wait: boolean;
  timeoutMs?: number;
  noEnvelope?: boolean;
  model?: string;
} {
  let sessionId = String(stdinObj.session ?? stdinObj.sessionId ?? stdinObj.session_id ?? "");
  let message = String(stdinObj.message ?? "");
  let wait = parseOptionalBool(stdinObj.wait) ?? true;
  let timeoutMs = parseOptionalInt(stdinObj.timeoutMs ?? stdinObj.timeout_ms);
  let noEnvelope = parseOptionalBool(stdinObj.noEnvelope ?? stdinObj.no_envelope ?? stdinObj.raw);
  const stdinModelCheck = validateMeshModelId(stdinObj.model);
  if (!stdinModelCheck.ok) {
    throw new Error(stdinModelCheck.error);
  }
  let model = stdinModelCheck.model;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--stdin-json") continue;
    if (a === "--session" || a.startsWith("--session=")) {
      const r = readFlagValue(args, i);
      sessionId = r.value;
      i = r.nextIdx;
    } else if (a === "--message" || a.startsWith("--message=")) {
      const r = readFlagValue(args, i);
      message = r.value;
      i = r.nextIdx;
    } else if (a === "--wait") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        const parsed = parseOptionalBool(next);
        if (parsed !== undefined) {
          wait = parsed;
          i++;
          continue;
        }
      }
      wait = true;
    } else if (a.startsWith("--wait=")) {
      wait = parseOptionalBool(a.slice("--wait=".length)) ?? true;
    } else if (a === "--no-wait") {
      wait = false;
    } else if (a === "--no-envelope" || a === "--raw") {
      noEnvelope = true;
    } else if (a.startsWith("--no-envelope=")) {
      noEnvelope = parseOptionalBool(a.slice("--no-envelope=".length)) ?? true;
    } else if (a === "--timeout-ms" || a.startsWith("--timeout-ms=")) {
      const r = readFlagValue(args, i);
      timeoutMs = parseOptionalInt(r.value);
      i = r.nextIdx;
    } else if (a === "--model" || a.startsWith("--model=") || a === "-m" || a.startsWith("-m=")) {
      const r = readFlagValue(args, i);
      const checked = validateMeshModelId(r.value);
      if (!checked.ok) {
        throw new Error(checked.error);
      }
      model = checked.model;
      i = r.nextIdx;
    }
  }

  return {
    sessionId,
    message,
    wait,
    timeoutMs,
    ...(noEnvelope !== undefined ? { noEnvelope } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export function parseMeshReadArgs(
  args: string[],
  stdinObj: Record<string, unknown> = {},
): { sessionId: string; sinceTurn?: number; limit?: number; fromStart?: boolean } {
  let sessionId = String(stdinObj.session ?? stdinObj.sessionId ?? stdinObj.session_id ?? "");
  let sinceTurn = parseOptionalInt(stdinObj.sinceTurn ?? stdinObj.since_turn);
  let limit = parseOptionalInt(stdinObj.limit);
  let fromStart = parseOptionalBool(stdinObj.fromStart ?? stdinObj.from_start);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--stdin-json") continue;
    if (a === "--session" || a.startsWith("--session=")) {
      const r = readFlagValue(args, i);
      sessionId = r.value;
      i = r.nextIdx;
    } else if (a === "--since-turn" || a.startsWith("--since-turn=")) {
      const r = readFlagValue(args, i);
      sinceTurn = parseOptionalInt(r.value);
      i = r.nextIdx;
    } else if (a === "--limit" || a.startsWith("--limit=")) {
      const r = readFlagValue(args, i);
      limit = parseOptionalInt(r.value);
      i = r.nextIdx;
    } else if (a === "--from-start") {
      fromStart = true;
    } else if (a.startsWith("--from-start=")) {
      fromStart = parseOptionalBool(a.slice("--from-start=".length));
    }
  }

  return { sessionId, sinceTurn, limit, ...(fromStart !== undefined ? { fromStart } : {}) };
}

function normalizeParsedAnswerArray(arr: unknown[]): Array<string | string[]> {
  return arr.map((v) => (Array.isArray(v) ? v.map((item) => String(item)) : String(v)));
}

function parseOptionalAnswers(
  val: unknown,
  opts?: { allowPlainString?: boolean },
): InteractionAnswers | undefined {
  if (val === undefined || val === null) return undefined;
  let parsed: unknown = val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return undefined;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      if (opts?.allowPlainString && !trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        return trimmed;
      }
      throw err;
    }
    if (typeof parsed === "string") {
      return parsed.trim() || undefined;
    }
  }
  if (Array.isArray(parsed)) {
    return normalizeParsedAnswerArray(parsed);
  }
  if (parsed && typeof parsed === "object") {
    return parsed as Record<string, string | string[]>;
  }
  throw new Error("--answers 参数必须是合法的 JSON 对象、数组或字符串");
}

export function parseMeshInteractArgs(
  args: string[],
  stdinObj: Record<string, unknown> = {},
): {
  sessionId: string;
  action: InteractionAction | "";
  interactionId?: string;
  message?: string;
  answers?: InteractionAnswers;
  wait?: boolean;
} {
  let sessionId = String(stdinObj.session ?? stdinObj.sessionId ?? stdinObj.session_id ?? "");
  let action = String(stdinObj.action ?? "").trim() as InteractionAction | "";
  let interactionId =
    typeof stdinObj.interactionId === "string"
      ? stdinObj.interactionId
      : typeof stdinObj.interaction_id === "string"
        ? stdinObj.interaction_id
        : undefined;
  let message = typeof stdinObj.message === "string" ? stdinObj.message : undefined;
  let answers = parseOptionalAnswers(stdinObj.answers, { allowPlainString: true });
  let wait = parseOptionalBool(stdinObj.wait);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json" || a === "--stdin-json") continue;
    if (a === "--session" || a.startsWith("--session=")) {
      const r = readFlagValue(args, i);
      sessionId = r.value;
      i = r.nextIdx;
    } else if (a === "--action" || a.startsWith("--action=")) {
      const r = readFlagValue(args, i);
      action = r.value.trim() as InteractionAction | "";
      i = r.nextIdx;
    } else if (a === "--interaction-id" || a.startsWith("--interaction-id=")) {
      const r = readFlagValue(args, i);
      interactionId = r.value.trim() || undefined;
      i = r.nextIdx;
    } else if (a === "--message" || a.startsWith("--message=")) {
      const r = readFlagValue(args, i);
      message = r.value;
      i = r.nextIdx;
    } else if (a === "--answers" || a.startsWith("--answers=")) {
      const r = readFlagValue(args, i);
      answers = parseOptionalAnswers(r.value);
      i = r.nextIdx;
    } else if (a === "--wait") {
      wait = true;
    } else if (a.startsWith("--wait=")) {
      wait = parseOptionalBool(a.slice("--wait=".length));
    } else if (a === "--no-wait") {
      wait = false;
    }
  }

  return { sessionId, action, interactionId, message, answers, wait };
}
