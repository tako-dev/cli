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
import { dirname, join } from "node:path";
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
import type { GeminiSessionManifest, ManagedFileKey } from "./storage";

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
    if (isValidSeatReceipt(parsed)) {
      return { version: 2, receipt: parsed };
    }
    if (isValidSharedBridgeRecord(parsed)) {
      return { version: 2, shared_bridge: parsed };
    }
  } catch {
    // corrupt JSON
  }
  return null;
}

function isLegacyLockStale(lockPath: string): boolean {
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

/**
 * Idempotent one-time migration from legacy `~/.gemini/.tako-seat-gemini-*` and
 * `<stateDir>/shared-bridge.json` into the single authoritative `~/.tako/agy-seat/state.json`.
 * Automatically removes dead/migrated legacy `.gemini/.tako-seat-*` files on startup.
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

  const statePath = seatStateFilePath(homeDir);
  const currentRaw = readOptionalText(statePath);
  const currentDoc = currentRaw ? parseStateDocumentRaw(currentRaw) : null;
  const doc: SeatStateDocument = currentDoc ? { ...currentDoc } : { version: 2 };
  let dirty = false;

  if (existsSync(legSession)) {
    const raw = readOptionalText(legSession);
    if (raw !== null) {
      const parsed = parseStateDocumentRaw(raw);
      if (parsed?.receipt && !doc.receipt && currentRaw === null) {
        doc.receipt = parsed.receipt;
        dirty = true;
      }
    }
    if (!existsSync(legLock)) {
      try { safeUnlink(legSession); } catch { /* ignore */ }
    }
  }

  for (const bridgeFile of [legBridge, legLocal].filter(Boolean)) {
    if (!existsSync(bridgeFile)) continue;
    const raw = readOptionalText(bridgeFile);
    if (raw !== null) {
      const parsed = parseStateDocumentRaw(raw);
      if (parsed?.shared_bridge && !doc.shared_bridge && isPidAliveQuick(parsed.shared_bridge.pid)) {
        doc.shared_bridge = parsed.shared_bridge;
        dirty = true;
      }
    }
    try { safeUnlink(bridgeFile); } catch { /* ignore */ }
  }

  if (dirty) {
    doc.updated_at = new Date().toISOString();
    atomicWriteFile(statePath, JSON.stringify(doc, null, 2) + "\n", 0o600);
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
 * before deleting obsolete legacy files and empty directories.
 */
export function migrateLegacyBackupDir(stateDir: string): void {
  if (!stateDir?.trim()) return;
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
      try { rmdirSync(oldSessions); } catch { /* ignore */ }
    }
  }

  // Import any legacy single-slot `.bak` files into manifest-tracked session backups, then remove them.
  const manifestPath = join(newDir, "gemini-session-manifest.json");
  let manifest: GeminiSessionManifest | null = null;
  const manifestRaw = readOptionalText(manifestPath);
  if (manifestRaw) {
    try {
      const parsed = JSON.parse(manifestRaw) as GeminiSessionManifest;
      if (parsed?.version === 1 && parsed.provider === "gemini" && parsed.files) {
        manifest = parsed;
      }
    } catch {
      manifest = null;
    }
  }

  let manifestDirty = false;
  for (const spec of LEGACY_SINGLE_SLOT_FILES) {
    for (const dir of [oldDir, newDir]) {
      const legacyFile = join(dir, spec.filename);
      if (!existsSync(legacyFile)) continue;
      const content = readOptionalText(legacyFile);
      if (content !== null && content.length > 0) {
        if (!manifest) {
          manifest = { version: 1, provider: "gemini", files: {} };
        }
        const existing = manifest.files[spec.key];
        if (!existing?.backedUp || !existing.backupRelPath) {
          const relPath = join("sessions", "migrated-legacy", spec.filename);
          const absDst = join(newDir, relPath);
          atomicWriteFile(absDst, content, 0o600);
          manifest.files[spec.key] = {
            existedBefore: true,
            backedUp: true,
            backupRelPath: relPath,
            backupHash: sha256Hex(content),
          };
          manifestDirty = true;
        }
      }
      try { safeUnlink(legacyFile); } catch { /* ignore */ }
    }
  }

  if (manifestDirty && manifest) {
    atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n", 0o600);
  }
  if (hasOldDir) {
    try {
      if (readdirSync(oldDir).length === 0) rmdirSync(oldDir);
    } catch {
      // ignore if user placed custom files in backup/
    }
  }
}

export function migrateLegacySeatState(homeDir: string, stateDir?: string): void {
  migrateLegacyGeminiStateFiles(homeDir, stateDir);
  if (stateDir) migrateLegacyBackupDir(stateDir);
}

export function readSeatStateFile(homeDir: string): SeatStateReadResult {
  migrateLegacyGeminiStateFiles(homeDir);
  const path = seatStateFilePath(homeDir);
  if (!existsSync(path)) return { status: "missing", doc: null, path };
  try {
    const raw = readFileSync(path, "utf8");
    const doc = parseStateDocumentRaw(raw);
    if (doc) return { status: "valid", doc, path };
  } catch {
    // unreadable or corrupt
  }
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
