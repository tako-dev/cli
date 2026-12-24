import { join } from "path";
import { log, createSpinner } from "./logger";
import { getNpmRegistry, MIRRORS } from "./region";
import { TAKO_BUN_BIN, TAKO_BUN_CACHE_DIR, TAKO_CLI_DIR, TAKO_DIR } from "./config";
import { t } from "./i18n";
import { track, shutdown as shutdownAnalytics, reportCliUpdateFailure } from "./analytics";
import { streamBunInstall } from "./bun-progress";
import {
  buildWindowsCmdWrapper,
  buildWindowsPs1Wrapper,
  windowsWrapperNeedsRepair,
} from "./windows-wrapper";
import { summarizeInstallError } from "./error-format";
import {
  _setUpdateCachePathForTest,
  CLI_PACKAGE_NAME,
  compareVersions,
  isEntryInsideCliDir,
  isOfficialEntryPath,
  isRepeatedSameVersionUpdate,
  parseCliVersionOutput,
  readInstalledCliVersion,
  readUpdateCheckCache,
  UPDATE_CHECK_TTL_MS,
  verifyInstalledCliVersion,
  writeUpdateCheckCache,
  type UpdateCheckCache,
  type UpdateVerificationResult,
} from "./updater-verify";

export {
  _setUpdateCachePathForTest,
  compareVersions,
  isEntryInsideCliDir,
  isRepeatedSameVersionUpdate,
  parseCliVersionOutput,
  readInstalledCliVersion,
  readUpdateCheckCache,
  UPDATE_CHECK_TTL_MS,
  verifyInstalledCliVersion,
  writeUpdateCheckCache,
  type UpdateCheckCache,
  type UpdateVerificationResult,
};

const PACKAGE_NAME = CLI_PACKAGE_NAME;

// 当前版本（构建时自动从 package.json 注入）
export const CURRENT_VERSION = process.env.VERSION || "0.0.0";

export interface CheckAndUpdateOptions {
  spawnBackgroundRefresh?: boolean;
  currentVersion?: string;
  cliDir?: string;
  entryPath?: string;
  now?: number;
  performUpdateImpl?: (targetVersion: string) => Promise<boolean>;
  exitImpl?: (code: number) => void;
}

export async function refreshUpdateCheckInBackground(): Promise<UpdateCheckCache | null> {
  try {
    const registry = await getNpmRegistry();
    const response = await fetch(`${registry}/${PACKAGE_NAME}/latest`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) return null;

    const data = await response.json();
    const latestVersion =
      typeof data?.version === "string" && data.version.trim()
        ? data.version.trim()
        : null;
    const existing = readUpdateCheckCache();
    const keepFailed = Boolean(
      latestVersion &&
      existing?.lastFailedVersion &&
      existing.lastFailedVersion === latestVersion,
    );
    const keepAttempted = Boolean(
      latestVersion &&
      existing?.lastAttemptedVersion &&
      existing.lastAttemptedVersion === latestVersion,
    );
    const next: UpdateCheckCache = {
      ...(keepFailed
        ? {
            lastFailedVersion: existing!.lastFailedVersion,
            ...(existing!.lastFailedAt !== undefined ? { lastFailedAt: existing!.lastFailedAt } : {}),
          }
        : {}),
      ...(keepAttempted
        ? {
            lastAttemptedVersion: existing!.lastAttemptedVersion,
            ...(existing!.lastAttemptedFromVersion !== undefined
              ? { lastAttemptedFromVersion: existing!.lastAttemptedFromVersion }
              : {}),
            ...(existing!.lastAttemptedAt !== undefined ? { lastAttemptedAt: existing!.lastAttemptedAt } : {}),
          }
        : {}),
      checkedAt: Date.now(),
      latestVersion,
    };
    writeUpdateCheckCache(next);
    return next;
  } catch {
    return null;
  }
}

