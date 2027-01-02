import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  LEGACY_BACKUP_DIRNAME,
  PERSONAL_BACKUP_DIRNAME,
  SEAT_STATE_SUBDIR,
} from "./constants";
import {
  atomicWriteFile,
  canonicalizeSeatPath,
  readOptionalText,
  safeUnlink,
  sha256Hex,
} from "./fs-util";
import { SEAT_LOCK_CORRUPT_STALE_MS, SEAT_LOCK_EMPTY_STALE_MS } from "./timeouts";
import type { SeatSessionReceipt } from "./session";
import type { SharedBridgeRecord } from "./shared-bridge-state";
import { readVerifiedBackup, type GeminiSessionManifest, type ManagedFileKey } from "./storage";

export interface SeatStateDocument {
  version: 2;
  receipt?: SeatSessionReceipt;
  shared_bridge?: SharedBridgeRecord;
  updated_at?: string;
}

export interface SeatStateReadResult {
  status: "missing" | "valid" | "corrupt";
  doc: SeatStateDocument | null;
  path: string;
}

export function homeSeatStateDir(homeDir: string): string {
  return join(canonicalizeSeatPath(homeDir), ".tako", SEAT_STATE_SUBDIR);
}

export function seatStateFilePath(homeDir: string): string {
  return join(homeSeatStateDir(homeDir), "state.json");
}

export function seatReceiptPath(homeDir: string): string {
  return seatStateFilePath(homeDir);
}

export function homeSharedBridgeRecordPath(homeDir: string): string {
  return seatStateFilePath(homeDir);
}

export function seatCoordLockPath(homeDir: string): string {
  return join(homeSeatStateDir(homeDir), "coord.lock");
}

export function seatLockPath(homeDir: string): string {
  return join(homeSeatStateDir(homeDir), "session.lock");
}

export function personalBackupDir(stateDir: string): string {
  return join(stateDir, PERSONAL_BACKUP_DIRNAME);
}

export function legacyGeminiSessionPath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini-session.json");
}

export function legacyGeminiBridgePath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini-bridge.json");
}

export function legacyGeminiLockPath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini.lock");
}

export function legacyGeminiCoordLockPath(homeDir: string): string {
  return join(homeDir, ".gemini", ".tako-seat-gemini-coord.lock");
}

export function legacyLocalBridgePath(stateDir: string): string {
  return join(stateDir, "shared-bridge.json");
}

function isPidAliveQuick(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function isValidSeatReceipt(val: unknown): val is SeatSessionReceipt {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const r = val as Partial<SeatSessionReceipt>;
  return (
    typeof r.owner === "string" &&
    r.owner.length === 64 &&
    typeof r.gateway === "string" &&
    r.gateway.length === 64 &&
    typeof r.token_hash === "string" &&
    r.token_hash.length === 64
  );
}

export function isValidSharedBridgeRecord(val: unknown): val is SharedBridgeRecord {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const p = val as Partial<SharedBridgeRecord>;
  return (
    p.version === 1 &&
    typeof p.instance_id === "string" &&
    p.instance_id.length > 0 &&
    typeof p.pid === "number" &&
    p.pid > 0 &&
    typeof p.control_port === "number" &&
    p.control_port > 0 &&
    typeof p.bridge_secret === "string" &&
    p.bridge_secret.length > 0 &&
    typeof p.proxy_url === "string" &&
    p.proxy_url.startsWith("http://127.0.0.1:")
  );
}

function parseStateDocumentRaw(raw: string): SeatStateDocument | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version === 2) {
      const receipt = parsed.receipt;
      if (receipt !== undefined && !isValidSeatReceipt(receipt)) return null;
      const bridge = parsed.shared_bridge;
      return {
        version: 2,
        ...(receipt ? { receipt } : {}),
        ...(isValidSharedBridgeRecord(bridge) ? { shared_bridge: bridge } : {}),
        ...(typeof parsed.updated_at === "string" ? { updated_at: parsed.updated_at } : {}),
      };
    }
    if (isValidSeatReceipt(parsed)) return { version: 2, receipt: parsed };
    if (isValidSharedBridgeRecord(parsed)) return { version: 2, shared_bridge: parsed };
  } catch {
    // corrupt JSON
  }
  return null;
}

export function isLegacyLockStale(lockPath: string): boolean {
  try {
    const raw = readFileSync(lockPath, "utf8");
    if (!raw.trim()) {
      return Date.now() - statSync(lockPath).mtimeMs > SEAT_LOCK_EMPTY_STALE_MS;
    }
    const parsed = JSON.parse(raw) as { pid?: unknown };
    return !isPidAliveQuick(parsed.pid);
  } catch {
    try {
      return Date.now() - statSync(lockPath).mtimeMs > SEAT_LOCK_CORRUPT_STALE_MS;
    } catch {
      return true;
    }
  }
}

