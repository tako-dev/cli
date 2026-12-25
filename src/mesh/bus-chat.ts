import { openSessionDatabase } from "../sessions";
import type { LiveSessionStatus, UnifiedSession } from "../sessions/types";
import { loadMeshConfig, resolveGitRepoInfo } from "./config";
import { readManagedRunMeta, resolveManagedRunAlias } from "./managed-runs";
import { validateMeshModelId } from "./protocol";
import { deliverMessageToSession, type WakeDeliveryResult } from "./wakers";

export interface MeshEnvelopeMeta {
  fromSession?: string;
  hopCount: number;
  callChain: string[];
}

const ENVELOPE_HEADER_RE = /^\[TakoMesh\s+from=([^\s\]]+)\s+hop=(\d+)\s+chain=([^\s\]]+)\]\r?\n/;

export function parseMeshEnvelope(text: string): { meta: MeshEnvelopeMeta; body: string } {
  const m = text.match(ENVELOPE_HEADER_RE);
  if (!m) return { meta: { hopCount: 0, callChain: [] }, body: text };
  const fromSession = m[1] === "none" ? undefined : m[1];
  const hopCount = Number.parseInt(m[2], 10) || 0;
  const callChain =
    m[3] && m[3] !== "root"
      ? m[3].split(",").map((s) => s.trim()).filter((s) => Boolean(s) && s !== "root")
      : [];
  return { meta: { fromSession, hopCount, callChain }, body: text.slice(m[0].length) };
}

export function formatMeshEnvelope(body: string, meta: MeshEnvelopeMeta): string {
  const chainStr = meta.callChain.join(",") || "root";
  return `[TakoMesh from=${meta.fromSession || "none"} hop=${meta.hopCount} chain=${chainStr}]\n${body}`;
}

export interface MeshChatSessionOptions {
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
}

export interface MeshChatContext {
  dbPath: string;
  takoHome?: string;
  activeSyncWaits: Map<string, string>;
  ensureFreshIndex: (force?: boolean) => Promise<void>;
  whois: (callerPid?: number) => Promise<{ sessionId?: string }>;
  checkSyncWaitCycle: (
    callerSession: string | undefined,
    targetSession: string,
    callChain?: string[],
    targetNativeId?: string,
  ) => string | null;
  withSessionMutex: <T>(sessionKey: string, fn: () => Promise<T>) => Promise<T>;
}