export function buildCliUpdateCommand(
  targetVersion?: string,
  opts?: {
    registry?: string;
    configPath?: string;
    cacheDir?: string;
    bunBin?: string;
  },
): string[] {
  const bunBin = opts?.bunBin ?? TAKO_BUN_BIN;
  const spec = targetVersion ? `${PACKAGE_NAME}@${targetVersion}` : `${PACKAGE_NAME}@latest`;
  const cmd = [bunBin, "add", spec, "--exact", "--no-cache"];
  if (opts?.registry) cmd.push(`--registry=${opts.registry}`);
  if (opts?.configPath) cmd.push(`--config=${opts.configPath}`);
  if (opts?.cacheDir) cmd.push(`--cache-dir=${opts.cacheDir}`);
  return cmd;
}

export function buildCliInstallCommand(): string[] {
  return [TAKO_BUN_BIN, "add", `${PACKAGE_NAME}@latest`, "--no-cache"];
}

async function getLatestVersion(): Promise<string | null> {
  try {
    const registry = await getNpmRegistry();
    const response = await fetch(`${registry}/${PACKAGE_NAME}/latest`, {
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) return null;

    const data = await response.json();
    return data.version || null;
  } catch {
    return null;
  }
}

export async function checkForUpdates(): Promise<{
  hasUpdate: boolean;
  latestVersion?: string;
  currentVersion: string;
}> {
  const latestVersion = await getLatestVersion();

  if (!latestVersion) {
    return { hasUpdate: false, currentVersion: CURRENT_VERSION };
  }

  return {
    hasUpdate: compareVersions(latestVersion, CURRENT_VERSION) > 0,
    latestVersion,
    currentVersion: CURRENT_VERSION,
  };
}

export async function updateWrapperScript(): Promise<void> {
  const fs = await import("fs/promises");
  const takoBinDir = join(TAKO_DIR, "bin");
  const wrapperPath = join(takoBinDir, "tako");
  const takoEntry = join(TAKO_CLI_DIR, "node_modules/tako-cli/dist/index.js");

  await fs.mkdir(takoBinDir, { recursive: true });

  if (process.platform === "win32") {
    await fs.writeFile(join(takoBinDir, "tako.cmd"), buildWindowsCmdWrapper(TAKO_BUN_BIN, takoEntry));
    await fs.writeFile(join(takoBinDir, "tako.ps1"), buildWindowsPs1Wrapper(TAKO_BUN_BIN, takoEntry));
  } else {
    const shContent = `#!/bin/bash\nexec "${TAKO_BUN_BIN}" "${takoEntry}" "$@"\n`;
    await fs.writeFile(wrapperPath, shContent, { mode: 0o755 });
  }
}

export async function repairWindowsWrapperIfStale(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  try {
    const fs = await import("fs/promises");
    const cmdPath = join(TAKO_DIR, "bin", "tako.cmd");
    const existing = await fs.readFile(cmdPath, "utf8").catch(() => null);
    if (existing === null) return false;
    if (!windowsWrapperNeedsRepair(existing)) return false;

    await updateWrapperScript();
    return true;
  } catch {
    return false;
  }
}

async function ensureCliPackageJson(cliDir: string): Promise<void> {
  const fs = await import("fs/promises");
  const packageJsonPath = join(cliDir, "package.json");
  try {
    const raw = await fs.readFile(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return;
  } catch {
    // 缺失或损坏，重建最小 package.json
  }
  await fs.writeFile(packageJsonPath, JSON.stringify({ name: "tako-local", private: true }, null, 2));
}

async function ensureUpdaterBunfig(cliDir: string): Promise<string> {
  const fs = await import("fs/promises");
  const configPath = join(cliDir, "bunfig.toml");
  const content = [
    "[install]",
    "dryRun = false",
    "frozenLockfile = false",
    `minimumReleaseAgeExcludes = ["${PACKAGE_NAME}"]`,
    "",
  ].join("\n");
  await fs.writeFile(configPath, content, "utf8");
  return configPath;
}

async function removeLockfiles(cliDir: string = TAKO_CLI_DIR): Promise<void> {
  const fs = await import("fs/promises");
  await Promise.all([
    fs.unlink(join(cliDir, "bun.lock")).catch(() => {}),
    fs.unlink(join(cliDir, "bun.lockb")).catch(() => {}),
  ]);
}

async function runBunCliAdd(opts: {
  targetVersion: string;
  registry: string;
  configPath: string;
  cacheDir: string;
  cliDir: string;
  bunBin: string;
  prefix: string;
  onProgress: (msg: string) => void;
}): Promise<{ exitCode: number | null; output: string }> {
  const cmd = buildCliUpdateCommand(opts.targetVersion, {
    registry: opts.registry,
    configPath: opts.configPath,
    cacheDir: opts.cacheDir,
    bunBin: opts.bunBin,
  });
  const proc = Bun.spawn(cmd, {
    cwd: opts.cliDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      BUN_CONFIG_REGISTRY: opts.registry,
    },
  });

  const output = await streamBunInstall(proc, opts.prefix, opts.onProgress);
  await proc.exited;
  return { exitCode: proc.exitCode, output };
}

/**
 * 执行自动更新，并在安装后强制校验磁盘与目标二进制真实版本。
 */
export async function performUpdate(
  latestVersion: string,
  opts?: {
    cliDir?: string;
    bunBin?: string;
    cacheDir?: string;
    currentVersion?: string;
    registry?: string;
    skipWrapperUpdate?: boolean;
  },
): Promise<boolean> {
  const cliDir = opts?.cliDir ?? TAKO_CLI_DIR;
  const bunBin = opts?.bunBin ?? TAKO_BUN_BIN;
  const cacheDir = opts?.cacheDir ?? TAKO_BUN_CACHE_DIR;
  const currentVersion = opts?.currentVersion ?? CURRENT_VERSION;
  const s = createSpinner();
  const prefix = `正在更新到 v${latestVersion}`;
  s.start(prefix);

  try {
    const primaryRegistry = opts?.registry ?? (await getNpmRegistry());
    const fs = await import("fs/promises");
    await fs.mkdir(cliDir, { recursive: true });
    await ensureCliPackageJson(cliDir);
    const configPath = await ensureUpdaterBunfig(cliDir);
    await removeLockfiles(cliDir);

    let result = await runBunCliAdd({
      targetVersion: latestVersion,
      registry: primaryRegistry,
      configPath,
      cacheDir,
      cliDir,
      bunBin,
      prefix,
      onProgress: (msg) => s.update(msg),
    });

    // 若国内镜像尚未同步最新发版导致拉取失败，自动回退官方 npmjs 重试一次
    if (result.exitCode !== 0 && !opts?.registry && primaryRegistry !== MIRRORS.global.npm) {
      await removeLockfiles(cliDir);
      result = await runBunCliAdd({
        targetVersion: latestVersion,
        registry: MIRRORS.global.npm,
        configPath,
        cacheDir,
        cliDir,
        bunBin,
        prefix,
        onProgress: (msg) => s.update(msg),
      });
    }

    if (result.exitCode !== 0) {
      const reason = summarizeInstallError(result.output);
      reportCliUpdateFailure("failed", { fromVersion: currentVersion, toVersion: latestVersion, reason });
      s.stop();
      log.warn(`更新失败: ${reason}`);
      return false;
    }

    if (!opts?.skipWrapperUpdate) {
      await updateWrapperScript();
    }

    const verification = await verifyInstalledCliVersion({
      expectedVersion: latestVersion,
      currentVersion,
      cliDir,
      bunBin,
    });

    if (!verification.ok) {
      const actual = verification.binaryVersion ?? verification.diskVersion ?? currentVersion;
      reportCliUpdateFailure("verify_failed", { fromVersion: currentVersion, toVersion: latestVersion, actualVersion: actual });
      s.stop();
      log.warn(t("updater.updateVerifyFailed", { expected: latestVersion, actual }));
      return false;
    }

    const verifiedVersion = verification.binaryVersion ?? latestVersion;
    track("cli_updated", {
      from_version: currentVersion,
      to_version: verifiedVersion,
    });

    s.stop(`更新成功！已更新到 v${verifiedVersion}`);
    return true;
  } catch (error) {
    s.stop();
    log.warn(`更新失败: ${summarizeInstallError(error instanceof Error ? error.message : undefined)}`);
    return false;
  }
}

async function installToLocal(): Promise<boolean> {
  const fs = await import("fs/promises");

  try {
    const registry = await getNpmRegistry();
    await fs.mkdir(TAKO_CLI_DIR, { recursive: true });
    await ensureCliPackageJson(TAKO_CLI_DIR);
    await removeLockfiles(TAKO_CLI_DIR);

    const proc = Bun.spawn(buildCliInstallCommand(), {
      cwd: TAKO_CLI_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        BUN_CONFIG_REGISTRY: registry,
      },
    });

    await proc.exited;
    return proc.exitCode === 0;
  } catch {
    return false;
  }
}

