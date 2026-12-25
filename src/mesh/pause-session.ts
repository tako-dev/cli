import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { LiveSessionRecord, UnifiedSession } from "../sessions/types";
import { readPendingInteraction, resolvePendingInteraction } from "./interaction-bridge";
import {
  detectClientFromCommandLine,
  inspectCallerProcessChain,
  isProcessAlive,
  readProcessCommandLine,
  resolveManagedPtySocket,
} from "./live-probe";
import {
  readManagedRunMeta,
  safeRunFileId,
  writeManagedRunMetaSync,
  type ManagedRunMeta,
} from "./managed-runs";
import type { InteractionAction, InteractionDecision, MeshSessionInteractResult } from "./protocol";
import { tryInterruptViaPtySocket, tryPauseAgyViaLocalRpc } from "./wakers";

export interface PauseSessionDeps {
  pauseAgyRpc?: typeof tryPauseAgyViaLocalRpc;
  interruptPty?: typeof tryInterruptViaPtySocket;
  resolvePtySocket?: typeof resolveManagedPtySocket;
  inspectAncestors?: () => number[];
  readCmdline?: (pid: number) => string | undefined;
  checkPidAlive?: (pid: number) => boolean;
  sendSigint?: (pid: number) => void;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  killWindowsTree?: (pid: number) => boolean;
  platform?: NodeJS.Platform;
}

function normalizeClientForMatch(raw?: string): string {
  const low = (raw || "").trim().toLowerCase();
  if (low === "claude-code" || low === "claude") return "claude";
  if (low === "antigravity" || low === "agy") return "agy";
  return low;
}

function matchesManagedWorkerCmdline(cmdline: string | undefined, meta: ManagedRunMeta): boolean {
  if (!cmdline) return false;
  if (cmdline.includes("_run-worker")) return true;
  try {
    if (cmdline.includes(safeRunFileId(meta.sessionKey))) return true;
    if (meta.primarySessionKey && cmdline.includes(safeRunFileId(meta.primarySessionKey))) {
      return true;
    }
  } catch {}
  return false;
}

function matchesManagedChildCmdline(cmdline: string | undefined, meta: ManagedRunMeta): boolean {
  if (!cmdline) return false;
  const actualClient = normalizeClientForMatch(detectClientFromCommandLine(cmdline));
  const expectedClient = normalizeClientForMatch(meta.client);
  if (actualClient && expectedClient && actualClient === expectedClient) return true;
  const cmdBase = basename(meta.cmd || "").toLowerCase();
  if (!cmdBase) return false;
  const lower = cmdline.toLowerCase();
  if (!lower.includes(cmdBase)) return false;
  // For generic runtimes (node/bun), require first script arg basename match too to block PID reuse.
  if (/^(?:node|bun)(?:\.exe)?$/.test(cmdBase) && meta.args.length > 0) {
    const arg0 = meta.args[0];
    if (arg0 && arg0 !== "-e") {
      const arg0Base = basename(arg0).toLowerCase();
      if (arg0Base && !lower.includes(arg0Base)) return false;
    }
  }
  return true;
}

