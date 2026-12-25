import { existsSync } from "node:fs";
import { readSessionRuntimeHintFast } from "../sessions/indexer";
import { firstLine } from "../sessions/parser-utils";
import { SESSION_PARSERS } from "../sessions/registry";
import { isVirtualSourcePath, resolvePhysicalSourcePath } from "../sessions/sqlite-source";
import type {
  LastTurnSummary,
  LiveSessionRecord,
  LiveSessionStatus,
  NativeSessionSource,
  PendingInteraction,
  SessionRuntimeHint,
  UnifiedSession,
} from "../sessions/types";
import type { AgyLiveConversationState, AgyTrajectoryAskQuestionStatus } from "./agy-rpc";
import { resolveGitRepoInfo } from "./config";
import { extractLiveMeta, isLiveRecordAlive, normalizeHookClientSource } from "./hook-events";
import { readPendingInteraction, type InteractionBridgeRecord } from "./interaction-bridge";
import {
  detectRunningDesktopIdes,
  isDshSessionLocked,
  resolveManagedPtySocket,
} from "./live-probe";
import { stripInternalModelPrefixes } from "./protocol";

export const ACTIVE_HINT_WINDOW_MS = 2 * 60_000;
const AGY_SCHEDULE_HINT_WINDOW_MS = 30 * 60_000;
const IDE_ONLINE_WINDOW_MS = 30 * 60_000;
const MAX_ACTIVE_HINT_PARSE_PER_LIST = 20;
const MAX_AGY_TRAJECTORY_CHECK_PER_LIST = 6;

function sanitizeDisplayModel(model?: string): string | undefined {
  return stripInternalModelPrefixes(model);
}

const ALWAYS_IDE_SOURCES = new Set<string>([
  "workbuddy",
  "dsh-tako",
  "cursor",
  "vscode",
  "cline",
  "roo",
  "windsurf",
]);
const PROCESS_TRACKED_IDE_SOURCES = new Set<string>([
  "cursor",
  "vscode",
  "cline",
  "roo",
  "windsurf",
]);
const EXTENSION_HOST_IDES = ["vscode", "cursor", "windsurf", "traex"] as const;

export function isTraeCliSessionPath(sourcePath: string): boolean {
  if (!sourcePath) return false;
  if (isVirtualSourcePath(sourcePath)) return false;
  if (/[\\/]\.trae[\\/]sessions[\\/]/i.test(sourcePath)) return true;
  if (/(?:^|[\\/])Trae(?:\sCN)?[\\/]User[\\/]/i.test(sourcePath)) return false;
  return sourcePath.toLowerCase().endsWith(".jsonl");
}

function isTraeDesktopSession(session: UnifiedSession): boolean {
  return session.source === "traex" && !isTraeCliSessionPath(session.sourcePath);
}

/**
 * Infers the exact host IDE (`vscode` / `cursor` / `windsurf` / `traex`) for a Cline or
 * Roo Code task path so offline/online host checks never cross-contaminate across IDEs.
 */
export function inferClineHostIdeFromPath(sourcePath: string): NativeSessionSource | undefined {
  if (!sourcePath) return undefined;
  if (/(?:^|[\\/])Cursor[\\/]User[\\/]globalStorage[\\/]/i.test(sourcePath)) return "cursor";
  if (/(?:^|[\\/])Code(?:\s-\sInsiders)?[\\/]User[\\/]globalStorage[\\/]/i.test(sourcePath)) {
    return "vscode";
  }
  if (/(?:^|[\\/])Windsurf[\\/]User[\\/]globalStorage[\\/]/i.test(sourcePath)) return "windsurf";
  if (/(?:^|[\\/])Trae(?:\sCN)?[\\/]User[\\/]globalStorage[\\/]/i.test(sourcePath)) return "traex";
  return undefined;
}

