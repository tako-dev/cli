import { closeSync, existsSync, openSync, readFileSync, readlinkSync, readSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { atomicWriteFile, lstatSafe, replaceSymlinkAtomic, safeUnlink } from "./fs-util";
import {
  currentPlatform,
  isExecutableMode,
  isShimTargetSupported,
  isWindowsPlatform,
  pathModuleForPlatform,
  resolveAgyShimCandidates,
  resolveTakoCommandCandidates,
  shimExecutableMode,
} from "./platform";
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
  targetPath?: string;
  takoBin?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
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
  platform: NodeJS.Platform = currentPlatform(),
): { targetPath: string; backupPath: string; metadataPath: string } {
  const pathImpl = pathModuleForPlatform(platform);
  const dir = pathImpl.dirname(targetPath);
  const name = pathImpl.basename(targetPath);
  const ext = isWindowsPlatform(platform) ? pathImpl.extname(name) : "";
  const stem = ext ? name.slice(0, -ext.length) : name;
  // Dedicated suffix avoids colliding with user-managed `agy.real` wrappers.
  const backupName = ext ? `${stem}.tako-orig${ext}` : `${name}.tako-orig`;
  return {
    targetPath,
    backupPath: pathImpl.join(dir, backupName),
    metadataPath: pathImpl.join(dir, `${stem}.tako-shim.json`),
  };
}

function resolveAgyShimState(targetPath: string, platform: NodeJS.Platform) {
  const defaults = getAgyShimPaths(targetPath, platform);
  const meta = readAgyShimMetadata(defaults.metadataPath);
  return {
    paths: {
      targetPath: defaults.targetPath,
      backupPath: meta?.backupPath?.trim() || defaults.backupPath,
      metadataPath: defaults.metadataPath,
    },
    meta,
  };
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
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function isAgySeatShimFile(filePath: string): boolean {
  const st = lstatSafe(filePath);
  if (!st || !st.isFile()) return false;
  const head = readHeadUtf8(filePath);
  return Boolean(head && (head.includes(AGY_SHIM_MARKER) || head.includes(AGY_SHIM_WIN_MARKER)));
}

export function readAgyShimMetadata(metadataPath: string): AgyShimMetadata | null {
  if (!existsSync(metadataPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(metadataPath, "utf8")) as Partial<AgyShimMetadata>;
    if (
      parsed?.version === 1 &&
      typeof parsed.targetPath === "string" &&
      typeof parsed.backupPath === "string" &&
      (parsed.originalType === "file" || parsed.originalType === "symlink")
    ) {
      return parsed as AgyShimMetadata;
    }
  } catch { /* ignore corrupt metadata */ }
  return null;
}

function isExecutableOnPath(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    return st.isFile() && isExecutableMode(st.mode, platform);
  } catch {
    return false;
  }
}

