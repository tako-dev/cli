import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "path";
import { log, createSpinner } from "./logger";
import { confirmPrompt } from "./ui/shared/terminal";
import { ClientConfig, getClient, getClientDir, type SystemClientUpdateStatus } from "./clients/base";
import { loadConfig, updateConfig, PROXY_BASE_URL, TAKO_DIR, TAKO_BUN_DIR, TAKO_BUN_BIN, TAKO_BUN_CACHE_DIR, TAKO_NODE_BIN, TAKO_NODE_DIR, TAKO_NODE_VERSION } from "./config";
import { getNpmRegistry, getBunInstallCommand, detectRegion, showRegionInfo, getBunMirrorDownloadUrl, MIRRORS } from "./region";
import { track } from "./analytics";
import { streamBunInstall, formatDownloadProgress } from "./bun-progress";
import { summarizeInstallError } from "./error-format";
import { t } from "./i18n";

export function getGeminiRetiredMessage(): string {
  return t("cli.geminiRetired");
}

// Tako 专属 Bun 路径（完全隔离，不使用系统 Bun）
// 重要：永远不要使用系统 Bun，只使用 Tako 专属的
let bunPath: string | null = null;

// PTY 功能需要的最低 Bun 版本
const MINIMUM_BUN_VERSION_FOR_PTY = "1.3.5";

/**
 * 验证路径是否在 Tako 目录下（安全检查）
 */
function isPathInTakoDir(path: string): boolean {
  return path.startsWith(TAKO_BUN_DIR);
}

/**
 * 构造 tako 安装 client 包时的 bun env。
 * INV-INST-02：注入独立 BUN_INSTALL_CACHE_DIR，与全局 ~/.bun/install/cache 隔离，
 * 避免全局 bun 操作（卸载 / bun pm cache rm）波及 tako 隔离目录的 node_modules。
 */
export function buildBunInstallEnv(registry: string): Record<string, string> {
  return {
    ...process.env,
    BUN_CONFIG_REGISTRY: registry,
    BUN_INSTALL_CACHE_DIR: TAKO_BUN_CACHE_DIR,
  };
}

/**
 * 比较版本号
 * 返回: -1 (a < b), 0 (a == b), 1 (a > b)
 */
function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  const len = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < len; i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA < numB) return -1;
    if (numA > numB) return 1;
  }
  return 0;
}

/**
 * 获取 Tako 专属 Bun 的版本
 */