async function migrateIfNeeded(): Promise<boolean> {
  const fs = await import("fs/promises");
  const takoBinDir = join(TAKO_DIR, "bin");
  const wrapperPath = join(takoBinDir, "tako");
  const takoEntry = join(TAKO_CLI_DIR, "node_modules/tako-cli/dist/index.js");

  try {
    const wrapperContent = await fs.readFile(wrapperPath, "utf-8");

    if (wrapperContent.includes("bun run tako-cli") || wrapperContent.includes("run tako-cli")) {
      log.info(t("updater.migrating"));

      let localExists = false;
      try {
        await fs.access(takoEntry);
        localExists = true;
      } catch {
        localExists = false;
      }

      if (!localExists) {
        const ms = createSpinner();
        ms.start(t("updater.installingLocally"));
        const success = await installToLocal();
        if (!success) {
          ms.stop(t("updater.migrationFailed"));
          return false;
        }
        ms.stop(t("updater.installComplete"));
      }

      await updateWrapperScript();
      return true;
    }
  } catch {
    // wrapper 不存在或读取失败，忽略
  }

  return false;
}

/**
 * 检查更新（在启动时调用）
 * 基于本地 TTL 缓存实现 0ms 启动，内置版本校验与防死循环熔断，绝不把用户锁死在启动门外。
 */
