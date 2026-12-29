import { formatSeatAccountDisplay } from "./access";
import { executeSeatRelease, executeSeatRestorePersonal, executeSeatSwitch } from "./actions";
import { outputError, parseSeatArgs, printSeatHelp, waitForSeatErrorAck } from "./cli-args";
import { SEAT_PURCHASE_URL } from "./constants";
import { sha256Hex } from "./fs-util";
import {
  getCarpoolHall,
  getMySeat,
  releaseSeat,
  resolveSeatCredentials,
  resolveSeatStateDir,
} from "./gateway-client";
import { resolveMySeatSummary } from "./mode";
import { inspectPersonalGoogleAuth } from "./placeholder-manager";
import { runResidentSeatDaemon } from "./resident-daemon";
import { runSeatSession, type RunSeatSessionOptions } from "./runner";
import { clearSeatReceipt, readSeatReceipt } from "./session";
import { runSharedBridgeDaemon } from "./shared-bridge";
import { inspectAgySeatShim, installAgySeatShim, restoreAgySeatShim } from "./shim";
import { migrateLegacySeatState } from "./state-store";
import type { RestoreResult } from "./storage";

export { findDesktopAntigravityBinary, formatSeatError, type SeatClientKind } from "./cli-args";

const KNOWN_SUBCOMMANDS = new Set([
  "start", "bridge", "daemon", "_bridge-daemon", "carpool", "hall", "switch", "status",
  "release", "inspect-personal", "restore-personal", "shim", "help", "-h", "--help",
]);

export function formatRestorePersonalMessage(res: RestoreResult, forgotLease: boolean): string {
  if (res.unifiedSessionBackupRetained) {
    return "已保留当前个人统一登录，原统一会话备份仍在，本次未做无损恢复。";
  }
  if (res.restoredCli || res.restoredHub || res.restoredAppStorage || res.unifiedSessionRestored) {
    return "✓ 已无损恢复原有个人 Google 登录态与桌面配置。";
  }
  if (res.clearedPlaceholders > 0 || res.clearedCloudInstallationIds > 0 || res.clearedAppStorage) {
    return `✓ 已清理 ${res.clearedPlaceholders} 个云端席位占位凭证及相关残余配置。`;
  }
  if (forgotLease) {
    return "✓ 已清除本机未归还坐席回执。";
  }
  return "未检测到个人备份或占位凭证，无需恢复。";
}