async function getTakoBunVersion(): Promise<string | null> {
  try {
    const file = Bun.file(TAKO_BUN_BIN);
    if (!(await file.exists())) return null;

    const proc = Bun.spawn([TAKO_BUN_BIN, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;

    if (proc.exitCode !== 0) return null;

    const version = (await new Response(proc.stdout).text()).trim();
    return version;
  } catch {
    return null;
  }
}

/**
 * 检查 Tako 专属 Bun 是否已安装
 * 注意：只检查 Tako 目录，永远不检查系统 Bun
 */
async function isTakoBunInstalled(): Promise<boolean> {
  const version = await getTakoBunVersion();
  return version !== null;
}

/**
 * 检查并安装系统依赖
 */
async function ensureSystemDeps(): Promise<boolean> {
  // Windows 不需要 unzip（PowerShell 内置解压功能）
  if (process.platform === "win32") {
    return true;
  }

  // Unix: 检查 unzip 是否存在
  try {
    const proc = Bun.spawn(["which", "unzip"], { stdout: "pipe", stderr: "pipe" });
    await proc.exited;
    if (proc.exitCode === 0) return true;
  } catch {}

  log.warn("正在安装系统依赖 (unzip)...");

  // 尝试安装 unzip
  const installCmds = [
    "apt-get update -qq && apt-get install -y -qq unzip",
    "yum install -y -q unzip",
    "dnf install -y -q unzip",
    "pacman -S --noconfirm unzip",
    "apk add --quiet unzip",
  ];

  for (const cmd of installCmds) {
    try {
      const proc = Bun.spawn(["bash", "-c", `sudo ${cmd} 2>/dev/null || ${cmd}`], {
        stdout: "pipe",
        stderr: "pipe",
      });
      await proc.exited;
      if (proc.exitCode === 0) return true;
    } catch {}
  }

  return false;
}

/**
 * 从 npmmirror 直接下载安装 Bun（国内专用，跨平台）
 */
async function installBunFromMirror(targetDir: string, onProgress?: (msg: string) => void): Promise<boolean> {
  const fs = await import("fs/promises");
  const { join } = await import("path");

  const isWindows = process.platform === "win32";
  const bunName = isWindows ? "bun.exe" : "bun";

  const downloadUrl = await getBunMirrorDownloadUrl();
  if (!onProgress) {
    log.info(`从 npmmirror 下载: ${downloadUrl}`);
  }

  const zipPath = join(targetDir, "bun-download.zip");
  await downloadFile(downloadUrl, zipPath, (done, total, elapsedSec) => {
    onProgress?.(formatDownloadProgress("正在下载 Tako 专属 Bun", done, total, elapsedSec));
  });

  // 解压
  onProgress?.("正在解压 Tako 专属 Bun...");
  const binDir = join(targetDir, "bin");
  await fs.mkdir(binDir, { recursive: true });

  if (isWindows) {
    // Windows: 用 PowerShell 解压
    const psCmd = `Expand-Archive -Path "${zipPath}" -DestinationPath "${targetDir}" -Force`;
    const proc = Bun.spawn(["powershell", "-Command", psCmd], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    if (proc.exitCode !== 0) throw new Error("解压失败");
  } else {
    // Unix: 用 unzip
    const proc = Bun.spawn(["unzip", "-oq", zipPath, "-d", targetDir], {
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    if (proc.exitCode !== 0) throw new Error("解压失败");
  }

  // 找到解压后的 bun 二进制并移动到 bin/
  const entries = await fs.readdir(targetDir);
  for (const entry of entries) {
    const entryPath = join(targetDir, entry);
    const stat = await fs.stat(entryPath);
    if (stat.isDirectory() && entry.startsWith("bun-")) {
      const bunBinary = join(entryPath, bunName);
      try {
        await fs.access(bunBinary);
        await fs.rename(bunBinary, join(binDir, bunName));
        if (!isWindows) {
          await fs.chmod(join(binDir, bunName), 0o755);
        }
        await fs.rm(entryPath, { recursive: true, force: true });
        break;
      } catch {}
    }
  }

  // 清理 zip
  await fs.rm(zipPath, { force: true });

  return true;
}

/**
 * 自动安装 Bun
 */
async function installBun(): Promise<boolean> {
  const s = createSpinner();

  // 先确保系统依赖
  if (!(await ensureSystemDeps())) {
    log.error("请先手动安装 unzip: apt install unzip / yum install unzip");
    return false;
  }

  // 显示地区信息
  await showRegionInfo();

  s.start("正在安装 Tako 专属 Bun 运行时...");

  try {
    // 确保 Tako Bun 目录存在
    const fs = await import("fs/promises");
    await fs.mkdir(TAKO_BUN_DIR, { recursive: true });

    const region = await detectRegion();

    if (region === "cn") {
      // 国内用户：直接从 npmmirror 下载，不经过 bun.sh/GitHub（全平台统一）
      await installBunFromMirror(TAKO_BUN_DIR, (msg) => s.update(msg));
    } else if (process.platform === "win32") {
      // 海外 Windows：使用 PowerShell 官方脚本
      const psCmd = `$env:BUN_INSTALL="${TAKO_BUN_DIR}"; irm bun.sh/install.ps1 | iex`;
      const proc = Bun.spawn(["powershell", "-Command", psCmd], {
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await proc.exited) !== 0) {
        s.stop("Bun 安装失败");
        return false;
      }
    } else {
      // 海外 Unix：使用官方安装脚本
      const installCmd = `BUN_INSTALL="${TAKO_BUN_DIR}" ${getBunInstallCommand()}`;
      const proc = Bun.spawn(["bash", "-c", installCmd], {
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await proc.exited) !== 0) {
        s.stop("Bun 安装失败");
        return false;
      }
    }

    // 设置 bun 路径为 Tako 专属路径
    bunPath = TAKO_BUN_BIN;

    s.stop("Tako 专属 Bun 安装完成");
    log.info(`安装位置: ${TAKO_BUN_DIR}`);
    return true;
  } catch (error) {
    s.stop("Bun 安装失败");
    return false;
  }
}

/**
 * 升级 Tako 专属 Bun 到最新版本
 */
async function upgradeBun(): Promise<boolean> {
  const s = createSpinner();
  s.start("正在升级 Tako 专属 Bun 运行时...");

  try {
    const fs = await import("fs/promises");

    // 删除旧版本
    try {
      await fs.rm(TAKO_BUN_DIR, { recursive: true, force: true });
    } catch {
      // 忽略删除失败
    }

    // 重新安装
    await fs.mkdir(TAKO_BUN_DIR, { recursive: true });

    const region = await detectRegion();

    if (region === "cn") {
      // 国内：直接从 npmmirror 下载（全平台统一）
      await installBunFromMirror(TAKO_BUN_DIR, (msg) => s.update(msg));
    } else if (process.platform === "win32") {
      const psCmd = `$env:BUN_INSTALL="${TAKO_BUN_DIR}"; irm bun.sh/install.ps1 | iex`;
      const proc = Bun.spawn(["powershell", "-Command", psCmd], {
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await proc.exited) !== 0) {
        s.stop("Bun 升级失败");
        return false;
      }
    } else {
      const installCmd = `BUN_INSTALL="${TAKO_BUN_DIR}" ${getBunInstallCommand()}`;
      const proc = Bun.spawn(["bash", "-c", installCmd], {
        stdout: "inherit",
        stderr: "inherit",
      });
      if ((await proc.exited) !== 0) {
        s.stop("Bun 升级失败");
        return false;
      }
    }

    bunPath = TAKO_BUN_BIN;
    s.stop("Tako 专属 Bun 升级完成");

    const newVersion = await getTakoBunVersion();
    if (newVersion) {
      log.info(`新版本: ${newVersion}`);
    }

    return true;
  } catch (error) {
    s.stop("Bun 升级失败");
    return false;
  }
}

/**
 * 确保 Tako 专属 Bun 已安装
 */
export async function ensureBunInstalled(): Promise<boolean> {
  if (await isTakoBunInstalled()) {
    bunPath = TAKO_BUN_BIN;
    return true;
  }

  log.warn("未检测到 Tako 专属 Bun，正在自动安装...");
  log.info("（不会影响您系统中已安装的 Node.js 或 Bun）");
  return await installBun();
}

/**
 * 确保 Tako Bun 版本支持 PTY 功能（远程模式需要）
 * 如果版本过低，自动升级到最新版本
 * 注意：Windows 不支持 PTY，使用 pipe fallback，跳过版本检查
 */
export async function ensureBunVersionForPTY(): Promise<boolean> {
  // 先确保已安装
  if (!(await ensureBunInstalled())) {
    return false;
  }

  // Windows 不支持 PTY，使用 pipe fallback，跳过版本检查
  if (process.platform === "win32") {
    return true;
  }

  const currentVersion = await getTakoBunVersion();
  if (!currentVersion) {
    log.error("无法获取 Tako Bun 版本");
    return false;
  }

  // 检查版本是否满足要求
  if (compareVersions(currentVersion, MINIMUM_BUN_VERSION_FOR_PTY) >= 0) {
    return true;
  }

  // 版本过低，需要升级
  log.warn(`当前 Tako Bun 版本 (${currentVersion}) 不支持远程模式`);
  log.info(`需要升级到 ${MINIMUM_BUN_VERSION_FOR_PTY} 或更高版本...`);

  return await upgradeBun();
}

/**
 * 获取 Tako 专属 Bun 路径
 * 重要：只返回 Tako 目录下的 Bun，绝不使用系统 Bun
 */
export async function getBunPath(): Promise<string> {
  // 如果已缓存，验证后返回
  if (bunPath) {
    // 安全检查：确保缓存的路径在 Tako 目录下
    if (!isPathInTakoDir(bunPath)) {
      bunPath = TAKO_BUN_BIN; // 强制重置为 Tako 路径
    }
    return bunPath;
  }

  // 检查 Tako 专属 Bun 是否已安装
  if (await isTakoBunInstalled()) {
    bunPath = TAKO_BUN_BIN;
    return TAKO_BUN_BIN;
  }

  // 未安装时返回 Tako 专属路径（调用方应先调用 ensureBunInstalled）
  return TAKO_BUN_BIN;
}

const MINIMUM_NODE_VERSION = "22.19.0";
let nodePath: string | null = null;

function isNodePathInTakoDir(path: string): boolean {
  return path.startsWith(TAKO_NODE_DIR);
}

export function nodeDownloadSpec(
  version = TAKO_NODE_VERSION,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  region: "cn" | "global" = "cn",
): { file: string; url: string; isZip: boolean } {
  const os = platform === "win32" ? "win" : platform === "darwin" ? "darwin" : "linux";
  const cpu = arch === "arm64" ? "arm64" : "x64";
  const isZip = platform === "win32";
  const file = `node-v${version}-${os}-${cpu}.${isZip ? "zip" : "tar.gz"}`;
  const base = region === "cn" ? MIRRORS.cn.nodeBinary : MIRRORS.global.nodeBinary;
  return {
    file,
    url: `${base}/v${version}/${file}`,
    isZip,
  };
}

export function nodeDownloadUrls(
  version = TAKO_NODE_VERSION,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  region: "cn" | "global" = "cn",
): string[] {
  const primary = nodeDownloadSpec(version, platform, arch, region).url;
  const fallback = nodeDownloadSpec(version, platform, arch, region === "cn" ? "global" : "cn").url;
  return primary === fallback ? [primary] : [primary, fallback];
}

export function nodeVersionMeets(version: string, minimum = MINIMUM_NODE_VERSION): boolean {
  return compareVersions(version.replace(/^v/, ""), minimum) >= 0;
}

async function readNodeVersion(bin: string): Promise<string | null> {
  try {
    const file = Bun.file(bin);
    if (!(await file.exists())) return null;
    const proc = Bun.spawn([bin, "-v"], { stdout: "pipe", stderr: "pipe" });
    await proc.exited;
    if (proc.exitCode !== 0) return null;
    return (await new Response(proc.stdout).text()).trim();
  } catch {
    return null;
  }
}

export async function isTakoNodeInstalled(): Promise<boolean> {
  const version = await readNodeVersion(TAKO_NODE_BIN);
  return !!version && nodeVersionMeets(version);
}

async function extractNodeArchive(archivePath: string, destDir: string, isZip: boolean): Promise<void> {
  const fs = await import("fs/promises");
  await fs.mkdir(destDir, { recursive: true });
  if (isZip) {
    const proc = Bun.spawn(["powershell", "-Command", `Expand-Archive -Path "${archivePath}" -DestinationPath "${destDir}" -Force`], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if ((await proc.exited) !== 0) throw new Error("解压 Node 失败");
    return;
  }
  const proc = Bun.spawn(["tar", "-xzf", archivePath, "-C", destDir], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await proc.exited) !== 0) throw new Error("解压 Node 失败");
}

export function pickNestedNodeDir(names: string[]): string | undefined {
  return names.find((name) =>
    name.startsWith("node-v") && !name.endsWith(".tar.gz") && !name.endsWith(".zip") && !name.endsWith(".tgz"),
  );
}

async function flattenNodeExtract(destDir: string): Promise<void> {
  const fs = await import("fs/promises");
  const { join } = await import("path");
  const entries = await fs.readdir(destDir, { withFileTypes: true });
  const nested = entries.find((entry) => entry.isDirectory() && pickNestedNodeDir([entry.name]));
  if (!nested) return;
  const nestedDir = join(destDir, nested.name);
  const children = await fs.readdir(nestedDir);
  for (const child of children) {
    await fs.rename(join(nestedDir, child), join(destDir, child));
  }
  await fs.rm(nestedDir, { recursive: true, force: true });
}

async function downloadFile(
  url: string,
  dest: string,
  onProgress?: (downloaded: number, total: number | null, elapsedSec?: number) => void,
): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok) throw new Error(`下载失败: ${response.status} ${url}`);
  const total = Number(response.headers.get("content-length")) || null;
  const body = response.body;
  if (!body) throw new Error(`空响应: ${url}`);
  const fs = await import("fs");
  const writer = fs.createWriteStream(dest);
  const reader = body.getReader();
  let downloaded = 0;
  let lastTick = 0;
  let lastTime = Date.now();
  const startTime = lastTime;
  onProgress?.(0, total, 0);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.byteLength;
      await new Promise<void>((resolve, reject) => {
        writer.write(Buffer.from(value), (err) => (err ? reject(err) : resolve()));
      });
      const now = Date.now();
      if (downloaded - lastTick >= 256 * 1024 || now - lastTime >= 150) {
        lastTick = downloaded;
        lastTime = now;
        onProgress?.(downloaded, total, (now - startTime) / 1000);
      }
    }
    onProgress?.(downloaded, total, (Date.now() - startTime) / 1000);
  } finally {
    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}

async function installNode(): Promise<boolean> {
  await showRegionInfo();
  const s = createSpinner();
  s.start(`正在安装 Tako 专属 Node ${TAKO_NODE_VERSION}...`);
  try {
    const fs = await import("fs/promises");
    const { join } = await import("path");
    const region = await detectRegion();
    const spec = nodeDownloadSpec(TAKO_NODE_VERSION, process.platform, process.arch, region);
    await fs.mkdir(TAKO_NODE_DIR, { recursive: true });
    const archivePath = join(TAKO_NODE_DIR, spec.file);
    let downloaded = false;
    let lastError: unknown;
    for (const url of nodeDownloadUrls(TAKO_NODE_VERSION, process.platform, process.arch, region)) {
      try {
        await downloadFile(url, archivePath, (done, total, elapsedSec) => {
          s.update(formatDownloadProgress(`正在下载 Node ${TAKO_NODE_VERSION}`, done, total, elapsedSec));
        });
        downloaded = true;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        log.warn(error instanceof Error ? error.message : String(error));
        await fs.rm(archivePath, { force: true });
      }
    }
    if (!downloaded) throw lastError ?? new Error("Node 下载失败");
    s.update(`正在解压 Node ${TAKO_NODE_VERSION}...`);
    await extractNodeArchive(archivePath, TAKO_NODE_DIR, spec.isZip);
    await fs.rm(archivePath, { force: true });
    await flattenNodeExtract(TAKO_NODE_DIR);
    if (process.platform !== "win32") {
      await fs.chmod(TAKO_NODE_BIN, 0o755);
    }
    if (!(await isTakoNodeInstalled())) throw new Error("Node 安装后无法运行");
    nodePath = TAKO_NODE_BIN;
    s.stop(`Tako 专属 Node ${TAKO_NODE_VERSION} 安装完成`);
    log.info(`安装位置: ${TAKO_NODE_DIR}`);
    return true;
  } catch (error) {
    s.stop("Node 安装失败");
    log.warn(error instanceof Error ? error.message : String(error));
    return false;
  }
}

export async function ensureNodeInstalled(): Promise<boolean> {
  if (await isTakoNodeInstalled()) {
    nodePath = TAKO_NODE_BIN;
    return true;
  }
  log.warn("未检测到 Tako 专属 Node，正在自动安装...");
  log.info("（不会影响您系统中已安装的 Node.js）");
  return await installNode();
}

export async function getNodePath(): Promise<string> {
  if (nodePath) {
    if (!isNodePathInTakoDir(nodePath)) nodePath = TAKO_NODE_BIN;
    return nodePath;
  }
  if (await isTakoNodeInstalled()) {
    nodePath = TAKO_NODE_BIN;
    return TAKO_NODE_BIN;
  }
  return TAKO_NODE_BIN;
}

/**
 * 获取 npm 包的最新版本
 */
async function getLatestVersion(packageName: string): Promise<string | null> {
  try {
    const registry = await getNpmRegistry();
    const response = await fetch(
      `${registry}/${packageName}/latest`
    );
    if (!response.ok) return null;
    const data = await response.json();
    return data.version;
  } catch {
    return null;
  }
}

/**
 * 获取本地安装的版本
 */
export async function getLocalVersion(client: ClientConfig): Promise<string | null> {
  const config = await loadConfig();
  const recorded = config.installedClients[client.id]?.version;
  const onDisk = await getInstalledClientVersion(client);
  if (onDisk) {
    if (!recorded || recorded === "latest" || recorded !== onDisk) {
      try {
        await updateConfig({
          installedClients: {
            ...config.installedClients,
            [client.id]: {
              version: onDisk,
              installedAt: config.installedClients[client.id]?.installedAt || new Date().toISOString(),
            },
          },
        });
      } catch {
        // Ignore config heal failure during read
      }
    }
    return onDisk;
  }
  if (recorded && recorded !== "latest") {
    return recorded;
  }
  return null;
}

const STRICT_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isStrictSemver(version: string | null | undefined): boolean {
  if (!version) return false;
  return STRICT_SEMVER_RE.test(version.trim());
}

function compareSemverFull(a: string, b: string): number {
  const ma = STRICT_SEMVER_RE.exec(a.trim());
  const mb = STRICT_SEMVER_RE.exec(b.trim());
  if (!ma || !mb) return compareVersions(a.replace(/^v/, ""), b.replace(/^v/, ""));
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) return na < nb ? -1 : 1;
  }
  const preA = ma[4];
  const preB = mb[4];
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const partsA = preA.split(".");
  const partsB = preB.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const isNumA = /^\d+$/.test(pa);
    const isNumB = /^\d+$/.test(pb);
    if (isNumA && isNumB) {
      const diff = Number(pa) - Number(pb);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

export function isClientVersionOutdated(
  localVersion: string | null | undefined,
  latestVersion: string | null | undefined,
): boolean {
  if (!latestVersion) return false;
  const latest = latestVersion.trim().replace(/^v/, "");
  if (!localVersion) return true;
  const local = localVersion.trim().replace(/^v/, "");
  if (local.toLowerCase() === "latest") return true;
  if (isStrictSemver(local) && isStrictSemver(latest)) {
    return compareSemverFull(local, latest) < 0;
  }
  return local !== latest;
}

/** 从 Tako 管理的真实客户端包读取版本；缺少包或版本时返回 null。 */
export async function getInstalledClientVersion(client: ClientConfig): Promise<string | null> {
  const path = join(getClientDir(client.id), "node_modules", client.package, "package.json");
  try {
    const pkg = await Bun.file(path).json();
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** 版本是否达到最低要求；未知或无法解析的版本视为不满足。 */
export function clientVersionMeets(version: string | null | undefined, minimum: string): boolean {
  if (!version) return false;
  const normalized = version.trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(normalized)) return false;
  return compareVersions(normalized, minimum) >= 0;
}

/**
 * 判断一个 client 安装目录是否真正装好了包（纯函数，便于测试）。
 *
 * INV-INST-01：判定"已安装"必须看真正的包入口
 *   node_modules/<package>/package.json，而不是 tako 自己在 bun add 之前
 *   写的占位 <clientDir>/package.json。
 *
 * 背景（2026-06-15 事故）：旧实现只检查占位 package.json 是否存在。但
 * installClient 在 `bun add` 之前就先落盘了占位 package.json（含 name/private/
 * dependencies）。一旦更新流程"先删 node_modules 再 bun add"中途失败，就会留下
 * "有壳无实"状态——占位文件在、node_modules 没了。旧实现据此误判为"已安装"，
 * 导致永不重装，并在启动时 fallback 到全局安装（codex/claude-code 同时中招）。
 *
 * @param clientDir 客户端安装目录（~/.tako/tools/<id>）
 * @param packageName npm 包名（如 @openai/codex）
 */
export async function isPackageInstalledAt(
  clientDir: string,
  packageName: string,
): Promise<boolean> {
  const pkgEntryPath = join(clientDir, "node_modules", packageName, "package.json");
  try {
    return await Bun.file(pkgEntryPath).exists();
  } catch {
    return false;
  }
}

/**
 * 检查客户端是否已安装
 */
export async function isClientInstalled(client: ClientConfig): Promise<boolean> {
  if (client.install === "system") {
    return !!(await client.resolveBin?.());
  }
  const clientDir = getClientDir(client.id);
  return isPackageInstalledAt(clientDir, client.package);
}

/**
 * 检查是否需要更新
 */
export async function needsUpdate(client: ClientConfig): Promise<boolean> {
  if (client.install === "system") return false;

  const localVersion = await getLocalVersion(client);
  if (!localVersion) return true;

  const latestVersion = await getLatestVersion(client.package);
  if (!latestVersion) return false;

  return isClientVersionOutdated(localVersion, latestVersion);
}

/**
 * 检测当前平台对应的 optional dependency 包名
 * 用于 Claude Code 等使用平台原生二进制的包
 */
function detectPlatformOptionalDep(
  optionalDeps: Record<string, string>
): { pkg: string; version: string } | null {
  const platform = process.platform; // darwin, linux, win32
  const architecture = process.arch;   // arm64, x64

  // 匹配规则：包名以 -{platform}-{arch} 结尾
  const suffix = `${platform}-${architecture}`;
  for (const [pkg, version] of Object.entries(optionalDeps)) {
    if (pkg.endsWith(suffix)) {
      return { pkg, version };
    }
  }
  return null;
}

/**
 * 确保平台对应的 optional dependency 已安装
 * Bun 不会自动安装 optionalDependencies，需要显式安装
 */
async function ensurePlatformDep(
  client: ClientConfig,
  clientDir: string,
  bunPath: string,
  registry: string,
  onProgress?: (msg: string) => void,
): Promise<void> {
  const packageJsonPath = join(clientDir, "node_modules", client.package, "package.json");
  try {
    const file = Bun.file(packageJsonPath);
    if (!(await file.exists())) return;

    const packageJson = await file.json();
    const optDeps = packageJson.optionalDependencies;
    if (!optDeps || typeof optDeps !== "object") return;

    const dep = detectPlatformOptionalDep(optDeps);
    if (!dep) return;

    // 检查平台包的二进制是否真正存在（不只看 package.json，Bun 可能装了目录但没提取二进制）
    const isWindows = process.platform === "win32";
    const binaryName = isWindows ? `${client.command}.exe` : client.command;
    const depPkgPath = join(clientDir, "node_modules", dep.pkg, "package.json");
    let depVersionMatches = false;
    try {
      const depPkgFile = Bun.file(depPkgPath);
      if (await depPkgFile.exists()) {
        const depPkgJson = await depPkgFile.json();
        depVersionMatches = depPkgJson.version === dep.version;
      }
    } catch {
      depVersionMatches = false;
    }

    const depBinPath = join(clientDir, "node_modules", dep.pkg, binaryName);
    const depBinFile = Bun.file(depBinPath);
    if (depVersionMatches && await depBinFile.exists() && depBinFile.size > 1024) return;

    // 未安装，显式安装平台包
    const depPrefix = `正在安装平台包 ${dep.pkg}`;
    if (onProgress) onProgress(`${depPrefix}...`);
    else log.info(`${depPrefix}...`);

    // 先尝试精确版本，失败则降级为 @latest（镜像源可能未同步特定版本）
    for (const version of [dep.version, "latest"]) {
      const proc = Bun.spawn(
        [bunPath, "add", `${dep.pkg}@${version}`],
        {
          cwd: clientDir,
          stdout: "pipe",
          stderr: "pipe",
          env: buildBunInstallEnv(registry),
        }
      );
      const output = await streamBunInstall(proc, depPrefix, (msg) => onProgress?.(msg));
      const exitCode = await proc.exited;
      if (exitCode === 0) break;
      if (version === "latest") {
        log.warn(`平台包安装失败: ${output.slice(0, 200)}`);
      }
    }
  } catch (e) {
    log.warn(`平台包检查异常: ${e instanceof Error ? e.message : "未知错误"}`);
  }
}

/**
 * 直接从 npm registry 下载平台原生二进制并放置到目标位置
 * 不依赖 bun add（bun 可能不完整提取 200MB 大二进制），直接下载 tarball 解压
 */
async function placeNativeBinary(
  client: ClientConfig,
  clientDir: string,
  onProgress?: (msg: string) => void,
): Promise<boolean> {
  const fs = await import("fs/promises");
  const report = (msg: string) => {
    if (onProgress) onProgress(msg);
    else log.info(msg);
  };

  const packageJsonPath = join(clientDir, "node_modules", client.package, "package.json");
  try {
    const pkgFile = Bun.file(packageJsonPath);
    if (!(await pkgFile.exists())) return false;

    const packageJson = await pkgFile.json();
    const optDeps = packageJson.optionalDependencies;
    if (!optDeps) return true;

    const dep = detectPlatformOptionalDep(optDeps);
    if (!dep) { log.warn(`未找到匹配的平台包 (${process.platform}-${process.arch})`); return false; }

    // 目标路径
    const binField = packageJson.bin;
    const entryFile = typeof binField === "string" ? binField : binField?.[client.command];
    if (!entryFile) return false;
    const destPath = join(clientDir, "node_modules", client.package, entryFile);
    const isWindows = process.platform === "win32";
    const binaryName = isWindows ? `${client.command}.exe` : client.command;

    // 先尝试从已安装的平台包复制（如果 bun 已正确安装）
    const srcPath = join(clientDir, "node_modules", dep.pkg, binaryName);
    const srcFile = Bun.file(srcPath);
    if (await srcFile.exists() && srcFile.size > 1024) {
      await Bun.write(destPath, srcFile);
      if (!isWindows) await fs.chmod(destPath, 0o755);
      return true;
    }

    // bun 没有正确提取二进制
    // 方案 A：用 Tako Bun 运行 install.cjs（不依赖系统 node）
    const postinstallScript = join(clientDir, "node_modules", client.package, "install.cjs");
    if (await Bun.file(postinstallScript).exists()) {
      report("正在通过 postinstall 安装原生二进制...");
      const bunPath = await getBunPath();
      const proc = Bun.spawn([bunPath, postinstallScript], {
        cwd: join(clientDir, "node_modules", client.package),
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await streamBunInstall(proc, "正在安装原生二进制", (msg) => onProgress?.(msg));
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        log.warn(`postinstall 失败: ${output.slice(0, 200)}`);
      }
      // 检查是否成功
      const destFile = Bun.file(destPath);
      if (await destFile.exists() && destFile.size > 1024) {
        if (!isWindows) await fs.chmod(destPath, 0o755);
        return true;
      }
    }

    // 方案 B：流式下载 tarball 并提取二进制（失败时降级 curl）
    report("正在从 registry 下载原生二进制...");
    const registry = await getNpmRegistry();
    for (const ver of [dep.version, "latest"]) {
      try {
        const metaRes = await fetch(`${registry}/${dep.pkg}/${ver}`);
        if (!metaRes.ok) continue;
        const meta = await metaRes.json() as any;
        const tarballUrl = meta.dist?.tarball;
        if (!tarballUrl) continue;

        const tmpDir = join(TAKO_DIR, ".tmp-extract-" + Date.now());
        await fs.mkdir(tmpDir, { recursive: true });
        const tgzPath = join(tmpDir, "pkg.tgz");

        let fetchedOk = false;
        try {
          await downloadFile(tarballUrl, tgzPath, (done, total, elapsedSec) => {
            onProgress?.(formatDownloadProgress(`正在下载 ${dep.pkg}`, done, total, elapsedSec));
          });
          fetchedOk = true;
        } catch (fetchErr) {
          onProgress?.(`正在下载 ${dep.pkg}...`);
          const dlProc = Bun.spawn(
            ["curl", "-fsSL", "-o", tgzPath, tarballUrl],
            { stdout: "pipe", stderr: "pipe" }
          );
          await dlProc.exited;
          if (dlProc.exitCode !== 0) {
            const dlErr = await new Response(dlProc.stderr).text();
            log.warn(
              `下载失败: ${fetchErr instanceof Error ? fetchErr.message : String(fetchErr)} / curl: ${dlErr.slice(0, 200)}`,
            );
          } else {
            fetchedOk = true;
          }
        }

        if (!fetchedOk) {
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          continue;
        }

        const tgzSize = Bun.file(tgzPath).size;
        if (tgzSize < 1024) {
          log.warn(`下载文件异常 (${tgzSize} bytes, url: ${tarballUrl.slice(0, 100)})`);
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          continue;
        }

        // 2. 用 tar 只提取二进制文件
        onProgress?.(`正在解压 ${dep.pkg}...`);
        const tarProc = Bun.spawn(
          ["tar", "xzf", tgzPath, "-C", tmpDir, `package/${binaryName}`],
          { stdout: "pipe", stderr: "pipe" }
        );
        await tarProc.exited;

        const extractedBin = join(tmpDir, "package", binaryName);
        const extractedFile = Bun.file(extractedBin);
        if (await extractedFile.exists() && extractedFile.size > 1024) {
          await Bun.write(destPath, extractedFile);
          if (!isWindows) await fs.chmod(destPath, 0o755);
          await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          return true;
        }

        // 提取失败
        const tarErr = await new Response(tarProc.stderr).text();
        log.warn(`tar 提取失败 (tgz=${tgzSize} bytes, exit=${tarProc.exitCode}): ${tarErr.slice(0, 200)}`);
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      } catch (e) {
        log.warn(`下载失败: ${e instanceof Error ? e.message : "未知错误"}`);
      }
    }

    // 方案 C：所有 registry 都失败，尝试 npmjs.org 直连
    if (registry !== "https://registry.npmjs.org") {
      try {
        const npmjsUrl = `https://registry.npmjs.org/${dep.pkg}/-/${dep.pkg.split("/").pop()}-${dep.version}.tgz`;
        report("正在从 npmjs.org 直连下载...");
        const tmpDir = join(TAKO_DIR, ".tmp-extract-" + Date.now());
        await fs.mkdir(tmpDir, { recursive: true });
        const tgzPath = join(tmpDir, "pkg.tgz");

        let directOk = false;
        try {
          await downloadFile(npmjsUrl, tgzPath, (done, total, elapsedSec) => {
            onProgress?.(formatDownloadProgress(`正在下载 ${dep.pkg}`, done, total, elapsedSec));
          });
          directOk = true;
        } catch {
          onProgress?.(`正在从 npmjs.org 下载 ${dep.pkg}...`);
          const dlProc = Bun.spawn(["curl", "-fsSL", "-o", tgzPath, npmjsUrl], { stdout: "pipe", stderr: "pipe" });
          await dlProc.exited;
          directOk = dlProc.exitCode === 0;
        }

        if (directOk && Bun.file(tgzPath).size > 1024) {
          onProgress?.(`正在解压 ${dep.pkg}...`);
          const tarProc = Bun.spawn(["tar", "xzf", tgzPath, "-C", tmpDir, `package/${binaryName}`], { stdout: "pipe", stderr: "pipe" });
          await tarProc.exited;
          const extractedFile = Bun.file(join(tmpDir, "package", binaryName));
          if (await extractedFile.exists() && extractedFile.size > 1024) {
            await Bun.write(destPath, extractedFile);
            if (!isWindows) await fs.chmod(destPath, 0o755);
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
            return true;
          }
        }
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      } catch { /* final fallback failed */ }
    }

    return false;
  } catch (e) {
    log.warn(`安装原生二进制失败: ${e instanceof Error ? e.message : "未知错误"}`);
    return false;
  }
}


/**
 * 安装或更新客户端
 */
export async function installClient(
  client: ClientConfig,
  forceUpdate = false
): Promise<{ success: boolean; error?: string; skippedUpdate?: boolean }> {
  if (client.id === "gemini") {
    return { success: false, error: getGeminiRetiredMessage() };
  }
  if (client.install === "system") {
    if (client.installSystem) return client.installSystem();
    return { success: false, error: `${client.name} 需要系统安装，未提供安装器` };
  }

  const s = createSpinner();
  const clientDir = getClientDir(client.id);

  try {
    // 确保 Bun 已安装
    if (!(await ensureBunInstalled())) {
      return { success: false, error: "Tako 专属 Bun 安装失败，请检查网络或手动删除 ~/.tako/bun 目录后重试" };
    }
    const isInstalled = await isClientInstalled(client);
    const shouldUpdate = forceUpdate || (await needsUpdate(client));

    if (isInstalled && !shouldUpdate) {
      return { success: true };
    }

    const action = isInstalled ? "更新" : "安装";
    const prefix = `正在${action} ${client.name}`;

    // 确保目录存在
    const fs = await import("fs/promises");
    await fs.mkdir(clientDir, { recursive: true });

    // 初始化 package.json（如果不存在）
    const packageJsonPath = join(clientDir, "package.json");
    const packageJsonFile = Bun.file(packageJsonPath);
    if (!(await packageJsonFile.exists())) {
      await Bun.write(
        packageJsonPath,
        JSON.stringify(
          {
            name: `tako-${client.id}`,
            private: true,
            dependencies: {},
          },
          null,
          2
        )
      );
    }

    // 获取 bun 路径
    const bun = await getBunPath();

    // 根据地区选择 npm registry（在启动 spinner 前打印，避免打断进度条）
    const registry = await getNpmRegistry();
    const region = await detectRegion();
    log.info(`网络环境: ${region === "cn" ? "国内（npmmirror）" : "海外"} | registry: ${registry}`);

    s.start(prefix);

    // 更新时只删 lockfile（强制 bun 重解析以拿到 optional deps 新版本），
    // 保留 node_modules。
    // INV-INST-03：更新过程不破坏现有可用安装——bun add 会原地更新 node_modules，
    // 即使失败旧版本仍在，避免"先删后装失败"留下半残状态（2026-06-15 事故缺陷 B）。
    if (isInstalled) {
      const lockfilePath = join(clientDir, "bun.lock");
      await fs.rm(lockfilePath, { force: true }).catch(() => {});
    }

    // 使用 bun 安装包（指定 @latest 确保获取最新版本）
    const proc = Bun.spawn(
      [bun, "add", `${client.package}@latest`],
      {
        cwd: clientDir,
        stdout: "pipe",
        stderr: "pipe",
        env: buildBunInstallEnv(registry),
      }
    );

    // 流式解析 bun 输出，按阶段更新 spinner 文案
    const output = await streamBunInstall(proc, prefix, (msg) => s.update(msg));
    const exitCode = await proc.exited;

    if (exitCode !== 0) {
      s.stop();
      // INV-INST-03：失败不留半残状态。
      // - 全新安装失败：清掉刚写的占位 package.json，让目录回到"未初始化"。
      // - 更新失败：保留 node_modules（已保留，未删），旧版本仍可用。
      if (!isInstalled) {
        await fs.rm(packageJsonPath, { force: true }).catch(() => {});
      }
      return { success: false, error: summarizeInstallError(output) };
    }

    const previousConfigVersion = (await loadConfig()).installedClients[client.id]?.version;
    const previousVersion =
      previousConfigVersion && previousConfigVersion !== "latest" ? previousConfigVersion : undefined;

    // 确保平台原生二进制就位（Bun 不自动安装 optionalDependencies）
    await ensurePlatformDep(client, clientDir, bun, registry, (msg) => s.update(msg));
    await placeNativeBinary(client, clientDir, (msg) => s.update(msg));

    // 优先读取本地 node_modules 真实安装版本，绝不写入 "latest" 占位
    const resolvedVersion =
      (await getInstalledClientVersion(client)) ||
      (await getLatestVersion(client.package));

    if (resolvedVersion && resolvedVersion !== "latest") {
      const config = await loadConfig();
      config.installedClients[client.id] = {
        version: resolvedVersion,
        installedAt: new Date().toISOString(),
      };
      await updateConfig(config);

      // 埋点：区分安装和更新
      if (isInstalled && previousVersion) {
        track("client_updated", {
          client_id: client.id,
          from_version: previousVersion,
          to_version: resolvedVersion,
        });
      } else {
        track("client_installed", {
          client_id: client.id,
          client_version: resolvedVersion,
        });
      }
    }

    s.stop(`${client.name} ${action}完成`);
    return { success: true };
  } catch (error) {
    s.stop();
    return {
      success: false,
      error: summarizeInstallError(error instanceof Error ? error.message : undefined),
    };
  }
}

/**
 * 检查文件是否为 stub（shell 脚本占位符）而非真正的原生二进制
 * 原生二进制的头部是 ELF (Linux)、MZ (Windows PE) 或 Mach-O (macOS)，不会以文本开头
 */
async function isStubBinary(filePath: string): Promise<boolean> {
  try {
    const file = Bun.file(filePath);
    if (!(await file.exists())) return true; // 文件不存在也视为需要修复

    const size = file.size;
    if (size < 100) return true; // 太小不可能是原生二进制

    // 读取头部字节判断文件类型
    const headerBytes = new Uint8Array(await file.slice(0, 4).arrayBuffer());

    // ELF: 0x7F 'E' 'L' 'F'
    if (headerBytes[0] === 0x7f && headerBytes[1] === 0x45 && headerBytes[2] === 0x4c && headerBytes[3] === 0x46) return false;
    // Mach-O: 0xFEEDFACE, 0xFEEDFACF, 0xCFFAEDFE, 0xCEFAEDFE
    if (headerBytes[0] === 0xfe || headerBytes[0] === 0xcf || headerBytes[0] === 0xce || headerBytes[0] === 0xca) return false;
    // Windows PE: 'M' 'Z'
    if (headerBytes[0] === 0x4d && headerBytes[1] === 0x5a) return false;

    // 其他情况视为 stub（文本文件）
    return true;
  } catch {
    return true;
  }
}

/**
 * 确保客户端的原生二进制已就位
 * 解决 Bun 不运行 postinstall + 不安装 optionalDependencies 的问题
 */
export async function ensureNativeBinary(
  client: ClientConfig,
  options: { reinstallOnFailure?: boolean; forcePlace?: boolean; onProgress?: (msg: string) => void } = {},
): Promise<void> {
  if (client.runtime !== "native") return;
  const reinstallOnFailure = options.reinstallOnFailure ?? true;
  const forcePlace = options.forcePlace ?? false;

  const clientDir = getClientDir(client.id);
  const packageJsonPath = join(clientDir, "node_modules", client.package, "package.json");

  let ownSpinner: ReturnType<typeof createSpinner> | null = null;
  try {
    const file = Bun.file(packageJsonPath);
    if (!(await file.exists())) return;

    const packageJson = await file.json();
    const binField = packageJson.bin;
    if (!binField) return;

    const entryFile = typeof binField === "string"
      ? binField
      : binField[client.command];
    if (!entryFile) return;

    const binPath = join(clientDir, "node_modules", client.package, entryFile);

    // 用二进制头部检测是否为真正的原生二进制。指定版本安装会强制重放置，
    // 避免 package.json 已切到新版本但旧 claude.exe 仍留在 bin 里。
    if (!forcePlace && !(await isStubBinary(binPath))) return;

    // 是 stub，需要修复：先确保平台包已安装，再直接复制二进制
    const reportProgress =
      options.onProgress ??
      (() => {
        ownSpinner = createSpinner();
        ownSpinner.start("正在安装原生二进制...");
        return (msg: string) => ownSpinner?.update(msg);
      })();

    const bun = await getBunPath();
    const registry = await getNpmRegistry();
    await ensurePlatformDep(client, clientDir, bun, registry, reportProgress);
    const placed = await placeNativeBinary(client, clientDir, reportProgress);

    if (!placed || await isStubBinary(binPath)) {
      if (!reinstallOnFailure) {
        ownSpinner?.stop("原生二进制修复失败");
        if (!ownSpinner) log.warn("原生二进制修复失败");
        return;
      }
      // 修复失败，删掉整个工具目录强制重装
      ownSpinner?.stop();
      ownSpinner = null;
      log.warn("原生二进制修复失败，正在重新安装...");
      const fs = await import("fs/promises");
      await fs.rm(clientDir, { recursive: true, force: true });
      const result = await installClient(client);
      if (result.success) {
        // 重装后再次确认二进制就位
        await placeNativeBinary(client, clientDir, reportProgress);
        if (await isStubBinary(binPath)) {
          log.warn("重新安装后仍无法安装原生二进制");
        } else {
          log.success("重新安装完成");
        }
      }
    } else if (ownSpinner) {
      ownSpinner.stop("原生二进制安装完成");
    }
  } catch {
    ownSpinner?.stop();
    // 静默失败
  }
}

/**
 * 确保客户端已安装并是最新版本
 */
export async function ensureClientReady(
  client: ClientConfig
): Promise<{ success: boolean; error?: string; skippedUpdate?: boolean }> {
  if (client.id === "gemini") {
    return { success: false, error: getGeminiRetiredMessage() };
  }
  if (client.install === "system") {
    const installed = await isClientInstalled(client);
    if (!installed) {
      if (client.installSystem) return client.installSystem();
      return { success: false, error: `${client.name} 未安装。请先安装官方 Grok Build CLI` };
    }
    if (
      client.checkSystemUpdate &&
      client.installSystem &&
      process.stdin.isTTY &&
      process.stdout.isTTY &&
      process.env.TAKO_SKIP_CLIENT_UPDATE_CHECK !== "1"
    ) {
      try {
        const status = await client.checkSystemUpdate();
        if (status?.aheadOfManaged && status.localVersion && status.latestVersion) {
          log.warn(
            `${client.name} 当前版本 v${status.localVersion} 高于 Tako 受控已验证版本 v${status.latestVersion}；如遇网关兼容问题，可运行 \`tako update ${client.id} --force\` 切回受控版本`,
          );
        } else if (status && (status.hasUpdate || status.belowMinSupported) && status.latestVersion) {
          const localLabel = status.localVersion ? `v${status.localVersion}` : "未知";
          const targetLabel = `v${status.latestVersion}`;
          if (status.belowMinSupported) {
            log.warn(
              `${client.name} 当前版本 ${localLabel} 低于网关最低支持版本 v${status.minSupportedVersion ?? status.latestVersion}，建议立即升级至 ${targetLabel}`,
            );
          } else {
            log.info(`${client.name} 发现已验证更新: ${localLabel} → ${targetLabel}`);
          }

          if (!status.belowMinSupported && (await wasUpdateDismissedToday(client.id))) {
            log.info("今日已跳过更新，使用当前版本");
            return { success: true };
          }

          const shouldDoUpdate = await confirmPrompt({
            message: status.belowMinSupported
              ? `是否立即升级 ${client.name} 至 ${targetLabel}（避免网关拒接旧版）？`
              : `是否更新 ${client.name} 至已验证版本 ${targetLabel}？`,
            defaultValue: Boolean(status.belowMinSupported),
          });
          if (!shouldDoUpdate) {
            await recordUpdateDismissed(client.id);
            log.info(`跳过更新，继续使用当前版本（随时可运行 \`tako update ${client.id}\` 单独升级）`);
            return { success: true };
          }

          const updateRes = await client.installSystem(undefined, { force: true });
          if (updateRes.success) return updateRes;
          log.warn(`更新 ${client.name} 失败：${updateRes.error ?? "未知错误"}`);
          log.info("继续使用当前已安装版本");
          return { success: true, skippedUpdate: true, error: updateRes.error };
        }
      } catch {
        // 离线或受控清单暂时不可达时静默放行，不阻塞客户端启动
      }
    }
    return { success: true };
  }

  const isInstalled = await isClientInstalled(client);

  if (!isInstalled) {
    // 未安装，需要安装
    const result = await installClient(client);
    if (result.success) {
      await ensureNativeBinary(client);
    }
    return result;
  }

  // 确保原生二进制就位（修复已安装但 postinstall 未运行的情况）
  await ensureNativeBinary(client);

  // 已安装，检查更新
  const shouldUpdate = await needsUpdate(client);
  if (shouldUpdate) {
    const latestVersion = await getLatestVersion(client.package);
    const localVersion = (await getLocalVersion(client)) || "未知";
    const versionInfo = latestVersion
      ? `${localVersion} → ${latestVersion}`
      : "有新版本可用";

    log.info(`${client.name} 发现更新: ${versionInfo}`);

    // 一天只弹一次更新确认
    if (await wasUpdateDismissedToday(client.id)) {
      log.info("今日已跳过更新，使用当前版本");
      return { success: true };
    }

    const shouldDoUpdate = await confirmPrompt({
      message: `是否更新 ${client.name}？`,
      defaultValue: false,
    });

    if (!shouldDoUpdate) {
      await recordUpdateDismissed(client.id);
      log.info("跳过更新，使用当前版本");
      return { success: true };
    }

    const result = await installClient(client, true);
    if (result.success) {
      await ensureNativeBinary(client);
      return result;
    }
    log.warn(`更新 ${client.name} 失败：${result.error ?? "未知错误"}`);
    log.info("继续使用当前已安装版本");
    return { success: true, skippedUpdate: true, error: result.error };
  }

  return { success: true };
}

// ─── 更新弹窗节流（一天一次）───────────────────────────

const UPDATE_DISMISS_FILE = join(TAKO_DIR, ".update-dismissed.json");

async function wasUpdateDismissedToday(clientId: string): Promise<boolean> {
  try {
    const file = Bun.file(UPDATE_DISMISS_FILE);
    if (!(await file.exists())) return false;
    const data = await file.json() as Record<string, string>;
    const dismissedAt = data[clientId];
    if (!dismissedAt) return false;
    const today = new Date().toISOString().slice(0, 10);
    return dismissedAt === today;
  } catch {
    return false;
  }
}

async function recordUpdateDismissed(clientId: string): Promise<void> {
  try {
    let data: Record<string, string> = {};
    const file = Bun.file(UPDATE_DISMISS_FILE);
    if (await file.exists()) {
      try { data = await file.json(); } catch { /* reset */ }
    }
    data[clientId] = new Date().toISOString().slice(0, 10);
    await Bun.write(UPDATE_DISMISS_FILE, JSON.stringify(data));
  } catch { /* ignore */ }
}

// ─── Antigravity CLI (agy) 跨平台一键安装与受控独立更新 ──────────

export const AGY_REMOTE_SERVER_MANIFEST_BASE =
  `${PROXY_BASE_URL.replace(/\/+$/, "")}/api/desktop/agy-cli/manifests`;

export const AGY_DEFAULT_MANIFEST_BASE =
  "https://dl.lven.asia/tako-switch/agy-cli/manifests";

export const AGY_FALLBACK_MANIFEST_BASE =
  "https://raw.githubusercontent.com/tako-dev/tako-switch/main/manifest/agy-cli/manifests";

export const AGY_UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;

export interface AgyManifest {
  version?: string;
  url: string;
  fallbackUrl?: string;
  sha512: string;
  size?: number;
  minSupportedVersion?: string;
  supportedVersions?: string[];
  channel?: string;
  approvedAt?: string;
  manifestUrl?: string;
}

export interface AgyPlatformOptions {
  isMusl?: boolean;
}

export interface AgyInstallTargetOptions {
  targetDir?: string;
  platform?: NodeJS.Platform;
  home?: string;
  env?: Record<string, string | undefined>;
}

export interface AgyInstallOptions extends AgyInstallTargetOptions {
  version?: string;
  force?: boolean;
  localVersion?: string | null;
  manifestBaseUrl?: string;
  fallbackManifestBaseUrl?: string;
  arch?: string;
  isMusl?: boolean;
  quiet?: boolean;
  cachePath?: string;
}

export interface AgyUpdateCheckOptions {
  localVersion?: string | null;
  forceRefresh?: boolean;
  manifestBaseUrl?: string;
  fallbackManifestBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  env?: Record<string, string | undefined>;
  cachePath?: string;
  ttlMs?: number;
  timeoutMs?: number;
}

interface AgyUpdateCheckCache {
  checkedAt: number;
  manifestUrl: string;
  manifest: AgyManifest;
}

function joinAgyPath(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  if (/^[A-Za-z]:[\\/]/.test(base) || base.startsWith("\\\\")) {
    return win32Path.join(base, ...parts);
  }
  if (base.startsWith("/")) {
    return posixPath.join(base, ...parts);
  }
  return (platform === "win32" ? win32Path : posixPath).join(base, ...parts);
}

/**
 * 比较 Antigravity CLI 版本号（支持前导 v 与 prerelease 后缀，如 1.5.17-beta.1 < 1.5.17）
 * 返回: -1 (a < b), 0 (a == b), 1 (a > b)
 */
export function compareAgyVersions(a: string, b: string): number {
  const split = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, "");
    const dashIdx = clean.indexOf("-");
    const core = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const pre = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
    return {
      parts: core.split(".").map((n) => {
        const parsed = Number.parseInt(n, 10);
        return Number.isFinite(parsed) ? parsed : 0;
      }),
      pre,
    };
  };
  const va = split(a);
  const vb = split(b);
  const len = Math.max(va.parts.length, vb.parts.length);
  for (let i = 0; i < len; i++) {
    const na = va.parts[i] || 0;
    const nb = vb.parts[i] || 0;
    if (na < nb) return -1;
    if (na > nb) return 1;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre && vb.pre) return 1;
  if (va.pre && !vb.pre) return -1;
  return va.pre < vb.pre ? -1 : 1;
}

/** 检测 Linux 是否为 musl 运行时（如 Alpine） */
export function detectMuslLinux(): boolean {
  if (process.platform !== "linux") return false;
  try {
    if (
      existsSync("/etc/alpine-release") ||
      existsSync("/lib/ld-musl-x86_64.so.1") ||
      existsSync("/lib/ld-musl-aarch64.so.1")
    ) {
      return true;
    }
    const report = (process as any).report?.getReport?.();
    if (report && typeof report === "object") {
      if (report.header?.glibcVersionRuntime) return false;
      if (Array.isArray(report.sharedObjects) && report.sharedObjects.some((s: unknown) => typeof s === "string" && /musl/i.test(s))) {
        return true;
      }
    }
  } catch {
    // ignore detection errors
  }
  return false;
}

/**
 * 将 (platform, arch) 映射为 Antigravity 更新器 manifest key：
 * - darwin + arm64/x64 -> darwin_arm64 / darwin_amd64
 * - linux  + x64/arm64 -> linux_amd64 / linux_arm64（musl 追加 _musl）
 * - win32  + x64/arm64 -> windows_amd64 / windows_arm64
 */
export function resolveAgyPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  opts?: AgyPlatformOptions,
): string {
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  if (!cpu) {
    throw new Error(`Unsupported architecture for Antigravity (agy): ${arch}`);
  }
  if (platform === "darwin") return `darwin_${cpu}`;
  if (platform === "linux") {
    const musl = opts?.isMusl ?? detectMuslLinux();
    return `linux_${cpu}${musl ? "_musl" : ""}`;
  }
  if (platform === "win32") return `windows_${cpu}`;
  throw new Error(`Unsupported platform for Antigravity (agy): ${platform}`);
}

/**
 * 返回按优先级排序的 Antigravity 受控 manifest URL 列表（主源国内 CDN -> 备源 GitHub raw）。
 * 若调用方显式指定 manifestBaseUrl 或 AGY_INSTALL_MANIFEST_BASE，则仅按显式源（及可选显式备源）解析，
 * 绝不静默回退到未受控的上游自动更新源。
 */
export function resolveAgyManifestUrls(opts?: {
  manifestBaseUrl?: string;
  fallbackManifestBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  env?: Record<string, string | undefined>;
}): string[] {
  const env = opts?.env ?? process.env;
  const platformKey = resolveAgyPlatform(
    opts?.platform ?? process.platform,
    opts?.arch ?? process.arch,
    opts?.isMusl !== undefined ? { isMusl: opts.isMusl } : undefined,
  );
  const explicitBase = (
    opts?.manifestBaseUrl?.trim() ||
    env.AGY_INSTALL_MANIFEST_BASE?.trim() ||
    ""
  ).replace(/\/+$/, "");
  const explicitFallback = (
    opts?.fallbackManifestBaseUrl?.trim() ||
    env.AGY_INSTALL_MANIFEST_FALLBACK_BASE?.trim() ||
    ""
  ).replace(/\/+$/, "");

  if (explicitBase) {
    const urls = [`${explicitBase}/${platformKey}.json`];
    if (explicitFallback && explicitFallback !== explicitBase) {
      urls.push(`${explicitFallback}/${platformKey}.json`);
    }
    return urls;
  }

  const remoteServer = `${AGY_REMOTE_SERVER_MANIFEST_BASE.replace(/\/+$/, "")}/${platformKey}.json`;
  const primary = `${AGY_DEFAULT_MANIFEST_BASE.replace(/\/+$/, "")}/${platformKey}.json`;
  const fallbackBase = explicitFallback || AGY_FALLBACK_MANIFEST_BASE.replace(/\/+$/, "");
  const fallback = `${fallbackBase}/${platformKey}.json`;
  const ordered = [remoteServer, primary, fallback];
  return [...new Set(ordered)];
}

export function resolveAgyManifestUrl(opts?: {
  manifestBaseUrl?: string;
  fallbackManifestBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  env?: Record<string, string | undefined>;
}): string {
  return resolveAgyManifestUrls(opts)[0];
}

export function resolveAgyInstallTarget(opts?: AgyInstallTargetOptions): {
  binDir: string;
  binPath: string;
} {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const home = opts?.home || env.HOME || env.USERPROFILE || homedir();
  const binaryName = platform === "win32" ? "agy.exe" : "agy";
  const customDir = opts?.targetDir?.trim() || env.AGY_INSTALL_DIR?.trim();
  if (customDir) {
    return {
      binDir: customDir,
      binPath: joinAgyPath(platform, customDir, binaryName),
    };
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || joinAgyPath("win32", home, "AppData", "Local");
    const binDir = joinAgyPath("win32", localAppData, "agy", "bin");
    return {
      binDir,
      binPath: joinAgyPath("win32", binDir, binaryName),
    };
  }
  const binDir = joinAgyPath(platform, home, ".local", "bin");
  return {
    binDir,
    binPath: joinAgyPath(platform, binDir, binaryName),
  };
}

export function isDirOnPath(
  dir: string,
  pathEnv: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!pathEnv) return false;
  const norm = (value: string) => value.replace(/[\\/]+$/, "");
  const target = norm(dir);
  let entries: string[];
  if (platform === "win32" || pathEnv.includes(";")) {
    entries = pathEnv.split(";");
  } else {
    entries = [];
    const raw = pathEnv.split(":");
    for (let i = 0; i < raw.length; i++) {
      const cur = raw[i];
      if (/^[A-Za-z]$/.test(cur) && i + 1 < raw.length && /^[\\/]/.test(raw[i + 1])) {
        entries.push(`${cur}:${raw[i + 1]}`);
        i++;
      } else {
        entries.push(cur);
      }
    }
  }
  return entries.some((entry) => {
    const cleaned = norm(entry.trim());
    if (!cleaned) return false;
    return platform === "win32"
      ? cleaned.toLowerCase() === target.toLowerCase()
      : cleaned === target;
  });
}