function hasLiveLegacyBridgeFile(filePath: string): boolean {
  if (!filePath || !existsSync(filePath)) return false;
  const raw = readOptionalText(filePath);
  if (!raw) return false;
  const parsed = parseStateDocumentRaw(raw);
  return Boolean(parsed?.shared_bridge && isPidAliveQuick(parsed.shared_bridge.pid));
}

function inferHomeDirFromStateDir(stateDir: string): string | undefined {
  if (basename(stateDir) !== SEAT_STATE_SUBDIR) return undefined;
  const parent = dirname(stateDir);
  if (basename(parent) !== ".tako") return undefined;
  return dirname(parent);
}

/**
 * Returns true when a legacy pre-Wave-2 process still holds `~/.gemini/.tako-seat-gemini.lock`
 * or has a live legacy bridge record, signaling that `<stateDir>/backup/` must not be relocated yet.
 */
export function hasLiveLegacySeatProcess(homeDir?: string, stateDir?: string): boolean {
  const effectiveHome = homeDir ?? (stateDir ? inferHomeDirFromStateDir(stateDir) : undefined);
  if (effectiveHome) {
    const legLock = legacyGeminiLockPath(effectiveHome);
    if (existsSync(legLock) && !isLegacyLockStale(legLock)) return true;
    if (hasLiveLegacyBridgeFile(legacyGeminiBridgePath(effectiveHome))) return true;
  }
  if (stateDir && hasLiveLegacyBridgeFile(legacyLocalBridgePath(stateDir))) return true;
  return false;
}

/**
 * Idempotent one-time migration from legacy `~/.gemini/.tako-seat-gemini-*` and
 * `<stateDir>/shared-bridge.json` into the single authoritative `~/.tako/agy-seat/state.json`.
 * Strictly writes `state.json` atomically BEFORE unlinking migrated legacy files, and preserves
 * legacy state files while a live legacy process holds `~/.gemini/.tako-seat-gemini.lock`.
 */