function isProcessTrackedIdeSession(session: UnifiedSession): boolean {
  return PROCESS_TRACKED_IDE_SOURCES.has(session.source) || isTraeDesktopSession(session);
}

function isHostIdeOnline(session: UnifiedSession, runningIdes?: ReadonlySet<string>): boolean {
  if (!runningIdes || runningIdes.size === 0) return false;
  if (session.source === "cline" || session.source === "roo") {
    const exactHost = inferClineHostIdeFromPath(session.sourcePath);
    if (exactHost) return runningIdes.has(exactHost);
    return EXTENSION_HOST_IDES.some((host) => runningIdes.has(host));
  }
  if (isTraeDesktopSession(session)) {
    return runningIdes.has("traex");
  }
  if (ALWAYS_IDE_SOURCES.has(session.source)) {
    return runningIdes.has(session.source);
  }
  return false;
}

export interface MeshSessionView {
  sessionId: string;
  nativeId: string;
  client: string;
  formFactor: "cli" | "ide";
  status: LiveSessionStatus;
  title?: string;
  cwd?: string;
  gitOrg?: string;
  gitRepo?: string;
  gitBranch?: string;
  model?: string;
  updatedAt: number;
  preview: string;
  isSelf?: boolean;
  capabilities: string[];
  currentActivity?: string;
  pendingInteraction?: PendingInteraction;
  lastTurnSummary?: LastTurnSummary;
}

export function synthesizeLiveOnlySession(live: LiveSessionRecord): UnifiedSession {
  const colonIdx = live.sessionKey.indexOf(":");
  const sourceStr =
    colonIdx > 0 ? live.sessionKey.slice(0, colonIdx) : normalizeHookClientSource(live.clientId);
  const nativeId = colonIdx > 0 ? live.sessionKey.slice(colonIdx + 1) : live.sessionKey;
  const meta = extractLiveMeta(live);
  const metaTitle =
    typeof live.meta?.title === "string" && live.meta.title.trim()
      ? live.meta.title.trim()
      : undefined;
  return {
    key: live.sessionKey,
    nativeId,
    source: sourceStr as NativeSessionSource,
    title: metaTitle ?? meta.pendingInteraction?.summary ?? meta.currentActivity,
    cwd: live.cwd,
    updatedAt: live.heartbeatAt,
    model: meta.model,
    userMessageCount: 0,
    assistantMessageCount: 0,
    preview: meta.currentActivity ?? meta.pendingInteraction?.summary ?? metaTitle ?? "",
    sourcePath: "",
    resumeCapability:
      sourceStr === "claude" ||
      sourceStr === "agy" ||
      sourceStr === "codex" ||
      sourceStr === "grok" ||
      sourceStr === "pi"
        ? "direct"
        : "unsupported",
  };
}