export async function checkAndUpdate(opts?: CheckAndUpdateOptions): Promise<void> {
  try {
    const needsRestart = await migrateIfNeeded();
    if (needsRestart) {
      log.info(t("updater.migrationComplete"));
      (opts?.exitImpl ?? process.exit)(0);
      return;
    }

    const currentVersion = opts?.currentVersion ?? CURRENT_VERSION;
    const cliDir = opts?.cliDir ?? TAKO_CLI_DIR;
    const entryPath = opts?.entryPath ?? process.argv[1] ?? "";
    const cache = readUpdateCheckCache();
    const now = opts?.now ?? Date.now();
    const hasCachedUpdate = Boolean(
      cache?.latestVersion && compareVersions(cache.latestVersion, currentVersion) > 0,
    );
    const inFailureBackoff = Boolean(
      cache?.latestVersion &&
      cache.lastFailedVersion === cache.latestVersion &&
      cache.lastFailedAt &&
      now - cache.lastFailedAt < UPDATE_CHECK_TTL_MS,
    );

    const isCacheExpired = !cache || now - cache.checkedAt >= UPDATE_CHECK_TTL_MS;
    const failedTargetNeedsRefresh = Boolean(
      cache?.latestVersion &&
      cache.lastFailedVersion === cache.latestVersion &&
      isCacheExpired,
    );

    if (hasCachedUpdate && !inFailureBackoff && !failedTargetNeedsRefresh) {
      const targetVersion = cache!.latestVersion!;

      if (isRepeatedSameVersionUpdate(cache, targetVersion, currentVersion, now)) {
        writeUpdateCheckCache({
          ...cache!,
          checkedAt: cache!.checkedAt,
          latestVersion: targetVersion,
          lastFailedVersion: targetVersion,
          lastFailedAt: now,
        });
        reportCliUpdateFailure("loop_blocked", { fromVersion: currentVersion, toVersion: targetVersion });
        log.warn(t("updater.updateLoopBreaker", { version: targetVersion, current: currentVersion }));
        return;
      }

      if (entryPath && isOfficialEntryPath(entryPath) && !isEntryInsideCliDir(entryPath, cliDir)) {
        writeUpdateCheckCache({
          ...cache!,
          checkedAt: cache!.checkedAt,
          latestVersion: targetVersion,
          lastFailedVersion: targetVersion,
          lastFailedAt: now,
        });
        log.warn(
          t("updater.updatePathMismatch", {
            running: entryPath,
            target: join(cliDir, "node_modules", PACKAGE_NAME),
          }),
        );
        return;
      }

      log.warn(t("updater.newVersionAvailable", { version: targetVersion, current: currentVersion }));

      const runUpdate = opts?.performUpdateImpl ?? ((v: string) => performUpdate(v, { cliDir, currentVersion }));
      const success = await runUpdate(targetVersion);
      const doneAt = opts?.now ?? Date.now();
      if (success) {
        writeUpdateCheckCache({
          checkedAt: doneAt,
          latestVersion: targetVersion,
          lastAttemptedVersion: targetVersion,
          lastAttemptedFromVersion: currentVersion,
          lastAttemptedAt: doneAt,
        });
        log.info(t("updater.pleaseRestart"));
        await shutdownAnalytics();
        (opts?.exitImpl ?? process.exit)(0);
      } else {
        writeUpdateCheckCache({
          ...cache!,
          checkedAt: cache!.checkedAt,
          latestVersion: targetVersion,
          lastFailedVersion: targetVersion,
          lastFailedAt: doneAt,
        });
      }
      return;
    }

    if (isCacheExpired && opts?.spawnBackgroundRefresh !== false) {
      void refreshUpdateCheckInBackground().catch(() => {});
    }
  } catch {
    // 静默失败，不影响正常使用
  }
}