export async function executeMeshChatSession(
  ctx: MeshChatContext,
  opts: MeshChatSessionOptions,
): Promise<WakeDeliveryResult & { sessionId: string }> {
  const explicitModelCheck = validateMeshModelId(opts.model);
  if (!explicitModelCheck.ok) {
    return {
      ok: false,
      sessionId: opts.sessionId,
      driver: "headless_resume",
      error: explicitModelCheck.error,
    };
  }
  const cfg = await loadMeshConfig(ctx.takoHome);
  const maxHops = cfg.maxHops ?? 3;
  const parsedEnv = parseMeshEnvelope(opts.message);
  const callerIdentity = opts.noEnvelope
    ? { sessionId: undefined }
    : opts.callerSessionId
      ? { sessionId: opts.callerSessionId }
      : opts.callerPid
        ? await ctx.whois(opts.callerPid)
        : { sessionId: parsedEnv.meta.fromSession };

  const fromSession = opts.noEnvelope ? undefined : (callerIdentity.sessionId ?? parsedEnv.meta.fromSession);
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
  const queryChatTarget = (): {
    targetSession: UnifiedSession | null;
    resolvedFromSession: string | undefined;
    liveStatus: LiveSessionStatus | undefined;
  } => {
    const effectiveChatTargetId =
      resolveManagedRunAlias(opts.sessionId, ctx.takoHome) ?? opts.sessionId;
    const db = openSessionDatabase(ctx.dbPath);
    try {
      const allSessions = db.listSessions();
      const found =
        db.getSession(effectiveChatTargetId) ??
        allSessions.find((s) => s.nativeId === effectiveChatTargetId) ??
        (effectiveChatTargetId !== opts.sessionId
          ? db.getSession(opts.sessionId) ?? allSessions.find((s) => s.nativeId === opts.sessionId) ?? null
          : null);
      let nextFrom = fromSession;
      if (nextFrom && !nextFrom.includes(":")) {
        const matchedFrom = allSessions.find((s) => s.nativeId === nextFrom);
        if (matchedFrom) nextFrom = matchedFrom.key;
      }
      const status = found ? db.getLiveSession(found.key)?.status : undefined;
      return { targetSession: found, resolvedFromSession: nextFrom, liveStatus: status };
    } finally {
      db.close();
    }
  };

  await ctx.ensureFreshIndex(false);
  let { targetSession, resolvedFromSession, liveStatus } = queryChatTarget();
  if (!targetSession) {
    await ctx.ensureFreshIndex(true);
    ({ targetSession, resolvedFromSession, liveStatus } = queryChatTarget());
  }

  if (!targetSession) {
    return {
      ok: false,
      sessionId: opts.sessionId,
      driver: "headless_resume",
      error: `Session '${opts.sessionId}' not found in local Tako Mesh index.`,
    };
  }

  const targetKey = targetSession.key;
  const incomingChain = (opts.incomingChain ?? parsedEnv.meta.callChain).filter((s) => Boolean(s) && s !== "root");
  if (wait || incomingChain.length > 0) {
    const cycleErr = ctx.checkSyncWaitCycle(
      wait ? resolvedFromSession : undefined,
      targetKey,
      incomingChain,
      targetSession.nativeId,
    );
    if (cycleErr) return { ok: false, sessionId: targetKey, driver: "headless_resume", error: cycleErr };
  }

  const chain = [...incomingChain];
  if (resolvedFromSession && !chain.includes(resolvedFromSession)) chain.push(resolvedFromSession);
  // Only wrap with [TakoMesh ...] anti-loop envelope for actual agent-to-agent calls;
  // human direct messages (Hub / Switch / manual CLI) stay clean raw text.
  const shouldWrapEnvelope =
    !opts.noEnvelope &&
    (Boolean(resolvedFromSession) || incomingChain.length > 0 || parsedEnv.meta.hopCount > 0);
  const deliveredMessage = shouldWrapEnvelope
    ? formatMeshEnvelope(parsedEnv.body, {
        fromSession: resolvedFromSession,
        hopCount,
        callChain: chain,
      })
    : parsedEnv.body;

  if (wait && resolvedFromSession) ctx.activeSyncWaits.set(resolvedFromSession, targetKey);
  const preferredModel =
    explicitModelCheck.model ??
    readManagedRunMeta(targetKey, ctx.takoHome)?.model ??
    (opts.sessionId !== targetKey ? readManagedRunMeta(opts.sessionId, ctx.takoHome)?.model : undefined);
  try {
    const res = await ctx.withSessionMutex(targetKey, () =>
      deliverMessageToSession({
        session: targetSession!,
        liveStatus,
        message: deliveredMessage,
        fromSession: resolvedFromSession,
        wait,
        timeoutMs: opts.timeoutMs,
        takoHome: ctx.takoHome,
        preferredModel,
        explicitModel: Boolean(explicitModelCheck.model),
      }),
    );
    if (res.ok) {
      if (res.driver === "headless_resume" && !res.queued) {
        let liveDb: ReturnType<typeof openSessionDatabase> | null = null;
        try {
          liveDb = openSessionDatabase(ctx.dbPath);
          const git = resolveGitRepoInfo(targetSession.cwd);
          liveDb.upsertLiveSession(
            {
              sessionKey: targetKey,
              clientId: targetSession.source,
              formFactor: "cli",
              cwd: targetSession.cwd,
              gitRemote: git.gitRemote,
              gitOrg: git.gitOrg,
              status: "idle_online",
              heartbeatAt: Date.now(),
              meta: {
                ...(targetSession.title ? { title: targetSession.title } : {}),
                ...(preferredModel || targetSession.model
                  ? { model: preferredModel || targetSession.model }
                  : {}),
                ...(git.gitBranch ? { gitBranch: git.gitBranch } : {}),
              },
            },
            { clearPid: true },
          );
        } catch {
          // best-effort online heartbeat after resume
        } finally {
          try {
            liveDb?.close();
          } catch {}
        }
      }
      await ctx.ensureFreshIndex(true);
    }
    return { ...res, sessionId: targetKey };
  } finally {
    if (wait && resolvedFromSession) ctx.activeSyncWaits.delete(resolvedFromSession);
  }
}