export function resolveSessionRuntimeState(params: {
  session: UnifiedSession;
  live?: LiveSessionRecord;
  agyState?: AgyLiveConversationState | null;
  agyTrajectoryInteraction?: AgyTrajectoryAskQuestionStatus | null;
  runtimeHint?: SessionRuntimeHint;
  bridgeRecord?: InteractionBridgeRecord | null;
  hasAgyDaemon: boolean;
  wbPort?: number;
  runningIdes?: ReadonlySet<string>;
  fileMtimeMs?: number;
  gitBranchFromFs?: string;
  takoHome?: string;
}): {
  status: LiveSessionStatus;
  formFactor: "cli" | "ide";
  capabilities: string[];
  currentActivity?: string;
  pendingInteraction?: PendingInteraction;
  lastTurnSummary?: LastTurnSummary;
  gitBranch?: string;
} {
  const {
    session,
    live,
    agyState,
    agyTrajectoryInteraction,
    runtimeHint,
    bridgeRecord,
    hasAgyDaemon,
    wbPort,
    runningIdes,
    fileMtimeMs,
    gitBranchFromFs,
    takoHome,
  } = params;

  const liveAlive = isLiveRecordAlive(live);
  const liveMeta = liveAlive ? extractLiveMeta(live) : {};
  const capabilities: string[] = [];

  const effectiveHasAgyDaemon =
    hasAgyDaemon || Boolean(agyState) || Boolean(agyTrajectoryInteraction);
  if (session.source === "agy" && effectiveHasAgyDaemon) {
    capabilities.push("local_rpc");
  }
  if (resolveManagedPtySocket(session.key, takoHome)) {
    capabilities.push("pty_socket");
  }
  if (
    session.resumeCapability === "direct" ||
    session.source === "workbuddy" ||
    (session.source === "traex" && isTraeCliSessionPath(session.sourcePath))
  ) {
    capabilities.push("headless_resume");
  }

  const formFactor: "cli" | "ide" =
    live?.formFactor ??
    (ALWAYS_IDE_SOURCES.has(session.source) ||
    isTraeDesktopSession(session) ||
    /[\\/]\.gemini[\\/]antigravity[\\/]brain[\\/]/i.test(session.sourcePath)
      ? "ide"
      : "cli");

  const hostIdeRunning = isHostIdeOnline(session, runningIdes);
  const confirmedHostIdeOffline =
    runningIdes !== undefined &&
    isProcessTrackedIdeSession(session) &&
    !hostIdeRunning &&
    !liveAlive &&
    bridgeRecord?.status !== "pending";

  const confirmedAgyOffline =
    session.source === "agy" &&
    !effectiveHasAgyDaemon &&
    !liveAlive &&
    bridgeRecord?.status !== "pending";

  const fallbackPending =
    liveMeta.pendingInteraction ??
    (confirmedHostIdeOffline || confirmedAgyOffline ? undefined : runtimeHint?.pendingInteraction);

  let pendingInteraction: PendingInteraction | undefined;
  if (bridgeRecord?.status === "pending") {
    pendingInteraction = bridgeRecord.interaction;
  } else if (session.source === "agy" && agyTrajectoryInteraction?.state === "waiting") {
    pendingInteraction = agyTrajectoryInteraction.pendingInteraction;
  } else if (session.source === "agy" && agyTrajectoryInteraction?.state === "resolved") {
    pendingInteraction = undefined;
  } else {
    pendingInteraction = fallbackPending;
  }

  if (pendingInteraction?.canRespondRemotely) {
    capabilities.push("remote_interact");
  }

  const now = Date.now();
  const isFreshForInFlight =
    fileMtimeMs !== undefined
      ? now - fileMtimeMs < ACTIVE_HINT_WINDOW_MS
      : now - session.updatedAt < ACTIVE_HINT_WINDOW_MS;

  let status: LiveSessionStatus;
  if (pendingInteraction) {
    status = "waiting_approval";
  } else if (session.source === "agy" && agyState) {
    if (
      agyState.runState === "RUN_STATE_RUNNING" ||
      agyState.runState === "RUN_STATE_CANCELLING" ||
      runtimeHint?.hasActiveBackgroundTask
    ) {
      status = "running";
    } else {
      status = "idle_online";
    }
  } else if (liveAlive && live) {
    // Never leak a stale `waiting_approval` from live_sessions once pendingInteraction has been cleared
    // (e.g., AGY trajectory confirmed RESOLVED/CANCELED).
    status =
      live.status === "waiting_approval"
        ? runtimeHint?.inFlightActivity && isFreshForInFlight
          ? "running"
          : "idle_online"
        : live.status;
  } else if (confirmedHostIdeOffline) {
    status = "offline_resumable";
  } else if (session.source !== "agy" && runtimeHint?.hasActiveBackgroundTask && isFreshForInFlight) {
    status = "running";
  } else if (session.source === "agy" && !effectiveHasAgyDaemon) {
    // Antigravity daemon is not running; never falsely keep dead/orphaned background timers marked running
    status = "offline_resumable";
  } else if (runtimeHint?.inFlightActivity && isFreshForInFlight && (session.source !== "agy" || effectiveHasAgyDaemon)) {
    status = "running";
  } else if (session.source === "dsh-tako" && isDshSessionLocked(session.sourcePath)) {
    status = "idle_online";
  } else if (session.source === "workbuddy" && wbPort && now - session.updatedAt < IDE_ONLINE_WINDOW_MS) {
    status = "idle_online";
  } else if (session.source === "agy" && effectiveHasAgyDaemon && now - session.updatedAt < 15 * 60_000) {
    status = "idle_online";
  } else if (hostIdeRunning && now - session.updatedAt < IDE_ONLINE_WINDOW_MS) {
    status = "idle_online";
  } else {
    status = "offline_resumable";
  }

  let currentActivity: string | undefined;
  if (status === "waiting_approval") {
    currentActivity = pendingInteraction?.summary
      ? `等待确认: ${pendingInteraction.summary}`
      : liveMeta.currentActivity;
  } else if (status === "running") {
    currentActivity =
      liveMeta.currentActivity ??
      runtimeHint?.inFlightActivity ??
      (agyState?.runState === "RUN_STATE_CANCELLING"
        ? "正在取消..."
        : agyState?.runState === "RUN_STATE_RUNNING"
          ? "正在运行"
          : undefined);
  }

  let lastTurnSummary: LastTurnSummary | undefined;
  if (liveMeta.lastTurnSummary && runtimeHint?.lastTurnSummary) {
    lastTurnSummary =
      liveMeta.lastTurnSummary.completedAt >= runtimeHint.lastTurnSummary.completedAt
        ? liveMeta.lastTurnSummary
        : runtimeHint.lastTurnSummary;
  } else {
    lastTurnSummary = liveMeta.lastTurnSummary ?? runtimeHint?.lastTurnSummary;
  }
  if (
    session.source === "agy" &&
    agyTrajectoryInteraction?.state === "resolved" &&
    lastTurnSummary?.stopReason === "waiting_approval"
  ) {
    const rawLast = agyTrajectoryInteraction.lastAskStatus ?? "";
    const resolvedStopReason = /CANCEL|INTERRUPT|HALT/i.test(rawLast)
      ? "cancelled"
      : /ERROR|FAIL/i.test(rawLast)
        ? "error"
        : "completed";
    lastTurnSummary = { ...lastTurnSummary, stopReason: resolvedStopReason };
  }

  const gitBranch = runtimeHint?.gitBranch ?? liveMeta.gitBranch ?? gitBranchFromFs;

  return {
    status,
    formFactor,
    capabilities,
    ...(currentActivity ? { currentActivity } : {}),
    ...(pendingInteraction ? { pendingInteraction } : {}),
    ...(lastTurnSummary ? { lastTurnSummary } : {}),
    ...(gitBranch ? { gitBranch } : {}),
  };
}

