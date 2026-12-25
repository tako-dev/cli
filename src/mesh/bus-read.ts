import { existsSync } from "node:fs";
import { tailIncrementalSessionMessages } from "../sessions/indexer";
import { firstLine } from "../sessions/parser-utils";
import { SESSION_PARSERS } from "../sessions/registry";
import { resolvePhysicalSourcePath } from "../sessions/sqlite-source";
import type {
  LiveSessionRecord,
  LiveSessionStatus,
  UnifiedSession,
} from "../sessions/types";
import { resolveCandidateDaemons, type AgyLiveConversationState, type AgyTrajectoryAskQuestionStatus } from "./agy-rpc";
import { resolveGitRepoInfo } from "./config";
import { isLiveRecordAlive } from "./hook-events";
import { readPendingInteraction } from "./interaction-bridge";
import {
  detectRunningDesktopIdes,
  discoverWorkBuddyLivePort,
  type AgyLiveDaemon,
} from "./live-probe";
import {
  nativeAlignsWithManaged,
  readManagedRunTurns,
  resolveManagedRunAlias,
} from "./managed-runs";
import { formatToolStepText, type MeshSessionReadResult } from "./protocol";
import {
  resolveSessionRuntimeState,
  synthesizeLiveOnlySession,
} from "./runtime-state";

export interface MeshReadSessionOptions {
  sessionId: string;
  sinceTurn?: number;
  limit?: number;
  fromStart?: boolean;
}

export interface MeshReadContext {
  takoHome?: string;
  hasCustomAgyGetState: boolean;
  hasCustomAgyPendingInteraction: boolean;
  ensureFreshIndex: (force?: boolean) => Promise<void>;
  lookupSessionInDb: (sessionId: string) => {
    session: UnifiedSession | null;
    live: LiveSessionRecord | null;
    resolvedKey: string;
  };
  getAgyConversationStateSafe: (nativeId: string, daemons?: AgyLiveDaemon[]) => Promise<AgyLiveConversationState | null>;
  getAgyPendingInteractionSafe: (nativeId: string, daemons?: AgyLiveDaemon[]) => Promise<AgyTrajectoryAskQuestionStatus | null>;
}