function defaultKillWindowsTree(pid: number): boolean {
  try {
    execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], {
      timeout: 3_000,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export async function pauseOrCancelSession(opts: {
  dbPath: string;
  takoHome?: string;
  resolvedKey: string;
  candidateBridgeKeys: string[];
  action: InteractionAction;
  interactionId?: string;
  message?: string;
  targetSession: UnifiedSession | null;
  liveRow: LiveSessionRecord | null;
  isLiveAlive: (live?: LiveSessionRecord) => boolean;
  markCompleted: (dbPath: string, sessionKey: string, decision?: InteractionDecision) => Promise<void>;
  deps?: PauseSessionDeps;
}): Promise<MeshSessionInteractResult> {
  const { resolvedKey, candidateBridgeKeys } = opts;
  const deps = opts.deps ?? {};
  const pauseAgyRpc = deps.pauseAgyRpc ?? tryPauseAgyViaLocalRpc;
  const interruptPty = deps.interruptPty ?? tryInterruptViaPtySocket;
  const resolvePtySocket = deps.resolvePtySocket ?? resolveManagedPtySocket;
  const checkPidAlive = deps.checkPidAlive ?? isProcessAlive;
  const readCmdline = deps.readCmdline ?? readProcessCommandLine;
  const sendSigint = deps.sendSigint ?? ((pid: number) => process.kill(pid, "SIGINT"));
  const sendSignal =
    deps.sendSignal ??
    ((pid: number, sig: NodeJS.Signals) => {
      if (sig === "SIGINT" && deps.sendSigint) {
        deps.sendSigint(pid);
        return;
      }
      process.kill(pid, sig);
    });
  const killWindowsTree = deps.killWindowsTree ?? defaultKillWindowsTree;
  const platform = deps.platform ?? process.platform;

  // 1. If a blocking permission bridge is waiting, resolve it directly as rejected & return without firing SIGINT.
  for (const bridgeKey of candidateBridgeKeys) {
    const pending = await readPendingInteraction(bridgeKey, opts.takoHome);
    if (pending && pending.status === "pending") {
      const res = await resolvePendingInteraction(
        bridgeKey,
        {
          interactionId: opts.interactionId,
          action: "reject",
          message: opts.message || "用户从远程暂停了当前执行",
        },
        opts.takoHome,
      );
      if (!res.ok) {
        return {
          ok: false,
          sessionId: bridgeKey,
          action: opts.action,
          driver: "interaction_bridge",
          error: res.error || "未能取消待审批交互",
        };
      }
      await opts.markCompleted(opts.dbPath, bridgeKey, { action: opts.action });
      return {
        ok: true,
        sessionId: bridgeKey,
        interactionId: res.record?.interaction.id,
        action: opts.action,
        driver: "interaction_bridge",
        resolved: true,
        replyText: "已取消待审批操作并暂停继续执行",
      };
    }
  }

  // 2. Antigravity in-place local RPC cancel (safe, non-destructive).
  const isAgy =
    opts.targetSession?.source === "agy" ||
    opts.liveRow?.clientId === "agy" ||
    resolvedKey.startsWith("agy:");
  if (isAgy) {
    const nativeId =
      opts.targetSession?.nativeId ||
      (resolvedKey.includes(":") ? resolvedKey.slice(resolvedKey.indexOf(":") + 1) : resolvedKey);
    const rpcRes = await pauseAgyRpc(nativeId);
    if (rpcRes?.ok) {
      await opts.markCompleted(opts.dbPath, resolvedKey, { action: opts.action });
      return {
        ok: true,
        sessionId: resolvedKey,
        action: opts.action,
        driver: "local_rpc",
        resolved: true,
        replyText: "已通过本机 RPC 暂停 Antigravity 当前执行",
      };
    }
  }

  // 3. Managed transparent PTY socket interrupt (requires explicit JSON ACK from peer).
  const ptySocket = resolvePtySocket(resolvedKey, opts.takoHome);
  if (ptySocket) {
    const ptyRes = await interruptPty(ptySocket);
    if (ptyRes?.ok) {
      await opts.markCompleted(opts.dbPath, resolvedKey, { action: opts.action });
      return {
        ok: true,
        sessionId: resolvedKey,
        action: opts.action,
        driver: "pty_socket",
        resolved: true,
        replyText: "已向托管终端发送暂停中断信号",
      };
    }
  }

  // 3.5. Detached managed async run (spawned by `tako mesh launch --async` / Switch fast-path):
  //      - POSIX: verify PID command line against PID reuse; prefer SIGTERM to workerPid so the
  //        worker drives SIGINT -> SIGTERM -> SIGKILL escalation cleanly; fall back to SIGINT on
  //        childPid only when workerPid is absent/dead.
  //      - Windows: never hard-kill workerPid first leaving an orphan childPid; kill child tree
  //        via `taskkill /T /F` first, then terminate worker if still alive.
  //      - Persist `cancelled` only AFTER signaling succeeds so failed signals never corrupt disk state.
  const managedLookupKeys = [...new Set([resolvedKey, ...candidateBridgeKeys])];
  for (const key of managedLookupKeys) {
    const managedMeta = readManagedRunMeta(key, opts.takoHome);
    if (!managedMeta) continue;
    if (managedMeta.status !== "starting" && managedMeta.status !== "running") continue;

    const ancestorSet = new Set<number>([
      process.pid,
      process.ppid,
      ...(deps.inspectAncestors ? deps.inspectAncestors() : inspectCallerProcessChain(process.ppid).ancestorPids),
    ]);
    const isSafeAlivePid = (pid?: number): pid is number =>
      typeof pid === "number" &&
      Number.isInteger(pid) &&
      pid > 1 &&
      !ancestorSet.has(pid) &&
      checkPidAlive(pid);

    let signaled = false;
    let alreadyPersistedCancel = false;

    if (platform === "win32") {
      const childAlive = isSafeAlivePid(managedMeta.childPid);
      const workerAlive = isSafeAlivePid(managedMeta.workerPid);
      if (childAlive || workerAlive) {
        const prevStatus = managedMeta.status;
        const prevUpdatedAt = managedMeta.updatedAt;
        try {
          managedMeta.status = "cancelled";
          managedMeta.updatedAt = Date.now();
          writeManagedRunMetaSync(managedMeta, opts.takoHome);
        } catch {}

        if (childAlive && managedMeta.childPid !== undefined) {
          signaled = killWindowsTree(managedMeta.childPid) || signaled;
        }
        if (workerAlive && managedMeta.workerPid !== undefined && checkPidAlive(managedMeta.workerPid)) {
          signaled = killWindowsTree(managedMeta.workerPid) || signaled;
        }

        if (signaled) {
          alreadyPersistedCancel = true;
        } else {
          managedMeta.status = prevStatus;
          managedMeta.updatedAt = prevUpdatedAt;
          try {
            writeManagedRunMetaSync(managedMeta, opts.takoHome);
          } catch {}
        }
      }
    } else {
      const workerValid =
        isSafeAlivePid(managedMeta.workerPid) &&
        matchesManagedWorkerCmdline(readCmdline(managedMeta.workerPid), managedMeta);
      const childValid =
        isSafeAlivePid(managedMeta.childPid) &&
        matchesManagedChildCmdline(readCmdline(managedMeta.childPid), managedMeta);

      if (workerValid && managedMeta.workerPid !== undefined) {
        try {
          sendSignal(managedMeta.workerPid, "SIGTERM");
          signaled = true;
        } catch {
          // Fall through to childPid fallback below
        }
      }

      if (!signaled && childValid && managedMeta.childPid !== undefined) {
        // When signaling childPid directly without going through the worker's SIGTERM handler,
        // write `cancelled` before signaling so a fast child exit cannot misclassify as `error`,
        // and roll back disk status immediately if signaling throws.
        const prevStatus = managedMeta.status;
        const prevUpdatedAt = managedMeta.updatedAt;
        try {
          managedMeta.status = "cancelled";
          managedMeta.updatedAt = Date.now();
          writeManagedRunMetaSync(managedMeta, opts.takoHome);
          sendSignal(managedMeta.childPid, "SIGINT");
          signaled = true;
          alreadyPersistedCancel = true;
        } catch {
          managedMeta.status = prevStatus;
          managedMeta.updatedAt = prevUpdatedAt;
          try {
            writeManagedRunMetaSync(managedMeta, opts.takoHome);
          } catch {}
        }
      }
    }

    if (signaled) {
      const latestMeta = readManagedRunMeta(key, opts.takoHome) ?? managedMeta;
      if (!alreadyPersistedCancel && (latestMeta.status === "starting" || latestMeta.status === "running")) {
        latestMeta.status = "cancelled";
        latestMeta.updatedAt = Date.now();
        writeManagedRunMetaSync(latestMeta, opts.takoHome);
      }
      const canonicalKey = latestMeta.aliasedSessionKey ?? resolvedKey;
      await opts.markCompleted(opts.dbPath, resolvedKey, { action: opts.action });
      if (canonicalKey !== resolvedKey) {
        await opts.markCompleted(opts.dbPath, canonicalKey, { action: opts.action });
      }
      return {
        ok: true,
        sessionId: resolvedKey,
        action: opts.action,
        driver: "process_signal",
        resolved: true,
        replyText: "已暂停后台托管的本机 Agent 执行",
      };
    }
  }

  // 4. POSIX-only SIGINT for verified, actively running CLI processes:
  //    - Exclude self + full caller ancestor chain (never signal Switch or parent shells).
  //    - Require active running/waiting_approval status (never signal idle sessions).
  //    - Verify live process command line still matches expected CLI client (prevents PID reuse misfires).
  const livePid = opts.liveRow?.pid;
  const isActiveLiveStatus =
    opts.liveRow?.status === "running" || opts.liveRow?.status === "waiting_approval";
  if (
    platform !== "win32" &&
    opts.liveRow &&
    opts.liveRow.formFactor === "cli" &&
    isActiveLiveStatus &&
    typeof livePid === "number" &&
    Number.isInteger(livePid) &&
    livePid > 1 &&
    opts.isLiveAlive(opts.liveRow) &&
    checkPidAlive(livePid)
  ) {
    const ancestorSet = new Set<number>([
      process.pid,
      process.ppid,
      ...(deps.inspectAncestors ? deps.inspectAncestors() : inspectCallerProcessChain(process.ppid).ancestorPids),
    ]);
    if (!ancestorSet.has(livePid)) {
      const cmdline = readCmdline(livePid);
      const actualClient = normalizeClientForMatch(cmdline ? detectClientFromCommandLine(cmdline) : undefined);
      const expectedClient = normalizeClientForMatch(opts.liveRow.clientId || opts.targetSession?.source);
      if (actualClient && expectedClient && actualClient === expectedClient) {
        try {
          sendSigint(livePid);
          await opts.markCompleted(opts.dbPath, resolvedKey, { action: opts.action });
          return {
            ok: true,
            sessionId: resolvedKey,
            action: opts.action,
            driver: "process_signal",
            resolved: true,
            replyText: "已向本机 CLI 会话发送暂停信号 (SIGINT)",
          };
        } catch {
          // fall through to explicit error below
        }
      }
    }
  }

  return {
    ok: false,
    sessionId: resolvedKey,
    action: opts.action,
    error: "当前会话暂不支持远程直接暂停（可能已结束、处于空闲态或为独立桌面窗口），请在电脑端手动点击停止",
  };
}