export async function computeFileSha512(filePath: string): Promise<string> {
  const fs = await import("node:fs");
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha512");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function parseAgyManifestPayload(raw: unknown, manifestUrl: string): AgyManifest {
  const json = raw as Record<string, unknown> | null;
  if (!json || typeof json !== "object") {
    throw new Error(`Antigravity manifest 格式无效 (${manifestUrl})`);
  }
  if (typeof json.url !== "string" || !json.url.trim()) {
    throw new Error(`Antigravity manifest 缺少有效的 url 字段 (${manifestUrl})`);
  }
  if (typeof json.sha512 !== "string" || !json.sha512.trim()) {
    throw new Error(`Antigravity manifest 缺少有效的 sha512 字段 (${manifestUrl})`);
  }
  const supportedVersions = Array.isArray(json.supportedVersions)
    ? json.supportedVersions.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : undefined;
  return {
    version: typeof json.version === "string" && json.version.trim() ? json.version.trim() : undefined,
    url: json.url.trim(),
    fallbackUrl: typeof json.fallbackUrl === "string" && json.fallbackUrl.trim() ? json.fallbackUrl.trim() : undefined,
    sha512: json.sha512.trim(),
    size: typeof json.size === "number" && Number.isFinite(json.size) ? json.size : undefined,
    minSupportedVersion:
      typeof json.minSupportedVersion === "string" && json.minSupportedVersion.trim()
        ? json.minSupportedVersion.trim()
        : undefined,
    supportedVersions: supportedVersions && supportedVersions.length > 0 ? supportedVersions : undefined,
    channel: typeof json.channel === "string" && json.channel.trim() ? json.channel.trim() : undefined,
    approvedAt: typeof json.approvedAt === "string" && json.approvedAt.trim() ? json.approvedAt.trim() : undefined,
    manifestUrl,
  };
}

