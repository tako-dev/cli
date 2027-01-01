import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { AGY_SKIP_PERMISSIONS_FLAG, findAgyBinary, writeAgySessionSettingsFile } from "../agy-binary";
import { resolveCrossPlatformSpawn } from "../../mesh/spawn-safe";
import { settleTerminalForExternalChild } from "../../terminal-control";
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
import {
  applyDesktopLoginShellGuard,
  desktopSeatHook,
  detectDesktopBinaryFlavor,
  findRunningDesktopMainPids,
  terminateDesktopPidsGracefully,
  type DesktopSeatHook,
} from "./desktop";
import type { ResolvedSeatCredentials } from "./gateway-client";
import { runSyncChildWithTty } from "./platform";
import { isPidAlive } from "./session";
import {
  attachOrStartSharedBridge,
  detachSharedBridgeSession,
  updateSharedBridgeChildPid,
  type AttachedSharedBridgeHandle,
} from "./shared-bridge";
import { probeSharedBridgeHealthDetailed } from "./shared-bridge-state";
import { resolveRealAgyBinary } from "./shim";
import { FAST_EXIT_ERROR_WINDOW_MS } from "./timeouts";

const DETACH_OBSERVE_WINDOW_MS = 900;
const SINGLE_INSTANCE_HANDOFF_WINDOW_MS = 5000;
const SINGLE_INSTANCE_POLL_MS = 1000;

export interface RunSeatSessionOptions {
  interactiveLauncher?: boolean;
  desktopHook?: DesktopSeatHook | null;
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

async function waitForPidWhileAlive(pid: number, pollMs = SINGLE_INSTANCE_POLL_MS): Promise<boolean> {
  if (!isPidAlive(pid)) return false;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const finish = (signaled: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      detachSignals();
      resolve(signaled);
    };
    const detachSignals = attachNamedSignalHandlers(() => finish(true), { once: true });
    timer = setInterval(() => {
      if (!isPidAlive(pid)) finish(false);
    }, pollMs);
  });
}

