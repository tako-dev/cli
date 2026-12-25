import { discoverAgyLiveDaemons, type AgyLiveDaemon } from "./live-probe";

export type AgyRunState = "RUN_STATE_IDLE" | "RUN_STATE_RUNNING" | "RUN_STATE_CANCELLING";

export interface AgyLiveConversationState {
  runState: AgyRunState;
  summary?: string;
  title?: string;
  updateTime?: string;
}

export interface AgyRpcOptions {
  daemons?: AgyLiveDaemon[];
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  pageSize?: number;
  includeArchived?: boolean;
  /**
   * Optional list of recent conversation IDs to probe directly via GetConversation across all daemons.
   * Avoids multi-daemon ListConversations lock contention when many Antigravity daemons run concurrently.
   */
  candidateIds?: string[];
}

const DEFAULT_AGY_RPC_TIMEOUT_MS = 1500;
const MAX_AGY_RPC_CONCURRENCY = 6;
const CONVERSATION_SERVICE_PREFIX = "/product.v1.ConversationService";

function normalizeRunState(value: unknown): AgyRunState {
  if (value === "RUN_STATE_RUNNING" || value === "RUN_STATE_CANCELLING" || value === "RUN_STATE_IDLE") {
    return value;
  }
  return "RUN_STATE_IDLE";
}

function runStatePriority(state: AgyRunState): number {
  if (state === "RUN_STATE_RUNNING") return 3;
  if (state === "RUN_STATE_CANCELLING") return 2;
  return 1;
}

function parseConversationRecord(raw: unknown): { id: string; state: AgyLiveConversationState } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, any>;
  const conv = obj.conversation && typeof obj.conversation === "object" ? obj.conversation : obj;
  const id = typeof conv.id === "string" ? conv.id.trim() : "";
  if (!id) return null;
  const stateObj = conv.state && typeof conv.state === "object" ? conv.state : {};
  const annotationsObj = conv.annotations && typeof conv.annotations === "object" ? conv.annotations : {};
  const summary = typeof stateObj.summary === "string" && stateObj.summary.trim() ? stateObj.summary.trim() : undefined;
  const title =
    typeof annotationsObj.title === "string" && annotationsObj.title.trim()
      ? annotationsObj.title.trim()
      : undefined;
  const updateTime =
    typeof stateObj.updateTime === "string" && stateObj.updateTime.trim()
      ? stateObj.updateTime.trim()
      : undefined;
  return {
    id,
    state: {
      runState: normalizeRunState(stateObj.runState),
      ...(summary ? { summary } : {}),
      ...(title ? { title } : {}),
      ...(updateTime ? { updateTime } : {}),
    },
  };
}

export function resolveCandidateDaemons(injected?: AgyLiveDaemon[]): AgyLiveDaemon[] {
  const raw = injected ? [...injected] : discoverAgyLiveDaemons();
  if (!injected) {
    const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
    const envToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
    if (envAddr && envToken) {
      const match = envAddr.match(/^(?:127\.0\.0\.1|localhost):(\d+)$/i);
      const port = match ? Number.parseInt(match[1], 10) : 0;
      if (port > 0 && port < 65536 && !raw.some((d) => d.httpPort === port)) {
        raw.unshift({
          pid: process.pid,
          httpPort: port,
          csrfToken: envToken,
          sourceDir: "env",
        });
      }
    }
  }
  // Deduplicate by httpPort while keeping first occurrence
  const seenPorts = new Set<number>();
  const unique: AgyLiveDaemon[] = [];
  for (const d of raw) {
    if (!d || !Number.isInteger(d.httpPort) || d.httpPort <= 0 || !d.csrfToken) continue;
    if (seenPorts.has(d.httpPort)) continue;
    seenPorts.add(d.httpPort);
    unique.push(d);
  }
  return unique;
}

interface ConversationServiceCallOutcome {
  data: Record<string, any> | null;
  transportError: boolean;
}

/**
 * Calls Antigravity official Connect HTTP+JSON product.v1.ConversationService endpoint.
 * Security invariant: daemon.csrfToken is strictly sent over localhost headers and NEVER logged or returned.
 */
