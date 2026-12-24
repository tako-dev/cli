import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openSessionDatabase } from "../sessions";
import type { LastTurnSummary, LiveSessionStatus } from "../sessions/types";
import { resolveGitRepoInfo, resolveMeshDir } from "./config";
import {
  MAX_SAFE_RUN_ID_LEN,
  RECENT_COMPLETED_WINDOW_MS,
  RUN_RETENTION_MS,
  WIN_BUNFS_RE,
  type ManagedRunMeta,
  type ManagedStreamEvent,
} from "./managed-runs-types";

export function safeRunFileId(sessionKey: string): string {
  const trimmed = (sessionKey || "").trim();
  if (!trimmed) throw new Error("sessionKey must be a non-empty string.");
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  const base = sanitized || "run";
  if (base.length <= MAX_SAFE_RUN_ID_LEN) return base;
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  return `${base.slice(0, 64)}-${hash}`;
}

export function resolveManagedRunsDir(takoHome?: string): string {
  return join(resolveMeshDir(takoHome), "runs");
}

export function getManagedRunMetaPath(sessionKey: string, takoHome?: string): string {
  return join(resolveManagedRunsDir(takoHome), `${safeRunFileId(sessionKey)}.json`);
}

export function getManagedRunStreamPath(sessionKey: string, takoHome?: string): string {
  return join(resolveManagedRunsDir(takoHome), `${safeRunFileId(sessionKey)}.stream.jsonl`);
}

export function getManagedRunWorkerPidPath(sessionKey: string, takoHome?: string): string {
  return join(resolveManagedRunsDir(takoHome), `${safeRunFileId(sessionKey)}.worker.pid`);
}

export function ensureRunsDirSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {}
}

