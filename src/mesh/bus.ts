import { homedir } from "node:os";
import { join } from "node:path";
import { openSessionDatabase, refreshSessionIndex } from "../sessions";
import { tailIncrementalSessionMessages } from "../sessions/indexer";
import { SESSION_PARSERS } from "../sessions/registry";
import type { LiveSessionRecord, LiveSessionStatus, UnifiedSession } from "../sessions/types";
import { loadMeshConfig, resolveGitRepoInfo } from "./config";
import { launchMeshSession, type MeshLaunchRequest, type MeshLaunchResult } from "./launcher";
import {
  discoverAgyLiveDaemons,
  discoverWorkBuddyLivePort,
  inspectCallerProcessChain,
  isDshSessionLocked,
  isProcessAlive,
  matchCallerToSession,
  resolveManagedPtySocket,
} from "./live-probe";
import { deliverMessageToSession, drainHookMailboxMessages, type WakeDeliveryResult } from "./wakers";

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
  model?: string;
  updatedAt: number;
  preview: string;
  isSelf?: boolean;
  capabilities: string[];
}

export interface MeshEnvelopeMeta {
  fromSession?: string;
  hopCount: number;
  callChain: string[];
}

const ENVELOPE_HEADER_RE = /^\[TakoMesh\s+from=([^\s\]]+)\s+hop=(\d+)\s+chain=([^\s\]]+)\]\r?\n/;

export function parseMeshEnvelope(text: string): { meta: MeshEnvelopeMeta; body: string } {
  const m = text.match(ENVELOPE_HEADER_RE);
  if (!m) {
    return { meta: { hopCount: 0, callChain: [] }, body: text };
  }
  const fromSession = m[1] === "none" ? undefined : m[1];
  const hopCount = Number.parseInt(m[2], 10) || 0;
  const callChain = m[3] ? m[3].split(",").filter(Boolean) : [];
  return {
    meta: { fromSession, hopCount, callChain },
    body: text.slice(m[0].length),
  };
}

export function formatMeshEnvelope(body: string, meta: MeshEnvelopeMeta): string {
  const chainStr = meta.callChain.join(",") || "root";
  return `[TakoMesh from=${meta.fromSession || "none"} hop=${meta.hopCount} chain=${chainStr}]\n${body}`;
}

export class MeshBus {
  private readonly dbPath: string;
  private readonly takoHome?: string;
  private readonly sessionLocks = new Map<string, Promise<unknown>>();
  /** Tracks synchronous caller -> target waits to detect and short-circuit A<->B cycle deadlocks. */
  private readonly activeSyncWaits = new Map<string, string>();
  private lastRefreshAt = 0;

  constructor(opts?: { dbPath?: string; takoHome?: string }) {
    this.takoHome = opts?.takoHome;
    const base = opts?.takoHome || process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
    this.dbPath = opts?.dbPath ?? join(base, "session-index", "sessions.db");
  }

