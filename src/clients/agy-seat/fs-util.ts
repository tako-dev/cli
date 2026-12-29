import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { normalizeDriveLetterCase } from "./platform";

/**
 * Expands leading `~` and resolves existing path prefixes through symlinks (`realpathSync.native`)
 * so `/var` vs `/private/var`, trailing slashes, symlinked homes/TAKO_HOME, and OS casing
 * collapse to one canonical path string.
 */
export function canonicalizeSeatPath(inputPath: string, homeDir?: string): string {
  const trimmed = inputPath.trim();
  let expanded = trimmed;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const baseHome = homeDir?.trim() || homedir();
    expanded = trimmed === "~" ? baseHome : join(baseHome, trimmed.slice(2));
  }
  const abs = resolve(expanded);

  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ""));
    cur = parent;
  }

  let base = cur;
  if (existsSync(cur)) {
    try {
      base = realpathSync.native ? realpathSync.native(cur) : realpathSync(cur);
    } catch {
      try {
        base = realpathSync(cur);
      } catch {
        base = cur;
      }
    }
  }

  const out = tail.length > 0 ? join(base, ...tail) : base;
  return normalizeDriveLetterCase(out);
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function safeUnlink(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Atomically writes a file via same-directory temporary file + rename.
 * Always cleans up the temporary file on any write/chmod/rename error.
 */
export function atomicWriteFile(filePath: string, content: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, content, { mode });
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // ignore chmod failures on filesystems without POSIX modes
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure if tmp file was not created or already moved
    }
    throw err;
  }
}

export function replaceSymlinkAtomic(targetPath: string, symlinkTarget: string): void {
  const nonce = `${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const tmpLink = `${targetPath}.tako-restore.${nonce}.tmp`;
  try {
    symlinkSync(symlinkTarget, tmpLink);
    renameSync(tmpLink, targetPath);
  } catch (err) {
    try {
      safeUnlink(tmpLink);
    } catch {
      // ignore cleanup race
    }
    throw err;
  }
}

export function readOptionalText(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function readTrimmedFile(filePath: string | undefined): string {
  if (!filePath?.trim()) return "";
  return readOptionalText(filePath)?.trim() ?? "";
}

export function lstatSafe(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}
