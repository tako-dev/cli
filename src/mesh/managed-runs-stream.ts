import { existsSync, readFileSync } from "node:fs";
import { makeMessage } from "../sessions/parser-utils";
import type {
  LastTurnStopReason,
  LastTurnSummary,
  ParsedSessionMessage,
  SessionRuntimeHint,
  ToolStepMeta,
} from "../sessions/types";
import { isProcessAlive } from "./live-probe";
import { getManagedRunStreamPath, readManagedRunMeta } from "./managed-runs-store";
import {
  STARTING_GRACE_MS,
  type ManagedRunMeta,
  type ManagedRunTurnsResult,
  type ManagedStreamEvent,
} from "./managed-runs-types";
import { formatToolStepText } from "./protocol";

// ---------------------------------------------------------------------------
// Stream Reconstruction & Managed->Native Coordinate Alignment
// ---------------------------------------------------------------------------

function checkManagedRunAlive(meta: ManagedRunMeta): { isActive: boolean; wasZombie: boolean } {
  const statusActive = meta.status === "starting" || meta.status === "running";
  if (!statusActive) return { isActive: false, wasZombie: false };

  const hasWorkerPid = typeof meta.workerPid === "number" && Number.isInteger(meta.workerPid) && meta.workerPid > 0;
  const hasChildPid = typeof meta.childPid === "number" && Number.isInteger(meta.childPid) && meta.childPid > 0;

  if (hasWorkerPid || hasChildPid) {
    const alive =
      (hasWorkerPid && isProcessAlive(meta.workerPid)) ||
      (hasChildPid && isProcessAlive(meta.childPid));
    return alive ? { isActive: true, wasZombie: false } : { isActive: false, wasZombie: true };
  }

  if (Date.now() - meta.updatedAt < STARTING_GRACE_MS) {
    return { isActive: true, wasZombie: false };
  }
  return { isActive: false, wasZombie: true };
}

function readManagedStreamEvents(streamPath: string): ManagedStreamEvent[] {
  if (!existsSync(streamPath)) return [];
  let raw: string;
  try {
    raw = readFileSync(streamPath, "utf8");
  } catch {
    return [];
  }
  const events: ManagedStreamEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
        events.push(parsed as ManagedStreamEvent);
      }
    } catch {
      // Ignore partial trailing line being appended concurrently
    }
  }
  return events;
}