export async function runStartWithSharedBridge(
  clientKind: SeatClientKind,
  flags: ParsedFlags,
  creds: ResolvedSeatCredentials,
  opts?: RunSeatSessionOptions,
): Promise<number> {
  const pauseCtx = opts?.interactiveLauncher ? "launcher" : "standalone";
  const desktopHook = opts?.desktopHook === undefined ? desktopSeatHook : opts.desktopHook;
  const isDesktop = Boolean(desktopHook?.isDesktopClient(clientKind));
  const shouldPauseOnError = !flags.json && !flags.detachDesktop;
  let binPath = flags.binPath?.trim() || null;
  const childArgs: string[] = [];
  let ephemeralSettingsPath: string | null = null;

  if (!isDesktop) {
    binPath = binPath || (await findAgyBinary());
    if (!binPath) {
      outputError(
        flags.json,
        new Error("未找到本机 `agy` 可执行文件，请先运行 `tako install agy` 或通过 `--bin` 指定路径。"),
      );
      if (shouldPauseOnError) await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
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
    binPath = binPath || desktopHook!.findBinary(creds.homeDir, undefined, undefined, clientKind);
    if (!binPath) {
      outputError(
        flags.json,
        new Error("未找到本机 Antigravity 桌面端应用，请先通过 Tako Switch 安装或通过 `--bin` 指定路径。"),
      );
      if (shouldPauseOnError) await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
      return 1;
    }
  }

  let attached: AttachedSharedBridgeHandle | null = null;
  let spawnFailed = false;
  let handedOffToDaemon = false;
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
    const { env: childEnv } = buildSeatChildEnv(
      process.env,
      bridge.proxy_url,
      bridge.ca_cert_path,
      bridge.ca_bundle_path,
      creds.gatewayUrl,
    );
    childEnv[AGY_SHIM_BYPASS_ENV_VAR] = "1";

    const flavor = isDesktop ? detectDesktopBinaryFlavor(binPath!) : undefined;
    const findMainPids = desktopHook?.findRunningMainPids ?? findRunningDesktopMainPids;
    const terminateNonSeatPids = desktopHook?.terminateNonSeatDesktopPids ?? terminateDesktopPidsGracefully;
    const managedPidSet = new Set<number>();

    if (isDesktop && flavor) {
      const probe = await probeSharedBridgeHealthDetailed(bridge);
      for (const pid of probe.health?.managed_child_pids ?? []) {
        if (typeof pid === "number" && pid > 0) managedPidSet.add(pid);
      }
      const runningPids = findMainPids(flavor, binPath!);
      const nonSeatPids = runningPids.filter((pid) => !managedPidSet.has(pid));
      if (nonSeatPids.length > 0) {
        await terminateNonSeatPids(nonSeatPids, flavor);
      }

      // Cold start of this desktop flavor (including right after a non-seat IDE exited and flushed
      // its in-memory personal oauthToken to state.vscdb on shutdown, or when reusing an existing
      // CLI/Hub shared bridge): ensure personal app_storage & state.vscdb are freshly backed up & cleared.
      const hasLiveManagedSameFlavor = runningPids.some((pid) => managedPidSet.has(pid));
      if (!hasLiveManagedSameFlavor && desktopHook) {
        desktopHook.prepareAppStorage(
          creds.homeDir,
          bridge.backup_state_dir || bridge.state_dir || creds.stateDir,
          bridge.account_email,
          true,
        );
      }

      applyDesktopLoginShellGuard(creds.stateDir, childEnv);
      childArgs.push(
        ...desktopHook!.buildLaunchArgs(clientKind, flags.extraArgs, {
          binPath: binPath!,
          proxyUrl: bridge.proxy_url,
        }),
      );
    }

    const hasTty = Boolean(process.stdin.isTTY || process.stdout.isTTY);
    if (opts?.interactiveLauncher && clientKind === "cli" && process.stdout.isTTY) {
      try { process.stdout.write("\x1b[2J\x1b[H"); } catch { /* ignore */ }
    }
    const accountDisplay = formatSeatAccountDisplay(bridge.account_code);
    if (!flags.json) {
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
    }

    const resolved = resolveCrossPlatformSpawn(binPath!, childArgs, { env: childEnv });

    if (isDesktop && flavor && flags.detachDesktop) {
      const child = spawn(resolved.cmd, resolved.args, {
        env: childEnv,
        detached: true,
        stdio: "ignore",
        shell: false,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });

      const observe = await new Promise<{
        spawnError?: Error;
        exited: boolean;
        exitCode: number | null;
        signal: NodeJS.Signals | null;
      }>((resolveObserve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = (outcome: {
          spawnError?: Error;
          exited: boolean;
          exitCode: number | null;
          signal: NodeJS.Signals | null;
        }) => {
          if (settled) return;
          settled = true;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          child.off("error", onErr);
          child.off("exit", onExit);
          resolveObserve(outcome);
        };
        const onErr = (err: Error) => finish({ spawnError: err, exited: true, exitCode: 1, signal: null });
        const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
          finish({ exited: true, exitCode: code, signal });

        child.once("error", onErr);
        child.once("exit", onExit);
        timer = setTimeout(() => {
          finish({ exited: false, exitCode: child.exitCode, signal: child.signalCode });
        }, DETACH_OBSERVE_WINDOW_MS);
        timer.unref?.();
      });

      if (observe.spawnError || (observe.exited && (observe.exitCode !== 0 || observe.signal !== null))) {
        spawnFailed = true;
        if (attached) {
          await detachSharedBridgeSession(attached, { forceRestore: !reusedSharedBridge && spawnFailed });
          attached = null;
        }
        const err =
          observe.spawnError ??
          new Error(
            `启动 Antigravity 桌面端失败（${observe.signal ? `信号 ${observe.signal}` : `退出码 ${observe.exitCode ?? 1}`}）。`,
          );
        return outputError(flags.json, err);
      }

      let trackedPid: number | undefined;
      if (!observe.exited && child.exitCode === null && typeof child.pid === "number" && child.pid > 0) {
        trackedPid = child.pid;
      } else {
        // Electron single-instance handoff or launcher script exited 0 immediately:
        // poll findMainPids briefly to catch delayed main PIDs before failing closed.
        const pollDeadline = Date.now() + 1500;
        while (true) {
          const livePids = findMainPids(flavor, binPath!).filter((p) => p !== child.pid && isPidAlive(p));
          trackedPid = livePids.find((p) => managedPidSet.has(p)) ?? livePids[0];
          if (trackedPid && trackedPid > 0) break;
          if (Date.now() >= pollDeadline) break;
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            t.unref?.();
          });
        }
      }

      if (!trackedPid || trackedPid <= 0) {
        if (attached) {
          await detachSharedBridgeSession(attached, { forceRestore: !reusedSharedBridge });
          attached = null;
        }
        return outputError(flags.json, new Error("Antigravity 桌面端启动后立即退出且未检测到活跃主进程。"));
      }

      const handedOff = await updateSharedBridgeChildPid(attached, trackedPid, { detached: true });
      if (!handedOff) {
        if (attached) {
          await detachSharedBridgeSession(attached, { forceRestore: !reusedSharedBridge });
          attached = null;
        }
        return outputError(flags.json, new Error("向本机坐席共享桥移交桌面端进程守护失败，请重试。"));
      }
      try { child.unref(); } catch { /* ignore */ }
      handedOffToDaemon = true;

      if (flags.json) {
        console.log(
          JSON.stringify({
            ok: true,
            client_kind: clientKind,
            flavor,
            binary_path: binPath,
            child_pid: trackedPid,
            account_code: bridge.account_code,
            reused_bridge: reusedSharedBridge,
            active_window_count: activeWindowCount,
          }),
        );
      }
      return 0;
    }

    if (hasTty) await settleTerminalForExternalChild();

    const startedAt = Date.now();
    let userSignaled = false;
    let spawnedChildPid: number | undefined;
    const restorePrevSignals = suspendNamedSignalListeners();

    let exitCode: number;
    if (clientKind === "cli" && hasTty) {
      const detachSync = attachNamedSignalHandlers(() => { userSignaled = true; });
      try {
        const res = runSyncChildWithTty(resolved, childEnv);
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
        spawnedChildPid = child.pid;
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

    // Foreground desktop launch: if Electron exited 0 quickly due to single-instance handoff,
    // wait on the live desktop main PID before detaching so tokens/app_storage are not restored prematurely.
    if (
      isDesktop &&
      flavor &&
      !spawnFailed &&
      !userSignaled &&
      exitCode === 0 &&
      elapsedMs < SINGLE_INSTANCE_HANDOFF_WINDOW_MS
    ) {
      const livePids = findMainPids(flavor, binPath!).filter((p) => p !== spawnedChildPid && isPidAlive(p));
      const livePid = livePids.find((p) => managedPidSet.has(p)) ?? livePids[0];
      if (livePid) {
        await updateSharedBridgeChildPid(attached!, livePid);
        const signaledDuringWait = await waitForPidWhileAlive(livePid, SINGLE_INSTANCE_POLL_MS);
        if (signaledDuringWait) userSignaled = true;
      }
    }

    const isSignalExit = userSignaled || exitCode === 130 || exitCode === 143;
    const fastUnexpectedFailure = exitCode !== 0 && !isSignalExit && elapsedMs < FAST_EXIT_ERROR_WINDOW_MS;
    if (fastUnexpectedFailure && !spawnFailed && !flags.json) {
      console.error(`\n⚠ Antigravity 客户端启动后迅速异常退出（退出码 ${exitCode}），请查看上方错误信息。\n`);
    }

    if (attached) {
      await detachSharedBridgeSession(attached, { forceRestore: spawnFailed });
      attached = null;
    }

    if ((spawnFailed || fastUnexpectedFailure) && shouldPauseOnError) {
      await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
    }
    return exitCode;
  } catch (err) {
    const code = outputError(flags.json, err);
    if (shouldPauseOnError) await waitForSeatErrorAck({ json: flags.json, context: pauseCtx });
    return code;
  } finally {
    if (ephemeralSettingsPath) {
      try { rmSync(ephemeralSettingsPath, { force: true }); } catch { /* ignore */ }
    }
    if (attached && !handedOffToDaemon) {
      await detachSharedBridgeSession(attached, { forceRestore: spawnFailed });
    }
  }
}
