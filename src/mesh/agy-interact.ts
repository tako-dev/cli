import { resolveCandidateDaemons, type AgyRpcOptions } from "./agy-rpc";
import type { AgyLiveDaemon } from "./live-probe";
import type { InteractionAnswers, InteractionDecision, MeshSessionInteractResult } from "./protocol";
import {
  buildAgyAskQuestionInteractionPayload,
  buildAgyUserInteractionPayload,
  collectAgyWaitingInteractions,
  isMatchingAgyInteractionId,
  matchAgyOptionId,
  parseAgyTrajectoryAskQuestionStatus,
  parseAgyTrajectoryInteractionStatus,
  type AgyAskQuestionItem,
  type AgyAskQuestionOption,
  type AgyAskQuestionResponseItem,
  type AgyHandleUserInteractionBody,
  type AgyInteractionType,
  type AgyPendingResolvedDetail,
  type AgyPendingWaitingDetail,
  type AgyTrajectoryAskQuestionStatus,
  type AgyTrajectoryInteractionStatus,
  type AgyTrajectoryStep,
} from "./agy-interact-payload";

export {
  buildAgyAskQuestionInteractionPayload,
  buildAgyUserInteractionPayload,
  collectAgyWaitingInteractions,
  isMatchingAgyInteractionId,
  matchAgyOptionId,
  parseAgyTrajectoryAskQuestionStatus,
  parseAgyTrajectoryInteractionStatus,
  type AgyAskQuestionItem,
  type AgyAskQuestionOption,
  type AgyAskQuestionResponseItem,
  type AgyHandleUserInteractionBody,
  type AgyInteractionType,
  type AgyPendingResolvedDetail,
  type AgyPendingWaitingDetail,
  type AgyTrajectoryAskQuestionStatus,
  type AgyTrajectoryInteractionStatus,
  type AgyTrajectoryStep,
};

const LANGUAGE_SERVER_SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService";
const DEFAULT_TRAJECTORY_TIMEOUT_MS = 1500;
const DEFAULT_INTERACT_TIMEOUT_MS = 5000;
const MAX_TRAJECTORY_CONCURRENCY = 6;

export interface AgyCascadeTrajectory {
  daemon: AgyLiveDaemon;
  trajectoryId: string;
  steps: AgyTrajectoryStep[];
  waitingItems: AgyPendingWaitingDetail[];
  status: AgyTrajectoryInteractionStatus;
}

export interface AgyUserInteractionResult {
  ok: boolean;
  driver?: "local_rpc";
  resolved?: boolean;
  interactionId?: string;
  stepIndex?: number;
  interactionType?: AgyInteractionType;
  reason?:
    | "no_daemon"
    | "trajectory_not_found"
    | "not_waiting"
    | "interaction_id_mismatch"
    | "invalid_input"
    | "unsupported"
    | "rpc_error";
  error?: string;
}

export type AgyAskQuestionInteractResult = AgyUserInteractionResult;

export type RespondAgyUserInteractionFn = (params: {
  nativeId: string;
  action: "approve" | "reject" | "answer";
  interactionId?: string;
  answers?: InteractionAnswers;
  message?: string;
}) => Promise<AgyUserInteractionResult>;

export type RespondAgyAskQuestionFn = RespondAgyUserInteractionFn;

