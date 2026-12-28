import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { splitAgyPathEnv } from "../agy";
import {
  AGY_SHIM_BYPASS_ENV_VARS,
  AGY_SHIM_MARKER,
  AGY_SHIM_PASSTHROUGH_ARGS,
  AGY_SHIM_WIN_MARKER,
  renderPosixShimScript,
  renderWindowsShimCmd,
} from "./shim-script";

export {
  AGY_SHIM_BYPASS_ENV_VARS,
  AGY_SHIM_MARKER,
  AGY_SHIM_PASSTHROUGH_ARGS,
  AGY_SHIM_WIN_MARKER,
  renderPosixShimScript,
  renderWindowsShimCmd,
};

export interface AgyShimMetadata {
  version: 1;
  marker: string;
  targetPath: string;
  backupPath: string;
  originalType: "file" | "symlink";
  originalSymlinkTarget?: string;
  takoCommand?: string;
  installedAt: string;
}

export interface AgyShimOptions {
  /** Override target `agy` binary path (primarily for tests or custom installs). */
  targetPath?: string;
  /** Override the `tako` executable invoked by the shim. */
  takoBin?: string;
  /** Override home directory used for default lookup. */
  homeDir?: string;
  /** Override platform (primarily for unit tests). */
  platform?: NodeJS.Platform;
  /** Override environment map for PATH lookup. */
  env?: Record<string, string | undefined>;
}

export type AgyShimStatusKind =
  | "installed"
  | "updated"
  | "unchanged"
  | "restored"
  | "not_found"
  | "not_installed"
  | "overwritten_externally"
  | "missing_backup"
  | "unsupported"
  | "error";

export interface AgyShimResult {
  ok: boolean;
  status: AgyShimStatusKind;
  message: string;
  targetPath?: string;
  backupPath?: string;
  metadataPath?: string;
  backupExists?: boolean;
  originalType?: "file" | "symlink";
}

export interface AgyShimInspection {
  targetPath: string | null;
  backupPath: string | null;
  metadataPath: string | null;
  targetExists: boolean;
  isShim: boolean;
  backupExists: boolean;
  metadata: AgyShimMetadata | null;
  platform: NodeJS.Platform;
}

const MAX_MARKER_READ_BYTES = 4096;

export function getAgyShimPaths(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): { targetPath: string; backupPath: string; metadataPath: string } {
  const pathImpl = platform === "win32" ? win32Path : posixPath;
  const dir = pathImpl.dirname(targetPath);
  const name = pathImpl.basename(targetPath);
  const ext = platform === "win32" ? pathImpl.extname(name) : "";
  const stem = ext ? name.slice(0, -ext.length) : name;
  // Use a dedicated suffix so we never collide with user-managed `agy.real` wrappers.
  const backupName = ext ? `${stem}.tako-orig${ext}` : `${name}.tako-orig`;
  return {
    targetPath,
    backupPath: pathImpl.join(dir, backupName),
    metadataPath: pathImpl.join(dir, `${stem}.tako-shim.json`),
  };
}

function resolveAgyShimState(
  targetPath: string,
  platform: NodeJS.Platform,
): {
  paths: { targetPath: string; backupPath: string; metadataPath: string };
  meta: AgyShimMetadata | null;
} {
  const defaults = getAgyShimPaths(targetPath, platform);
  const meta = readAgyShimMetadata(defaults.metadataPath);
  const backupPath = meta?.backupPath?.trim() || defaults.backupPath;
  return {
    paths: {
      targetPath: defaults.targetPath,
      backupPath,
      metadataPath: defaults.metadataPath,
    },
    meta,
  };
}

function lstatSafe(filePath: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

function readHeadUtf8(filePath: string, maxBytes = MAX_MARKER_READ_BYTES): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function isAgySeatShimFile(filePath: string): boolean {
  const st = lstatSafe(filePath);
  if (!st || !st.isFile()) return false;
  const head = readHeadUtf8(filePath);
  if (!head) return false;
  return head.includes(AGY_SHIM_MARKER) || head.includes(AGY_SHIM_WIN_MARKER);
}

export function readAgyShimMetadata(metadataPath: string): AgyShimMetadata | null {
  if (!existsSync(metadataPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metadataPath, "utf8")) as Partial<AgyShimMetadata>;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.targetPath === "string" &&
      typeof parsed.backupPath === "string" &&
      (parsed.originalType === "file" || parsed.originalType === "symlink")
    ) {
      return parsed as AgyShimMetadata;
    }
  } catch {
    // ignore corrupt metadata
  }
  return null;
}