  private async withSessionMutex<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const next = prev.then(() => gate, () => gate);
    this.sessionLocks.set(sessionKey, next);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionLocks.get(sessionKey) === next) {
        this.sessionLocks.delete(sessionKey);
      }
    }
  }

  /** Creates a deadlock error message if target -> caller forms an active synchronous wait cycle. */
  checkSyncWaitCycle(callerSession: string | undefined, targetSession: string): string | null {
    if (!callerSession) return null;
    if (callerSession === targetSession) {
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
      await refreshSessionIndex(db);
      this.lastRefreshAt = Date.now();
    } finally {
      db.close();
    }
  }

  private computeLiveStatus(
    session: UnifiedSession,
    liveMap: Map<string, LiveSessionRecord>,
    hasAgyDaemon: boolean,
    wbPort?: number,
  ): { status: LiveSessionStatus; formFactor: "cli" | "ide"; capabilities: string[] } {
    const live = liveMap.get(session.key);
    const liveAlive = live && (!live.pid || isProcessAlive(live.pid)) && Date.now() - live.heartbeatAt < 10 * 60_000;
    const capabilities: string[] = [];

    if (session.source === "agy" && hasAgyDaemon) capabilities.push("local_rpc");
    if (resolveManagedPtySocket(session.key, this.takoHome)) capabilities.push("pty_socket");
    if (session.resumeCapability === "direct") capabilities.push("headless_resume");

    const formFactor: "cli" | "ide" =
      live?.formFactor ??
      (session.source === "workbuddy" ||
      session.source === "dsh-tako" ||
      session.sourcePath.includes("/.gemini/antigravity/brain/")
        ? "ide"
        : "cli");

    if (liveAlive) {
      return { status: live.status, formFactor, capabilities };
    }
    if (session.source === "dsh-tako" && isDshSessionLocked(session.sourcePath)) {
      return { status: "idle_online", formFactor: "ide", capabilities };
    }
    if (session.source === "workbuddy" && wbPort && Date.now() - session.updatedAt < 30 * 60_000) {
      return { status: "idle_online", formFactor: "ide", capabilities };
    }
    if (session.source === "agy" && hasAgyDaemon && Date.now() - session.updatedAt < 15 * 60_000) {
      return { status: "idle_online", formFactor, capabilities };
    }
    return { status: "offline_resumable", formFactor, capabilities };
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
    try {
      const all = db.listSessions();
      const liveRows = db.listLiveSessions();
      const liveMap = new Map(liveRows.map((r) => [r.sessionKey, r]));
      const hasAgyDaemon = discoverAgyLiveDaemons().length > 0;
      const wbPort = discoverWorkBuddyLivePort();

      const caller = opts?.callerPid ? inspectCallerProcessChain(opts.callerPid) : undefined;
      const selfSession = caller ? matchCallerToSession(caller, all, liveMap) : undefined;

      const q = opts?.query?.trim().toLowerCase();
      const cwdFilter = opts?.cwd?.trim().toLowerCase();
      const clientFilter = opts?.client?.trim().toLowerCase();
      const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 200);

      const views: MeshSessionView[] = [];
      for (const s of all) {
        if (clientFilter && s.source !== clientFilter) continue;
        if (cwdFilter && !(s.cwd ?? "").toLowerCase().includes(cwdFilter)) continue;
        if (q) {
          const hay = `${s.title ?? ""} ${s.preview ?? ""} ${s.projectName ?? ""} ${s.cwd ?? ""}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        const { status, formFactor, capabilities } = this.computeLiveStatus(s, liveMap, hasAgyDaemon, wbPort);
        if (opts?.status && status !== opts.status) continue;
        const gitInfo = resolveGitRepoInfo(s.cwd);
        views.push({
          sessionId: s.key,
          nativeId: s.nativeId,
          client: s.source,
          formFactor,
          status,
          title: s.title,
          cwd: s.cwd,
          gitOrg: gitInfo.gitOrg,
          gitRepo: gitInfo.gitRepo,
          model: s.model,
          updatedAt: s.updatedAt,
          preview: s.preview,
          ...(selfSession?.key === s.key ? { isSelf: true } : {}),
          capabilities,
        });
        if (views.length >= limit) break;
      }
      return views;
    } finally {
      db.close();
    }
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
    const result = await launchMeshSession(req);
    if (result.ok) {
      await this.ensureFreshIndex(true);
    }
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
  }): Promise<WakeDeliveryResult & { sessionId: string }> {
    const cfg = await loadMeshConfig(this.takoHome);
    const maxHops = cfg.maxHops ?? 3;
    const parsedEnv = parseMeshEnvelope(opts.message);
    const callerIdentity = opts.callerSessionId
      ? { sessionId: opts.callerSessionId }
      : opts.callerPid
        ? await this.whois(opts.callerPid)
        : { sessionId: parsedEnv.meta.fromSession };

    const fromSession = callerIdentity.sessionId;
    const hopCount = (opts.incomingHop ?? parsedEnv.meta.hopCount) + 1;
    if (hopCount > maxHops) {
      return {
        ok: false,
        sessionId: opts.sessionId,
        driver: "headless_resume",
        error: `Mesh max hop limit (${maxHops}) exceeded to prevent infinite agent ping-pong.`,
      };
    }

    const wait = opts.wait !== false;
    if (wait) {
      const cycleErr = this.checkSyncWaitCycle(fromSession, opts.sessionId);
      if (cycleErr) {
        return {
          ok: false,
          sessionId: opts.sessionId,
          driver: "headless_resume",
          error: cycleErr,
        };
      }
    }

    await this.ensureFreshIndex(false);
    const db = openSessionDatabase(this.dbPath);
    let targetSession: UnifiedSession | null = null;
    let liveStatus: LiveSessionStatus | undefined;
    try {
      targetSession = db.getSession(opts.sessionId);
      if (!targetSession) {
        // Also support passing bare UUID without prefix
        targetSession = db.listSessions().find((s) => s.nativeId === opts.sessionId) ?? null;
      }
      if (targetSession) {
        const live = db.getLiveSession(targetSession.key);
        liveStatus = live?.status;
      }
    } finally {
      db.close();
    }

    if (!targetSession) {
      return {
        ok: false,
        sessionId: opts.sessionId,
        driver: "headless_resume",
        error: `Session '${opts.sessionId}' not found in local Tako Mesh index.`,
      };
    }

    const chain = [...(opts.incomingChain ?? parsedEnv.meta.callChain)];
    if (fromSession && !chain.includes(fromSession)) chain.push(fromSession);
    const wrappedMessage = formatMeshEnvelope(parsedEnv.body, {
      fromSession,
      hopCount,
      callChain: chain,
    });

    const targetKey = targetSession.key;
    if (wait && fromSession) {
      this.activeSyncWaits.set(fromSession, targetKey);
    }
    try {
      const res = await this.withSessionMutex(targetKey, () =>
        deliverMessageToSession({
          session: targetSession!,
          liveStatus,
          message: wrappedMessage,
          fromSession,
          wait,
          timeoutMs: opts.timeoutMs,
          takoHome: this.takoHome,
        }),
      );
      if (res.ok) {
        await this.ensureFreshIndex(true);
      }
      return { ...res, sessionId: targetKey };
    } finally {
      if (wait && fromSession) {
        this.activeSyncWaits.delete(fromSession);
      }
    }
  }

  async readSession(opts: {
    sessionId: string;
    sinceTurn?: number;
    limit?: number;
  }): Promise<{
    ok: boolean;
    sessionId: string;
    title?: string;
    cwd?: string;
    nextTurn: number;
    turns: Array<{ turn: number; role: string; text: string; timestamp?: number }>;
    error?: string;
  }> {
    await this.ensureFreshIndex(false);
    const db = openSessionDatabase(this.dbPath);
    let session: UnifiedSession | null = null;
    try {
      session =
        db.getSession(opts.sessionId) ??
        db.listSessions().find((s) => s.nativeId === opts.sessionId) ??
        null;
    } finally {
      db.close();
    }

    if (!session) {
      return { ok: false, sessionId: opts.sessionId, nextTurn: 0, turns: [], error: `Session '${opts.sessionId}' not found.` };
    }

    const parser = SESSION_PARSERS[session.source];
    const since = Math.max(0, opts.sinceTurn ?? 0);
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    try {
      const { messages, nextOrdinal } = await tailIncrementalSessionMessages(
        session.source,
        session.sourcePath,
        parser,
        since,
      );
      const sliced = messages.slice(-limit).map((m) => ({
        turn: m.ordinal,
        role: m.role,
        text: m.text,
        timestamp: m.timestamp,
      }));
      return {
        ok: true,
        sessionId: session.key,
        title: session.title,
        cwd: session.cwd,
        nextTurn: nextOrdinal,
        turns: sliced,
      };
    } catch (err) {
      return {
        ok: false,
        sessionId: session.key,
        nextTurn: since,
        turns: [],
        error: (err as Error).message,
      };
    }
  }

  async recordHookEvent(opts: {
    client: string;
    event: string;
    sessionId?: string;
    cwd?: string;
    pid?: number;
  }): Promise<{ queuedMessages: Array<{ id: string; from?: string; message: string; ts: number }> }> {
    const db = openSessionDatabase(this.dbPath);
    try {
      const key = opts.sessionId
        ? opts.sessionId.includes(":")
          ? opts.sessionId
          : `${opts.client === "claude-code" ? "claude" : opts.client}:${opts.sessionId}`
        : undefined;
      if (key) {
        const git = resolveGitRepoInfo(opts.cwd);
        const status: LiveSessionStatus =
          opts.event === "Stop" || opts.event === "AfterAgent"
            ? "idle_online"
            : "running";
        db.upsertLiveSession({
          sessionKey: key,
          clientId: opts.client,
          formFactor: opts.client === "workbuddy" ? "ide" : "cli",
          pid: opts.pid ?? process.ppid,
          cwd: opts.cwd,
          gitRemote: git.gitRemote,
          gitOrg: git.gitOrg,
          status,
          heartbeatAt: Date.now(),
        });
        if (status === "idle_online") {
          const queuedMessages = await drainHookMailboxMessages(key, this.takoHome);
          return { queuedMessages };
        }
      }
      return { queuedMessages: [] };
    } finally {
      db.close();
    }
  }
}
