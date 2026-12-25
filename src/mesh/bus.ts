import { homedir } from "node:os";
import { join } from "node:path";
import { openSessionDatabase, refreshSessionIndex } from "../sessions";
import type {
  LiveSessionRecord,
  LiveSessionStatus,
  NativeSessionSource,
  PendingInteraction,
  UnifiedSession,
} from "../sessions/types";
import {
  fetchAgyLiveStates,
  getAgyConversationState,
  getAgyPendingInteraction,
  resolveCandidateDaemons,
  type AgyLiveConversationState,
  type AgyTrajectoryAskQuestionStatus,
  type RespondAgyUserInteractionFn,
} from "./agy-rpc";
import {
  executeMeshChatSession,
  formatMeshEnvelope,
  parseMeshEnvelope,
  type MeshEnvelopeMeta,
} from "./bus-chat";
import { executeMeshReadSession } from "./bus-read";
import { loadMeshConfig, resolveGitRepoInfo } from "./config";
import {
  executeSessionInteraction,
  isLiveRecordAlive,
  recordMeshHookEvent,
} from "./hook-events";
import { launchMeshSession, type MeshLaunchRequest, type MeshLaunchResult } from "./launcher";
import {
  listRecentCompletedManagedRuns,
  resolveManagedRunAlias,
} from "./managed-runs";
import {
  discoverWorkBuddyLivePort,
  inspectCallerProcessChain,
  matchCallerToSession,
  type AgyLiveDaemon,
} from "./live-probe";
import type {
  InteractionAction,
  InteractionAnswers,
  MeshSessionInteractResult,
  MeshSessionReadResult,
} from "./protocol";
import {
  buildMeshSessionViews,
  synthesizeLiveOnlySession,
  type MeshSessionView,
} from "./runtime-state";
import type { WakeDeliveryResult } from "./wakers";

export type { MeshSessionView, MeshEnvelopeMeta };
export { formatMeshEnvelope, parseMeshEnvelope };

export interface MeshBusAgyRpcHooks {
  fetchLiveStates?: () => Promise<Map<string, AgyLiveConversationState>>;
  getConversationState?: (nativeId: string) => Promise<AgyLiveConversationState | null>;
  getPendingInteraction?: (nativeId: string) => Promise<AgyTrajectoryAskQuestionStatus | null>;
  respondUserInteraction?: RespondAgyUserInteractionFn;
  respondAskQuestion?: RespondAgyUserInteractionFn;
}

export class MeshBus {
  private readonly dbPath: string;
  private readonly takoHome?: string;
  private readonly agyRpc?: MeshBusAgyRpcHooks;
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  /** Tracks synchronous caller -> target waits to detect and short-circuit A<->B cycle deadlocks. */
  private readonly activeSyncWaits = new Map<string, string>();
  private lastRefreshAt = 0;

  constructor(opts?: { dbPath?: string; takoHome?: string; agyRpc?: MeshBusAgyRpcHooks }) {
    this.takoHome = opts?.takoHome;
    this.agyRpc = opts?.agyRpc;
    const base = opts?.takoHome || process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
    this.dbPath = opts?.dbPath ?? join(base, "session-index", "sessions.db");
  }

