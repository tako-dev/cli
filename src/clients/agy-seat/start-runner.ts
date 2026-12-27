import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { AGY_SKIP_PERMISSIONS_FLAG, findAgyBinary, writeAgySessionSettingsFile } from "../agy";
import { settleTerminalForExternalChild } from "../../terminal-control";
import { buildSeatChildEnv } from "./bridge";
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

export interface RunSeatSessionOptions {
  interactiveLauncher?: boolean;
}

const FAST_EXIT_ERROR_WINDOW_MS = 3_000;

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
    const hasSkip = flags.extraArgs.includes(AGY_SKIP_PERMISSIONS_FLAG);
    const hasSettings = flags.extraArgs.some((a) => a === "--settings" || a.startsWith("--settings="));
    if (hasSkip && !hasSettings) {
      try {
        ephemeralSettingsPath = await writeAgySessionSettingsFile(process.cwd());
        childArgs.push("--settings", ephemeralSettingsPath);
      } catch {
        // best effort: skip permissions flag still forwarded
      }
    }
    childArgs.push(...flags.extraArgs);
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
    attached = await attachOrStartSharedBridge(creds, flags, clientKind);
    const { bridge, reusedSharedBridge, activeWindowCount } = attached;
    const { env: childEnv } = buildSeatChildEnv(
      process.env,
      bridge.proxy_url,
      bridge.ca_cert_path,
      bridge.ca_bundle_path,
    );

    if (clientKind === "cli") {
      const windowTag = reusedSharedBridge
        ? ` · 共享第 ${activeWindowCount} 窗口（复用本机活跃席位）`
        : "";
      const restoreTag =
        !reusedSharedBridge && bridge.personal_backed_up ? " · 全部窗口退出后自动还原个人号" : "";
      console.log(
        `\n☁ [当前模式：云端坐席 CLI${windowTag}] 账号：${bridge.account_code} · 自动换高额度=${bridge.auto_switch ? "开" : "关"}${restoreTag}\n`,
      );
    } else {
      const windowTag = reusedSharedBridge ? ` · 共享第 ${activeWindowCount} 窗口` : "";
      console.log(
        `✓ 云端席位就绪${windowTag}：${bridge.account_code} (${bridge.account_email}) · 槽位 #${bridge.slot_no}${bridge.max_seats ? `/${bridge.max_seats}` : ""} · 自动换席=${bridge.auto_switch ? "开" : "关"} · 余额 ¥${bridge.remain_cny.toFixed(2)}${bridge.personal_backed_up ? " · 原个人账号已备份" : ""}`,
      );
    }

    if (process.stdin.isTTY || process.stdout.isTTY) {
      await settleTerminalForExternalChild();
    }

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

    const exitCode = await new Promise<number>((resolveExit) => {
      const isWinBatch = process.platform === "win32" && /\.(cmd|bat)$/i.test(binPath!);
      const child = spawn(isWinBatch ? "cmd.exe" : binPath!, isWinBatch ? ["/d", "/s", "/c", binPath!, ...childArgs] : childArgs, {
        env: childEnv,
        stdio: "inherit",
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