export function migrateLegacyGeminiStateFiles(homeDir: string, stateDir?: string): void {
  const legSession = legacyGeminiSessionPath(homeDir);
  const legBridge = legacyGeminiBridgePath(homeDir);
  const legLock = legacyGeminiLockPath(homeDir);
  const legCoord = legacyGeminiCoordLockPath(homeDir);
  const legLocal = stateDir ? legacyLocalBridgePath(stateDir) : "";

  const hasLegacy =
    existsSync(legSession) ||
    existsSync(legBridge) ||
    existsSync(legLock) ||
    existsSync(legCoord) ||
    (legLocal ? existsSync(legLocal) : false);
  if (!hasLegacy) return;

  // Clean stale legacy locks first
  for (const lockFile of [legLock, legCoord]) {
    if (existsSync(lockFile) && isLegacyLockStale(lockFile)) {
      try { safeUnlink(lockFile); } catch { /* ignore */ }
    }
  }

  const liveLegacyLock = existsSync(legLock) && !isLegacyLockStale(legLock);
  const statePath = seatStateFilePath(homeDir);
  const stateExists = existsSync(statePath);
  let stateIsFile = false;
  if (stateExists) {
    try { stateIsFile = statSync(statePath).isFile(); } catch { stateIsFile = false; }
  }
  const currentRaw = readOptionalText(statePath);
  const currentDoc = currentRaw ? parseStateDocumentRaw(currentRaw) : null;
  // An existing but unreadable state.json file must be treated as corrupt so we never overwrite
  // it or unlink legacy files that could still hold recoverable state. Non-file entries (e.g. a
  // directory blocking the path) keep the old behavior and surface the write error.
  const currentCorrupt = (stateIsFile && currentRaw === null) || (currentRaw !== null && currentDoc === null);
  const doc: SeatStateDocument = currentDoc ? { ...currentDoc } : { version: 2 };
  let dirty = false;
  let corruptLegacyStateRaw: string | null = null;
  let corruptLegacySessionPath: string | null = null;
  const filesToUnlinkAfterWrite: string[] = [];

  if (existsSync(legSession)) {
    const raw = readOptionalText(legSession);
    if (raw !== null) {
      const parsed = parseStateDocumentRaw(raw);
      if (parsed?.receipt && !doc.receipt && !currentCorrupt) {
        doc.receipt = parsed.receipt;
        dirty = true;
        if (!liveLegacyLock) filesToUnlinkAfterWrite.push(legSession);
      } else if (parsed === null && raw.trim().length > 0) {
        // Corrupt legacy receipt: preserve fail-closed diagnostics. Defer the unlink decision
        // until after the bridge loop so we know whether the raw bytes were actually committed
        // to state.json (strict write-before-unlink).
        corruptLegacyStateRaw = raw;
        corruptLegacySessionPath = legSession;
      } else if (!liveLegacyLock && !currentCorrupt) {
        filesToUnlinkAfterWrite.push(legSession);
      }
    }
    // raw === null (unreadable): never unlink a legacy file we could not read.
  }

  for (const bridgeFile of [legBridge, legLocal].filter(Boolean)) {
    if (!existsSync(bridgeFile)) continue;
    const raw = readOptionalText(bridgeFile);
    if (raw === null) continue;
    let bridgeAlive = false;
    let bridgeExternalLive = false;
    const parsed = parseStateDocumentRaw(raw);
    if (parsed) {
      bridgeAlive = Boolean(parsed.shared_bridge && isPidAliveQuick(parsed.shared_bridge.pid));
      bridgeExternalLive = Boolean(bridgeAlive && parsed.shared_bridge?.pid !== process.pid);
      if (parsed.shared_bridge && !doc.shared_bridge && bridgeAlive && !currentCorrupt) {
        doc.shared_bridge = parsed.shared_bridge;
        dirty = true;
      }
    }
    if ((!liveLegacyLock && !bridgeExternalLive && !currentCorrupt) || !bridgeAlive) {
      filesToUnlinkAfterWrite.push(bridgeFile);
    }
  }

  // Write-before-unlink: commit state.json atomically before deleting any legacy file.
  let promotedCorruptLegacyState = false;
  if (dirty) {
    doc.updated_at = new Date().toISOString();
    atomicWriteFile(statePath, JSON.stringify(doc, null, 2) + "\n", 0o600);
  } else if (corruptLegacyStateRaw !== null && !currentCorrupt && !currentDoc && !liveLegacyLock) {
    atomicWriteFile(statePath, corruptLegacyStateRaw, 0o600);
    promotedCorruptLegacyState = true;
  }

  // Only unlink a corrupt legacy session receipt when its raw bytes were actually promoted into
  // state.json, or when state.json already holds a valid authoritative receipt that supersedes
  // it. Otherwise keep the file intact so fail-closed corrupt-receipt diagnostics are not lost.
  if (
    corruptLegacySessionPath &&
    (promotedCorruptLegacyState || (Boolean(doc.receipt) && !liveLegacyLock && !currentCorrupt))
  ) {
    filesToUnlinkAfterWrite.push(corruptLegacySessionPath);
  }

  for (const file of filesToUnlinkAfterWrite) {
    try { safeUnlink(file); } catch { /* ignore */ }
  }
}

function moveEntrySafe(src: string, dst: string): void {
  mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
  try {
    renameSync(src, dst);
  } catch {
    copyFileSync(src, dst);
    safeUnlink(src);
  }
}

function moveDirMerge(srcDir: string, dstDir: string): void {
  if (!existsSync(srcDir)) return;
  mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(srcDir)) {
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    try {
      const st = statSync(src);
      if (st.isDirectory()) {
        moveDirMerge(src, dst);
        try { rmdirSync(src); } catch { /* non-empty */ }
      } else if (!existsSync(dst)) {
        moveEntrySafe(src, dst);
      } else {
        safeUnlink(src);
      }
    } catch {
      // ignore race
    }
  }
}

const LEGACY_SINGLE_SLOT_FILES: ReadonlyArray<{ filename: string; key: ManagedFileKey }> = [
  { filename: "antigravity-oauth-token.bak", key: "cli_token" },
  { filename: "antigravity-oauth-token-unified.bak", key: "cli_unified_token" },
  { filename: "jetski-standalone-oauth-token.bak", key: "hub_token" },
  { filename: "antigravity_installation_id.bak", key: "cli_iid" },
];

/**
 * Idempotently migrates `<stateDir>/backup/` -> `<stateDir>/personal-backup/`
 * and imports any pre-manifest single-slot `.bak` files into manifest-tracked session backups
 * using strict write-before-unlink ordering. Skips relocation while a live legacy process runs.
 */