async function callConversationServiceDetailed(
  daemon: AgyLiveDaemon,
  method: "ListConversations" | "GetConversation" | "CreateConversation",
  body: Record<string, unknown>,
  opts?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<ConversationServiceCallOutcome> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_AGY_RPC_TIMEOUT_MS;
  try {
    const res = await fetchFn(
      `http://127.0.0.1:${daemon.httpPort}${CONVERSATION_SERVICE_PREFIX}/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": daemon.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      return { data: null, transportError: res.status >= 500 };
    }
    const data = await res.json().catch(() => null);
    return {
      data: data && typeof data === "object" ? (data as Record<string, any>) : null,
      transportError: false,
    };
  } catch {
    return { data: null, transportError: true };
  }
}

async function callConversationService(
  daemon: AgyLiveDaemon,
  method: "ListConversations" | "GetConversation" | "CreateConversation",
  body: Record<string, unknown>,
  opts?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<Record<string, any> | null> {
  const outcome = await callConversationServiceDetailed(daemon, method, body, opts);
  return outcome.data;
}

async function runWithConcurrencyLimit<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number,
): Promise<void> {
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < tasks.length) {
      const idx = cursor++;
      await tasks[idx]().catch(() => {});
    }
  }
  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

export async function probeAgyConversationOnDaemon(
  daemon: AgyLiveDaemon,
  nativeId: string,
  opts?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<AgyLiveConversationState | null> {
  const data = await callConversationService(
    daemon,
    "GetConversation",
    { conversationId: nativeId },
    opts,
  );
  if (!data) return null;
  const parsed = parseConversationRecord(data);
  return parsed ? parsed.state : null;
}

function mergeConversationState(
  map: Map<string, AgyLiveConversationState>,
  id: string,
  incoming: AgyLiveConversationState,
): void {
  const existing = map.get(id);
  if (!existing) {
    map.set(id, incoming);
    return;
  }
  const nextPrio = runStatePriority(incoming.runState);
  const prevPrio = runStatePriority(existing.runState);
  const nextTs = incoming.updateTime ? Date.parse(incoming.updateTime) : 0;
  const prevTs = existing.updateTime ? Date.parse(existing.updateTime) : 0;
  if (nextPrio > prevPrio || (nextPrio === prevPrio && nextTs > prevTs)) {
    map.set(id, {
      ...existing,
      ...incoming,
    });
  }
}

/**
 * Concurrently queries all live local Antigravity daemons via product.v1.ConversationService.
 * Uses GetConversation targeted probing when candidateIds are provided (fast & contention-free across
 * multiple daemons), or ListConversations otherwise. Enforces a strict 1500ms timeout and degrades silently.
 */
export async function fetchAgyLiveStates(
  opts?: AgyRpcOptions,
): Promise<Map<string, AgyLiveConversationState>> {
  const result = new Map<string, AgyLiveConversationState>();
  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) return result;

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_AGY_RPC_TIMEOUT_MS;

  if (Array.isArray(opts?.candidateIds) && opts.candidateIds.length > 0) {
    const uniqueIds = [...new Set(opts.candidateIds.map((id) => id.trim()).filter(Boolean))].slice(0, 12);
    const failedPorts = new Set<number>();
    const tasks: Array<() => Promise<void>> = [];
    for (const id of uniqueIds) {
      for (const daemon of daemons) {
        tasks.push(async () => {
          if (failedPorts.has(daemon.httpPort)) return;
          const outcome = await callConversationServiceDetailed(
            daemon,
            "GetConversation",
            { conversationId: id },
            { fetchFn: opts?.fetchFn, timeoutMs },
          );
          if (outcome.transportError) {
            failedPorts.add(daemon.httpPort);
            return;
          }
          if (!outcome.data) return;
          const parsed = parseConversationRecord(outcome.data);
          if (parsed) mergeConversationState(result, id, parsed.state);
        });
      }
    }
    await runWithConcurrencyLimit(tasks, MAX_AGY_RPC_CONCURRENCY);
    return result;
  }

  const pageSize = Math.min(Math.max(opts?.pageSize ?? 50, 1), 100);
  const includeArchived = opts?.includeArchived === true;
  const failedPorts = new Set<number>();

  await runWithConcurrencyLimit(
    daemons.map((daemon) => async () => {
      if (failedPorts.has(daemon.httpPort)) return;
      const outcome = await callConversationServiceDetailed(
        daemon,
        "ListConversations",
        { pageSize, includeArchived },
        { fetchFn: opts?.fetchFn, timeoutMs },
      );
      if (outcome.transportError) {
        failedPorts.add(daemon.httpPort);
        return;
      }
      if (!outcome.data) return;
      const conversations = Array.isArray(outcome.data.conversations) ? outcome.data.conversations : [];
      for (const rawConv of conversations) {
        const parsed = parseConversationRecord(rawConv);
        if (!parsed) continue;
        mergeConversationState(result, parsed.id, parsed.state);
      }
    }),
    MAX_AGY_RPC_CONCURRENCY,
  );

  return result;
}

/**
 * Queries live state of a single Antigravity conversation across active local daemons.
 */
export async function getAgyConversationState(
  nativeId: string,
  opts?: AgyRpcOptions,
): Promise<AgyLiveConversationState | null> {
  const trimmed = nativeId.trim();
  if (!trimmed) return null;
  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) return null;

  const settled = await Promise.allSettled(
    daemons.map((daemon) =>
      probeAgyConversationOnDaemon(daemon, trimmed, {
        fetchFn: opts?.fetchFn,
        timeoutMs: opts?.timeoutMs ?? DEFAULT_AGY_RPC_TIMEOUT_MS,
      }),
    ),
  );

  let best: AgyLiveConversationState | null = null;
  for (const entry of settled) {
    if (entry.status !== "fulfilled" || !entry.value) continue;
    if (!best) {
      best = entry.value;
      continue;
    }
    const nextPrio = runStatePriority(entry.value.runState);
    const prevPrio = runStatePriority(best.runState);
    const nextTs = entry.value.updateTime ? Date.parse(entry.value.updateTime) : 0;
    const prevTs = best.updateTime ? Date.parse(best.updateTime) : 0;
    if (nextPrio > prevPrio || (nextPrio === prevPrio && nextTs > prevTs)) {
      best = entry.value;
    }
  }
  return best;
}

/**
 * Creates a new Antigravity conversation on an active local daemon via product.v1.ConversationService/CreateConversation.
 */
export async function createAgyConversation(
  params: {
    title?: string;
    model?: string;
    tags?: string[];
    projectId?: string;
    environmentId?: string;
    prompt?: string;
  },
  opts?: AgyRpcOptions,
): Promise<{ id: string; state: AgyLiveConversationState } | null> {
  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) return null;

  const body: Record<string, unknown> = {};
  if (params.title) body.title = params.title;
  if (params.model) body.model = params.model;
  if (Array.isArray(params.tags) && params.tags.length > 0) body.tags = params.tags;
  if (params.projectId) body.projectId = params.projectId;
  if (params.environmentId && params.projectId) body.environmentId = params.environmentId;
  if (params.prompt && params.prompt.trim()) {
    body.prompt = [{ text: params.prompt.trim() }];
  }

  for (const daemon of daemons) {
    const data = await callConversationService(daemon, "CreateConversation", body, {
      fetchFn: opts?.fetchFn,
      timeoutMs: opts?.timeoutMs ?? DEFAULT_AGY_RPC_TIMEOUT_MS,
    });
    if (!data) continue;
    const parsed = parseConversationRecord(data);
    if (parsed) return parsed;
  }
  return null;
}

export {
  buildAgyAskQuestionInteractionPayload,
  buildAgyUserInteractionPayload,
  executeAgyAskQuestionInteraction,
  executeAgyUserInteraction,
  getAgyCascadeTrajectory,
  getAgyPendingInteraction,
  isMatchingAgyInteractionId,
  matchAgyOptionId,
  parseAgyTrajectoryAskQuestionStatus,
  parseAgyTrajectoryInteractionStatus,
  respondAgyAskQuestionInteraction,
  respondAgyUserInteraction,
  type AgyAskQuestionInteractResult,
  type AgyAskQuestionItem,
  type AgyAskQuestionOption,
  type AgyAskQuestionResponseItem,
  type AgyCascadeTrajectory,
  type AgyHandleUserInteractionBody,
  type AgyInteractionType,
  type AgyPendingResolvedDetail,
  type AgyPendingWaitingDetail,
  type AgyTrajectoryAskQuestionStatus,
  type AgyTrajectoryInteractionStatus,
  type AgyTrajectoryStep,
  type AgyUserInteractionResult,
  type RespondAgyAskQuestionFn,
  type RespondAgyUserInteractionFn,
} from "./agy-interact";