export function locateAgyTargetPath(opts: AgyShimOptions = {}): string | null {
  if (opts.targetPath?.trim()) return resolve(opts.targetPath.trim());
  const platform = opts.platform ?? currentPlatform();
  const env = opts.env ?? process.env;
  const home = opts.homeDir || env.HOME || env.USERPROFILE || homedir();
  const seen = new Set<string>();
  for (const cand of resolveAgyShimCandidates(home, platform, env)) {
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
  const platform = opts.platform ?? currentPlatform();
  const env = opts.env ?? process.env;
  const home = opts.homeDir || env.HOME || env.USERPROFILE || homedir();
  for (const cand of resolveTakoCommandCandidates(home, platform, env)) {
    if (isExecutableOnPath(cand, platform)) return cand;
  }
  return "tako";
}

export function inspectAgySeatShim(opts: AgyShimOptions = {}): AgyShimInspection {
  const platform = opts.platform ?? currentPlatform();
  const targetPath = locateAgyTargetPath(opts);
  if (!targetPath) {
    return {
      targetPath: null, backupPath: null, metadataPath: null,
      targetExists: false, isShim: false, backupExists: false, metadata: null, platform,
    };
  }
  const { paths, meta } = resolveAgyShimState(targetPath, platform);
  return {
    ...paths,
    targetExists: Boolean(lstatSafe(paths.targetPath)),
    isShim: isAgySeatShimFile(paths.targetPath),
    backupExists: Boolean(lstatSafe(paths.backupPath)),
    metadata: meta,
    platform,
  };
}

export function resolveRealAgyBinary(
  binPath: string,
  platform: NodeJS.Platform = currentPlatform(),
): string {
  if (!isAgySeatShimFile(binPath)) return binPath;
  const { paths } = resolveAgyShimState(binPath, platform);
  return lstatSafe(paths.backupPath) ? paths.backupPath : binPath;
}

export function installAgySeatShim(opts: AgyShimOptions = {}): AgyShimResult {
  const platform = opts.platform ?? currentPlatform();
  const targetPath = locateAgyTargetPath(opts);
  if (!targetPath) {
    return { ok: false, status: "not_found", message: "未找到本机 agy 可执行文件，无法安装云端坐席 Shim。" };
  }

  const { paths, meta: existingMeta } = resolveAgyShimState(targetPath, platform);
  const targetStat = lstatSafe(paths.targetPath);
  if (!targetStat) {
    return { ok: false, status: "not_found", message: `目标 agy 文件不存在：${paths.targetPath}`, ...paths };
  }

  if (!isShimTargetSupported(paths.targetPath, platform)) {
    return {
      ok: false,
      status: "unsupported",
      message: "Windows 下原生 .exe 文件不支持直接替换为脚本 Shim；请继续使用 `tako agy --seat`，或手动配置 .cmd 包装入口。",
      ...paths,
    };
  }

  const takoCommand = resolveTakoCommandForShim(opts);
  const isWin = isWindowsPlatform(platform);
  const marker = isWin ? AGY_SHIM_WIN_MARKER : AGY_SHIM_MARKER;
  const fileMode = shimExecutableMode(platform);
  const renderShim = () =>
    isWin ? renderWindowsShimCmd(paths.backupPath, takoCommand) : renderPosixShimScript(paths.backupPath, takoCommand);

  try {
    const alreadyShim = isAgySeatShimFile(paths.targetPath);
    const existingBackup = lstatSafe(paths.backupPath);

    if (alreadyShim) {
      if (!existingBackup) {
        return {
          ok: false, status: "missing_backup", backupExists: false, ...paths,
          message: `检测到现有 Shim，但缺少原始备份文件 ${paths.backupPath}，已停止覆盖以防数据丢失。`,
        };
      }
      const nextContent = renderShim();
      const prevContent = readFileSync(paths.targetPath, "utf8");
      const nextMeta: AgyShimMetadata = {
        version: 1,
        marker,
        targetPath: paths.targetPath,
        backupPath: paths.backupPath,
        originalType: existingMeta?.originalType ?? (existingBackup.isSymbolicLink() ? "symlink" : "file"),
        ...(existingMeta?.originalSymlinkTarget ? { originalSymlinkTarget: existingMeta.originalSymlinkTarget } : {}),
        takoCommand,
        installedAt: existingMeta?.installedAt ?? new Date().toISOString(),
      };
      if (prevContent !== nextContent) atomicWriteFile(paths.targetPath, nextContent, fileMode);
      atomicWriteFile(paths.metadataPath, JSON.stringify(nextMeta, null, 2) + "\n", 0o600);
      return {
        ok: true,
        status: prevContent === nextContent ? "unchanged" : "updated",
        message: prevContent === nextContent
          ? `agy 云端坐席 Shim 已就绪（未改动现有备份 ${paths.backupPath}）。`
          : `已幂等更新 agy 云端坐席 Shim（保留原有备份 ${paths.backupPath}）。`,
        ...paths,
        backupExists: true,
        originalType: nextMeta.originalType,
      };
    }

    if (existingBackup) {
      return {
        ok: false, status: "error", backupExists: true, ...paths,
        message: `检测到已有未清理的备份文件 ${paths.backupPath}，请先手动核对后再安装 Shim。`,
      };
    }

    const originalType: "file" | "symlink" = targetStat.isSymbolicLink() ? "symlink" : "file";
    const originalSymlinkTarget = originalType === "symlink" ? readlinkSync(paths.targetPath) : undefined;
    const shimContent = renderShim();
    const meta: AgyShimMetadata = {
      version: 1,
      marker,
      targetPath: paths.targetPath,
      backupPath: paths.backupPath,
      originalType,
      ...(originalSymlinkTarget !== undefined ? { originalSymlinkTarget } : {}),
      takoCommand,
      installedAt: new Date().toISOString(),
    };

    renameSync(paths.targetPath, paths.backupPath);
    try {
      atomicWriteFile(paths.targetPath, shimContent, fileMode);
      atomicWriteFile(paths.metadataPath, JSON.stringify(meta, null, 2) + "\n", 0o600);
    } catch (writeErr) {
      try { renameSync(paths.backupPath, paths.targetPath); } catch { /* leave backup intact */ }
      throw writeErr;
    }

    return {
      ok: true, status: "installed", backupExists: true, originalType, ...paths,
      message: `已启用 agy 云端坐席 Shim（原文件已无损备份至 ${paths.backupPath}）。`,
    };
  } catch (err) {
    return {
      ok: false, status: "error", ...paths,
      message: `安装 agy 云端坐席 Shim 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function restoreAgySeatShim(opts: AgyShimOptions = {}): AgyShimResult {
  const platform = opts.platform ?? currentPlatform();
  const targetPath = locateAgyTargetPath(opts);
  if (!targetPath) {
    return { ok: true, status: "not_installed", message: "未找到本机 agy 可执行文件，无需还原 Shim。" };
  }

  const { paths, meta } = resolveAgyShimState(targetPath, platform);
  const targetStat = lstatSafe(paths.targetPath);
  const backupStat = lstatSafe(paths.backupPath);

  if (!targetStat && !backupStat) {
    return { ok: true, status: "not_installed", backupExists: false, ...paths, message: "未检测到已安装的 agy 云端坐席 Shim，无需还原。" };
  }

  if (targetStat && !isAgySeatShimFile(paths.targetPath)) {
    if (!meta || !backupStat) {
      return { ok: true, status: "not_installed", backupExists: Boolean(backupStat), ...paths, message: "当前 agy 为原始可执行文件，无需还原。" };
    }
    return {
      ok: false, status: "overwritten_externally", backupExists: true, ...paths,
      message: `检测到当前 ${paths.targetPath} 已被外部程序升级或覆盖，已拒绝误删新版文件；原备份保留在 ${paths.backupPath}。`,
    };
  }

  if (!backupStat) {
    return {
      ok: false, status: "missing_backup", backupExists: false, ...paths,
      message: `检测到当前 ${paths.targetPath} 是 Shim，但找不到原备份 ${paths.backupPath}，已拒绝删除。`,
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
      ok: true, status: "restored", backupExists: false, ...paths,
      originalType: meta?.originalType ?? (backupStat.isSymbolicLink() ? "symlink" : "file"),
      message: `已无损还原原始 agy 文件：${paths.targetPath}`,
    };
  } catch (err) {
    return {
      ok: false, status: "error", backupExists: true, ...paths,
      message: `还原 agy Shim 失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function syncAgySeatShimForMode(
  mode: "proxy" | "cloud" | "local",
  opts: AgyShimOptions = {},
): AgyShimResult {
  return mode === "cloud" ? installAgySeatShim(opts) : restoreAgySeatShim(opts);
}