async function callLanguageServerMethod(
  daemon: AgyLiveDaemon,
  method: "GetCascadeTrajectory" | "HandleCascadeUserInteraction",
  body: Record<string, unknown>,
  opts?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<{ ok: boolean; status: number; data: Record<string, any> | null; errorText?: string }> {
  const fetchFn = opts?.fetchFn ?? fetch;
  const timeoutMs =
    opts?.timeoutMs ??
    (method === "HandleCascadeUserInteraction"
      ? DEFAULT_INTERACT_TIMEOUT_MS
      : DEFAULT_TRAJECTORY_TIMEOUT_MS);
  try {
    const res = await fetchFn(
      `http://127.0.0.1:${daemon.httpPort}${LANGUAGE_SERVER_SERVICE_PREFIX}/${method}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-codeium-csrf-token": daemon.csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!res.ok) {
      let errText: string | undefined;
      try {
        const raw = (await res.text()).trim();
        if (raw) errText = raw.slice(0, 200);
      } catch {}
      return { ok: false, status: res.status, data: null, errorText: errText };
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: true,
      status: res.status,
      data: data && typeof data === "object" ? (data as Record<string, any>) : {},
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      errorText: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runProbesBounded<T>(tasks: Array<() => Promise<T>>, concurrency: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < tasks.length) {
      const idx = cursor++;
      results[idx] = await tasks[idx]();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, concurrency), tasks.length) }, () => worker()),
  );
  return results;
}

function trajectoryPriority(status: AgyTrajectoryInteractionStatus): number {
  if (status.state === "waiting") return 3;
  return status.stepsCount > 0 ? 2 : 1;
}

/**
 * Concurrently queries active local Antigravity daemons via
 * `exa.language_server_pb.LanguageServerService/GetCascadeTrajectory`.
 */
export async function getAgyCascadeTrajectory(
  nativeId: string,
  opts?: AgyRpcOptions & { preferredStepIndex?: number; preferredInteractionId?: string },
): Promise<AgyCascadeTrajectory | null> {
  const trimmed = nativeId.trim();
  if (!trimmed) return null;
  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) return null;

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TRAJECTORY_TIMEOUT_MS;
  const preferred = opts?.preferredInteractionId ?? opts?.preferredStepIndex;
  const candidates = await runProbesBounded(
    daemons.map((daemon) => async (): Promise<AgyCascadeTrajectory | null> => {
      const outcome = await callLanguageServerMethod(
        daemon,
        "GetCascadeTrajectory",
        { cascadeId: trimmed },
        { fetchFn: opts?.fetchFn, timeoutMs },
      );
      if (!outcome.ok || !outcome.data) return null;
      const rawTraj =
        outcome.data.trajectory && typeof outcome.data.trajectory === "object"
          ? (outcome.data.trajectory as Record<string, any>)
          : outcome.data;
      const rawId = rawTraj.trajectoryId ?? rawTraj.trajectory_id;
      const trajectoryId = typeof rawId === "string" ? rawId.trim() : "";
      const steps = Array.isArray(rawTraj.steps) ? (rawTraj.steps as AgyTrajectoryStep[]) : null;
      if (!trajectoryId || !steps) return null;
      const { waitingItems } = collectAgyWaitingInteractions(daemon, trajectoryId, steps);
      const status = parseAgyTrajectoryInteractionStatus(daemon, trajectoryId, steps, preferred);
      return { daemon, trajectoryId, steps, waitingItems, status };
    }),
    MAX_TRAJECTORY_CONCURRENCY,
  );

  const scoreItem = (item: AgyCascadeTrajectory): number => {
    if (
      opts?.preferredInteractionId &&
      item.waitingItems.some((w) => isMatchingAgyInteractionId(opts.preferredInteractionId, w, item.steps))
    ) {
      return 4;
    }
    return trajectoryPriority(item.status);
  };

  let best: AgyCascadeTrajectory | null = null;
  for (const item of candidates) {
    if (!item) continue;
    if (!best) {
      best = item;
      continue;
    }
    const nextPrio = scoreItem(item);
    const prevPrio = scoreItem(best);
    if (nextPrio > prevPrio || (nextPrio === prevPrio && item.steps.length > best.steps.length)) {
      best = item;
    }
  }
  return best;
}

export async function getAgyPendingInteraction(
  nativeId: string,
  opts?: AgyRpcOptions,
): Promise<AgyTrajectoryInteractionStatus | null> {
  const traj = await getAgyCascadeTrajectory(nativeId, opts);
  return traj ? traj.status : null;
}

/**
 * Universal Antigravity interaction responder via official
 * `exa.language_server_pb.LanguageServerService/HandleCascadeUserInteraction`.
 * Supports askQuestion, runCommand, permission, filePermission, approvalInteraction, mcp, etc.
 * Never falls back to `SendUserCascadeMessage` when the step is no longer WAITING.
 */
export async function respondAgyUserInteraction(
  params: {
    nativeId: string;
    action: "approve" | "reject" | "answer";
    interactionId?: string;
    answers?: InteractionAnswers;
    message?: string;
  },
  opts?: AgyRpcOptions & { interactTimeoutMs?: number },
): Promise<AgyUserInteractionResult> {
  const trimmedId = params.nativeId.trim();
  if (!trimmedId) {
    return { ok: false, reason: "invalid_input", error: "缺少 Antigravity 会话 ID" };
  }
  if (params.action === "answer") {
    const hasMessage = typeof params.message === "string" && params.message.trim().length > 0;
    const hasAnswers =
      (typeof params.answers === "string" && params.answers.trim().length > 0) ||
      (Array.isArray(params.answers) &&
        params.answers.some((v) =>
          Array.isArray(v)
            ? v.some((item) => String(item ?? "").trim().length > 0)
            : String(v ?? "").trim().length > 0,
        )) ||
      (Boolean(params.answers) &&
        typeof params.answers === "object" &&
        !Array.isArray(params.answers) &&
        Object.values(params.answers).some((v) =>
          Array.isArray(v)
            ? v.some((item) => String(item ?? "").trim().length > 0)
            : String(v ?? "").trim().length > 0,
        ));
    if (!hasAnswers && !hasMessage) {
      return {
        ok: false,
        reason: "invalid_input",
        error: "Answering ask_question requires --answers or --message.",
      };
    }
  }

  const daemons = resolveCandidateDaemons(opts?.daemons);
  if (daemons.length === 0) {
    return {
      ok: false,
      reason: "no_daemon",
      error: "Antigravity 本地服务未运行，无法提交交互响应",
    };
  }

  const traj = await getAgyCascadeTrajectory(trimmedId, {
    ...opts,
    daemons,
    preferredInteractionId: params.interactionId,
  });

  if (!traj) {
    return {
      ok: false,
      reason: "trajectory_not_found",
      error: "未在活跃的 Antigravity 服务中找到该会话，可能已离线，请刷新会话状态",
    };
  }
  if (traj.status.state !== "waiting" || traj.waitingItems.length === 0) {
    return {
      ok: false,
      driver: "local_rpc",
      reason: "not_waiting",
      error: "该交互问题已完成或已取消，请刷新会话状态",
    };
  }

  const matchedWaiting = params.interactionId?.trim()
    ? traj.waitingItems.find((w) => isMatchingAgyInteractionId(params.interactionId, w, traj.steps))
    : traj.status;
  const waiting = matchedWaiting ?? traj.status;
  const authoritativeId = waiting.pendingInteraction.id;
  if (!isMatchingAgyInteractionId(params.interactionId, waiting, traj.steps)) {
    return {
      ok: false,
      driver: "local_rpc",
      reason: "interaction_id_mismatch",
      interactionId: authoritativeId,
      stepIndex: waiting.stepIndex,
      interactionType: waiting.interactionType,
      error: `Interaction ID mismatch: expected '${authoritativeId}', got '${params.interactionId}'.`,
    };
  }

  const built = buildAgyUserInteractionPayload({
    nativeId: trimmedId,
    waiting,
    action: params.action,
    answers: params.answers,
    message: params.message,
  });
  if (!built.ok) {
    return {
      ok: false,
      driver: "local_rpc",
      reason: waiting.pendingInteraction.canRespondRemotely ? "invalid_input" : "unsupported",
      interactionId: authoritativeId,
      stepIndex: waiting.stepIndex,
      interactionType: waiting.interactionType,
      error: built.error,
    };
  }

  const submitRes = await callLanguageServerMethod(
    waiting.daemon,
    "HandleCascadeUserInteraction",
    built.body as unknown as Record<string, unknown>,
    { fetchFn: opts?.fetchFn, timeoutMs: opts?.interactTimeoutMs ?? DEFAULT_INTERACT_TIMEOUT_MS },
  );
  if (!submitRes.ok) {
    const detail =
      submitRes.status > 0 ? `HTTP ${submitRes.status}` : submitRes.errorText || "RPC timeout";
    return {
      ok: false,
      driver: "local_rpc",
      reason: "rpc_error",
      interactionId: authoritativeId,
      stepIndex: waiting.stepIndex,
      interactionType: waiting.interactionType,
      error: `提交 Antigravity 交互响应失败 (${detail})`,
    };
  }

  return {
    ok: true,
    driver: "local_rpc",
    resolved: true,
    interactionId: authoritativeId,
    stepIndex: waiting.stepIndex,
    interactionType: waiting.interactionType,
  };
}

export async function respondAgyAskQuestionInteraction(
  params: {
    nativeId: string;
    action: "answer" | "reject";
    interactionId?: string;
    answers?: InteractionAnswers;
    message?: string;
  },
  opts?: AgyRpcOptions & { interactTimeoutMs?: number },
): Promise<AgyUserInteractionResult> {
  return respondAgyUserInteraction(params, opts);
}

export async function executeAgyUserInteraction(opts: {
  sessionKey: string;
  nativeId: string;
  action: "approve" | "reject" | "answer";
  interactionId?: string;
  answers?: InteractionAnswers;
  message?: string;
  dbPath: string;
  resolvedKey: string;
  respondFn?: RespondAgyUserInteractionFn;
  markCompleted: (dbPath: string, sessionKey: string, decision?: InteractionDecision) => Promise<void>;
}): Promise<MeshSessionInteractResult> {
  const runner = opts.respondFn ?? respondAgyUserInteraction;
  const rpcRes = await runner({
    nativeId: opts.nativeId,
    action: opts.action,
    interactionId: opts.interactionId,
    answers: opts.answers,
    message: opts.message,
  });
  if (rpcRes.ok) {
    await opts.markCompleted(opts.dbPath, opts.resolvedKey, {
      action: opts.action,
      interactionId: rpcRes.interactionId,
    });
    return {
      ok: true,
      sessionId: opts.sessionKey,
      ...(rpcRes.interactionId ? { interactionId: rpcRes.interactionId } : {}),
      action: opts.action,
      driver: "local_rpc",
      resolved: true,
    };
  }
  return {
    ok: false,
    sessionId: opts.sessionKey,
    ...(rpcRes.interactionId
      ? { interactionId: rpcRes.interactionId }
      : opts.interactionId
        ? { interactionId: opts.interactionId }
        : {}),
    action: opts.action,
    ...(rpcRes.driver ? { driver: rpcRes.driver } : {}),
    error: rpcRes.error || "Antigravity 交互响应失败",
  };
}

export const executeAgyAskQuestionInteraction = executeAgyUserInteraction;