export async function buildMeshSessionViews(opts: {
  sessions: UnifiedSession[];
  liveMap: Map<string, LiveSessionRecord>;
  agyLiveStates: Map<string, AgyLiveConversationState>;
  hasAgyDaemon: boolean;
  hasCustomAgyPendingInteraction?: boolean;
  getAgyPendingInteraction?: (nativeId: string) => Promise<AgyTrajectoryAskQuestionStatus | null>;
  wbPort?: number;
  runningIdes?: ReadonlySet<string>;
  selfSessionKey?: string;
  clientFilter?: string;
  cwdFilter?: string;
  statusFilter?: LiveSessionStatus;
  query?: string;
  limit: number;
  takoHome?: string;
}): Promise<MeshSessionView[]> {
  const now = Date.now();
  const runningIdes = opts.runningIdes ?? detectRunningDesktopIdes();
  const candidates: Array<{
    session: UnifiedSession;
    live?: LiveSessionRecord;
    agyState?: AgyLiveConversationState;
    effectiveUpdatedAt: number;
    needsTailHint: boolean;
    needsBridgeCheck: boolean;
  }> = [];

  for (const s of opts.sessions) {
    if (opts.clientFilter && s.source !== opts.clientFilter) continue;
    if (opts.cwdFilter && !(s.cwd ?? "").toLowerCase().includes(opts.cwdFilter)) continue;
    const agyState = s.source === "agy" ? opts.agyLiveStates.get(s.nativeId) : undefined;
    const agyUpdateMs = agyState?.updateTime ? Date.parse(agyState.updateTime) : 0;
    const effectiveUpdatedAt =
      Number.isFinite(agyUpdateMs) && agyUpdateMs > s.updatedAt ? agyUpdateMs : s.updatedAt;
    const effectiveTitle =
      s.title ?? agyState?.title ?? (agyState?.summary ? firstLine(agyState.summary) : undefined);

    if (opts.query) {
      const hay = `${effectiveTitle ?? ""} ${s.preview ?? ""} ${s.projectName ?? ""} ${s.cwd ?? ""}`.toLowerCase();
      if (!hay.includes(opts.query)) continue;
    }

    const live = opts.liveMap.get(s.key);
    const liveAlive = isLiveRecordAlive(live);
    const hintWindowMs =
      s.source === "agy"
        ? AGY_SCHEDULE_HINT_WINDOW_MS
        : (s.source === "cline" || s.source === "roo") && isHostIdeOnline(s, runningIdes)
          ? IDE_ONLINE_WINDOW_MS
          : ACTIVE_HINT_WINDOW_MS;
    const isRecent = now - effectiveUpdatedAt < hintWindowMs;
    const hasLiveState =
      liveAlive ||
      Boolean(
        agyState &&
          (agyState.runState !== "RUN_STATE_IDLE" ||
            (Number.isFinite(agyUpdateMs) && now - agyUpdateMs < hintWindowMs)),
      );

    candidates.push({
      session: effectiveTitle && effectiveTitle !== s.title ? { ...s, title: effectiveTitle } : s,
      live,
      agyState,
      effectiveUpdatedAt,
      needsTailHint: Boolean(s.sourcePath && (isRecent || hasLiveState)),
      needsBridgeCheck: Boolean(liveAlive),
    });
  }

  candidates.sort((a, b) => b.effectiveUpdatedAt - a.effectiveUpdatedAt);

  const hintMap = new Map<string, { runtimeHint?: SessionRuntimeHint; mtimeMs: number }>();
  const bridgeMap = new Map<string, InteractionBridgeRecord | null>();
  await Promise.all([
    ...candidates
      .filter((c) => c.needsTailHint)
      .slice(0, MAX_ACTIVE_HINT_PARSE_PER_LIST)
      .map(async (c) => {
        const parser = SESSION_PARSERS[c.session.source];
        const physicalPath = c.session.sourcePath
          ? resolvePhysicalSourcePath(c.session.sourcePath)
          : "";
        if (!parser || !c.session.sourcePath || !existsSync(physicalPath)) return;
        const fast = await readSessionRuntimeHintFast(c.session.source, c.session.sourcePath, parser);
        if (fast) hintMap.set(c.session.key, fast);
      }),
    ...candidates
      .filter((c) => c.needsBridgeCheck)
      .slice(0, MAX_ACTIVE_HINT_PARSE_PER_LIST)
      .map(async (c) => {
        bridgeMap.set(c.session.key, await readPendingInteraction(c.session.key, opts.takoHome));
      }),
  ]);

  // Targeted GetCascadeTrajectory verification: ONLY probe AGY sessions with a pendingInteraction
  // candidate or an actively running daemon turn (never spam offline historical AGY sessions).
  const agyInteractionMap = new Map<string, AgyTrajectoryAskQuestionStatus | null>();
  if (opts.getAgyPendingInteraction && (opts.hasAgyDaemon || opts.hasCustomAgyPendingInteraction)) {
    const agyVerifyTargets = candidates
      .filter((c) => {
        if (c.session.source !== "agy") return false;
        const hintPending = hintMap.get(c.session.key)?.runtimeHint?.pendingInteraction;
        const livePending = isLiveRecordAlive(c.live) ? extractLiveMeta(c.live).pendingInteraction : undefined;
        return Boolean(hintPending || livePending || c.agyState?.runState === "RUN_STATE_RUNNING");
      })
      .slice(0, MAX_AGY_TRAJECTORY_CHECK_PER_LIST);
    if (agyVerifyTargets.length > 0) {
      await Promise.all(
        agyVerifyTargets.map(async (c) => {
          const liveInteraction = await opts.getAgyPendingInteraction!(c.session.nativeId).catch(() => null);
          if (liveInteraction) agyInteractionMap.set(c.session.key, liveInteraction);
        }),
      );
    }
  }

  const gitCache = new Map<string, ReturnType<typeof resolveGitRepoInfo>>();
  const getGitInfo = (cwd?: string) => {
    if (!cwd) return {};
    let cached = gitCache.get(cwd);
    if (!cached) {
      cached = resolveGitRepoInfo(cwd);
      gitCache.set(cwd, cached);
    }
    return cached;
  };

  const views: MeshSessionView[] = [];
  for (const c of candidates) {
    const s = c.session;
    const gitInfo = getGitInfo(s.cwd);
    const hintEntry = hintMap.get(s.key);
    const resolved = resolveSessionRuntimeState({
      session: s,
      live: c.live,
      agyState: c.agyState,
      agyTrajectoryInteraction: agyInteractionMap.get(s.key),
      runtimeHint: hintEntry?.runtimeHint,
      bridgeRecord: bridgeMap.get(s.key),
      hasAgyDaemon: opts.hasAgyDaemon,
      wbPort: opts.wbPort,
      runningIdes,
      fileMtimeMs: hintEntry?.mtimeMs,
      gitBranchFromFs: gitInfo.gitBranch,
      takoHome: opts.takoHome,
    });
    if (opts.statusFilter && resolved.status !== opts.statusFilter) continue;
    const rawModel = s.model ?? resolved.lastTurnSummary?.model;
    let sanitizedLastTurnSummary = resolved.lastTurnSummary;
    if (sanitizedLastTurnSummary && sanitizedLastTurnSummary.model !== undefined) {
      const cleanSummaryModel = sanitizeDisplayModel(sanitizedLastTurnSummary.model);
      const { model: _rawSummaryModel, ...restSummary } = sanitizedLastTurnSummary;
      sanitizedLastTurnSummary = {
        ...restSummary,
        ...(cleanSummaryModel ? { model: cleanSummaryModel } : {}),
      };
    }
    views.push({
      sessionId: s.key,
      nativeId: s.nativeId,
      client: s.source,
      formFactor: resolved.formFactor,
      status: resolved.status,
      title: s.title,
      cwd: s.cwd,
      gitOrg: gitInfo.gitOrg,
      gitRepo: gitInfo.gitRepo,
      ...(resolved.gitBranch ? { gitBranch: resolved.gitBranch } : {}),
      model: sanitizeDisplayModel(rawModel),
      updatedAt: c.effectiveUpdatedAt,
      preview: s.preview,
      ...(opts.selfSessionKey === s.key ? { isSelf: true } : {}),
      capabilities: resolved.capabilities,
      ...(resolved.currentActivity ? { currentActivity: resolved.currentActivity } : {}),
      ...(resolved.pendingInteraction ? { pendingInteraction: resolved.pendingInteraction } : {}),
      ...(sanitizedLastTurnSummary ? { lastTurnSummary: sanitizedLastTurnSummary } : {}),
    });
    if (views.length >= opts.limit) break;
  }
  return views;
}