/**
 * 手动更新命令（tako update）
 * 始终联网检查并执行更新，不受 STARTUP_AUTO_UPDATE_ENABLED 控制。
 */
export async function runUpdateCommand(): Promise<void> {
  console.log(`Tako CLI 当前版本: v${CURRENT_VERSION}`);
  console.log("正在检查更新...");

  const result = await checkForUpdates();
  if (result.latestVersion) {
    writeUpdateCheckCache({
      checkedAt: Date.now(),
      latestVersion: result.latestVersion ?? null,
    });
  }

  if (!result.hasUpdate || !result.latestVersion) {
    if (result.latestVersion) {
      console.log(`已是最新版本 v${CURRENT_VERSION}`);
    } else {
      console.log("检查更新失败，请检查网络连接后重试");
    }
    return;
  }

  console.log(`发现新版本: v${result.latestVersion}（当前: v${CURRENT_VERSION}）`);
  console.log("正在更新...");

  const success = await performUpdate(result.latestVersion);

  if (success) {
    const doneAt = Date.now();
    writeUpdateCheckCache({
      checkedAt: doneAt,
      latestVersion: result.latestVersion,
      lastAttemptedVersion: result.latestVersion,
      lastAttemptedFromVersion: CURRENT_VERSION,
      lastAttemptedAt: doneAt,
    });
    console.log(`更新成功！请重启 tako 以使用新版本。`);
  } else {
    console.error("更新失败，请稍后重试或手动执行:");
    console.error(
      `  cd ~/.tako/cli && ~/.tako/bun/bin/bun add tako-cli@${result.latestVersion} --exact --no-cache --registry=https://registry.npmjs.org`,
    );
    await shutdownAnalytics();
    process.exit(1);
  }
}