export async function runAgySeatCommand(
  rawArgs: string[],
  opts?: RunSeatSessionOptions,
): Promise<number> {
  if (rawArgs.length === 0 && process.stdin.isTTY && process.stdout.isTTY) {
    const { startSeatTui } = await import("../../ui/ink/views/SeatMenuView");
    const picked = await startSeatTui();
    if (!picked) return 0;
    const nextArgs = ["start", picked.client];
    if (picked.accountCode) nextArgs.push("--account", picked.accountCode);
    if (picked.restoreOnExit) nextArgs.push("--restore-on-exit");
    if (picked.args && picked.args.length > 0) nextArgs.push("--", ...picked.args);
    return runAgySeatCommand(nextArgs, opts);
  }

  const first = rawArgs[0]?.toLowerCase();
  let sub = "start";
  let rest = rawArgs;
  if (first && KNOWN_SUBCOMMANDS.has(first)) {
    sub = first === "-h" || first === "--help" ? "help" : first;
    rest = rawArgs.slice(1);
  }

  if (sub === "_bridge-daemon") {
    return runSharedBridgeDaemon();
  }

  let flags;
  try {
    flags = parseSeatArgs(rest);
  } catch (err) {
    return outputError(rest.includes("--json"), err);
  }
  if (sub === "help" || flags.help) {
    printSeatHelp();
    return 0;
  }

  if (sub === "shim") {
    const action = (flags.positional[0] ?? "status").trim().toLowerCase();
    const shimOpts = flags.binPath ? { targetPath: flags.binPath } : {};
    if (action === "status" || action === "inspect") {
      const info = inspectAgySeatShim(shimOpts);
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, ...info }));
      } else {
        console.log(`目标 agy: ${info.targetPath ?? "未找到"}`);
        console.log(`Shim 状态: ${info.isShim ? "已接管（云端坐席）" : "未接管（原始文件）"}`);
        console.log(`原始备份: ${info.backupExists && info.backupPath ? info.backupPath : "无"}`);
        if (info.metadata?.originalType === "symlink" && info.metadata.originalSymlinkTarget) {
          console.log(`原软链目标: ${info.metadata.originalSymlinkTarget}`);
        }
      }
      return 0;
    }
    if (action === "install" || action === "enable") {
      const res = installAgySeatShim(shimOpts);
      if (flags.json) {
        console.log(JSON.stringify(res));
      } else if (res.ok) {
        console.log(`✓ ${res.message}`);
      } else {
        console.error(`✗ ${res.message}`);
      }
      return res.ok ? 0 : 1;
    }
    if (action === "restore" || action === "disable") {
      const res = restoreAgySeatShim(shimOpts);
      if (flags.json) {
        console.log(JSON.stringify(res));
      } else if (res.ok) {
        console.log(`✓ ${res.message}`);
      } else {
        console.error(`✗ ${res.message}`);
      }
      return res.ok ? 0 : 1;
    }
    return outputError(
      flags.json,
      new Error(`未知 shim 子命令: ${action}（支持 status | install | restore）`),
    );
  }

  if (sub === "inspect-personal") {
    const { homeDir, stateDir } = resolveSeatStateDir();
    migrateLegacySeatState(homeDir, stateDir);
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
    const restoreCreds = resolveSeatCredentials({ token: flags.token, gatewayUrl: flags.gatewayUrl });
    try {
      const { result: res, forgotLease } = await executeSeatRestorePersonal(restoreCreds, {
        claimUntraced: flags.claimUntraced,
        forgetLease: flags.forgetLease,
      });
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, ...res, forgot_lease: forgotLease }));
      } else {
        console.log(formatRestorePersonalMessage(res, forgotLease));
      }
      return 0;
    } catch (err) {
      return outputError(flags.json, err);
    }
  }

  const creds = resolveSeatCredentials({ token: flags.token, gatewayUrl: flags.gatewayUrl });
  if (sub === "daemon" || (sub === "bridge" && (flags.daemon || flags.keepAlive))) {
    return runResidentSeatDaemon(flags, creds);
  }
  migrateLegacySeatState(creds.homeDir, creds.stateDir);

  if (sub === "carpool" || sub === "hall") {
    try {
      const hall = await getCarpoolHall(creds.gatewayUrl, creds.token || undefined);
      const provFilter = (flags.provider ?? "all").trim().toLowerCase();
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, gateway_url: creds.gatewayUrl, ...hall }));
        return 0;
      }
      console.log(`=== Tako 云端拼车坐席大厅 (${creds.gatewayUrl}) ===`);
      if (hall.authenticated && hall.user) {
        console.log(`当前用户: ${hall.user.username} (#${hall.user.user_id}) | 余额: ¥${hall.user.remain_cny.toFixed(2)}`);
      }
      const vehicles = (hall.vehicles ?? []).filter(
        (v) => provFilter === "all" || v.provider.toLowerCase() === provFilter,
      );
      if (vehicles.length === 0) {
        const myGem = resolveMySeatSummary(hall.my_summary, "gemini");
        const poolGem = hall.pool_summary?.gemini;
        if (myGem) {
          const q = myGem.usable_5h_pct >= 0
            ? `5h ${Math.round(myGem.usable_5h_pct)}% / 周 ${Math.round(myGem.usable_7d_pct)}%`
            : "待激活";
          console.log(`我的云端坐席: ${myGem.total_seats} 席 | 当前可用额度: ${q} | 30天设备: ${myGem.monthly_devices_used}/${myGem.monthly_devices_limit} 台`);
        }
        if (poolGem) {
          console.log(`弹性池定价: ¥${poolGem.unit_price_cny}/席 · 最低 ${poolGem.min_purchase_seats} 席起购 · 单号 30 天限 ${poolGem.max_devices_per_account_30d} 台设备`);
        }
        console.log(`购买或加购坐席请访问 Tako 网页端: ${SEAT_PURCHASE_URL}`);
      } else {
        for (const v of vehicles) {
          const mark = v.is_current_lease ? "*" : " ";
          const totalU = Math.max(1, v.total_units || v.pro_units || 1);
          const availU = Math.max(0, v.available_units ?? Math.max(0, totalU - (v.sold_units ?? 0)));
          const maxC = Math.max(1, v.max_carpoolers || v.max_seats || 3);
          const actC = v.active_carpoolers ?? (v.active_seats + v.reserved_seats);
          const maxDev = v.max_devices || 8;
          const unitPrice = v.unit_seat_price_cny || 75;
          const quotaText = v.quota_known
            ? `5h ${v.window_5h_pct.toFixed(0)}% / 周 ${v.window_7d_pct.toFixed(0)}%`
            : "未知/待核验";
          const nodeDisplay = formatSeatAccountDisplay(v.account_code);
          console.log(
            ` ${mark} ${nodeDisplay.padEnd(20)} | ${v.provider.toUpperCase().padEnd(6)} | ${v.tier_label.padEnd(24)} | ${quotaText} | 剩 ${availU}/${totalU} 席 · 拼 ${actC}/${maxC} 人 · 限${maxDev}台 | ¥${unitPrice}/席`,
          );
        }
      }
      return 0;
    } catch (err) {
      return outputError(flags.json, err);
    }
  }

  if (!creds.token && !(sub === "release" && flags.leaseToken)) {
    const msg = "未找到 Tako 登录凭证：请先运行 `tako` 登录，或通过 TAKO_API_KEY / --token 指定。";
    const code = outputError(flags.json, new Error(msg));
    if (sub === "start") {
      await waitForSeatErrorAck({
        json: flags.json,
        context: opts?.interactiveLauncher ? "launcher" : "standalone",
      });
    }
    return code;
  }

  if (sub === "status") {
    try {
      const status = await getMySeat(creds.gatewayUrl, creds.token, "gemini");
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
            `活跃席位: #${status.lease.id} (${formatSeatAccountDisplay(status.lease.account_code)}, 槽位 #${status.lease.slot_no}, 客户端 ${status.lease.client_kind}, 过期 ${status.lease.expires_at})`,
          );
        } else {
          console.log("活跃席位: 无（执行 `tako agy seat` 即可按需分配）");
        }
      }
      return 0;
    } catch (err) {
      return outputError(flags.json, err);
    }
  }

  if (sub === "switch") {
    const targetCode = (flags.positional[0] ?? flags.account ?? "auto").trim() || "auto";
    try {
      const { response: resp, verified } = await executeSeatSwitch(creds, {
        accountCode: targetCode,
        inviteCode: flags.invite,
        requireActualSwitch: false,
      });
      if (flags.json) {
        console.log(JSON.stringify(resp));
      } else {
        console.log(
          `✓ 零重启切席成功！当前节点=${formatSeatAccountDisplay(verified.accountCode)} (槽位 #${resp.lease.slot_no}) — 正在运行的客户端无需重启。`,
        );
      }
      return 0;
    } catch (err) {
      return outputError(flags.json, err);
    }
  }

  if (sub === "release") {
    if (flags.leaseToken) {
      try {
        const res = await releaseSeat(creds.gatewayUrl, creds.token, {
          leaseToken: flags.leaseToken,
          provider: "gemini",
        });
        if (res.ok && res.released) {
          try {
            const receipt = readSeatReceipt(creds.homeDir);
            if (receipt && receipt.token_hash === sha256Hex(flags.leaseToken)) {
              clearSeatReceipt(creds.homeDir);
            }
          } catch {
            // ignore non-owned receipt
          }
        }
        if (flags.json) {
          console.log(JSON.stringify(res));
        } else if (res.released) {
          console.log("✓ 已释放指定云端席位。");
        } else {
          console.log("当前无匹配活跃云端席位。");
        }
        return 0;
      } catch (err) {
        return outputError(flags.json, err);
      }
    }

    try {
      const res = await executeSeatRelease(creds);
      if (flags.json) {
        console.log(JSON.stringify(res));
      } else {
        console.log("✓ 已释放当前云端席位并还原本地登录态。");
      }
      return 0;
    } catch (err) {
      return outputError(flags.json, err);
    }
  }

  return runSeatSession(sub === "bridge" ? "bridge" : "start", flags, creds, opts);
}