  private async withSessionMutex<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const next = prev.then(() => gate, () => gate);
    this.sessionLocks.set(sessionKey, next);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionLocks.get(sessionKey) === next) this.sessionLocks.delete(sessionKey);
    }
  }

  /** Creates a deadlock error message if target -> caller forms an active synchronous wait cycle or cross-process call chain loop. */
  checkSyncWaitCycle(
    callerSession: string | undefined,
    targetSession: string,
    callChain?: string[],
    targetNativeId?: string,
  ): string | null {
    if (Array.isArray(callChain) && callChain.length > 0) {
      const targetMatchesChain = callChain.some(
        (entry) => entry === targetSession || (targetNativeId !== undefined && entry === targetNativeId),
      );
      if (targetMatchesChain) {
        return `Circular mesh call chain detected (${[...callChain, targetSession].join(" -> ")}). Return your answer directly instead of calling back into an ancestor session.`;
      }
    }
    if (!callerSession) return null;
    if (callerSession === targetSession || (targetNativeId !== undefined && callerSession === targetNativeId)) {
      return `Cannot synchronously chat with your own session (${targetSession}).`;
    }
    let cursor: string | undefined = targetSession;
    const visited = new Set<string>([callerSession]);
    while (cursor) {
      if (visited.has(cursor)) {
        return `Circular synchronous chat detected (${[...visited, cursor].join(" -> ")}). Return your answer directly instead of calling back into the waiting session.`;
      }
      visited.add(cursor);
      cursor = this.activeSyncWaits.get(cursor);
    }
    return null;
  }

  private async ensureFreshIndex(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastRefreshAt < 3_000) return;
    const db = openSessionDatabase(this.dbPath);
    try {
      await refreshSessionIndex(db, { lockWaitMs: force ? 5_000 : 300 });
      this.lastRefreshAt = Date.now();
    } catch (err) {
      const msg = (err as Error)?.message ?? "";
      if (
        msg.includes("busy in another process") ||
        msg.includes("database is locked") ||
        msg.includes("SQLITE_BUSY")
      ) {
        this.lastRefreshAt = Date.now();
        return;
      }
      throw err;
    } finally {
      db.close();
    }
  }

  private async fetchAgyLiveStatesSafe(
    candidateIds?: string[],
    daemons?: AgyLiveDaemon[],
  ): Promise<Map<string, AgyLiveConversationState>> {
    try {
      if (this.agyRpc?.fetchLiveStates) return await this.agyRpc.fetchLiveStates();
      return await fetchAgyLiveStates({
        timeoutMs: 1500,
        ...(daemons ? { daemons } : {}),
        ...(candidateIds && candidateIds.length > 0 ? { candidateIds } : {}),
      });
    } catch {
      return new Map();
    }
  }

  private async getAgyConversationStateSafe(
    nativeId: string,
    daemons?: AgyLiveDaemon[],
  ): Promise<AgyLiveConversationState | null> {
    try {
      if (this.agyRpc?.getConversationState) return await this.agyRpc.getConversationState(nativeId);
      return await getAgyConversationState(nativeId, {
        timeoutMs: 1500,
        ...(daemons && daemons.length > 0 ? { daemons } : {}),
      });
    } catch {
      return null;
    }
  }

  private async getAgyPendingInteractionSafe(
    nativeId: string,
    daemons?: AgyLiveDaemon[],
  ): Promise<AgyTrajectoryAskQuestionStatus | null> {
    try {
      if (this.agyRpc?.getPendingInteraction) return await this.agyRpc.getPendingInteraction(nativeId);
      return await getAgyPendingInteraction(nativeId, {
        timeoutMs: 1500,
        ...(daemons && daemons.length > 0 ? { daemons } : {}),
      });
    } catch {
      return null;
    }
  }

  private lookupSessionInDb(sessionId: string): {
    session: UnifiedSession | null;
    live: LiveSessionRecord | null;
    resolvedKey: string;
  } {
    const aliased = resolveManagedRunAlias(sessionId, this.takoHome);
    const primaryId = aliased ?? sessionId;
    const db = openSessionDatabase(this.dbPath);
    try {
      const all = db.listSessions();
      const findSession = (id: string) =>
        db.getSession(id) ?? all.find((s) => s.nativeId === id) ?? null;
      const findLive = (id: string) => {
        let row = db.getLiveSession(id);
        if (!row && !id.includes(":")) {
          row =
            db
              .listLiveSessions()
              .find((r) => r.sessionKey === id || r.sessionKey.endsWith(`:${id}`)) ?? null;
        }
        return row;
      };

      let session = findSession(primaryId);
      if (!session && aliased) session = findSession(sessionId);
      let live = findLive(session?.key ?? primaryId);
      if (!live && aliased) live = findLive(sessionId);
      const resolvedKey = session?.key ?? live?.sessionKey ?? primaryId;
      return { session, live, resolvedKey };
    } finally {
      db.close();
    }
  }

  async listSessions(opts?: {
    client?: string;
    cwd?: string;
    status?: LiveSessionStatus;
    query?: string;
    limit?: number;
    callerPid?: number;
    forceRefresh?: boolean;
  }): Promise<MeshSessionView[]> {
    await this.ensureFreshIndex(opts?.forceRefresh);
    const db = openSessionDatabase(this.dbPath);
    let all: UnifiedSession[] = [];
    let liveRows: LiveSessionRecord[] = [];
    try {
      all = db.listSessions();
      liveRows = db.listLiveSessions();
    } finally {
      db.close();
    }

    const liveMap = new Map(liveRows.map((r) => [r.sessionKey, r]));
    const clientFilter = opts?.client?.trim().toLowerCase();
    const shouldQueryAgy =
      (!clientFilter || clientFilter === "agy") &&
      (Boolean(this.agyRpc?.fetchLiveStates) || all.some((s) => s.source === "agy"));

    const agyDaemons =
      shouldQueryAgy && (!this.agyRpc?.fetchLiveStates || !this.agyRpc?.getPendingInteraction)
        ? resolveCandidateDaemons()
        : [];
    const now = Date.now();
    const recentAgyIds = all
      .filter((s) => s.source === "agy" && now - s.updatedAt < 15 * 60_000)
      .slice(0, 8)
      .map((s) => s.nativeId);
    const agyLiveStates =
      shouldQueryAgy && (Boolean(this.agyRpc?.fetchLiveStates) || agyDaemons.length > 0)
        ? await this.fetchAgyLiveStatesSafe(
            agyDaemons.length > 1 && recentAgyIds.length > 0 ? recentAgyIds : undefined,
            agyDaemons.length > 0 ? agyDaemons : undefined,
          )
        : new Map<string, AgyLiveConversationState>();
    const hasAgyDaemon = agyDaemons.length > 0 || agyLiveStates.size > 0;
    const wbPort = discoverWorkBuddyLivePort();

    const seenKeys = new Set(all.map((s) => s.key));
    const combinedSessions: UnifiedSession[] = [...all];
    const aliveLiveKeys = new Set(
      liveRows.filter((r) => isLiveRecordAlive(r)).map((r) => r.sessionKey),
    );
    for (const live of liveRows) {
      if (!isLiveRecordAlive(live) || seenKeys.has(live.sessionKey)) continue;
      const aliasedKey = resolveManagedRunAlias(live.sessionKey, this.takoHome);
      if (aliasedKey && aliasedKey !== live.sessionKey) {
        if (seenKeys.has(aliasedKey) || aliveLiveKeys.has(aliasedKey)) continue;
        const canonicalLive: LiveSessionRecord = { ...live, sessionKey: aliasedKey };
        if (!isLiveRecordAlive(liveMap.get(aliasedKey))) {
          liveMap.set(aliasedKey, canonicalLive);
        }
        combinedSessions.unshift(synthesizeLiveOnlySession(canonicalLive));
        seenKeys.add(aliasedKey);
        seenKeys.add(live.sessionKey);
        continue;
      }
      combinedSessions.unshift(synthesizeLiveOnlySession(live));
      seenKeys.add(live.sessionKey);
    }
    // Keep recently finished managed runs (e.g. grok/pi without native transcripts or pre-index sessions)
    // visible in listSessions so they don't vanish immediately when the worker exits.
    for (const run of listRecentCompletedManagedRuns(this.takoHome)) {
      const canonicalKey = run.aliasedSessionKey ?? run.sessionKey;
      if (seenKeys.has(canonicalKey)) continue;
      const colonIdx = canonicalKey.indexOf(":");
      const sourceStr = colonIdx > 0 ? canonicalKey.slice(0, colonIdx) : run.client;
      const nativeId = colonIdx > 0 ? canonicalKey.slice(colonIdx + 1) : canonicalKey;
      combinedSessions.unshift({
        key: canonicalKey,
        nativeId,
        source: sourceStr as NativeSessionSource,
        title: run.title,
        cwd: run.cwd,
        updatedAt: run.endedAt ?? run.updatedAt,
        model: run.model,
        userMessageCount: 1,
        assistantMessageCount: run.status === "done" ? 1 : 0,
        preview: run.error ?? run.title,
        sourcePath: "",
        resumeCapability:
          sourceStr === "claude" ||
          sourceStr === "agy" ||
          sourceStr === "codex" ||
          sourceStr === "grok" ||
          sourceStr === "pi"
            ? "direct"
            : "unsupported",
      });
      seenKeys.add(canonicalKey);
    }

    const caller = opts?.callerPid ? inspectCallerProcessChain(opts.callerPid) : undefined;
    const selfSession = caller ? matchCallerToSession(caller, combinedSessions, liveMap) : undefined;

    return buildMeshSessionViews({
      sessions: combinedSessions,
      liveMap,
      agyLiveStates,
      hasAgyDaemon,
      hasCustomAgyPendingInteraction: Boolean(this.agyRpc?.getPendingInteraction),
      getAgyPendingInteraction: (nativeId) =>
        this.getAgyPendingInteractionSafe(nativeId, agyDaemons.length > 0 ? agyDaemons : undefined),
      wbPort,
      selfSessionKey: selfSession?.key,
      clientFilter,
      cwdFilter: opts?.cwd?.trim().toLowerCase(),
      statusFilter: opts?.status,
      query: opts?.query?.trim().toLowerCase(),
      limit: Math.min(Math.max(opts?.limit ?? 30, 1), 200),
      takoHome: this.takoHome,
    });
  }

  async whois(callerPid = process.ppid): Promise<{
    deviceId: string;
    client?: string;
    sessionId?: string;
    cwd?: string;
    gitOrg?: string;
    gitRepo?: string;
  }> {
    const cfg = await loadMeshConfig(this.takoHome);
    const caller = inspectCallerProcessChain(callerPid);
    await this.ensureFreshIndex(false);
    const db = openSessionDatabase(this.dbPath);
    try {
      const all = db.listSessions();
      const liveMap = new Map(db.listLiveSessions().map((r) => [r.sessionKey, r]));
      const matched = matchCallerToSession(caller, all, liveMap);
      const cwd = matched?.cwd ?? caller.cwd;
      const git = resolveGitRepoInfo(cwd);
      return {
        deviceId: cfg.deviceId,
        client: matched?.source ?? caller.detectedClient,
        sessionId: matched?.key,
        cwd,
        gitOrg: git.gitOrg,
        gitRepo: git.gitRepo,
      };
    } finally {
      db.close();
    }
  }

  async launchSession(req: MeshLaunchRequest): Promise<MeshLaunchResult> {
    const result = await launchMeshSession({
      ...req,
      takoHome: req.takoHome ?? this.takoHome,
      dbPath: req.dbPath ?? this.dbPath,
    });
    if (result.ok && !result.async) await this.ensureFreshIndex(true);
    return result;
  }

  async chatSession(opts: {
    sessionId: string;
    message: string;
    wait?: boolean;
    timeoutMs?: number;
    callerPid?: number;
    callerSessionId?: string;
    incomingChain?: string[];
    incomingHop?: number;
    noEnvelope?: boolean;
    model?: string;
  }): Promise<WakeDeliveryResult & { sessionId: string }> {
    return executeMeshChatSession(
      {
        dbPath: this.dbPath,
        takoHome: this.takoHome,
        activeSyncWaits: this.activeSyncWaits,
        ensureFreshIndex: (force) => this.ensureFreshIndex(force),
        whois: (callerPid) => this.whois(callerPid),
        checkSyncWaitCycle: (caller, target, chain, nativeId) =>
          this.checkSyncWaitCycle(caller, target, chain, nativeId),
        withSessionMutex: (key, fn) => this.withSessionMutex(key, fn),
      },
      opts,
    );
  }

  async readSession(opts: {
    sessionId: string;
    sinceTurn?: number;
    limit?: number;
    fromStart?: boolean;
  }): Promise<MeshSessionReadResult> {
    return executeMeshReadSession(
      {
        takoHome: this.takoHome,
        hasCustomAgyGetState: Boolean(this.agyRpc?.getConversationState),
        hasCustomAgyPendingInteraction: Boolean(this.agyRpc?.getPendingInteraction),
        ensureFreshIndex: (force) => this.ensureFreshIndex(force),
        lookupSessionInDb: (id) => this.lookupSessionInDb(id),
        getAgyConversationStateSafe: (nativeId, daemons) => this.getAgyConversationStateSafe(nativeId, daemons),
        getAgyPendingInteractionSafe: (nativeId, daemons) => this.getAgyPendingInteractionSafe(nativeId, daemons),
      },
      opts,
    );
  }

  async interactSession(opts: {
    sessionId: string;
    action: InteractionAction;
    interactionId?: string;
    message?: string;
    answers?: InteractionAnswers;
    wait?: boolean;
    callerPid?: number;
    callerSessionId?: string;
  }): Promise<MeshSessionInteractResult> {
    if (
      opts.action !== "approve" &&
      opts.action !== "reject" &&
      opts.action !== "answer" &&
      opts.action !== "pause" &&
      opts.action !== "cancel"
    ) {
      return {
        ok: false,
        sessionId: opts.sessionId,
        action: opts.action,
        error: `Unsupported interaction action '${String(opts.action)}'. Expected approve, reject, answer, pause, or cancel.`,
      };
    }

    let { session: targetSession, live: liveRow } = this.lookupSessionInDb(opts.sessionId);
    if (!targetSession && !liveRow) {
      await this.ensureFreshIndex(true);
      ({ session: targetSession, live: liveRow } = this.lookupSessionInDb(opts.sessionId));
    }

    return executeSessionInteraction({
      ...opts,
      dbPath: this.dbPath,
      takoHome: this.takoHome,
      targetSession,
      liveRow,
      respondAgyUserInteraction: this.agyRpc?.respondUserInteraction ?? this.agyRpc?.respondAskQuestion,
      chatFn: (params) => this.chatSession(params),
    });
  }

  async recordHookEvent(opts: {
    client: string;
    event: string;
    sessionId?: string;
    cwd?: string;
    pid?: number;
    payload?: Record<string, any>;
    canRespondRemotely?: boolean;
    waitTimeoutMs?: number;
  }): Promise<{
    queuedMessages: Array<{ id: string; from?: string; message: string; ts: number }>;
    sessionKey?: string;
    pendingInteraction?: PendingInteraction;
    status?: LiveSessionStatus;
  }> {
    return recordMeshHookEvent({
      ...opts,
      dbPath: this.dbPath,
      takoHome: this.takoHome,
    });
  }
}