export async function fetchAgyManifest(opts?: {
  manifestBaseUrl?: string;
  fallbackManifestBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}): Promise<AgyManifest> {
  const urls = resolveAgyManifestUrls(opts);
  const timeoutMs = opts?.timeoutMs ?? 15_000;
  const errors: string[] = [];

  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        errors.push(`HTTP ${res.status} (${url})`);
        continue;
      }
      const json = await res.json();
      return parseAgyManifestPayload(json, url);
    } catch (err) {
      errors.push(`${err instanceof Error ? err.message : String(err)} (${url})`);
    }
  }

  throw new Error(`获取 Antigravity 受控 manifest 失败: ${errors.join("; ")}`);
}

function getAgyUpdateCachePath(opts?: { cachePath?: string; env?: Record<string, string | undefined> }): string {
  if (opts?.cachePath) return opts.cachePath;
  const takoHome = opts?.env?.TAKO_HOME?.trim();
  return join(takoHome || TAKO_DIR, "agy-update-check.json");
}

async function readAgyUpdateCache(cachePath: string): Promise<AgyUpdateCheckCache | null> {
  try {
    const file = Bun.file(cachePath);
    if (!(await file.exists())) return null;
    const parsed = (await file.json()) as Partial<AgyUpdateCheckCache> | null;
    if (
      !parsed ||
      typeof parsed.checkedAt !== "number" ||
      !Number.isFinite(parsed.checkedAt) ||
      typeof parsed.manifestUrl !== "string" ||
      !parsed.manifest ||
      typeof parsed.manifest.url !== "string" ||
      typeof parsed.manifest.sha512 !== "string"
    ) {
      return null;
    }
    return parsed as AgyUpdateCheckCache;
  } catch {
    return null;
  }
}