function isExecutableOnPath(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    // Follow symlinks so dangling links or links to non-executables never shadow valid binaries.
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function locateAgyTargetPath(opts: AgyShimOptions = {}): string | null {
  if (opts.targetPath?.trim()) return resolve(opts.targetPath.trim());
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.homeDir || env.HOME || env.USERPROFILE || homedir();

  const pathImpl = platform === "win32" ? win32Path : posixPath;
  const candidates: string[] = [];
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || pathImpl.join(home, "AppData", "Local");
    candidates.push(
      pathImpl.join(home, ".local", "bin", "agy.cmd"),
      pathImpl.join(home, ".local", "bin", "agy.exe"),
      pathImpl.join(localAppData, "agy", "bin", "agy.exe"),
      pathImpl.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
    );
  } else {
    candidates.push(pathImpl.join(home, ".local", "bin", "agy"));
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  if (pathVar) {
    const names = platform === "win32" ? ["agy.cmd", "agy.exe", "agy.bat"] : ["agy"];
    for (const dir of splitAgyPathEnv(pathVar, platform)) {
      for (const name of names) candidates.push(pathImpl.join(dir, name));
    }
  }

  if (platform !== "win32") {
    candidates.push(
      pathImpl.join(home, ".gemini", "bin", "agy"),
      "/usr/local/bin/agy",
      "/opt/homebrew/bin/agy",
    );
  }

  const seen = new Set<string>();
  for (const cand of candidates) {
    const normalized = resolve(cand);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    if (isExecutableOnPath(normalized, platform)) return normalized;
  }
  return null;
}

export function resolveTakoCommandForShim(opts: AgyShimOptions = {}): string {
  const explicit = opts.takoBin?.trim();
  if (explicit) return explicit;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.homeDir || env.HOME || env.USERPROFILE || homedir();

  const pathImpl = platform === "win32" ? win32Path : posixPath;
  const pathVar = env.PATH ?? env.Path ?? "";
  const names = platform === "win32" ? ["tako.cmd", "tako.exe", "tako"] : ["tako"];
  if (pathVar) {
    for (const dir of splitAgyPathEnv(pathVar, platform)) {
      for (const name of names) {
        const cand = pathImpl.join(dir, name);
        if (isExecutableOnPath(cand, platform)) return cand;
      }
    }
  }

  const standard =
    platform === "win32"
      ? [pathImpl.join(home, ".tako", "bin", "tako.cmd"), pathImpl.join(home, ".tako", "bin", "tako.exe")]
      : [pathImpl.join(home, ".tako", "bin", "tako")];
  for (const cand of standard) {
    if (isExecutableOnPath(cand, platform)) return cand;
  }
  return "tako";
}

function writeAtomicFile(filePath: string, content: string, mode: number): void {
  const nonce = `${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const tmpPath = `${filePath}.tako-shim.${nonce}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode });
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // ignore chmod failures on filesystems without POSIX modes
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

