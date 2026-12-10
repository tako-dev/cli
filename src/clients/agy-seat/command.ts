import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { findAgyBinary } from "../agy";
import { SeatLocalCA } from "./ca";
import { buildSeatChildEnv, startSeatLocalBridge } from "./bridge";
import {
  acquireSeat,
  buildDeviceFingerprint,
  getMySeat,
  releaseSeat,
  resolveSeatCredentials,
  resolveSeatStateDir,
  SeatGatewayError,
} from "./gateway-client";
import {
  applyCloudInstallationId,
  inspectPersonalGoogleAuth,
  prepareDesktopAppStorage,
  restorePersonalOrClearPlaceholder,
  writePlaceholderTokens,
} from "./tokens";

export type SeatClientKind = "cli" | "hub" | "ide";

function normalizeClientKind(raw: string | undefined): SeatClientKind {
  const v = (raw ?? "cli").trim().toLowerCase();
  if (v === "hub" || v === "antigravity-hub") return "hub";
  if (v === "ide" || v === "antigravity-ide") return "ide";
  return "cli";
}

function gatewayClientKind(kind: SeatClientKind): string {
  switch (kind) {
    case "hub":
      return "antigravity-hub";
    case "ide":
      return "antigravity-ide";
    default:
      return "agy-cli";
  }
}

function normalizeClientOs(platform: NodeJS.Platform = process.platform): string {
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

function printSeatHelp(): void {
  console.log(`Tako Antigravity 云端席位模式（tako agy seat）

用法:
  tako agy seat [start] [cli|hub|ide] [选项] [-- <客户端参数...>]
  tako agy --seat [--restore-on-exit] [-- <agy 参数...>]
  tako agy seat bridge [--client cli|hub|ide] [--json] [--restore-on-exit]
  tako agy seat status [--json]
  tako agy seat release [--lease-token <ya29.tako-seat...>] [--json]
  tako agy seat inspect-personal [--json]
  tako agy seat restore-personal [--json]

选项:
  --gateway <URL>      覆盖席位网关地址（默认 https://seat.shiroha.tech）
  --token <sk-...>     显式指定 Tako API Token（默认自动复用 ~/.tako/config.json）
  --bin <PATH>         覆盖本地 agy / Antigravity 可执行文件路径
  --restore-on-exit    退出时自动无损恢复原有个人 Google 登录态
  --release-on-exit    退出时自动归还云端席位
  --json               输出机器可读 JSON

说明:
  凭据读取优先级: --token -> TAKO_SEAT_API_KEY -> TAKO_API_KEY -> ~/.tako/config.json`);
}

interface ParsedFlags {
  positional: string[];
  extraArgs: string[];
  gatewayUrl?: string;
  token?: string;
  binPath?: string;
  client?: string;
  leaseToken?: string;
  json: boolean;
  restoreOnExit: boolean;
  releaseOnExit: boolean;
  help: boolean;
}

function parseSeatArgs(rawArgs: string[]): ParsedFlags {
  const out: ParsedFlags = {
    positional: [],
    extraArgs: [],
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
    } else if (a === "--gateway" && i + 1 < rawArgs.length) {
      out.gatewayUrl = rawArgs[++i];
    } else if (a === "--token" && i + 1 < rawArgs.length) {
      out.token = rawArgs[++i];
    } else if (a === "--bin" && i + 1 < rawArgs.length) {
      out.binPath = rawArgs[++i];
    } else if (a === "--client" && i + 1 < rawArgs.length) {
      out.client = rawArgs[++i];
    } else if (a === "--lease-token" && i + 1 < rawArgs.length) {
      out.leaseToken = rawArgs[++i];
    } else {
      out.positional.push(a);
    }
  }
  return out;
}

