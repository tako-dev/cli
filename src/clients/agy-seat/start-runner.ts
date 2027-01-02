import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAKO_DIR } from "../../config";
import { AGY_SKIP_PERMISSIONS_FLAG, findAgyBinary, writeAgySessionSettingsFile } from "../agy";
import { resolveCrossPlatformSpawn } from "../../mesh/spawn-safe";
import { settleTerminalForExternalChild } from "../../terminal-control";
import { WINDOWS_HANDOFF_ENV, writeWindowsHandoffScript } from "../../windows-handoff";
import { formatSeatAccountDisplay } from "./access";
import { buildSeatChildEnv } from "./bridge";
import { attachNamedSignalHandlers } from "./bridge-engine";
import {
  outputError,
  waitForSeatErrorAck,
  type ParsedFlags,
  type SeatClientKind,
} from "./cli-args";
import { AGY_SHIM_BYPASS_ENV_VAR } from "./constants";
import { desktopSeatHook, type DesktopSeatHook } from "./desktop";
import type { ResolvedSeatCredentials } from "./gateway-client";
import { currentPlatform, isWindowsPlatform, runSyncChildWithTty } from "./platform";
import {
  armSharedBridgeHandoff,
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
  updateSharedBridgeChildPid,
  type AttachedSharedBridgeHandle,
} from "./shared-bridge";
import { resolveRealAgyBinary } from "./shim";
import { BRIDGE_WINDOWS_HANDOFF_GRACE_MS, FAST_EXIT_ERROR_WINDOW_MS } from "./timeouts";

export interface RunSeatSessionOptions {
  interactiveLauncher?: boolean;
  desktopHook?: DesktopSeatHook | null;
  /** Invoked after writing a Windows outer-wrapper handoff script so the caller exits Bun cleanly. */
  onWindowsHandoffWritten?: () => void;
  /** Test seams (default to runtime platform/env/TTY). */
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isTty?: boolean;
  settleTerminal?: () => Promise<void>;
  runFallbackPowerShell?: (
    handoffPath: string,
    childEnv: Record<string, string>,
    cwd: string,
  ) => { exitCode: number; signaled: boolean; spawnError?: string };
}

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

function suspendNamedSignalListeners(): () => void {
  const prevSigInt = process.listeners("SIGINT").slice();
  const prevSigTerm = process.listeners("SIGTERM").slice();
  for (const fn of prevSigInt) process.off("SIGINT", fn as NodeJS.SignalsListener);
  for (const fn of prevSigTerm) process.off("SIGTERM", fn as NodeJS.SignalsListener);
  return () => {
    for (const fn of prevSigInt) process.on("SIGINT", fn as NodeJS.SignalsListener);
    for (const fn of prevSigTerm) process.on("SIGTERM", fn as NodeJS.SignalsListener);
  };
}

