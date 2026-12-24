import { createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveMeshDir } from "./config";
import { isProcessAlive } from "./live-probe";
import type { InteractionDecision, PendingInteraction } from "./protocol";

export interface InteractionBridgeRecord {
  sessionKey: string;
  interaction: PendingInteraction;
  status: "pending" | "resolved";
  decision?: InteractionDecision;
  ownerPid?: number;
  expiresAt?: number;
  updatedAt: number;
}

const DEFAULT_BRIDGE_TTL_MS = 130_000;
const MAX_SAFE_FILENAME_LEN = 96;

function safeTokenFilename(raw: string, fallbackLabel: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${fallbackLabel} must be a non-empty string.`);
  }
  const sanitized = trimmed.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const base = sanitized || fallbackLabel;
  if (base.length <= MAX_SAFE_FILENAME_LEN) return base;
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  return `${base.slice(0, 64)}-${hash}`;
}

export function getInteractionFilePath(sessionKey: string, takoHome?: string): string {
  return join(
    resolveMeshDir(takoHome),
    "interactions",
    `${safeTokenFilename(sessionKey, "session")}.json`,
  );
}

function getDecisionClaimFilePath(
  sessionKey: string,
  interactionId: string,
  takoHome?: string,
): string {
  const s = safeTokenFilename(sessionKey, "session");
  const id = safeTokenFilename(interactionId, "interaction");
  return join(resolveMeshDir(takoHome), "interactions", `${s}.${id}.decision.json`);
}

async function ensureSecureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  await chmod(dirPath, 0o700).catch(() => {});
}

async function writeAtomicSecureJson(filePath: string, payload: unknown): Promise<void> {
  await ensureSecureDir(dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await writeFile(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function isBridgeRecordExpiredOrDead(record: InteractionBridgeRecord): boolean {
  if (typeof record.expiresAt === "number" && Date.now() > record.expiresAt) {
    return true;
  }
  if (typeof record.ownerPid === "number" && !isProcessAlive(record.ownerPid)) {
    return true;
  }
  return false;
}

export async function readPendingInteraction(
  sessionKey: string,
  takoHome?: string,
): Promise<InteractionBridgeRecord | null> {
  if (!sessionKey || !sessionKey.trim()) return null;
  const filePath = getInteractionFilePath(sessionKey, takoHome);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !parsed.interaction?.id) {
      return null;
    }
    const record = parsed as InteractionBridgeRecord;
    if (isBridgeRecordExpiredOrDead(record)) {
      await rm(filePath, { force: true }).catch(() => {});
      await rm(getDecisionClaimFilePath(sessionKey, record.interaction.id, takoHome), {
        force: true,
      }).catch(() => {});
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

export async function registerPendingInteraction(
  sessionKey: string,
  interaction: PendingInteraction,
  takoHome?: string,
  opts?: { ownerPid?: number; ttlMs?: number },
): Promise<InteractionBridgeRecord> {
  const now = Date.now();
  const ttlMs = Math.max(1_000, opts?.ttlMs ?? DEFAULT_BRIDGE_TTL_MS);
  const record: InteractionBridgeRecord = {
    sessionKey,
    interaction,
    status: "pending",
    ownerPid: opts?.ownerPid ?? process.pid,
    expiresAt: now + ttlMs,
    updatedAt: now,
  };
  await rm(getDecisionClaimFilePath(sessionKey, interaction.id, takoHome), { force: true }).catch(
    () => {},
  );
  await writeAtomicSecureJson(getInteractionFilePath(sessionKey, takoHome), record);
  return record;
}

export async function clearPendingInteraction(
  sessionKey: string,
  interactionId?: string,
  takoHome?: string,
): Promise<void> {
  if (!sessionKey || !sessionKey.trim()) return;
  const filePath = getInteractionFilePath(sessionKey, takoHome);
  let targetId = interactionId;
  if (interactionId) {
    const existing = await readPendingInteraction(sessionKey, takoHome);
    if (existing && existing.interaction.id !== interactionId) {
      return;
    }
  } else {
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      if (typeof parsed?.interaction?.id === "string") {
        targetId = parsed.interaction.id;
      }
    } catch {}
  }
  await rm(filePath, { force: true }).catch(() => {});
  if (targetId) {
    await rm(getDecisionClaimFilePath(sessionKey, targetId, takoHome), { force: true }).catch(
      () => {},
    );
  }
}

export async function resolvePendingInteraction(
  sessionKey: string,
  decision: InteractionDecision,
  takoHome?: string,
): Promise<{ ok: boolean; record?: InteractionBridgeRecord; error?: string }> {
  const existing = await readPendingInteraction(sessionKey, takoHome);
  if (!existing) {
    return {
      ok: false,
      error: `No pending interaction found for session '${sessionKey}'.`,
    };
  }
  if (existing.status !== "pending") {
    return {
      ok: false,
      error: `Pending interaction '${existing.interaction.id}' was already resolved.`,
    };
  }
  if (existing.interaction.canRespondRemotely !== true) {
    return {
      ok: false,
      error: "This pending interaction cannot be approved remotely (hook is non-blocking).",
    };
  }
  if (decision.interactionId && decision.interactionId !== existing.interaction.id) {
    return {
      ok: false,
      error: `Interaction ID mismatch: expected '${existing.interaction.id}', got '${decision.interactionId}'.`,
    };
  }
  if (decision.action === "answer" && existing.interaction.kind !== "ask_question") {
    return {
      ok: false,
      error: `Action 'answer' is only supported for ask_question interactions; use 'approve' or 'reject'.`,
    };
  }

  const finalDecision: InteractionDecision = {
    ...decision,
    interactionId: decision.interactionId ?? existing.interaction.id,
    decidedAt: Date.now(),
  };

  // Atomic O_CREAT | O_EXCL claim guarantees strictly at most one concurrent resolver succeeds.
  const claimPath = getDecisionClaimFilePath(sessionKey, existing.interaction.id, takoHome);
  await ensureSecureDir(dirname(claimPath));
  let handle;
  try {
    handle = await open(claimPath, "wx", 0o600);
  } catch (err: any) {
    if (err?.code === "EEXIST") {
      return {
        ok: false,
        error: `Pending interaction '${existing.interaction.id}' was already resolved.`,
      };
    }
    throw err;
  }

  try {
    await handle.writeFile(`${JSON.stringify(finalDecision, null, 2)}\n`, "utf8");
    await chmod(claimPath, 0o600).catch(() => {});
  } finally {
    await handle.close();
  }

  const nextRecord: InteractionBridgeRecord = {
    ...existing,
    status: "resolved",
    decision: finalDecision,
    updatedAt: Date.now(),
  };
  await writeAtomicSecureJson(getInteractionFilePath(sessionKey, takoHome), nextRecord);
  return { ok: true, record: nextRecord };
}

export async function waitForInteractionDecision(
  sessionKey: string,
  interactionId: string,
  timeoutMs: number,
  takoHome?: string,
  opts?: { pollIntervalMs?: number },
): Promise<InteractionDecision | null> {
  const pollIntervalMs = Math.max(20, opts?.pollIntervalMs ?? 150);
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    const record = await readPendingInteraction(sessionKey, takoHome);
    if (!record) {
      return null;
    }
    if (record.interaction.id !== interactionId) {
      return null;
    }
    if (record.status === "resolved" && record.decision) {
      await clearPendingInteraction(sessionKey, interactionId, takoHome);
      return record.decision;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      await clearPendingInteraction(sessionKey, interactionId, takoHome);
      return null;
    }
    await Bun.sleep(Math.min(pollIntervalMs, remaining));
  }
}
