import {
  SEAT_PURCHASE_URL,
  nextAgySeatMode,
  resolveMySeatSummary,
  type AgySeatMode,
  type AgyShimResult,
  type CarpoolHallResponse,
  type LocalSeatHealth,
  type SeatStatusResponse,
} from "../../../clients/agy-seat";

export interface SeatTuiLaunchAction {
  client: "cli";
  accountCode?: string;
  projectPath?: string;
  restoreOnExit?: boolean;
  args?: string[];
}

export interface SeatMenuItem {
  id: "toggle-mode" | "start-cli" | "switch-auto" | "release" | "restore-local" | "open-buy";
  label: string;
  hint: string;
  accent: string;
}

export function assertSeatReleaseConfirmed(
  res: { ok: boolean; released: boolean } | null,
  zh: boolean,
): void {
  if (res && (!res.ok || !res.released)) {
    throw new Error(
      zh
        ? "网关未确认归还原租约，请先核对坐席状态或使用本地清理恢复选项。"
        : "Gateway did not confirm lease release; check seat status or use local cleanup.",
    );
  }
}

export function buildSeatMenuItems(
  status: SeatStatusResponse | null,
  hall: CarpoolHallResponse | null,
  mode: AgySeatMode,
  zh: boolean,
  localHealth?: LocalSeatHealth | null,
): SeatMenuItem[] {
  const hasActiveLease = Boolean(status?.active && status.lease);
  const myGem = resolveMySeatSummary(hall?.my_summary, "gemini");
  const hasSeats = (myGem?.total_seats ?? 0) > 0 || hasActiveLease;

  const nextMode = nextAgySeatMode(mode, true);
  const nextLabel =
    nextMode === "cloud"
      ? zh
        ? "☁ 切换为云端坐席模式（自动高额度）"
        : "☁ Switch to Cloud Seat Mode (Auto Best)"
      : nextMode === "local"
        ? zh
          ? "👤 切换为本地个人号模式（清网关直连）"
          : "👤 Switch to Local Google Mode (Direct)"
        : zh
          ? "🐙 切换回 Tako 代理模式（按量计费）"
          : "🐙 Switch to Tako Proxy Mode (Pay-as-you-go)";
  const items: SeatMenuItem[] = [
    {
      id: "toggle-mode",
      label: nextLabel,
      hint: zh ? "代理 → 云端 → 本地 · 写入配置" : "proxy → cloud → local · saved",
      accent: nextMode === "cloud" ? "cyan" : nextMode === "local" ? "green" : "magenta",
    },
  ];

  if (hasSeats) {
    items.push({
      id: "start-cli",
      label: zh ? "⚡ 立即以云端坐席启动 Antigravity CLI" : "⚡ Launch Antigravity CLI with Cloud Seat",
      hint: zh ? "自动选高额度 · 退出还原本地号" : "auto highest-quota · restores on exit",
      accent: "green",
    });
  }

  if (hasActiveLease) {
    items.push(
      {
        id: "switch-auto",
        label: zh ? "🔄 零重启切至更高额度节点" : "🔄 Hot-switch to highest-quota node",
        hint: zh ? "不中断进程" : "zero-restart",
        accent: "cyan",
      },
      {
        id: "release",
        label: zh ? "↩ 归还当前云端坐席并还原本地账号" : "↩ Release seat & restore local account",
        hint: zh ? "安全释放占位" : "safe release",
        accent: "yellow",
      },
    );
  }

  if (
    localHealth &&
    (localHealth.status === "corrupt_receipt" ||
      localHealth.status === "foreign_conflict" ||
      localHealth.status === "pending_other_account" ||
      localHealth.status === "gateway_mismatch" ||
      localHealth.status === "stale_cleanable" ||
      (!hasActiveLease && (localHealth.hasLivePlaceholder || localHealth.hasReceipt)))
  ) {
    items.push({
      id: "restore-local",
      label: zh ? "🧹 恢复本地个人号 / 清理残留坐席回执" : "🧹 Restore local login / clear stale receipt",
      hint: zh ? "修复本地回执冲突或占位" : "local self-heal",
      accent: "yellow",
    });
  }

  items.push({
    id: "open-buy",
    label: zh ? "🌐 打开网页购买 / 加购席位" : "🌐 Open Web Store to Buy Seats",
    hint: SEAT_PURCHASE_URL,
    accent: "magenta",
  });

  return items;
}

export function resolveSeatShimSyncFeedback(
  shimRes: AgyShimResult | null,
  zh: boolean,
): { noticeSuffix: string; error: string | null } {
  if (!shimRes) return { noticeSuffix: "", error: null };
  if (shimRes.ok && (shimRes.status === "installed" || shimRes.status === "updated")) {
    return { noticeSuffix: zh ? "（已接管本机 agy）" : " (agy shim active)", error: null };
  }
  if (shimRes.ok && shimRes.status === "restored") {
    return { noticeSuffix: zh ? "（已无损还原 agy）" : " (agy restored)", error: null };
  }
  if (
    !shimRes.ok &&
    (shimRes.status === "overwritten_externally" ||
      shimRes.status === "missing_backup" ||
      shimRes.status === "error")
  ) {
    return { noticeSuffix: "", error: shimRes.message };
  }
  return { noticeSuffix: "", error: null };
}
