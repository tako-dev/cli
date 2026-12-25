import { realpathSync } from "node:fs";
import { resolve, win32 as win32Path } from "node:path";

/**
 * Normalizes a file system path for reliable cross-platform equality checks.
 * - Windows / win32 paths: strips `\\?\UNC\` (-> `\\`) and `\\?\` extended prefixes,
 *   unifies separators, strips non-root trailing slashes, and lowercases.
 * - POSIX paths: resolves symlinks via `realpathSync` (falling back to `resolve`) and strips non-root trailing slashes.
 */
export function normalizeComparablePath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = targetPath.trim();
  if (!trimmed) return "";

  const isWinStyle =
    platform === "win32" ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//?/");

  if (isWinStyle) {
    let cleaned = trimmed;
    if (/^(?:\\\\\?\\|\/\/\?\/)unc[\\/]/i.test(cleaned)) {
      cleaned = `\\\\${cleaned.slice(8)}`;
    } else if (/^(?:\\\\\?\\|\/\/\?\/)/.test(cleaned)) {
      cleaned = cleaned.slice(4);
    }

    if (platform === "win32") {
      try {
        cleaned = realpathSync(cleaned);
        if (/^\\\\\?\\unc\\/i.test(cleaned)) {
          cleaned = `\\\\${cleaned.slice(8)}`;
        } else if (cleaned.startsWith("\\\\?\\")) {
          cleaned = cleaned.slice(4);
        }
      } catch {}
    }

    const normalizedWin = win32Path.normalize(cleaned.replace(/\//g, "\\"));
    let unified = normalizedWin.replace(/\\/g, "/");
    // Strip trailing slash except for drive roots ("C:/") or UNC root ("//")
    while (unified.length > 1 && unified.endsWith("/") && !/^[A-Za-z]:\/$/.test(unified) && unified !== "//") {
      unified = unified.slice(0, -1);
    }
    return unified.toLowerCase();
  }

  const abs = resolve(trimmed);
  let resolvedPath = abs;
  try {
    resolvedPath = realpathSync(abs);
  } catch {}
  return resolvedPath.length > 1 ? resolvedPath.replace(/\/+$/, "") : resolvedPath;
}