export function readManagedRunTurns(
  sessionKey: string,
  takoHome?: string,
): ManagedRunTurnsResult | null {
  const meta = readManagedRunMeta(sessionKey, takoHome);
  if (!meta) return null;

  const streamPath = meta.streamPath ?? getManagedRunStreamPath(meta.sessionKey, takoHome ?? meta.takoHome);
  const events = readManagedStreamEvents(streamPath);
  const { isActive, wasZombie } = checkManagedRunAlive(meta);

  const turns: ParsedSessionMessage[] = [];
  const toolByCallId = new Map<string, { turnIdx: number; startedAt: number }>();
  const toolStartByIdx = new Map<number, number>();
  const assistantByMessageId = new Map<string, number>();
  const openPartialAssistantById = new Map<string, number>();
  const currentTurnSealedTexts = new Set<string>();

  let openDeltaAssistant: ParsedSessionMessage | null = null;
  let unsealedDeltaAssistant: ParsedSessionMessage | null = null;
  let lastStatusActivity: string | undefined;
  let lastEventType: ManagedStreamEvent["type"] | undefined;
  let lastEventTs = meta.startedAt;
  let lastModel = meta.model;
  let toolCount = 0;
  let hasError = false;

  for (const ev of events) {
    if (typeof ev.ts === "number" && ev.ts > lastEventTs) lastEventTs = ev.ts;
    lastEventType = ev.type;

    if (ev.type === "user") {
      openDeltaAssistant = null;
      unsealedDeltaAssistant = null;
      currentTurnSealedTexts.clear();
      turns.push(makeMessage(turns.length, "user", ev.text, ev.ts));
      continue;
    }

    if (ev.type === "status") {
      if (ev.activity && ev.activity.trim()) {
        lastStatusActivity = ev.activity.trim();
      }
      continue;
    }

    if (ev.type === "assistant_delta") {
      if (!ev.text) continue;
      if (openDeltaAssistant) {
        openDeltaAssistant.text += ev.text;
        openDeltaAssistant.timestamp = ev.ts;
      } else {
        const msg = makeMessage(turns.length, "assistant", ev.text, ev.ts);
        turns.push(msg);
        openDeltaAssistant = msg;
        unsealedDeltaAssistant = msg;
      }
      continue;
    }

    if (ev.type === "assistant") {
      if (ev.model) lastModel = ev.model;
      const incoming = ev.text;
      if (!incoming.trim()) {
        openDeltaAssistant = null;
        continue;
      }
      const trimmedIncoming = incoming.trim();

      let resolvedIdx: number | undefined;

      if (ev.messageId && assistantByMessageId.has(ev.messageId)) {
        const idx = assistantByMessageId.get(ev.messageId)!;
        const target = turns[idx];
        if (target) {
          target.text = incoming;
          target.timestamp = ev.ts;
        }
        resolvedIdx = idx;
        if (!ev.partial) currentTurnSealedTexts.add(trimmedIncoming);
        openDeltaAssistant = null;
        unsealedDeltaAssistant = null;
      } else if (unsealedDeltaAssistant) {
        unsealedDeltaAssistant.text = incoming;
        unsealedDeltaAssistant.timestamp = ev.ts;
        resolvedIdx = unsealedDeltaAssistant.ordinal;
        if (ev.messageId) assistantByMessageId.set(ev.messageId, resolvedIdx);
        if (!ev.partial) currentTurnSealedTexts.add(trimmedIncoming);
        openDeltaAssistant = null;
        unsealedDeltaAssistant = null;
      } else if (!ev.partial && currentTurnSealedTexts.has(trimmedIncoming)) {
        // Deduplicate repeated pre-tool assistant snapshots (e.g. Claude --include-partial-messages
        // emitting assistant([text]) then assistant([text, tool_use]) across tool_use start).
        for (let i = turns.length - 1; i >= 0; i--) {
          if (turns[i].role === "assistant" && turns[i].text.trim() === trimmedIncoming) {
            resolvedIdx = i;
            if (ev.messageId) assistantByMessageId.set(ev.messageId, i);
            turns[i].timestamp = ev.ts;
            break;
          }
        }
        openDeltaAssistant = null;
      } else {
        const idx = turns.length;
        turns.push(makeMessage(idx, "assistant", incoming, ev.ts));
        resolvedIdx = idx;
        if (ev.messageId) assistantByMessageId.set(ev.messageId, idx);
        if (!ev.partial) currentTurnSealedTexts.add(trimmedIncoming);
        openDeltaAssistant = null;
      }

      if (ev.messageId) {
        if (ev.partial === true && resolvedIdx !== undefined) {
          openPartialAssistantById.set(ev.messageId, resolvedIdx);
        } else {
          openPartialAssistantById.delete(ev.messageId);
        }
      }
      continue;
    }

    if (ev.type === "tool_start") {
      openDeltaAssistant = null;
      const existing = ev.callId ? toolByCallId.get(ev.callId) : undefined;
      if (existing) {
        const msg = turns[existing.turnIdx];
        if (msg?.tool) {
          if (ev.toolName && ev.toolName !== "tool") msg.tool.toolName = ev.toolName;
          if (ev.summary && (ev.argsPreview || msg.tool.summary === msg.tool.toolName)) {
            msg.tool.summary = ev.summary;
          }
          if (ev.argsPreview) msg.tool.argsPreview = ev.argsPreview;
          msg.text = formatToolStepText(msg.tool);
        }
        continue;
      }

      const toolMeta: ToolStepMeta = {
        toolName: ev.toolName || "tool",
        ...(ev.callId ? { callId: ev.callId } : {}),
        summary: ev.summary || ev.toolName || "tool",
        ...(ev.argsPreview ? { argsPreview: ev.argsPreview } : {}),
        status: "running",
      };
      const turnIdx = turns.length;
      turns.push(makeMessage(turnIdx, "tool", formatToolStepText(toolMeta), ev.ts, toolMeta));
      toolCount++;
      toolStartByIdx.set(turnIdx, ev.ts);
      if (ev.callId) {
        toolByCallId.set(ev.callId, { turnIdx, startedAt: ev.ts });
      }
      continue;
    }

    if (ev.type === "tool_done") {
      openDeltaAssistant = null;
      unsealedDeltaAssistant = null;
      currentTurnSealedTexts.clear();

      let targetIdx: number | undefined;
      let startedAt: number | undefined;
      if (ev.callId && toolByCallId.has(ev.callId)) {
        const ref = toolByCallId.get(ev.callId)!;
        targetIdx = ref.turnIdx;
        startedAt = ref.startedAt;
      } else {
        for (let i = turns.length - 1; i >= 0; i--) {
          const t = turns[i];
          if (t.role !== "tool" || !t.tool || t.tool.status !== "running") continue;
          if (ev.toolName && ev.toolName !== "tool" && t.tool.toolName !== ev.toolName) continue;
          targetIdx = i;
          startedAt = toolStartByIdx.get(i);
          break;
        }
      }

      if (targetIdx !== undefined && turns[targetIdx]?.tool) {
        const msg = turns[targetIdx];
        const tool = msg.tool!;
        if (ev.toolName && ev.toolName !== "tool" && tool.toolName === "tool") {
          tool.toolName = ev.toolName;
        }
        tool.status = ev.status;
        if (ev.outputPreview !== undefined) tool.outputPreview = ev.outputPreview;
        if (ev.exitCode !== undefined) tool.exitCode = ev.exitCode;
        if (startedAt !== undefined && ev.ts >= startedAt) {
          tool.durationMs = ev.ts - startedAt;
        }
        msg.text = formatToolStepText(tool);
      } else {
        const toolMeta: ToolStepMeta = {
          toolName: ev.toolName || "tool",
          ...(ev.callId ? { callId: ev.callId } : {}),
          summary: ev.toolName || "tool",
          status: ev.status,
          ...(ev.outputPreview ? { outputPreview: ev.outputPreview } : {}),
          ...(ev.exitCode !== undefined ? { exitCode: ev.exitCode } : {}),
        };
        turns.push(makeMessage(turns.length, "tool", formatToolStepText(toolMeta), ev.ts, toolMeta));
        toolCount++;
      }
      continue;
    }

    if (ev.type === "error") {
      openDeltaAssistant = null;
      unsealedDeltaAssistant = null;
      currentTurnSealedTexts.clear();
      hasError = true;
      if (ev.message && ev.message.trim()) {
        const errText = `错误: ${ev.message.trim()}`;
        const prev = turns[turns.length - 1];
        if (!prev || prev.text !== errText) {
          turns.push(makeMessage(turns.length, "system", errText, ev.ts));
        }
      }
      continue;
    }

    if (ev.type === "done") {
      openDeltaAssistant = null;
      unsealedDeltaAssistant = null;
      if (ev.replyText && ev.replyText.trim()) {
        const replyTrimmed = ev.replyText.trim();
        let lastToolIdx = -1;
        for (let i = turns.length - 1; i >= 0; i--) {
          if (turns[i].role === "tool") {
            lastToolIdx = i;
            break;
          }
        }
        let postToolAssistant: ParsedSessionMessage | undefined;
        for (let i = turns.length - 1; i > lastToolIdx; i--) {
          if (turns[i].role === "assistant" && turns[i].text.trim()) {
            postToolAssistant = turns[i];
            break;
          }
        }
        const alreadyCovered =
          postToolAssistant !== undefined &&
          (postToolAssistant.text.trim() === replyTrimmed ||
            postToolAssistant.text.trim().includes(replyTrimmed));
        if (!alreadyCovered) {
          turns.push(makeMessage(turns.length, "assistant", replyTrimmed, ev.ts));
        }
      }
      continue;
    }
  }

  if (!isActive) {
    for (const msg of turns) {
      if (msg.role === "tool" && msg.tool && msg.tool.status === "running") {
        msg.tool.status = "error";
        msg.text = formatToolStepText(msg.tool);
      }
    }
  }

  let inFlightActivity: string | undefined;
  let firstMutableOrdinal: number | undefined;
  const trackMutable = (ord: number) => {
    if (firstMutableOrdinal === undefined || ord < firstMutableOrdinal) {
      firstMutableOrdinal = ord;
    }
  };

  if (isActive) {
    let latestRunningTool: ParsedSessionMessage | undefined;
    for (const msg of turns) {
      if (msg.role === "tool" && msg.tool?.status === "running") {
        latestRunningTool = msg;
        trackMutable(msg.ordinal);
      }
    }
    if (openDeltaAssistant) trackMutable(openDeltaAssistant.ordinal);
    if (unsealedDeltaAssistant) trackMutable(unsealedDeltaAssistant.ordinal);
    for (const ord of openPartialAssistantById.values()) {
      trackMutable(ord);
    }

    if (latestRunningTool?.tool) {
      inFlightActivity = `正在执行 ${latestRunningTool.tool.toolName}: ${latestRunningTool.tool.summary}`;
    } else if (
      lastEventType === "assistant_delta" ||
      openDeltaAssistant ||
      openPartialAssistantById.size > 0
    ) {
      inFlightActivity = "正在回复…";
    } else if (lastStatusActivity) {
      inFlightActivity = lastStatusActivity;
    } else {
      inFlightActivity = meta.status === "starting" ? "正在启动本机 Agent…" : "正在运行…";
    }
  }

  const stopReason: LastTurnStopReason = isActive
    ? "running"
    : meta.status === "cancelled"
      ? "cancelled"
      : meta.status === "error" ||
          hasError ||
          wasZombie ||
          (meta.exitCode !== undefined && meta.exitCode !== 0)
        ? "error"
        : "completed";

  const completedAt = isActive ? lastEventTs : meta.endedAt ?? lastEventTs ?? meta.updatedAt;
  const lastTurnSummary: LastTurnSummary = {
    completedAt,
    ...(!isActive && completedAt >= meta.startedAt ? { durationMs: completedAt - meta.startedAt } : {}),
    toolCount,
    stopReason,
    ...(lastModel ? { model: lastModel } : {}),
  };

  const runtimeHint: SessionRuntimeHint = {
    ...(inFlightActivity ? { inFlightActivity } : {}),
    lastTurnSummary,
  };

  const effectiveMeta: ManagedRunMeta = wasZombie
    ? {
        ...meta,
        status: "error",
        error: meta.error ?? "Background managed worker process exited unexpectedly",
      }
    : meta;

  return {
    meta: effectiveMeta,
    turns,
    runtimeHint,
    isActive,
    ...(firstMutableOrdinal !== undefined ? { firstMutableOrdinal } : {}),
  };
}