export function migrateLegacyBackupDir(stateDir: string, homeDir?: string): void {
  if (!stateDir?.trim()) return;
  if (hasLiveLegacySeatProcess(homeDir, stateDir)) return;

  const oldDir = join(stateDir, LEGACY_BACKUP_DIRNAME);
  const newDir = personalBackupDir(stateDir);
  const hasOldDir = existsSync(oldDir);
  const hasLooseLegacy =
    existsSync(newDir) && LEGACY_SINGLE_SLOT_FILES.some((f) => existsSync(join(newDir, f.filename)));
  if (!hasOldDir && !hasLooseLegacy) return;

  mkdirSync(newDir, { recursive: true, mode: 0o700 });

  if (hasOldDir) {
    for (const file of ["gemini-session-manifest.json", "gemini-placeholder.bind"]) {
      const src = join(oldDir, file);
      const dst = join(newDir, file);
      if (existsSync(src)) {
        if (!existsSync(dst)) moveEntrySafe(src, dst);
        else try { safeUnlink(src); } catch { /* ignore */ }
      }
    }
    const oldSessions = join(oldDir, "sessions");
    if (existsSync(oldSessions)) {
      moveDirMerge(oldSessions, join(newDir, "sessions"));
      try { rmdirSync(oldSessions); } catch { /* non-empty */ }
    }
  }

  const manifestPath = join(newDir, "gemini-session-manifest.json");
  let manifest: GeminiSessionManifest | null = null;
  const manifestRaw = readOptionalText(manifestPath);
  if (manifestRaw) {
    try {
      const parsed = JSON.parse(manifestRaw) as GeminiSessionManifest;
      if (parsed?.version === 1 && parsed.provider === "gemini" && parsed.files) manifest = parsed;
    } catch {
      manifest = null;
    }
  }

  let manifestDirty = false;
  const legacyFilesToUnlink: string[] = [];
  for (const spec of LEGACY_SINGLE_SLOT_FILES) {
    for (const dir of [oldDir, newDir]) {
      const legacyFile = join(dir, spec.filename);
      if (!existsSync(legacyFile)) continue;
      const content = readOptionalText(legacyFile);
      // Unreadable legacy backup: preserve the file (never unlink data we could not read).
      if (content === null) continue;
      if (content.length > 0) {
        if (!manifest) manifest = { version: 1, provider: "gemini", files: {} };
        const existing = manifest.files[spec.key];
        const verifiedExisting = existing ? readVerifiedBackup(stateDir, existing) : null;
        if (!verifiedExisting) {
          const relPath = join("sessions", "migrated-legacy", spec.filename);
          atomicWriteFile(join(newDir, relPath), content, 0o600);
          manifest.files[spec.key] = {
            existedBefore: true,
            backedUp: true,
            backupRelPath: relPath,
            backupHash: sha256Hex(content),
          };
          manifestDirty = true;
        }
      }
      legacyFilesToUnlink.push(legacyFile);
    }
  }

  // Write-before-unlink: commit manifest atomically before deleting any `.bak` source file.
  if (manifestDirty && manifest) {
    atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", 0o600);
  }
  for (const legacyFile of legacyFilesToUnlink) {
    try { safeUnlink(legacyFile); } catch { /* ignore */ }
  }
  if (hasOldDir) {
    try {
      if (readdirSync(oldDir).length === 0) rmdirSync(oldDir);
    } catch { /* ignore custom user files */ }
  }
}

export function migrateLegacySeatState(homeDir: string, stateDir?: string): void {
  migrateLegacyGeminiStateFiles(homeDir, stateDir);
  if (stateDir) migrateLegacyBackupDir(stateDir, homeDir);
}

export function readSeatStateFile(homeDir: string): SeatStateReadResult {
  migrateLegacyGeminiStateFiles(homeDir);
  const path = seatStateFilePath(homeDir);
  if (!existsSync(path)) return { status: "missing", doc: null, path };
  try {
    const raw = readFileSync(path, "utf8");
    const doc = parseStateDocumentRaw(raw);
    if (doc) return { status: "valid", doc, path };
  } catch { /* corrupt */ }
  return { status: "corrupt", doc: null, path };
}

export function mutateSeatStateFile(
  homeDir: string,
  mutator: (current: SeatStateDocument) => SeatStateDocument,
): void {
  migrateLegacyGeminiStateFiles(homeDir);
  const statePath = seatStateFilePath(homeDir);
  const currentRaw = readOptionalText(statePath);
  const parsed = currentRaw ? parseStateDocumentRaw(currentRaw) : null;
  const base: SeatStateDocument = parsed ? { ...parsed } : { version: 2 };
  const next = mutator(base);
  if (!next.receipt && !next.shared_bridge) {
    try { safeUnlink(statePath); } catch { /* ignore */ }
    return;
  }
  const out: SeatStateDocument = {
    version: 2,
    ...(next.receipt ? { receipt: next.receipt } : {}),
    ...(next.shared_bridge ? { shared_bridge: next.shared_bridge } : {}),
    updated_at: new Date().toISOString(),
  };
  atomicWriteFile(statePath, JSON.stringify(out, null, 2) + "\n", 0o600);
}