export function writeAtomicSecureFileSync(filePath: string, content: string): void {
  ensureRunsDirSync(dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {}
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {}
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function writeAtomicSecureJsonSync(filePath: string, payload: unknown): void {
  writeAtomicSecureFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

export function appendManagedStreamEventSync(streamPath: string, event: ManagedStreamEvent): void {
  ensureRunsDirSync(dirname(streamPath));
  appendFileSync(streamPath, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(streamPath, 0o600);
  } catch {}
}

export function writeManagedRunMetaSync(
  meta: ManagedRunMeta,
  takoHome?: string,
  primaryPath?: string,
): void {
  const effectiveHome = takoHome ?? meta.takoHome;
  const targetPath = primaryPath ?? getManagedRunMetaPath(meta.sessionKey, effectiveHome);
  writeAtomicSecureJsonSync(targetPath, meta);
  const streamPath = meta.streamPath ?? getManagedRunStreamPath(meta.sessionKey, effectiveHome);

  if (meta.aliasedSessionKey && meta.aliasedSessionKey !== meta.sessionKey) {
    const aliasPath = getManagedRunMetaPath(meta.aliasedSessionKey, effectiveHome);
    if (aliasPath !== targetPath) {
      const aliasMeta: ManagedRunMeta = {
        ...meta,
        sessionKey: meta.aliasedSessionKey,
        aliasedSessionKey: meta.aliasedSessionKey,
        primarySessionKey: meta.primarySessionKey ?? meta.sessionKey,
        streamPath,
      };
      writeAtomicSecureJsonSync(aliasPath, aliasMeta);
    }
  }

  if (meta.primarySessionKey && meta.primarySessionKey !== meta.sessionKey) {
    const origPath = getManagedRunMetaPath(meta.primarySessionKey, effectiveHome);
    if (origPath !== targetPath) {
      const origMeta: ManagedRunMeta = {
        ...meta,
        sessionKey: meta.primarySessionKey,
        aliasedSessionKey: meta.aliasedSessionKey ?? meta.sessionKey,
        primarySessionKey: undefined,
        streamPath,
      };
      writeAtomicSecureJsonSync(origPath, origMeta);
    }
  }
}

function readWorkerPidSidecar(sessionKey: string, takoHome?: string): number | undefined {
  try {
    const pidPath = getManagedRunWorkerPidPath(sessionKey, takoHome);
    if (!existsSync(pidPath)) return undefined;
    const raw = readFileSync(pidPath, "utf8").trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readManagedRunMeta(sessionKey: string, takoHome?: string): ManagedRunMeta | null {
  if (!sessionKey || !sessionKey.trim()) return null;
  try {
    const filePath = getManagedRunMetaPath(sessionKey, takoHome);
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.sessionKey !== "string") {
      return null;
    }
    const meta = parsed as ManagedRunMeta;
    if (!meta.workerPid) {
      const effectiveHome = takoHome ?? meta.takoHome;
      const sidecarPid =
        readWorkerPidSidecar(meta.sessionKey, effectiveHome) ??
        (meta.primarySessionKey ? readWorkerPidSidecar(meta.primarySessionKey, effectiveHome) : undefined);
      if (sidecarPid !== undefined) {
        meta.workerPid = sidecarPid;
      }
    }
    return meta;
  } catch {
    return null;
  }
}

export function resolveManagedRunAlias(sessionKey: string, takoHome?: string): string | undefined {
  const meta = readManagedRunMeta(sessionKey, takoHome);
  if (meta?.aliasedSessionKey && meta.aliasedSessionKey !== sessionKey) {
    return meta.aliasedSessionKey;
  }
  return undefined;
}

export function cleanupExpiredManagedRuns(runsDir: string, protectIds?: Set<string>): number {
  if (!existsSync(runsDir)) return 0;
  const now = Date.now();
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.endsWith(".json") && !name.endsWith(".stream.jsonl") && !name.endsWith(".worker.pid")) {
      continue;
    }
    if (protectIds && [...protectIds].some((id) => name.startsWith(`${id}.`))) continue;
    const full = join(runsDir, name);
    try {
      const st = statSync(full);
      if (now - st.mtimeMs > RUN_RETENTION_MS) {
        rmSync(full, { force: true });
        removed++;
      }
    } catch {}
  }
  return removed;
}

/**
 * Lists recently completed/errored/cancelled managed runs (default last 15 min)
 * so clients without native transcripts (e.g. grok/pi) or not-yet-indexed sessions
 * do not abruptly vanish from `tako mesh list` the moment the worker exits.
 */
export function listRecentCompletedManagedRuns(
  takoHome?: string,
  windowMs = RECENT_COMPLETED_WINDOW_MS,
): ManagedRunMeta[] {
  const runsDir = resolveManagedRunsDir(takoHome);
  if (!existsSync(runsDir)) return [];
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return [];
  }
  const now = Date.now();
  const byCanonical = new Map<string, ManagedRunMeta>();
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(runsDir, name), "utf8")) as ManagedRunMeta;
      if (!parsed || typeof parsed !== "object" || typeof parsed.sessionKey !== "string") continue;
      if (parsed.status === "starting" || parsed.status === "running") continue;
      const finishedAt = parsed.endedAt ?? parsed.updatedAt ?? parsed.startedAt;
      if (!Number.isFinite(finishedAt) || now - finishedAt > windowMs) continue;
      const canonical = parsed.aliasedSessionKey ?? parsed.sessionKey;
      const prev = byCanonical.get(canonical);
      if (!prev || (parsed.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
        byCanonical.set(canonical, parsed);
      }
    } catch {}
  }
  return [...byCanonical.values()];
}

export function resolveDefaultDbPath(takoHome?: string): string {
  const base = takoHome?.trim() || process.env.TAKO_HOME?.trim() || join(homedir(), ".tako");
  return join(base, "session-index", "sessions.db");
}