export async function executeMeshReadSession(
  ctx: MeshReadContext,
  opts: MeshReadSessionOptions,
): Promise<MeshSessionReadResult> {
  const aliased = resolveManagedRunAlias(opts.sessionId, ctx.takoHome);
  const didFollowAlias = Boolean(aliased && aliased !== opts.sessionId);
  // Preserve exact caller sessionId whenever following an alias (including a late alias bound during
  // ensureFreshIndex) so Hub Go `sessionIDsMatch` never rejects with 502.
  const responseSessionId = (targetKey: string): string =>
    didFollowAlias || (opts.sessionId.includes(":") && targetKey !== opts.sessionId)
      ? opts.sessionId
      : targetKey;

  let { session, live, resolvedKey } = ctx.lookupSessionInDb(opts.sessionId);
  if (!session) {
    await ctx.ensureFreshIndex(false);
    ({ session, live, resolvedKey } = ctx.lookupSessionInDb(opts.sessionId));
  }

  const since = Math.max(0, opts.sinceTurn ?? 0);
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const managedRun =
    readManagedRunTurns(resolvedKey, ctx.takoHome) ??
    (resolvedKey !== opts.sessionId ? readManagedRunTurns(opts.sessionId, ctx.takoHome) : null);

  const hasReadableNativeTranscript = Boolean(
    session && session.sourcePath && existsSync(resolvePhysicalSourcePath(session.sourcePath)),
  );

  // Single active source policy:
  // (1) While a managed run is actively running (`isActive === true`), serve EXCLUSIVELY from the managed stream
  //     (prevents mixed-coordinate duplicates across Codex/Claude streaming & native flushes).
  // (2) When no readable native transcript exists yet, also serve directly from the managed stream.
  if ((managedRun && managedRun.isActive) || (!hasReadableNativeTranscript && managedRun)) {
    const canonicalKey = managedRun.meta.aliasedSessionKey ?? managedRun.meta.sessionKey;
    const bridgeRecord = await readPendingInteraction(canonicalKey, ctx.takoHome);
    const gitInfo = resolveGitRepoInfo(managedRun.meta.cwd);
    const status: LiveSessionStatus =
      bridgeRecord?.status === "pending"
        ? "waiting_approval"
        : managedRun.isActive
          ? "running"
          : "idle_online";
    const currentActivity =
      status === "waiting_approval"
        ? bridgeRecord?.interaction.summary
          ? `等待确认: ${bridgeRecord.interaction.summary}`
          : managedRun.runtimeHint.inFlightActivity
        : status === "running"
          ? managedRun.runtimeHint.inFlightActivity
          : undefined;

    const allTurns = managedRun.turns;
    const nextOrdinal =
      allTurns.length > 0 ? Math.max(allTurns.length, allTurns[allTurns.length - 1].ordinal + 1) : 0;
    const cursorReset = Boolean(!opts.fromStart && since > nextOrdinal && allTurns.length > 0);
    const isLatestTailWindow = (since === 0 && !opts.fromStart) || cursorReset;
    const sourcePool = isLatestTailWindow
      ? allTurns
      : allTurns.filter((m) => m.ordinal >= since);
    const page = isLatestTailWindow
      ? sourcePool.length > limit
        ? sourcePool.slice(-limit)
        : sourcePool
      : sourcePool.slice(0, limit);
    const hasMore = isLatestTailWindow ? false : sourcePool.length > page.length;
    const hasOlder = isLatestTailWindow ? sourcePool.length > page.length : undefined;
    const standardNextTurn =
      page.length > 0
        ? page[page.length - 1].ordinal + 1
        : cursorReset
          ? nextOrdinal
          : Math.max(since, nextOrdinal);
    const minPageOrd = page[0]?.ordinal ?? since;
    const computedNextTurn =
      managedRun.isActive &&
      !hasMore &&
      managedRun.firstMutableOrdinal !== undefined &&
      managedRun.firstMutableOrdinal >= minPageOrd
        ? Math.min(standardNextTurn, managedRun.firstMutableOrdinal)
        : standardNextTurn;

    return {
      ok: true,
      sessionId: responseSessionId(canonicalKey),
      title: managedRun.meta.title,
      cwd: managedRun.meta.cwd,
      status,
      ...(currentActivity ? { currentActivity } : {}),
      ...(bridgeRecord?.status === "pending" ? { pendingInteraction: bridgeRecord.interaction } : {}),
      ...(managedRun.runtimeHint.lastTurnSummary
        ? { lastTurnSummary: managedRun.runtimeHint.lastTurnSummary }
        : {}),
      ...(gitInfo.gitBranch ? { gitBranch: gitInfo.gitBranch } : {}),
      nextTurn: computedNextTurn,
      hasMore,
      ...(hasOlder !== undefined ? { hasOlder } : {}),
      ...(cursorReset ? { cursorReset: true } : {}),
      turns: page.map((m) => ({
        turn: m.ordinal,
        role: m.role,
        text: m.text,
        timestamp: m.timestamp,
        ...(m.tool ? { tool: m.tool } : {}),
      })),
    };
  }

  if (!session) {
    if (live && isLiveRecordAlive(live)) {
      const synthetic = synthesizeLiveOnlySession(live);
      const bridgeRecord = await readPendingInteraction(live.sessionKey, ctx.takoHome);
      const gitInfo = resolveGitRepoInfo(synthetic.cwd);
      const resolved = resolveSessionRuntimeState({
        session: synthetic,
        live,
        bridgeRecord,
        hasAgyDaemon: false,
        runningIdes: detectRunningDesktopIdes(),
        gitBranchFromFs: gitInfo.gitBranch,
        takoHome: ctx.takoHome,
      });
      return {
        ok: true,
        sessionId: responseSessionId(live.sessionKey),
        title: synthetic.title,
        cwd: synthetic.cwd,
        status: resolved.status,
        ...(resolved.currentActivity ? { currentActivity: resolved.currentActivity } : {}),
        ...(resolved.pendingInteraction ? { pendingInteraction: resolved.pendingInteraction } : {}),
        ...(resolved.lastTurnSummary ? { lastTurnSummary: resolved.lastTurnSummary } : {}),
        ...(resolved.gitBranch ? { gitBranch: resolved.gitBranch } : {}),
        nextTurn: since,
        hasMore: false,
        turns: [],
      };
    }
    return {
      ok: false,
      sessionId: opts.sessionId,
      nextTurn: 0,
      turns: [],
      error: `Session '${opts.sessionId}' not found.`,
    };
  }

  const parser = SESSION_PARSERS[session.source];
  try {
    const agyDaemons =
      session.source === "agy" && (!ctx.hasCustomAgyGetState || !ctx.hasCustomAgyPendingInteraction)
        ? resolveCandidateDaemons()
        : [];
    const shouldQueryAgyPending =
      session.source === "agy" && (ctx.hasCustomAgyPendingInteraction || agyDaemons.length > 0);
    const [tailRes, agyState, agyTrajectoryInteraction, bridgeRecord] = await Promise.all([
      tailIncrementalSessionMessages(session.source, session.sourcePath, parser, since),
      session.source === "agy"
        ? ctx.getAgyConversationStateSafe(session.nativeId, agyDaemons.length > 0 ? agyDaemons : undefined)
        : Promise.resolve(null),
      shouldQueryAgyPending
        ? ctx.getAgyPendingInteractionSafe(session.nativeId, agyDaemons.length > 0 ? agyDaemons : undefined)
        : Promise.resolve(null),
      readPendingInteraction(session.key, ctx.takoHome),
    ]);

    const {
      messages,
      allTailMessages,
      firstParsedOrdinal,
      nextOrdinal,
      mtimeMs,
      runtimeHint,
      truncatedHead,
    } = tailRes;

    const hasAgyDaemon =
      session.source === "agy"
        ? Boolean(agyState) || Boolean(agyTrajectoryInteraction) || agyDaemons.length > 0
        : false;
    const wbPort = session.source === "workbuddy" ? discoverWorkBuddyLivePort() : undefined;
    const gitInfo = resolveGitRepoInfo(session.cwd);
    const resolved = resolveSessionRuntimeState({
      session,
      live: live ?? undefined,
      agyState,
      agyTrajectoryInteraction,
      runtimeHint,
      bridgeRecord,
      hasAgyDaemon,
      wbPort,
      runningIdes: detectRunningDesktopIdes(),
      fileMtimeMs: mtimeMs,
      gitBranchFromFs: gitInfo.gitBranch,
      takoHome: ctx.takoHome,
    });

    // Detect cursor invalidation:
    // (a) File crossed 2.5MB into line-offset tail coordinates (since < firstParsedOrdinal on truncatedHead), OR
    // (b) Transcript was truncated/compacted/recreated (since > nextOrdinal while file has messages), OR
    // (c) Recently finished managed run handed off to native transcript with divergent ordinals/roles
    //     (strictly `since < nextOrdinal` so once caught up at `since === nextOrdinal` it never loops!).
    const crossedIntoTailCoords = Boolean(
      !opts.fromStart && truncatedHead && since > 0 && firstParsedOrdinal > 0 && since < firstParsedOrdinal,
    );
    const cursorBeyondFileEnd = Boolean(
      !opts.fromStart && since > nextOrdinal && allTailMessages.length > 0,
    );
    const recentlyEndedManaged = Boolean(
      managedRun &&
        !managedRun.isActive &&
        Date.now() - (managedRun.meta.endedAt ?? managedRun.meta.updatedAt) < 10 * 60_000,
    );
    const managedEndOrdinal =
      managedRun && managedRun.turns.length > 0
        ? managedRun.turns[managedRun.turns.length - 1].ordinal + 1
        : 0;
    const managedToNativeDiverged = Boolean(
      !opts.fromStart &&
        recentlyEndedManaged &&
        managedRun &&
        since > 0 &&
        since < nextOrdinal &&
        since <= managedEndOrdinal &&
        !nativeAlignsWithManaged(allTailMessages, managedRun.turns, since),
    );
    const cursorReset = crossedIntoTailCoords || cursorBeyondFileEnd || managedToNativeDiverged;

    const isLatestTailWindow = (since === 0 && !opts.fromStart) || cursorReset;
    const sourcePool = cursorReset ? allTailMessages : messages;
    const page = isLatestTailWindow
      ? sourcePool.length > limit
        ? sourcePool.slice(-limit)
        : sourcePool
      : sourcePool.slice(0, limit);
    const hasMore = isLatestTailWindow ? false : sourcePool.length > page.length;
    const hasOlder = isLatestTailWindow ? Boolean(truncatedHead || sourcePool.length > page.length) : undefined;
    const computedNextTurn =
      page.length > 0
        ? page[page.length - 1].ordinal + 1
        : cursorReset
          ? nextOrdinal
          : Math.max(since, nextOrdinal);
    return {
      ok: true,
      sessionId: responseSessionId(session.key),
      title: session.title ?? agyState?.title ?? (agyState?.summary ? firstLine(agyState.summary) : undefined),
      cwd: session.cwd,
      status: resolved.status,
      ...(resolved.currentActivity ? { currentActivity: resolved.currentActivity } : {}),
      ...(resolved.pendingInteraction ? { pendingInteraction: resolved.pendingInteraction } : {}),
      ...(resolved.lastTurnSummary ? { lastTurnSummary: resolved.lastTurnSummary } : {}),
      ...(resolved.gitBranch ? { gitBranch: resolved.gitBranch } : {}),
      nextTurn: computedNextTurn,
      hasMore,
      ...(hasOlder !== undefined ? { hasOlder } : {}),
      ...(cursorReset ? { cursorReset: true } : {}),
      turns: (() => {
        const lastWaitingIdx =
          session.source === "agy" && agyTrajectoryInteraction?.state === "resolved"
            ? page.reduce((acc, item, i) => (item.tool?.status === "waiting_approval" ? i : acc), -1)
            : -1;
        return page.map((m, idx) => {
          if (
            session.source === "agy" &&
            agyTrajectoryInteraction?.state === "resolved" &&
            m.tool?.status === "waiting_approval" &&
            (m.tool.toolName === "ask_question" || idx === lastWaitingIdx)
          ) {
            const resolvedStatus = /CANCEL|INTERRUPT|HALT|ERROR|FAIL/i.test(
              agyTrajectoryInteraction.lastAskStatus ?? "",
            )
              ? "error"
              : "done";
            const nextTool = { ...m.tool, status: resolvedStatus as "done" | "error" };
            return {
              turn: m.ordinal,
              role: m.role,
              text: formatToolStepText(nextTool),
              timestamp: m.timestamp,
              tool: nextTool,
            };
          }
          return {
            turn: m.ordinal,
            role: m.role,
            text: m.text,
            timestamp: m.timestamp,
            ...(m.tool ? { tool: m.tool } : {}),
          };
        });
      })(),
    };
  } catch (err) {
    return {
      ok: false,
      sessionId: responseSessionId(session.key),
      nextTurn: since,
      turns: [],
      error: (err as Error).message,
    };
  }
}