function formatSeatError(err: unknown): string {
  if (err instanceof SeatGatewayError) {
    if (err.code === "QUOTA_EXHAUSTED" || err.code === "TAKO_QUOTA_EXHAUSTED") {
      return `Tako 余额不足（${err.code}）：请先前往 https://tako.shiroha.tech 充值后再试。`;
    }
    if (err.code === "NO_SEAT_AVAILABLE") {
      return `当前云端席位已满（每账号最多 2 席），请稍后重试或联系管理员扩容。`;
    }
    return `席位网关错误 (${err.status} ${err.code}): ${err.message}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export async function runAgySeatCommand(rawArgs: string[]): Promise<number> {
  const first = rawArgs[0]?.toLowerCase();
  const knownSubs = new Set([
    "start",
    "bridge",
    "status",
    "release",
    "inspect-personal",
    "restore-personal",
    "help",
    "-h",
    "--help",
  ]);

  let sub = "start";
  let rest = rawArgs;
  if (first && knownSubs.has(first)) {
    sub = first === "-h" || first === "--help" ? "help" : first;
    rest = rawArgs.slice(1);
  }

  const flags = parseSeatArgs(rest);
  if (sub === "help" || flags.help) {
    printSeatHelp();
    return 0;
  }

  if (sub === "inspect-personal") {
    const { homeDir, stateDir } = resolveSeatStateDir();
    const info = inspectPersonalGoogleAuth(homeDir, stateDir);
    if (flags.json) {
      console.log(JSON.stringify(info));
    } else {
      console.log(`个人 CLI 登录态: ${info.hasLivePersonalCliToken ? "存在" : "无"}`);
      console.log(`个人 Hub 登录态: ${info.hasLivePersonalHubToken ? "存在" : "无"}`);
      console.log(`当前占位席位态: ${info.hasLivePlaceholder ? "活跃" : "无"}`);
      console.log(
        `安全备份: ${info.hasBackupCliToken || info.hasBackupHubToken ? `已备份 (${info.backupDir})` : "无"}`,
      );
    }
    return 0;
  }

  if (sub === "restore-personal") {
    const { homeDir, stateDir } = resolveSeatStateDir();
    const res = restorePersonalOrClearPlaceholder(homeDir, stateDir);
    if (flags.json) {
      console.log(JSON.stringify(res));
    } else if (res.restoredCli || res.restoredHub) {
      console.log("✓ 已无损恢复原有个人 Google 登录态。");
    } else if (res.clearedPlaceholders > 0) {
      console.log(`✓ 已清理 ${res.clearedPlaceholders} 个云端席位占位凭证。`);
    } else {
      console.log("未检测到个人备份或占位凭证，无需恢复。");
    }
    return 0;
  }

  const creds = resolveSeatCredentials({ token: flags.token, gatewayUrl: flags.gatewayUrl });
  if (!creds.token && !(sub === "release" && flags.leaseToken)) {
    const msg = "未找到 Tako 登录凭证：请先运行 `tako` 登录，或通过 TAKO_API_KEY / --token 指定。";
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, error: msg }));
    } else {
      console.error(`✗ ${msg}`);
    }
    return 1;
  }

  if (sub === "status") {
    try {
      const status = await getMySeat(creds.gatewayUrl, creds.token);
      if (flags.json) {
        console.log(
          JSON.stringify({
            ok: true,
            gateway_url: creds.gatewayUrl,
            token_source: creds.tokenSource,
            ...status,
          }),
        );
      } else {
        console.log(`席位网关: ${creds.gatewayUrl} (凭据来源: ${creds.tokenSource})`);
        if (status.tako_user) {
          const usd =
            status.tako_user.available_usd ??
            Number((status.tako_user.effective_remain_quota / 500_000).toFixed(4));
          console.log(`Tako 账号: ${status.tako_user.username} (#${status.tako_user.user_id}) · 余额 $${usd}`);
        }
        if (status.active && status.lease) {
          console.log(
            `活跃席位: #${status.lease.id} (槽位 #${status.lease.slot_no}, 客户端 ${status.lease.client_kind}, 过期 ${status.lease.expires_at})`,
          );
        } else {
          console.log("活跃席位: 无（执行 `tako agy seat` 即可按需分配）");
        }
      }
      return 0;
    } catch (err) {
      if (flags.json) {
        console.log(JSON.stringify({ ok: false, error: formatSeatError(err) }));
      } else {
        console.error(`✗ ${formatSeatError(err)}`);
      }
      return 1;
    }
  }

  if (sub === "release") {
    try {
      const res = await releaseSeat(creds.gatewayUrl, creds.token, flags.leaseToken);
      if (flags.json) {
        console.log(JSON.stringify(res));
      } else if (res.released) {
        console.log("✓ 已释放当前云端席位。");
      } else {
        console.log("当前无活跃云端席位。");
      }
      return 0;
    } catch (err) {
      if (flags.json) {
        console.log(JSON.stringify({ ok: false, error: formatSeatError(err) }));
      } else {
        console.error(`✗ ${formatSeatError(err)}`);
      }
      return 1;
    }
  }

  // Shared setup for `bridge` and `start`
  const clientKind = normalizeClientKind(flags.client ?? flags.positional[0]);
  try {
    const lease = await acquireSeat(creds.gatewayUrl, creds.token, {
      client_kind: gatewayClientKind(clientKind),
      client_os: normalizeClientOs(),
      device_fingerprint: buildDeviceFingerprint(creds.homeDir),
    });

    const tokResult = writePlaceholderTokens(
      creds.homeDir,
      creds.stateDir,
      lease.lease_token,
      lease.account_email,
    );
    applyCloudInstallationId(creds.homeDir, creds.stateDir, lease.installation_id);
    if (clientKind === "hub" || clientKind === "ide") {
      prepareDesktopAppStorage(creds.homeDir, creds.stateDir, lease.account_email, true);
    }

    const ca = SeatLocalCA.loadOrCreate(join(creds.stateDir, "ca"));

    let lastAlertAt = 0;
    const bridge = await startSeatLocalBridge({
      gatewayUrl: creds.gatewayUrl,
      leaseToken: lease.lease_token,
      ca,
      onStatus(ev) {
        const now = Date.now();
        if (now - lastAlertAt < 5000) return;
        lastAlertAt = now;
        const eventName = ev.statusCode === 401 ? "reauth_required" : "quota_exhausted";
        if (sub === "bridge" && flags.json) {
          console.log(
            JSON.stringify({
              event: eventName,
              http_status: ev.statusCode,
              host: ev.host,
              path: ev.path,
              at: new Date(now).toISOString(),
            }),
          );
        } else if (ev.statusCode === 403) {
          console.error(
            "\n⚠ [Tako 云端席位] 余额不足已被实时熔断（403），请前往 https://tako.shiroha.tech 充值后继续使用。\n",
          );
        } else {
          console.error("\n⚠ [Tako 云端席位] 席位租约已失效（401），请重新执行 `tako agy seat` 获取席位。\n");
        }
      },
    });

    const { env: childEnv, setEnv, unsetEnv } = buildSeatChildEnv(
      process.env,
      bridge.proxyUrl,
      ca.certPath,
      ca.bundlePath,
    );

    const cleanup = async () => {
      await bridge.close().catch(() => {});
      if (flags.releaseOnExit) {
        await releaseSeat(creds.gatewayUrl, creds.token, lease.lease_token).catch(() => {});
      }
      if (flags.restoreOnExit) {
        restorePersonalOrClearPlaceholder(creds.homeDir, creds.stateDir);
      }
    };

    if (sub === "bridge") {
      const readyPayload = {
        event: "ready",
        token_source: creds.tokenSource,
        gateway_url: creds.gatewayUrl,
        proxy_url: bridge.proxyUrl,
        ca_cert_path: ca.certPath,
        ca_bundle_path: ca.bundlePath,
        lease_id: lease.lease_id,
        account_code: lease.account_code,
        account_email: lease.account_email,
        slot_no: lease.slot_no,
        expires_at: lease.expires_at,
        remain_quota: lease.remain_quota,
        remain_cny: lease.remain_cny,
        reused_existing: lease.reused_existing,
        personal_backed_up: tokResult.personalBackedUp,
        env: setEnv,
        unset_env: unsetEnv,
      };
      if (flags.json) {
        console.log(JSON.stringify(readyPayload));
      } else {
        console.log(
          `[tako agy seat bridge] ready proxy=${bridge.proxyUrl} account=${lease.account_code} slot=#${lease.slot_no} remain=¥${lease.remain_cny.toFixed(4)}`,
        );
      }

      await new Promise<void>((resolveWait) => {
        const done = () => {
          process.off("SIGINT", done);
          process.off("SIGTERM", done);
          resolveWait();
        };
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
        process.stdin.resume();
        process.stdin.once("end", done);
        process.stdin.once("close", done);
      });

      await cleanup();
      return 0;
    }

    // `start` mode: launch local agy CLI or Antigravity Desktop binary with Seat Bridge env!
    let binPath = flags.binPath?.trim() || null;
    const childArgs: string[] = [];
    if (clientKind === "cli") {
      binPath = binPath || (await findAgyBinary());
      if (!binPath) {
        await cleanup();
        console.error("✗ 未找到本机 `agy` 可执行文件，请先运行 `tako install agy` 或通过 `--bin` 指定路径。");
        return 1;
      }
      childArgs.push(...flags.extraArgs);
    } else {
      binPath = binPath || findDesktopAntigravityBinary(creds.homeDir);
      if (!binPath) {
        await cleanup();
        console.error("✗ 未找到本机 Antigravity 桌面端应用，请先通过 Tako Switch 安装或通过 `--bin` 指定路径。");
        return 1;
      }
      if (clientKind === "hub") {
        childArgs.push("--subclient_type", "hub");
      }
      childArgs.push(...flags.extraArgs);
    }

    console.log(
      `✓ 云端席位就绪：${lease.account_code} (${lease.account_email}) · 槽位 #${lease.slot_no} · 余额 ¥${lease.remain_cny.toFixed(2)}${tokResult.personalBackedUp ? " · 原个人账号已备份" : ""}`,
    );

    const exitCode = await new Promise<number>((resolveExit) => {
      const child = spawn(binPath!, childArgs, {
        env: childEnv,
        stdio: "inherit",
      });
      const forwardSig = (sig: NodeJS.Signals) => {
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

      child.on("error", (err) => {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        console.error(`✗ 启动客户端失败: ${err.message}`);
        resolveExit(1);
      });
      child.on("exit", (code, signal) => {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
        resolveExit(code ?? (signal ? 1 : 0));
      });
    });

    await cleanup();
    return exitCode;
  } catch (err) {
    if (flags.json) {
      console.log(JSON.stringify({ ok: false, error: formatSeatError(err) }));
    } else {
      console.error(`✗ ${formatSeatError(err)}`);
    }
    return 1;
  }
}