function runWindowsPowerShellHandoffSync(
  handoffPath: string,
  env: Record<string, string>,
  cwd: string,
): { exitCode: number; signaled: boolean; spawnError?: string } {
  try {
    const res = Bun.spawnSync(
      ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", handoffPath],
      {
        env,
        cwd,
        stdio: ["inherit", "inherit", "inherit"],
      },
    );
    const signaled = res.signalCode === "SIGINT" || res.signalCode === "SIGTERM";
    return { exitCode: res.exitCode ?? (res.signalCode ? 1 : 0), signaled };
  } catch (err) {
    return {
      exitCode: 1,
      signaled: false,
      spawnError: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runStartWithSharedBridge(
  clientKind: SeatClientKind,
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
  opts?: RunSeatSessionOptions,
): Promise<number> {
  const pauseCtx = opts?.interactiveLauncher ? "launcher" : "standalone";
  const desktopHook = opts?.desktopHook === undefined ? desktopSeatHook : opts.desktopHook;
  const runtimePlatform = opts?.platform ?? currentPlatform();
  const runtimeEnv = opts?.env ?? process.env;
  const isWindows = isWindowsPlatform(runtimePlatform);
  let binPath = flags.binPath?.trim() || null;
  const childArgs: string[] = [];
  let ephemeralSettingsPath: string | null = null;

  if (!desktopHook?.isDesktopClient(clientKind)) {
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
    binPath = binPath || desktopHook.findBinary(creds.homeDir);
    if (!binPath) {
      outputError(
        flags.json,
        new Error("未找到本机 Antigravity 桌面端应用，请先通过 Tako Switch 安装或通过 `--bin` 指定路径。"),
      );
      await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
      return 1;
    }
    childArgs.push(...desktopHook.buildLaunchArgs(clientKind, flags.extraArgs));
  }

  let attached: AttachedSharedBridgeHandle | null = null;
  let spawnFailed = false;
  let handoffTransferred = false;
  try {
    const writeProgress = (msg: string) => {
      try { process.stdout.write(`${msg}\n`); } catch { /* ignore */ }
    };
    const showProgress = !flags.json && clientKind === "cli";
    let lastProgressStage = "";
    if (showProgress) {
      if (opts?.interactiveLauncher && process.stdout.isTTY) {
        try { process.stdout.write("\x1b[2J\x1b[H"); } catch { /* ignore */ }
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
    const { env: childEnv, setEnv, unsetEnv } = buildSeatChildEnv(
      runtimeEnv,
      bridge.proxy_url,
      bridge.ca_cert_path,
      bridge.ca_bundle_path,
      creds.gatewayUrl,
    );
    childEnv[AGY_SHIM_BYPASS_ENV_VAR] = "1";
    const handoffEnv: Record<string, string> = {
      ...setEnv,
      [AGY_SHIM_BYPASS_ENV_VAR]: "1",
    };

    const hasTty = opts?.isTty ?? Boolean(process.stdin.isTTY || process.stdout.isTTY);
    if (opts?.interactiveLauncher && clientKind === "cli" && process.stdout.isTTY) {
      try { process.stdout.write("\x1b[2J\x1b[H"); } catch { /* ignore */ }
    }
    const accountDisplay = formatSeatAccountDisplay(bridge.account_code);
    if (clientKind === "cli") {
      const windowTag = reusedSharedBridge ? ` · 共享第 ${activeWindowCount} 窗口（复用本机活跃席位）` : "";
      const restoreTag = !reusedSharedBridge && bridge.personal_backed_up ? " · 全部窗口退出后自动还原个人号" : "";
      console.log(
        `\n☁ [当前模式：云端坐席 CLI${windowTag}] 节点：${accountDisplay} · 自动换高额度=${bridge.auto_switch ? "开" : "关"}${restoreTag}\n`,
      );
    } else {
      const windowTag = reusedSharedBridge ? ` · 共享第 ${activeWindowCount} 窗口` : "";
      console.log(
        `✓ 云端席位就绪${windowTag}：${accountDisplay} · 槽位 #${bridge.slot_no}${bridge.max_seats ? `/${bridge.max_seats}` : ""} · 自动换席=${bridge.auto_switch ? "开" : "关"} · 余额 ¥${bridge.remain_cny.toFixed(2)}${bridge.personal_backed_up ? " · 原个人账号已备份" : ""}`,
      );
    }

    const settleTty = () => (opts?.settleTerminal ? opts.settleTerminal() : settleTerminalForExternalChild());
    if (hasTty) await settleTty();

    const resolved = resolveCrossPlatformSpawn(binPath!, childArgs, {
      platform: runtimePlatform,
      env: childEnv,
    });
    const windowsCommand = resolved.windowsVerbatimArguments
      ? [binPath!, ...childArgs]
      : [resolved.cmd, ...resolved.args];

    // Windows 交互式 CLI 必须走 PowerShell handoff，由外层 tako.cmd / tako.ps1 wrapper
    // 在 Bun 完全退出后执行 —— 否则 Bun 持有控制台输入队列且 spawnSync 阻塞事件循环，
    // 导致 agy 画面渲染正常但无法输入、Ctrl+C 也完全失效。
    if (isWindows && clientKind === "cli" && hasTty && !flags.json) {
      const handoffPath = runtimeEnv[WINDOWS_HANDOFF_ENV]?.trim();
      if (handoffPath) {
        await armSharedBridgeHandoff(attached, BRIDGE_WINDOWS_HANDOFF_GRACE_MS);
        const relaunchCommand = opts?.interactiveLauncher
          ? [runtimeEnv.TAKO_WINDOWS_RELAUNCH_COMMAND || join(TAKO_DIR, "bin", "tako.cmd")]
          : undefined;
        await writeWindowsHandoffScript(handoffPath, {
          command: windowsCommand,
          cwd: process.cwd(),
          env: handoffEnv,
          unsetEnv,
          cleanupFiles: ephemeralSettingsPath ? [ephemeralSettingsPath] : [],
          relaunchCommand,
          clearScreen: "none",
          seatBridge: {
            controlPort: bridge.control_port,
            bridgeSecret: bridge.bridge_secret,
            sessionId: attached.sessionId,
          },
        });
        handoffTransferred = true;
        attached = null;
        opts?.onWindowsHandoffWritten?.();
        return 0;
      }
    }

    const startedAt = Date.now();
    let userSignaled = false;
    const restorePrevSignals = suspendNamedSignalListeners();

    let exitCode: number;
    if (isWindows && clientKind === "cli" && hasTty) {
      // 无外层 wrapper handoff（如直跑 bun 或旧 wrapper 首次自愈前）：
      // 走临时 PowerShell handoff 子进程，且不在 Windows 注册 JS SIGINT 监听器以免吞掉 Ctrl+C。
      const tempHandoffPath = join(tmpdir(), `tako-seat-handoff-${process.pid}-${Date.now()}.ps1`);
      try {
        await writeWindowsHandoffScript(tempHandoffPath, {
          command: windowsCommand,
          cwd: process.cwd(),
          cleanupFiles: ephemeralSettingsPath ? [ephemeralSettingsPath] : [],
          clearScreen: "none",
        });
        const res = opts?.runFallbackPowerShell
          ? opts.runFallbackPowerShell(tempHandoffPath, childEnv, process.cwd())
          : runWindowsPowerShellHandoffSync(tempHandoffPath, childEnv, process.cwd());
        if (res.spawnError) {
          spawnFailed = true;
          console.error(`\n✗ 启动客户端失败: ${res.spawnError}\n`);
        }
        if (res.signaled) userSignaled = true;
        exitCode = res.exitCode;
      } finally {
        restorePrevSignals();
        try { rmSync(tempHandoffPath, { force: true }); } catch { /* ignore */ }
      }
    } else if (clientKind === "cli" && hasTty) {
      const detachSync = attachNamedSignalHandlers(() => { userSignaled = true; });
      try {
        const res = runSyncChildWithTty(resolved, childEnv, runtimePlatform);
        if (res.spawnError) {
          spawnFailed = true;
          console.error(`\n✗ 启动客户端失败: ${res.spawnError}\n`);
        }
        if (res.signaled) userSignaled = true;
        exitCode = res.exitCode;
      } finally {
        detachSync();
        restorePrevSignals();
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

        const detachChild = attachNamedSignalHandlers((sig) => {
          userSignaled = true;
          try { child.kill(sig); } catch { /* ignore */ }
        });
        const cleanupChildSignals = () => {
          detachChild();
          restorePrevSignals();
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
    if (!handoffTransferred && ephemeralSettingsPath) {
      try { rmSync(ephemeralSettingsPath, { force: true }); } catch { /* ignore */ }
    }
    if (attached) {
      await detachSharedBridgeSession(attached, { forceRestore: spawnFailed });
    }
  }
}
