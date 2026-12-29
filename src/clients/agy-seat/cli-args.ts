import { existsSync } from "node:fs";
import { join } from "node:path";
import { SeatGatewayError } from "./gateway-client";

export type SeatClientKind = "cli" | "hub" | "ide";

export interface ParsedFlags {
  positional: string[];
  extraArgs: string[];
  gatewayUrl?: string;
  token?: string;
  tokenFile?: string;
  binPath?: string;
  client?: string;
  account?: string;
  invite?: string;
  inviteFile?: string;
  provider?: string;
  leaseToken?: string;
  profile?: string;
  port?: number;
  stateDir?: string;
  statusFile?: string;
  placeholderHome?: string;
  placeholderEmail?: string;
  noPlaceholders: boolean;
  keepAlive: boolean;
  daemon: boolean;
  renewIntervalMs?: number;
  retryIntervalMs?: number;
  heartbeatMs?: number;
  noAutoSwitch: boolean;
  noSkipPermissions: boolean;
  forgetLease: boolean;
  claimUntraced: boolean;
  json: boolean;
  restoreOnExit: boolean;
  releaseOnExit: boolean;
  help: boolean;
}

export function normalizeClientKind(raw: string | undefined): SeatClientKind {
  const v = (raw ?? "cli").trim().toLowerCase();
  if (v === "hub" || v === "antigravity-hub") return "hub";
  if (v === "ide" || v === "antigravity-ide") return "ide";
  return "cli";
}

export function gatewayClientKind(kind: SeatClientKind): string {
  switch (kind) {
    case "hub":
      return "antigravity-hub";
    case "ide":
      return "antigravity-ide";
    default:
      return "agy-cli";
  }
}

export function normalizeClientOs(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "darwin";
  return platform;
}

export function findDesktopAntigravityBinary(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app/Contents/MacOS/Antigravity",
      join(homeDir, "Applications", "Antigravity.app", "Contents", "MacOS", "Antigravity"),
    );
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || join(homeDir, "AppData", "Local");
    candidates.push(
      join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      join(localAppData, "Antigravity", "Antigravity.exe"),
    );
  }
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export function printSeatHelp(): void {
  console.log(`Tako Antigravity 云端席位模式（tako agy seat）

用法:
  tako agy seat                                           # 交互式云端坐席 TUI 选车面板（TTY）
  tako agy seat start [cli|hub|ide] [选项] [-- <客户端参数...>]
  tako agy --seat [--restore-on-exit] [--release-on-exit] [-- <agy 参数...>]
  tako agy seat bridge [--client cli|hub|ide] [--daemon|--keep-alive] [--json] [--restore-on-exit] [--release-on-exit]
  tako agy seat daemon [--profile NAME] [--port N] [--state-dir PATH] [--token-file PATH] [选项]
  tako agy seat carpool [--provider all|gemini|gpt] [--json]
  tako agy seat switch [account_code|auto] [--invite CODE] [--json]
  tako agy seat status [--json]
  tako agy seat release [--lease-token <ya29.tako-seat...>] [--json]
  tako agy seat inspect-personal [--json]
  tako agy seat restore-personal [--forget-lease] [--claim-untraced] [--json]
  tako agy seat shim [status|install|restore] [--bin <PATH>] [--json]

选项:
  --gateway <URL>      覆盖席位网关地址（默认 https://seat.shiroha.tech）
  --token <sk-...>     显式指定 Tako API Token（默认自动复用 ~/.tako/config.json）
  --token-file <PATH>  常驻 daemon 动态读取 Tako API Token 文件（支持热轮换）
  --account <CODE>     可选指定拼车车号（留空自动优选高余量车位）
  --invite <CODE>      可选私密拼车房邀请码
  --invite-file <PATH> 常驻 daemon 动态读取私密拼车房邀请码文件
  --profile <NAME>     常驻 daemon 隔离实例名（用于稳定设备指纹与状态上报）
  --port <N>           常驻 daemon 固定本地监听端口（0..65535，默认 0 随机）
  --state-dir <PATH>   覆盖坐席状态目录（CA / lease.json / status.json）
  --status-file <PATH> 覆盖 status.json 写入路径
  --placeholder-home <PATH>  占位凭据目录（默认 HOME）
  --placeholder-email <EMAIL> 占位凭据 id_token_email
  --no-placeholders    禁用三文件占位凭据自动守护
  --keep-alive, --daemon  以 headless 常驻守护模式运行（忽略 stdin EOF）
  --renew-interval-ms <MS>   主动续租间隔（默认 600000）
  --retry-interval-ms <MS>   空池/断租重试间隔（默认 30000）
  --heartbeat-ms <MS>  状态心跳刷盘间隔（默认 10000）
  --no-auto-switch     禁用额度见底自动零重启换席
  --no-skip-permissions  禁用默认 --dangerously-skip-permissions 跳过权限确认
  --bin <PATH>         覆盖本地 agy / Antigravity 可执行文件路径
  --restore-on-exit    退出时自动无损恢复原有个人 Google 登录态
  --release-on-exit    退出时自动归还云端席位
  --forget-lease       restore-personal 专用：已确认远端租约失效时清除本地归还回执
  --claim-untraced     restore-personal 专用：确认无其他坐席进程后清理未登记占位
  --json               输出机器可读 JSON

说明:
  凭据读取优先级: --token -> TAKO_SEAT_API_KEY -> TAKO_API_KEY -> ~/.tako/config.json`);
}

