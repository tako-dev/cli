import { spawn, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { AGY_SKIP_PERMISSIONS_FLAG, findAgyBinary, writeAgySessionSettingsFile } from "../agy";
import { resolveCrossPlatformSpawn } from "../../mesh/spawn-safe";
import { settleTerminalForExternalChild } from "../../terminal-control";
import { buildSeatChildEnv } from "./bridge";
import { formatSeatAccountDisplay } from "./access";
import type { ResolvedSeatCredentials } from "./gateway-client";
import {
  findDesktopAntigravityBinary,
  outputError,
  waitForSeatErrorAck,
  type ParsedFlags,
  type SeatClientKind,
} from "./cli-args";
import {
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
  updateSharedBridgeChildPid,
  type AttachedSharedBridgeHandle,
} from "./shared-bridge";
import { resolveRealAgyBinary } from "./shim";

export interface RunSeatSessionOptions {
  interactiveLauncher?: boolean;
}

const FAST_EXIT_ERROR_WINDOW_MS = 3_000;

export function isAgyExecutablePath(binPath: string): boolean {
  const parts = binPath.trim().split(/[/\\]/);
  const name = (parts[parts.length - 1] ?? "").toLowerCase();
  return name === "agy" || name.startsWith("agy.") || name.startsWith("agy-");
}

export function buildSeatCliLaunchArgs(
  binPath: string,
  flags: Pick<ParsedFlags, "extraArgs" | "noSkipPermissions">,
  ephemeralSettingsPath?: string | null,
): { childArgs: string[]; shouldInjectSettings: boolean } {
  const hasSkip = flags.extraArgs.includes(AGY_SKIP_PERMISSIONS_FLAG);
  const shouldSkip = !flags.noSkipPermissions && (hasSkip || isAgyExecutablePath(binPath));
  const hasSettings = flags.extraArgs.some((a) => a === "--settings" || a.startsWith("--settings="));
  const shouldInjectSettings = shouldSkip && !hasSettings;
  const childArgs: string[] = [];
  if (shouldInjectSettings && ephemeralSettingsPath) {
    childArgs.push("--settings", ephemeralSettingsPath);
  }
  if (shouldSkip && !hasSkip) {
    childArgs.push(AGY_SKIP_PERMISSIONS_FLAG);
  }
  childArgs.push(...flags.extraArgs);
  return { childArgs, shouldInjectSettings };
}

export async function runStartWithSharedBridge(
  clientKind: SeatClientKind,
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
  opts?: RunSeatSessionOptions,
): Promise<number> {
  const pauseCtx = opts?.interactiveLauncher ? "launcher" : "standalone";
  let binPath = flags.binPath?.trim() || null;
  const childArgs: string[] = [];
  let ephemeralSettingsPath: string | null = null;

  if (clientKind === "cli") {
    binPath = binPath || (await findAgyBinary());
    if (!binPath) {
      outputError(
        flags.json,
        new Error("未找到本机 `agy` 可执行文件，请先运行 `tako install agy` 或通过 `--bin` 指定路径。"),
      );
      await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
      return 1;
    }
    binPath = resolveRealAgyBinary(binPath);
    const preview = buildSeatCliLaunchArgs(binPath, flags);
    if (preview.shouldInjectSettings) {
      try {
        ephemeralSettingsPath = await writeAgySessionSettingsFile(process.cwd());
      } catch {
        // best effort: skip permissions flag still forwarded
      }
    }
    childArgs.push(...buildSeatCliLaunchArgs(binPath, flags, ephemeralSettingsPath).childArgs);
  } else {
    binPath = binPath || findDesktopAntigravityBinary(creds.homeDir);
    if (!binPath) {
      outputError(
        flags.json,
        new Error("未找到本机 Antigravity 桌面端应用，请先通过 Tako Switch 安装或通过 `--bin` 指定路径。"),
      );
      await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
      return 1;
    }
    if (clientKind === "hub") {
      childArgs.push("--subclient_type", "hub");
    }
    childArgs.push(...flags.extraArgs);
  }

  let attached: AttachedSharedBridgeHandle | null = null;
  let spawnFailed = false;
  try {
    const writeProgress = (msg: string) => {
      try {
        process.stdout.write(`${msg}\n`);
      } catch {
        // ignore progress output error
      }
    };
    const showProgress = !flags.json && clientKind === "cli";
    let lastProgressStage = "";
    if (showProgress) {
      if (opts?.interactiveLauncher && process.stdout.isTTY) {
        try {
          process.stdout.write("\x1b[2J\x1b[H");
        } catch {
          // ignore screen clear error
        }
      }
      writeProgress("\n⏳ 正在连接 tako 云端坐席并核验租约...");
    }
    const PROGRESS_LABELS: Record<string, string> = {
      verifying_existing: "⏳ 正在核验本机旧坐席租约...",
      restarting_bridge: "♻ 检测到旧坐席已失效或无响应，正在自动重启坐席桥...",
      acquiring_lease: "⏳ 正在向云端申请新坐席租约...",
    };
    attached = await attachOrStartSharedBridge(
      creds,
      flags,
      clientKind,
      showProgress
        ? {
            onProgress: (stage) => {
              const label = PROGRESS_LABELS[stage];
              if (!label || stage === lastProgressStage) return;
              lastProgressStage = stage;
              writeProgress(label);
            },
          }
        : undefined,
    );
    const { bridge, reusedSharedBridge, activeWindowCount } = attached;
    const { env: childEnv } = buildSeatChildEnv(
      process.env,
      bridge.proxy_url,
      bridge.ca_cert_path,
      bridge.ca_bundle_path,
      creds.gatewayUrl,
    );
    childEnv.TAKO_AGY_SHIM_BYPASS = "1";

    const hasTty = Boolean(process.stdin.isTTY || process.stdout.isTTY);
    if (opts?.interactiveLauncher && clientKind === "cli" && process.stdout.isTTY) {
      try {
        process.stdout.write("\x1b[2J\x1b[H");
      } catch {
        // ignore screen clear error
      }
    }
    const accountDisplay = formatSeatAccountDisplay(bridge.account_code);
    if (clientKind === "cli") {
      const windowTag = reusedSharedBridge
        ? ` · 共享第 ${activeWindowCount} 窗口（复用本机活跃席位）`
        : "";
      const restoreTag =
        !reusedSharedBridge && bridge.personal_backed_up ? " · 全部窗口退出后自动还原个人号" : "";
      console.log(
        `\n☁ [当前模式：云端坐席 CLI${windowTag}] 节点：${accountDisplay} · 自动换高额度=${bridge.auto_switch ? "开" : "关"}${restoreTag}\n`,
      );
    } else {
      const windowTag = reusedSharedBridge ? ` · 共享第 ${activeWindowCount} 窗口` : "";
      console.log(
        `✓ 云端席位就绪${windowTag}：${accountDisplay} · 槽位 #${bridge.slot_no}${bridge.max_seats ? `/${bridge.max_seats}` : ""} · 自动换席=${bridge.auto_switch ? "开" : "关"} · 余额 ¥${bridge.remain_cny.toFixed(2)}${bridge.personal_backed_up ? " · 原个人账号已备份" : ""}`,
      );
    }

    if (hasTty) {
      await settleTerminalForExternalChild();
    }

    const resolved = resolveCrossPlatformSpawn(binPath!, childArgs, { env: childEnv });
    const startedAt = Date.now();
    let userSignaled = false;
    const prevSigIntListeners = process.listeners("SIGINT").slice();
    const prevSigTermListeners = process.listeners("SIGTERM").slice();
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");

    const restoreSignalListeners = () => {
      process.removeAllListeners("SIGINT");
      process.removeAllListeners("SIGTERM");
      for (const fn of prevSigIntListeners) process.on("SIGINT", fn as NodeJS.SignalsListener);
      for (const fn of prevSigTermListeners) process.on("SIGTERM", fn as NodeJS.SignalsListener);
    };

    let exitCode: number;
    if (clientKind === "cli" && hasTty) {
      // Block Bun's event loop synchronously while the child CLI owns the TTY so
      // Bun's stdin reader cannot contend for keystrokes (double-keypress / broken
      // multiline escape sequences).
      const onSyncSig = () => {
        userSignaled = true;
      };
      process.on("SIGINT", onSyncSig);
      process.on("SIGTERM", onSyncSig);
      try {
        if (process.platform === "win32") {
          const res = spawnSync(resolved.cmd, resolved.args, {
            env: childEnv,
            stdio: "inherit",
            shell: false,
            ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          });
          if (res.error) {
            spawnFailed = true;
            console.error(`\n✗ 启动客户端失败: ${res.error.message}\n`);
            exitCode = 1;
          } else {
            if (res.signal === "SIGINT" || res.signal === "SIGTERM") userSignaled = true;
            exitCode = res.status ?? (res.signal ? 1 : 0);
          }
        } else {
          try {
            const res = Bun.spawnSync([resolved.cmd, ...resolved.args], {
              env: childEnv,
              stdio: ["inherit", "inherit", "inherit"],
            });
            if (res.signalCode === "SIGINT" || res.signalCode === "SIGTERM") userSignaled = true;
            exitCode = res.exitCode ?? (res.signalCode ? 1 : 0);
          } catch (err) {
            spawnFailed = true;
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`\n✗ 启动客户端失败: ${msg}\n`);
            exitCode = 1;
          }
        }
      } finally {
        process.off("SIGINT", onSyncSig);
        process.off("SIGTERM", onSyncSig);
        restoreSignalListeners();
      }
    } else {
      exitCode = await new Promise<number>((resolveExit) => {
        const child = spawn(resolved.cmd, resolved.args, {
          env: childEnv,
          stdio: "inherit",
          shell: false,
          ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
        void updateSharedBridgeChildPid(attached!, child.pid);

        const forwardSig = (sig: NodeJS.Signals) => {
          userSignaled = true;
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        };
        const onSigInt = () => forwardSig("SIGINT");
        const onSigTerm = () => forwardSig("SIGTERM");
        process.on("SIGINT", onSigInt);
        process.on("SIGTERM", onSigTerm);

        const cleanupChildSignals = () => {
          process.off("SIGINT", onSigInt);
          process.off("SIGTERM", onSigTerm);
          restoreSignalListeners();
        };

        child.on("error", (err) => {
          spawnFailed = true;
          cleanupChildSignals();
          console.error(`\n✗ 启动客户端失败: ${err.message}\n`);
          resolveExit(1);
        });
        child.on("exit", (code, signal) => {
          cleanupChildSignals();
          resolveExit(code ?? (signal ? 1 : 0));
        });
      });
    }

    const elapsedMs = Date.now() - startedAt;
    const isSignalExit = userSignaled || exitCode === 130 || exitCode === 143;
    const fastUnexpectedFailure = exitCode !== 0 && !isSignalExit && elapsedMs < FAST_EXIT_ERROR_WINDOW_MS;
    if (fastUnexpectedFailure && !spawnFailed && !flags.json) {
      console.error(`\n⚠ Antigravity 客户端启动后迅速异常退出（退出码 ${exitCode}），请查看上方错误信息。\n`);
    }

    if (attached) {
      await detachSharedBridgeSession(attached, { forceRestore: spawnFailed });
      attached = null;
    }

    if (spawnFailed || fastUnexpectedFailure) {
      await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
    }
    return exitCode;
  } catch (err) {
    const code = outputError(flags.json, err);
    await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
    return code;
  } finally {
    if (ephemeralSettingsPath) {
      try {
        rmSync(ephemeralSettingsPath, { force: true });
      } catch {
        // ignore
      }
    }
    if (attached) {
      await detachSharedBridgeSession(attached, { forceRestore: spawnFailed });
    }
  }
}