/**
 * Checks whether a finalized native transcript aligns with a recently completed managed run
 * at the caller's `since` cursor. Returns `false` when ordinals/roles diverged (e.g. native
 * inserted `reasoning` blocks or collapsed tool steps), signaling `bus.readSession` to emit
 * a single `cursorReset: true` with the canonical native tail window.
 */
export function nativeAlignsWithManaged(
  nativeTurns: ParsedSessionMessage[],
  managedTurns: ParsedSessionMessage[],
  since: number,
): boolean {
  const nativeBefore = nativeTurns.filter((m) => m.ordinal < since);
  const managedBefore = managedTurns.filter((m) => m.ordinal < since);
  if (nativeBefore.length !== managedBefore.length) return false;
  for (let i = 0; i < nativeBefore.length; i++) {
    if (nativeBefore[i].role !== managedBefore[i].role) return false;
    if (nativeBefore[i].ordinal !== managedBefore[i].ordinal) return false;
  }

  // If the caller's cursor sits on a turn that also existed in the managed stream (e.g. held at
  // a mutable turn during streaming), verify the turn at `since` itself has not shifted roles/callIds.
  const managedAt = managedTurns.find((m) => m.ordinal === since);
  if (managedAt) {
    const nativeAt = nativeTurns.find((m) => m.ordinal === since);
    if (!nativeAt || nativeAt.role !== managedAt.role) return false;
    if (
      managedAt.role === "tool" &&
      managedAt.tool?.callId &&
      nativeAt.tool?.callId &&
      managedAt.tool.callId !== nativeAt.tool.callId
    ) {
      return false;
    }
  }
  return true;
}