function parsePortFlag(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    throw new Error(`非法 --port 参数: ${raw ?? ""}（必须是 0..65535 的整数）`);
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`非法 --port 参数: ${raw}（必须是 0..65535 的整数）`);
  }
  return n;
}

function parsePositiveMsFlag(flagName: string, raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) {
    throw new Error(`非法 ${flagName} 参数: ${raw ?? ""}（必须是正整数毫秒）`);
  }
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`非法 ${flagName} 参数: ${raw}（必须是正整数毫秒）`);
  }
  return n;
}

export function parseSeatArgs(rawArgs: string[]): ParsedFlags {
  const out: ParsedFlags = {
    positional: [],
    extraArgs: [],
    noPlaceholders: false,
    keepAlive: false,
    daemon: false,
    noAutoSwitch: false,
    noSkipPermissions: false,
    forgetLease: false,
    claimUntraced: false,
    json: false,
    restoreOnExit: false,
    releaseOnExit: false,
    help: false,
  };

  let inExtra = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (inExtra) {
      out.extraArgs.push(a);
      continue;
    }
    if (a === "--") {
      inExtra = true;
      continue;
    }
    if (a === "-h" || a === "--help" || a === "help") {
      out.help = true;
    } else if (a === "--json") {
      out.json = true;
    } else if (a === "--restore-on-exit") {
      out.restoreOnExit = true;
    } else if (a === "--release-on-exit") {
      out.releaseOnExit = true;
    } else if (a === "--no-auto-switch") {
      out.noAutoSwitch = true;
    } else if (a === "--no-skip-permissions") {
      out.noSkipPermissions = true;
    } else if (a === "--no-placeholders") {
      out.noPlaceholders = true;
    } else if (a === "--keep-alive") {
      out.keepAlive = true;
    } else if (a === "--daemon") {
      out.daemon = true;
    } else if (a === "--dangerously-skip-permissions") {
      out.extraArgs.push(a);
    } else if (a === "--forget-lease") {
      out.forgetLease = true;
    } else if (a === "--claim-untraced") {
      out.claimUntraced = true;
    } else if (a === "--gateway" && i + 1 < rawArgs.length) {
      out.gatewayUrl = rawArgs[++i];
    } else if (a === "--token" && i + 1 < rawArgs.length) {
      out.token = rawArgs[++i];
    } else if (a === "--token-file" && i + 1 < rawArgs.length) {
      out.tokenFile = rawArgs[++i];
    } else if (a === "--bin" && i + 1 < rawArgs.length) {
      out.binPath = rawArgs[++i];
    } else if (a === "--client" && i + 1 < rawArgs.length) {
      out.client = rawArgs[++i];
    } else if (a === "--account" && i + 1 < rawArgs.length) {
      out.account = rawArgs[++i];
    } else if (a === "--invite" && i + 1 < rawArgs.length) {
      out.invite = rawArgs[++i];
    } else if (a === "--invite-file" && i + 1 < rawArgs.length) {
      out.inviteFile = rawArgs[++i];
    } else if (a === "--provider" && i + 1 < rawArgs.length) {
      out.provider = rawArgs[++i];
    } else if (a === "--lease-token" && i + 1 < rawArgs.length) {
      out.leaseToken = rawArgs[++i];
    } else if (a === "--profile" && i + 1 < rawArgs.length) {
      out.profile = rawArgs[++i];
    } else if (a === "--port") {
      out.port = parsePortFlag(rawArgs[++i]);
    } else if (a === "--state-dir" && i + 1 < rawArgs.length) {
      out.stateDir = rawArgs[++i];
    } else if (a === "--status-file" && i + 1 < rawArgs.length) {
      out.statusFile = rawArgs[++i];
    } else if (a === "--placeholder-home" && i + 1 < rawArgs.length) {
      out.placeholderHome = rawArgs[++i];
    } else if (a === "--placeholder-email" && i + 1 < rawArgs.length) {
      out.placeholderEmail = rawArgs[++i];
    } else if (a === "--renew-interval-ms") {
      out.renewIntervalMs = parsePositiveMsFlag("--renew-interval-ms", rawArgs[++i]);
    } else if (a === "--retry-interval-ms") {
      out.retryIntervalMs = parsePositiveMsFlag("--retry-interval-ms", rawArgs[++i]);
    } else if (a === "--heartbeat-ms") {
      out.heartbeatMs = parsePositiveMsFlag("--heartbeat-ms", rawArgs[++i]);
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

export function formatSeatError(err: unknown): string {
  if (err instanceof SeatGatewayError) {
    if (err.code === "SEAT_ACCESS_DENIED") {
      return "当前账号尚未开通云端坐席权限（SEAT_ACCESS_DENIED），请联系管理员加入坐席白名单。";
    }
    if (err.code === "SEAT_ACCESS_UNAVAILABLE" || err.status === 503) {
      return "云端坐席鉴权或调度服务暂不可用（503），请稍后重试。";
    }
    if (err.code === "MONTHLY_DEVICE_LIMIT_REACHED") {
      const detail = err.message?.trim();
      return detail && detail !== "HTTP 403"
        ? `${detail}（可在 https://tako.shiroha.tech/seats 查看或扩容席位）`
        : "本月已达设备上限（MONTHLY_DEVICE_LIMIT_REACHED，30 天滚动计算），请勿频繁换设备或前往 https://tako.shiroha.tech/seats 加购席位扩容。";
    }
    if (err.code === "SEAT_IN_USE" || err.status === 409) {
      return "当前账号已在另一终端占用活跃坐席（SEAT_IN_USE），请先在原终端执行 `tako agy seat release` 归还，或前往 https://tako.shiroha.tech/seats 释放旧设备占用后再试。";
    }
    if (err.code === "SEAT_SUBSCRIPTION_REQUIRED" || err.code === "TAKO_SEAT_SUBSCRIPTION_REQUIRED") {
      return "请先在 Tako 坐席拼车大厅（https://tako.shiroha.tech/seats）开通坐席套餐后再启动。";
    }
    if (err.code === "SEAT_PERMISSION_DENIED") {
      return "该车位为独享或私密拼车车位，请核对邀请码或选择其他公开车位。";
    }
    if (err.code === "QUOTA_EXHAUSTED" || err.code === "TAKO_QUOTA_EXHAUSTED") {
      return `Tako 余额不足（${err.code}）：请先前往 https://tako.shiroha.tech 充值后再试。`;
    }
    if (err.code === "NO_SEAT_AVAILABLE") {
      return "当前所选云端坐席已满或暂无已验活可用席位（默认单号最多 3 人拼车），请稍后重试或运行 `tako agy seat carpool` 查看实时车位。";
    }
    return `席位网关错误 (${err.status} ${err.code}): ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export function outputError(json: boolean, err: unknown): number {
  const msg = formatSeatError(err);
  if (json) {
    console.log(JSON.stringify({ ok: false, error: msg }));
  } else {
    console.error(`\n✗ ${msg}\n`);
  }
  return 1;
}

export interface SeatErrorPauseOptions {
  json?: boolean;
  context?: "launcher" | "standalone";
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  stdin?: {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    ref?: () => unknown;
    read?: () => unknown;
    resume?: () => void;
    pause?: () => void;
    on?: (event: string, listener: (...args: unknown[]) => void) => void;
    once?: (event: string, listener: (...args: unknown[]) => void) => void;
    off?: (event: string, listener: (...args: unknown[]) => void) => void;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
  };
  stdout?: {
    isTTY?: boolean;
    write?: (chunk: string) => unknown;
  };
}

export function shouldPauseOnSeatError(opts: SeatErrorPauseOptions = {}): boolean {
  if (opts.json) return false;
  const env = opts.env ?? process.env;
  if (env.TAKO_NO_PAUSE_ON_ERROR === "1" || env.TAKO_NO_PAUSE_ON_ERROR === "true") return false;
  if (env.CI && env.TAKO_PAUSE_ON_ERROR !== "1") return false;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  if (!stdin?.isTTY || !stdout?.isTTY) return false;
  if (env.TAKO_PAUSE_ON_ERROR === "1" || env.TAKO_PAUSE_ON_ERROR === "true") return true;
  if (opts.context === "launcher") return true;
  const platform = opts.platform ?? process.platform;
  return platform === "win32";
}

export async function waitForSeatErrorAck(opts: SeatErrorPauseOptions = {}): Promise<boolean> {
  if (!shouldPauseOnSeatError(opts)) return false;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const prompt =
    opts.context === "launcher"
      ? "按回车键或任意键返回 Tako 菜单..."
      : "按回车键或任意键关闭窗口...";
  try {
    stdout.write?.(`${prompt} `);
  } catch {
    // ignore write failure
  }

  return await new Promise<boolean>((resolveAck) => {
    let done = false;
    let usedRawMode = false;

    const finish = () => {
      if (done) return;
      done = true;
      try {
        stdin.off?.("readable", onReadable);
        stdin.off?.("data", onData);
        stdin.off?.("end", finish);
        stdin.off?.("close", finish);
        stdin.removeListener?.("readable", onReadable);
        stdin.removeListener?.("data", onData);
        stdin.removeListener?.("end", finish);
        stdin.removeListener?.("close", finish);
        if (usedRawMode && stdin.isTTY && typeof stdin.setRawMode === "function") {
          stdin.setRawMode(false);
        }
        stdin.pause?.();
      } catch {
        // ignore cleanup failure
      }
      try {
        stdout.write?.("\n");
      } catch {
        // ignore
      }
      resolveAck(true);
    };

    const onData = () => finish();
    const onReadable = () => {
      try {
        const chunk = stdin.read?.();
        if (chunk !== null && chunk !== undefined) finish();
      } catch {
        finish();
      }
    };

    try {
      if (stdin.isTTY && typeof stdin.setRawMode === "function") {
        stdin.setRawMode(true);
        usedRawMode = true;
      }
      stdin.ref?.();
      // In Bun real PTYs, arg-less stdin.removeAllListeners() strips Bun's internal
      // "resume" listener so resume()+once("data") never fires. Using readable+read()
      // bypasses that and wakes reliably on Enter / any key / Ctrl+C.
      if (typeof stdin.read === "function" && typeof stdin.on === "function") {
        stdin.on("readable", onReadable);
      } else {
        stdin.resume?.();
        stdin.once?.("data", onData);
      }
      stdin.once?.("end", finish);
      stdin.once?.("close", finish);
    } catch {
      finish();
    }
  });
}