function replaceSymlinkAtomic(targetPath: string, symlinkTarget: string): void {
  const nonce = `${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const tmpLink = `${targetPath}.tako-restore.${nonce}.tmp`;
  try {
    symlinkSync(symlinkTarget, tmpLink);
    renameSync(tmpLink, targetPath);
  } catch (err) {
    safeUnlink(tmpLink);
    throw err;
  }
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

export function inspectAgySeatShim(opts: AgyShimOptions = {}): AgyShimInspection {
  const platform = opts.platform ?? process.platform;
  const targetPath = locateAgyTargetPath(opts);
  if (!targetPath) {
    return {
      targetPath: null,
      backupPath: null,
      metadataPath: null,
      targetExists: false,
      isShim: false,
      backupExists: false,
      metadata: null,
      platform,
    };
  }
  const { paths, meta } = resolveAgyShimState(targetPath, platform);
  return {
    targetPath: paths.targetPath,
    backupPath: paths.backupPath,
    metadataPath: paths.metadataPath,
    targetExists: Boolean(lstatSafe(paths.targetPath)),
    isShim: isAgySeatShimFile(paths.targetPath),
    backupExists: Boolean(lstatSafe(paths.backupPath)),
    metadata: meta,
    platform,
  };
}

export function resolveRealAgyBinary(
  binPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!isAgySeatShimFile(binPath)) return binPath;
  const { paths } = resolveAgyShimState(binPath, platform);
  return lstatSafe(paths.backupPath) ? paths.backupPath : binPath;
}

export function installAgySeatShim(opts: AgyShimOptions = {}): AgyShimResult {
  const platform = opts.platform ?? process.platform;
  const targetPath = locateAgyTargetPath(opts);
  if (!targetPath) {
    return {
      ok: false,
      status: "not_found",
      message: "未找到本机 agy 可执行文件，无法安装云端坐席 Shim。",
    };
  }

  const { paths, meta: existingMeta } = resolveAgyShimState(targetPath, platform);
  const targetStat = lstatSafe(paths.targetPath);
  if (!targetStat) {
    return {
      ok: false,
      status: "not_found",
      message: `目标 agy 文件不存在：${paths.targetPath}`,
      ...paths,
    };
  }

  if (platform === "win32") {
    const ext = win32Path.extname(paths.targetPath).toLowerCase();
    if (ext !== ".cmd" && ext !== ".bat") {
      return {
        ok: false,
        status: "unsupported",
        message:
          "Windows 下原生 .exe 文件不支持直接替换为脚本 Shim；请继续使用 `tako agy --seat`，或手动配置 .cmd 包装入口。",
        ...paths,
      };
    }
  }

  const takoCommand = resolveTakoCommandForShim(opts);
  const renderShim = () =>
    platform === "win32"
      ? renderWindowsShimCmd(paths.backupPath, takoCommand)
      : renderPosixShimScript(paths.backupPath, takoCommand);

  try {
    const alreadyShim = isAgySeatShimFile(paths.targetPath);
    const existingBackup = lstatSafe(paths.backupPath);

    if (alreadyShim) {
      if (!existingBackup) {
        return {
          ok: false,
          status: "missing_backup",
          message: `检测到现有 Shim，但缺少原始备份文件 ${paths.backupPath}，已停止覆盖以防数据丢失。`,
          ...paths,
          backupExists: false,
        };
      }
      const nextContent = renderShim();
      const prevContent = readFileSync(paths.targetPath, "utf8");
      const nextMeta: AgyShimMetadata = {
        version: 1,
        marker: platform === "win32" ? AGY_SHIM_WIN_MARKER : AGY_SHIM_MARKER,
        targetPath: paths.targetPath,
        backupPath: paths.backupPath,
        originalType: existingMeta?.originalType ?? (existingBackup.isSymbolicLink() ? "symlink" : "file"),
        ...(existingMeta?.originalSymlinkTarget
          ? { originalSymlinkTarget: existingMeta.originalSymlinkTarget }
          : {}),
        takoCommand,
        installedAt: existingMeta?.installedAt ?? new Date().toISOString(),
      };
      if (prevContent !== nextContent) {
        writeAtomicFile(paths.targetPath, nextContent, platform === "win32" ? 0o644 : 0o755);
      }
      writeAtomicFile(paths.metadataPath, JSON.stringify(nextMeta, null, 2) + "\n", 0o600);
      return {
        ok: true,
        status: prevContent === nextContent ? "unchanged" : "updated",
        message:
          prevContent === nextContent
            ? `agy 云端坐席 Shim 已就绪（未改动现有备份 ${paths.backupPath}）。`
            : `已幂等更新 agy 云端坐席 Shim（保留原有备份 ${paths.backupPath}）。`,
        ...paths,
        backupExists: true,
        originalType: nextMeta.originalType,
      };
    }

    if (existingBackup) {
      return {
        ok: false,
        status: "error",
        message: `检测到已有未清理的备份文件 ${paths.backupPath}，请先手动核对后再安装 Shim。`,
        ...paths,
        backupExists: true,
      };
    }

    const originalType: "file" | "symlink" = targetStat.isSymbolicLink() ? "symlink" : "file";
    const originalSymlinkTarget =
      originalType === "symlink" ? readlinkSync(paths.targetPath) : undefined;
    const shimContent = renderShim();
    const meta: AgyShimMetadata = {
      version: 1,
      marker: platform === "win32" ? AGY_SHIM_WIN_MARKER : AGY_SHIM_MARKER,
      targetPath: paths.targetPath,
      backupPath: paths.backupPath,
      originalType,
      ...(originalSymlinkTarget !== undefined ? { originalSymlinkTarget } : {}),
      takoCommand,
      installedAt: new Date().toISOString(),
    };

    // Move original target aside atomically before writing the shim so rollback is lossless.
    renameSync(paths.targetPath, paths.backupPath);
    try {
      writeAtomicFile(paths.targetPath, shimContent, platform === "win32" ? 0o644 : 0o755);
      writeAtomicFile(paths.metadataPath, JSON.stringify(meta, null, 2) + "\n", 0o600);
    } catch (writeErr) {
      try {
        renameSync(paths.backupPath, paths.targetPath);
      } catch {
        // leave backup intact if rollback rename also fails
      }
      throw writeErr;
    }

    return {
      ok: true,
      status: "installed",
      message: `已启用 agy 云端坐席 Shim（原文件已无损备份至 ${paths.backupPath}）。`,
      ...paths,
      backupExists: true,
      originalType,
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      message: `安装 agy 云端坐席 Shim 失败：${err instanceof Error ? err.message : String(err)}`,
      ...paths,
    };
  }
}

export function restoreAgySeatShim(opts: AgyShimOptions = {}): AgyShimResult {
  const platform = opts.platform ?? process.platform;
  const targetPath = locateAgyTargetPath(opts);
  if (!targetPath) {
    return {
      ok: true,
      status: "not_installed",
      message: "未找到本机 agy 可执行文件，无需还原 Shim。",
    };
  }

  const { paths, meta } = resolveAgyShimState(targetPath, platform);
  const targetStat = lstatSafe(paths.targetPath);
  const backupStat = lstatSafe(paths.backupPath);

  if (!targetStat && !backupStat) {
    return {
      ok: true,
      status: "not_installed",
      message: "未检测到已安装的 agy 云端坐席 Shim，无需还原。",
      ...paths,
      backupExists: false,
    };
  }

  if (targetStat && !isAgySeatShimFile(paths.targetPath)) {
    if (!meta || !backupStat) {
      return {
        ok: true,
        status: "not_installed",
        message: "当前 agy 为原始可执行文件，无需还原。",
        ...paths,
        backupExists: Boolean(backupStat),
      };
    }
    return {
      ok: false,
      status: "overwritten_externally",
      message: `检测到当前 ${paths.targetPath} 已被外部程序升级或覆盖，已拒绝误删新版文件；原备份保留在 ${paths.backupPath}。`,
      ...paths,
      backupExists: true,
    };
  }

  if (!backupStat) {
    return {
      ok: false,
      status: "missing_backup",
      message: `检测到当前 ${paths.targetPath} 是 Shim，但找不到原备份 ${paths.backupPath}，已拒绝删除。`,
      ...paths,
      backupExists: false,
    };
  }

  try {
    if (
      meta?.originalType === "symlink" &&
      typeof meta.originalSymlinkTarget === "string" &&
      backupStat.isSymbolicLink()
    ) {
      replaceSymlinkAtomic(paths.targetPath, meta.originalSymlinkTarget);
      safeUnlink(paths.backupPath);
    } else {
      renameSync(paths.backupPath, paths.targetPath);
    }
    safeUnlink(paths.metadataPath);
    return {
      ok: true,
      status: "restored",
      message: `已无损还原原始 agy 文件：${paths.targetPath}`,
      ...paths,
      backupExists: false,
      originalType: meta?.originalType ?? (backupStat.isSymbolicLink() ? "symlink" : "file"),
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      message: `还原 agy Shim 失败：${err instanceof Error ? err.message : String(err)}`,
      ...paths,
      backupExists: true,
    };
  }
}

export function syncAgySeatShimForMode(
  mode: "proxy" | "cloud" | "local",
  opts: AgyShimOptions = {},
): AgyShimResult {
  return mode === "cloud" ? installAgySeatShim(opts) : restoreAgySeatShim(opts);
}