async function writeAgyUpdateCache(cachePath: string, manifest: AgyManifest): Promise<void> {
  try {
    const fs = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    await fs.mkdir(dirname(cachePath), { recursive: true });
    const payload: AgyUpdateCheckCache = {
      checkedAt: Date.now(),
      manifestUrl: manifest.manifestUrl || "",
      manifest,
    };
    await Bun.write(cachePath, JSON.stringify(payload, null, 2));
  } catch {
    // best-effort cache persistence
  }
}

export function evaluateAgyUpdateStatus(
  localVersion: string | null,
  manifest: AgyManifest,
): SystemClientUpdateStatus {
  const latestVersion = manifest.version?.trim() || null;
  const minSupportedVersion = manifest.minSupportedVersion?.trim() || undefined;
  const supportedVersions =
    Array.isArray(manifest.supportedVersions) && manifest.supportedVersions.length > 0
      ? manifest.supportedVersions
      : undefined;

  const hasUpdate = Boolean(
    localVersion && latestVersion && compareAgyVersions(latestVersion, localVersion) > 0,
  );
  const belowMinSupported = Boolean(
    localVersion && minSupportedVersion && compareAgyVersions(localVersion, minSupportedVersion) < 0,
  );
  const inSupportedWindow = Boolean(
    localVersion && supportedVersions?.some((v) => compareAgyVersions(v, localVersion) === 0),
  );
  const aheadOfManaged = Boolean(
    localVersion &&
      latestVersion &&
      compareAgyVersions(localVersion, latestVersion) > 0 &&
      !inSupportedWindow,
  );

  return {
    localVersion,
    latestVersion,
    hasUpdate,
    belowMinSupported,
    aheadOfManaged,
    minSupportedVersion,
    supportedVersions,
    source: manifest.manifestUrl,
  };
}

