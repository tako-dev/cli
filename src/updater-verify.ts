import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { TAKO_BUN_BIN, TAKO_CLI_DIR, TAKO_DIR } from "./config";

export const CLI_PACKAGE_NAME = "tako-cli";
export const UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
const VERSION_PROBE_TIMEOUT_MS = 5000;

export interface UpdateCheckCache {
  checkedAt: number;
  latestVersion: string | null;
  lastFailedVersion?: string;
  lastFailedAt?: number;
  lastAttemptedVersion?: string;
  lastAttemptedFromVersion?: string;
  lastAttemptedAt?: number;
}

export interface UpdateVerificationResult {
  ok: boolean;
  diskVersion: string | null;
  binaryVersion: string | null;
  reason?: string;
}

let updateCachePathOverride: string | null = null;

export function _setUpdateCachePathForTest(path: string | null): void {
  updateCachePathOverride = path;
}

function getUpdateCachePath(): string {
  return updateCachePathOverride ?? join(TAKO_DIR, "update-check.json");
}

export function readUpdateCheckCache(): UpdateCheckCache | null {
  try {
    const raw = readFileSync(getUpdateCachePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.checkedAt !== "number" || !Number.isFinite(parsed.checkedAt)) return null;
    if (parsed.latestVersion !== null && typeof parsed.latestVersion !== "string") return null;
    const cache: UpdateCheckCache = {
      checkedAt: parsed.checkedAt,
      latestVersion: parsed.latestVersion,
    };
    if (typeof parsed.lastFailedVersion === "string") cache.lastFailedVersion = parsed.lastFailedVersion;
    if (typeof parsed.lastFailedAt === "number" && Number.isFinite(parsed.lastFailedAt)) {
      cache.lastFailedAt = parsed.lastFailedAt;
    }
    if (typeof parsed.lastAttemptedVersion === "string") cache.lastAttemptedVersion = parsed.lastAttemptedVersion;
    if (typeof parsed.lastAttemptedFromVersion === "string") {
      cache.lastAttemptedFromVersion = parsed.lastAttemptedFromVersion;
    }
    if (typeof parsed.lastAttemptedAt === "number" && Number.isFinite(parsed.lastAttemptedAt)) {
      cache.lastAttemptedAt = parsed.lastAttemptedAt;
    }
    return cache;
  } catch {
    return null;
  }
}

export function writeUpdateCheckCache(cache: UpdateCheckCache): void {
  try {
    const p = getUpdateCachePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cache, null, 2), "utf8");
  } catch {
    // 静默忽略写入异常
  }
}

/**
 * 比较版本号
 * 返回: 1 表示 a > b, -1 表示 a < b, 0 表示相等
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const partsA = parse(a);
  const partsB = parse(b);

  for (let i = 0; i < 3; i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }
  return 0;
}

export function parseCliVersionOutput(output: string): string | null {
  const labeled = output.match(/Tako CLI\s+v?(\d+\.\d+\.\d+)\b/i);
  if (labeled) return labeled[1];
  const standalone = output.match(/^\s*v?(\d+\.\d+\.\d+)\s*$/m);
  return standalone ? standalone[1] : null;
}

export function readInstalledCliVersion(cliDir: string = TAKO_CLI_DIR): string | null {
  try {
    const pkgPath = join(cliDir, "node_modules", CLI_PACKAGE_NAME, "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    return typeof parsed?.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function normalizePathForCompare(p: string): string {
  const normalized = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isEntryInsideCliDir(entryPath: string, cliDir: string = TAKO_CLI_DIR): boolean {
  if (!entryPath) return false;
  const resolvedEntry = normalizePathForCompare(safeRealpath(entryPath));
  const targetPkgDir = normalizePathForCompare(safeRealpath(join(cliDir, "node_modules", CLI_PACKAGE_NAME)));
  return resolvedEntry === targetPkgDir || resolvedEntry.startsWith(`${targetPkgDir}/`);
}

export function isOfficialEntryPath(entryPath: string): boolean {
  return entryPath.replace(/\\/g, "/").includes("/cli/node_modules/tako-cli/");
}

export function isRepeatedSameVersionUpdate(
  cache: UpdateCheckCache | null,
  targetVersion: string,
  currentVersion: string,
  now: number = Date.now(),
): boolean {
  return Boolean(
    cache?.lastAttemptedVersion === targetVersion &&
    cache?.lastAttemptedFromVersion === currentVersion &&
    cache?.lastAttemptedAt !== undefined &&
    now - cache.lastAttemptedAt < UPDATE_CHECK_TTL_MS,
  );
}

/**
 * 校验磁盘与目标可执行文件真实版本，防止 bun exit=0 但实际版本未变引发假成功死循环。
 */
export async function verifyInstalledCliVersion(opts: {
  expectedVersion: string;
  currentVersion: string;
  cliDir?: string;
  bunBin?: string;
  entryPath?: string;
  timeoutMs?: number;
}): Promise<UpdateVerificationResult> {
  const cliDir = opts.cliDir ?? TAKO_CLI_DIR;
  const bunBin = opts.bunBin ?? TAKO_BUN_BIN;
  const entryPath = opts.entryPath ?? join(cliDir, "node_modules", CLI_PACKAGE_NAME, "dist", "index.js");
  const timeoutMs = opts.timeoutMs ?? VERSION_PROBE_TIMEOUT_MS;

  const diskVersion = readInstalledCliVersion(cliDir);
  if (!diskVersion) {
    return { ok: false, diskVersion: null, binaryVersion: null, reason: "missing_package_json" };
  }
  if (
    compareVersions(diskVersion, opts.currentVersion) <= 0 ||
    compareVersions(diskVersion, opts.expectedVersion) < 0
  ) {
    return { ok: false, diskVersion, binaryVersion: null, reason: "disk_version_mismatch" };
  }

  try {
    const proc = Bun.spawn([bunBin, entryPath, "--version"], {
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, TAKO_NO_UPDATE: "1" },
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // ignore kill error
      }
    }, timeoutMs);

    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text().catch(() => ""),
      proc.exited,
    ]);
    clearTimeout(timer);

    if (timedOut || exitCode !== 0) {
      return {
        ok: false,
        diskVersion,
        binaryVersion: null,
        reason: timedOut ? "binary_probe_timeout" : "binary_probe_failed",
      };
    }

    const binaryVersion = parseCliVersionOutput(stdout);
    if (!binaryVersion) {
      return { ok: false, diskVersion, binaryVersion: null, reason: "binary_version_unparseable" };
    }
    if (
      compareVersions(binaryVersion, opts.currentVersion) <= 0 ||
      compareVersions(binaryVersion, opts.expectedVersion) < 0
    ) {
      return { ok: false, diskVersion, binaryVersion, reason: "binary_version_mismatch" };
    }

    return { ok: true, diskVersion, binaryVersion };
  } catch {
    return { ok: false, diskVersion, binaryVersion: null, reason: "binary_probe_error" };
  }
}