export function resolveCliEntryForWorker(argv1 = process.argv[1]): string | undefined {
  if (argv1 && (argv1.startsWith("/$bunfs/") || WIN_BUNFS_RE.test(argv1))) {
    return undefined;
  }
  if (argv1 && existsSync(argv1) && !/\.test\.[jt]sx?$/.test(argv1)) {
    return argv1;
  }
  try {
    const thisDir = dirname(fileURLToPath(import.meta.url));
    const siblingDistEntry = resolve(thisDir, "index.js");
    if (existsSync(siblingDistEntry)) return siblingDistEntry;
    const parentDistEntry = resolve(thisDir, "..", "index.js");
    if (existsSync(parentDistEntry)) return parentDistEntry;
    const srcEntry = resolve(thisDir, "..", "index.ts");
    if (existsSync(srcEntry)) return srcEntry;
    const distEntry = resolve(thisDir, "..", "..", "dist", "index.js");
    if (existsSync(distEntry)) return distEntry;
  } catch {}
  return argv1;
}

export function upsertManagedLiveSession(params: {
  dbPath: string;
  sessionKey: string;
  client: string;
  cwd: string;
  pid?: number;
  clearPid?: boolean;
  status: LiveSessionStatus;
  title: string;
  currentActivity?: string;
  model?: string;
  workerPid?: number;
  startedAt: number;
  lastTurnSummary?: LastTurnSummary;
  deleteOldKey?: string;
}): boolean {
  let db: ReturnType<typeof openSessionDatabase> | null = null;
  try {
    db = openSessionDatabase(params.dbPath);
    const git = resolveGitRepoInfo(params.cwd);
    const meta: Record<string, unknown> = {
      title: params.title,
      managedRun: true,
      turnStartedAt: params.startedAt,
      ...(params.currentActivity ? { currentActivity: params.currentActivity } : {}),
      ...(params.model ? { model: params.model } : {}),
      ...(git.gitBranch ? { gitBranch: git.gitBranch } : {}),
      ...(params.workerPid !== undefined ? { workerPid: params.workerPid } : {}),
      ...(params.lastTurnSummary ? { lastTurnSummary: params.lastTurnSummary } : {}),
    };
    db.upsertLiveSession(
      {
        sessionKey: params.sessionKey,
        clientId: params.client,
        formFactor: "cli",
        pid: params.clearPid ? undefined : params.pid,
        cwd: params.cwd,
        gitRemote: git.gitRemote,
        gitOrg: git.gitOrg,
        status: params.status,
        heartbeatAt: Date.now(),
        meta,
      },
      { clearPid: params.clearPid },
    );
    if (params.deleteOldKey && params.deleteOldKey !== params.sessionKey) {
      db.deleteLiveSession(params.deleteOldKey);
    }
    return true;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function collectOtherBoundSessionIds(runsDir: string, selfMeta: ManagedRunMeta): Set<string> {
  const excluded = new Set<string>();
  if (!existsSync(runsDir)) return excluded;
  let entries: string[];
  try {
    entries = readdirSync(runsDir);
  } catch {
    return excluded;
  }
  const selfKeys = new Set<string>([
    selfMeta.sessionKey,
    ...(selfMeta.primarySessionKey ? [selfMeta.primarySessionKey] : []),
    ...(selfMeta.aliasedSessionKey ? [selfMeta.aliasedSessionKey] : []),
  ]);
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(runsDir, name), "utf8")) as ManagedRunMeta;
      if (!parsed || typeof parsed !== "object") continue;
      if (
        selfKeys.has(parsed.sessionKey) ||
        (parsed.primarySessionKey && selfKeys.has(parsed.primarySessionKey))
      ) {
        continue;
      }
      if (parsed.client !== selfMeta.client) continue;
      const bound = parsed.aliasedSessionKey ?? parsed.sessionKey;
      if (!bound || bound.includes(":managed-")) continue;
      excluded.add(bound);
      const colonIdx = bound.indexOf(":");
      if (colonIdx > 0) excluded.add(bound.slice(colonIdx + 1));
    } catch {}
  }
  return excluded;
}