export async function checkAgyManagedUpdate(
  opts?: AgyUpdateCheckOptions,
): Promise<SystemClientUpdateStatus | null> {
  const localVersion = opts?.localVersion ?? null;
  const ttlMs = opts?.ttlMs ?? AGY_UPDATE_CHECK_TTL_MS;
  const cachePath = getAgyUpdateCachePath(opts);
  const candidateUrls = resolveAgyManifestUrls(opts);

  if (!opts?.forceRefresh) {
    const cached = await readAgyUpdateCache(cachePath);
    if (
      cached &&
      candidateUrls.includes(cached.manifestUrl) &&
      Date.now() - cached.checkedAt < ttlMs
    ) {
      return evaluateAgyUpdateStatus(localVersion, cached.manifest);
    }
  }

  const manifest = await fetchAgyManifest(opts);
  await writeAgyUpdateCache(cachePath, manifest);
  return evaluateAgyUpdateStatus(localVersion, manifest);
}

async function findExtractedAgyBinary(rootDir: string): Promise<string | null> {
  const fs = await import("node:fs/promises");
  for (const name of ["antigravity", "agy", "antigravity.exe", "agy.exe"]) {
    const direct = join(rootDir, name);
    try {
      const st = await fs.stat(direct);
      if (st.isFile()) return direct;
    } catch {
      // continue
    }
  }
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const nested = await findExtractedAgyBinary(join(rootDir, entry.name));
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * 根据 manifest 下载、校验 sha512 并安装 agy 二进制。
 * 支持主源 CDN 下载失败时自动回退至 fallbackUrl（仍执行相同 SHA-512 校验）。
 * 校验失败时立即删除临时下载文件并抛错，绝不写入目标路径。
 */
export async function installAgyFromManifest(
  manifest: AgyManifest,
  opts?: AgyInstallTargetOptions & { quiet?: boolean },
): Promise<{ binPath: string; version?: string; onPath: boolean; downloadUrl?: string }> {
  if (!manifest?.url || !manifest?.sha512) {
    throw new Error("Invalid Antigravity manifest: url and sha512 are required");
  }
  const fs = await import("node:fs/promises");
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const { binDir, binPath } = resolveAgyInstallTarget({
    targetDir: opts?.targetDir,
    platform,
    home: opts?.home,
    env,
  });

  const s = opts?.quiet ? null : createSpinner();
  const verLabel = manifest.version ? ` v${manifest.version}` : "";
  s?.start(`正在下载 Antigravity (agy)${verLabel}...`);

  const tmpDir = await fs.mkdtemp(join(tmpdir(), "tako-agy-install-"));
  const candidateUrls = [manifest.url];
  if (manifest.fallbackUrl && manifest.fallbackUrl !== manifest.url) {
    candidateUrls.push(manifest.fallbackUrl);
  }

  let downloadedUrl = candidateUrls[0];
  let isTarGz = /\.tar\.gz($|\?)|\.tgz($|\?)/i.test(downloadedUrl);
  let archiveName = platform === "win32" && !isTarGz ? "agy-download.exe" : "agy-download.tar.gz";
  let tmpFile = join(tmpDir, archiveName);

  try {
    let lastDownloadErr: unknown = null;
    let downloaded = false;
    for (let i = 0; i < candidateUrls.length; i++) {
      const url = candidateUrls[i];
      isTarGz = /\.tar\.gz($|\?)|\.tgz($|\?)/i.test(url);
      archiveName = platform === "win32" && !isTarGz ? "agy-download.exe" : "agy-download.tar.gz";
      tmpFile = join(tmpDir, archiveName);
      if (i > 0) {
        s?.update(`主源下载失败，正在切换备源下载 Antigravity (agy)${verLabel}...`);
      }
      try {
        await downloadFile(url, tmpFile, (done, total, elapsedSec) => {
          if (!s) return;
          s.update(formatDownloadProgress(`正在下载 Antigravity (agy)${verLabel}`, done, total, elapsedSec));
        });
        downloadedUrl = url;
        downloaded = true;
        break;
      } catch (err) {
        lastDownloadErr = err;
        await fs.rm(tmpFile, { force: true }).catch(() => {});
      }
    }
    if (!downloaded) {
      throw lastDownloadErr instanceof Error ? lastDownloadErr : new Error(String(lastDownloadErr ?? "下载失败"));
    }

    s?.update("正在校验 SHA-512 完整性...");
    const actualSha512 = await computeFileSha512(tmpFile);
    const expectedSha512 = manifest.sha512.trim().toLowerCase();
    if (actualSha512.toLowerCase() !== expectedSha512) {
      await fs.rm(tmpFile, { force: true }).catch(() => {});
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(
        `Antigravity 安装包 sha512 校验失败（expected ${expectedSha512.slice(0, 16)}..., got ${actualSha512.slice(0, 16)}...）`,
      );
    }

    await fs.mkdir(binDir, { recursive: true });
    const stagingPath = joinAgyPath(
      platform,
      binDir,
      `.agy-staging-${process.pid}-${Date.now()}${platform === "win32" ? ".exe" : ""}`,
    );

    try {
      if (platform === "win32" && !isTarGz) {
        await fs.copyFile(tmpFile, stagingPath);
      } else {
        s?.update("正在解压 Antigravity (agy)...");
        const extractDir = join(tmpDir, "extract");
        await fs.mkdir(extractDir, { recursive: true });
        // 使用相对文件名 + cwd，避免 Windows 上 Git GNU tar 把 C:\ 盘符当作远端主机
        const proc = Bun.spawn(["tar", "-xzf", archiveName, "-C", "extract"], {
          cwd: tmpDir,
          stdout: "pipe",
          stderr: "pipe",
        });
        const stderr = await new Response(proc.stderr).text();
        const code = await proc.exited;
        if (code !== 0) {
          throw new Error(`解压 Antigravity 安装包失败 (exit ${code}): ${stderr.slice(0, 200).trim()}`);
        }
        const extractedBin = await findExtractedAgyBinary(extractDir);
        if (!extractedBin) {
          throw new Error("解压后的归档中未找到 antigravity 可执行文件");
        }
        await fs.copyFile(extractedBin, stagingPath);
        if (platform !== "win32") {
          await fs.chmod(stagingPath, 0o755);
        }
      }

      if (platform === "win32") {
        await fs.rm(binPath, { force: true }).catch(() => {});
      }
      await fs.rename(stagingPath, binPath);
      if (platform !== "win32") {
        await fs.chmod(binPath, 0o755);
      }
    } catch (err) {
      await fs.rm(stagingPath, { force: true }).catch(() => {});
      throw err;
    }

    s?.stop(`Antigravity (agy)${verLabel} 已安装到 ${binPath}`);

    const onPath = isDirOnPath(binDir, env.PATH, platform);
    if (!opts?.quiet) {
      if (platform !== "win32" && !onPath) {
        log.warn(
          `${binDir} 当前不在 PATH 中；如需直接运行 agy，请将以下内容加入 shell 配置（~/.zshrc 或 ~/.bashrc）：\n  export PATH="${binDir}:$PATH"`,
        );
      }
      log.info("可使用 `tako --agy` 直接启动 Antigravity CLI！");
    }

    return { binPath, version: manifest.version, onPath, downloadUrl: downloadedUrl };
  } catch (err) {
    s?.stop();
    throw err;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function installAgy(opts?: AgyInstallOptions): Promise<{
  success: boolean;
  binPath?: string;
  version?: string;
  previousVersion?: string | null;
  error?: string;
}> {
  try {
    const manifest = await fetchAgyManifest(opts);
    if (opts?.version && opts.version !== "latest" && manifest.version && manifest.version !== opts.version) {
      return {
        success: false,
        error: `Tako 受控更新源当前已验证版本为 ${manifest.version}，无法安装指定版本 ${opts.version}`,
      };
    }

    let previousVersion: string | null = opts?.localVersion ?? null;
    if (previousVersion === null) {
      try {
        const cfg = await loadConfig();
        previousVersion = cfg.installedClients?.agy?.version ?? null;
      } catch {
        // ignore
      }
    }

    const installed = await installAgyFromManifest(manifest, opts);
    await writeAgyUpdateCache(getAgyUpdateCachePath(opts), manifest);

    if (installed.version) {
      try {
        const config = await loadConfig();
        await updateConfig({
          installedClients: {
            ...config.installedClients,
            agy: {
              version: installed.version,
              installedAt: new Date().toISOString(),
            },
          },
        });
        if (previousVersion && previousVersion !== installed.version) {
          track("client_updated", {
            client_id: "agy",
            from_version: previousVersion,
            to_version: installed.version,
          });
        } else {
          track("client_installed", {
            client_id: "agy",
            client_version: installed.version,
          });
        }
      } catch {
        // best-effort config persistence
      }
    }
    return {
      success: true,
      binPath: installed.binPath,
      version: installed.version,
      previousVersion,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * 独立检查 / 更新 Antigravity CLI (`tako update agy [--check] [--force] [--json]`)。
 * 完全解耦于 Tako CLI 自身发版周期，仅跟随 Tako 受控云端清单。
 */
export async function updateAgyClient(
  args: string[] = [],
  opts?: AgyInstallOptions & {
    readLocalVersion?: () => Promise<string | null>;
  },
): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(`用法: tako update agy [--check] [--force] [--json]

说明:
  独立从 Tako 受控通道检查或更新 Antigravity CLI (agy)，无需等待 Tako CLI 发版。
  --check   仅检查版本与网关支持窗口，不执行下载安装
  --force   强制对齐 / 重新安装 Tako 受控已验证版本（可用于回退超前版本）
  --json    以 JSON 格式输出检查或更新结果`);
    return 0;
  }

  const checkOnly = args.includes("--check");
  const force = args.includes("--force") || Boolean(opts?.force);
  const jsonOutput = args.includes("--json");

  const localVersion = opts?.readLocalVersion
    ? await opts.readLocalVersion()
    : (await getClient("agy")?.readSystemVersion?.()) ?? null;

  let status: SystemClientUpdateStatus | null;
  try {
    status = await checkAgyManagedUpdate({
      localVersion,
      forceRefresh: true,
      manifestBaseUrl: opts?.manifestBaseUrl,
      fallbackManifestBaseUrl: opts?.fallbackManifestBaseUrl,
      platform: opts?.platform,
      arch: opts?.arch,
      isMusl: opts?.isMusl,
      env: opts?.env,
      cachePath: opts?.cachePath,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (jsonOutput) {
      console.log(JSON.stringify({ ok: false, error: msg, localVersion }, null, 2));
    } else {
      console.error(`检查 Antigravity (agy) 受控更新失败: ${msg}`);
    }
    return 1;
  }

  if (!status || !status.latestVersion) {
    const msg = "受控更新清单未返回有效版本号";
    if (jsonOutput) {
      console.log(JSON.stringify({ ok: false, error: msg, localVersion }, null, 2));
    } else {
      console.error(msg);
    }
    return 1;
  }

  const windowLabel = status.supportedVersions?.length
    ? status.supportedVersions.join(", ")
    : status.minSupportedVersion
      ? `>= ${status.minSupportedVersion}`
      : status.latestVersion;

  if (checkOnly) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            installed: Boolean(localVersion),
            ...status,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`Antigravity (agy) 受控更新状态:`);
      console.log(`  本地版本: ${localVersion ? `v${localVersion}` : "未安装"}`);
      console.log(`  受控推荐: v${status.latestVersion}`);
      console.log(`  支持窗口: ${windowLabel}`);
      if (status.source) console.log(`  清单来源: ${status.source}`);
      if (!localVersion) {
        console.log("  状态: 未安装，可运行 `tako update agy` 一键安装受控版本");
      } else if (status.belowMinSupported) {
        console.log("  状态: 低于网关最低支持版本，请运行 `tako update agy` 立即升级");
      } else if (status.hasUpdate) {
        console.log("  状态: 有已验证更新，可运行 `tako update agy` 独立升级");
      } else if (status.aheadOfManaged) {
        console.log("  状态: 本地版本高于受控已验证版本；如遇兼容问题可运行 `tako update agy --force` 对齐");
      } else {
        console.log("  状态: 已在受控支持窗口内且为最新已验证版本");
      }
    }
    return 0;
  }

  if (localVersion && status.aheadOfManaged && !force) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            updated: false,
            reason: "ahead_of_managed",
            ...status,
          },
          null,
          2,
        ),
      );
    } else {
      log.warn(
        `Antigravity (agy) 当前版本 v${localVersion} 高于 Tako 受控已验证版本 v${status.latestVersion}（支持窗口: ${windowLabel}）。`,
      );
      log.info("如需回退对齐到受控已验证版本，请运行 `tako update agy --force`。");
    }
    return 0;
  }

  if (localVersion && !status.hasUpdate && !status.belowMinSupported && !force) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            updated: false,
            reason: "up_to_date",
            ...status,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(`✓ Antigravity (agy) 已是 Tako 受控最新已验证版本 v${localVersion}（支持窗口: ${windowLabel}）`);
    }
    return 0;
  }

  const installRes = await installAgy({
    ...opts,
    force: true,
    localVersion,
    quiet: jsonOutput ? true : opts?.quiet,
  });
  if (!installRes.success) {
    if (jsonOutput) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            updated: false,
            error: installRes.error ?? "安装失败",
            localVersion,
            targetVersion: status.latestVersion,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`更新 Antigravity (agy) 失败: ${installRes.error ?? "未知错误"}`);
    }
    return 1;
  }

  const resolvedAfter = await getClient("agy")?.resolveBin?.();
  const normBin = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
  const shadowedBy =
    resolvedAfter && installRes.binPath && normBin(resolvedAfter) !== normBin(installRes.binPath)
      ? resolvedAfter
      : undefined;

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          updated: true,
          previousVersion: localVersion,
          version: installRes.version ?? status.latestVersion,
          binPath: installRes.binPath,
          ...(shadowedBy ? { shadowedBy } : {}),
          source: status.source,
        },
        null,
        2,
      ),
    );
  } else {
    if (localVersion && installRes.version) {
      console.log(`✓ Antigravity (agy) 已更新: v${localVersion} → v${installRes.version}`);
    } else {
      console.log(`✓ Antigravity (agy) 已就绪: v${installRes.version ?? status.latestVersion}`);
    }
    if (shadowedBy && installRes.binPath) {
      log.warn(
        `检测到另一份 agy (${shadowedBy}) 在 PATH 中优先级高于刚更新的 ${installRes.binPath}，建议删除旧版本或调整 PATH 顺序。`,
      );
    }
  }
  return 0;
}
