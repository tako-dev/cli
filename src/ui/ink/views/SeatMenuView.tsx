/**
 * Tako Cloud Seat Interactive TUI (Ink)
 *
 * 复用于两个入口：
 *   1. `tako` 主 TUI 菜单（白名单用户可见，按 `e` 或在 Antigravity 选项卡选择「云端坐席」）
 *   2. `tako agy seat`（TTY 无参数直接进入交互式选车面板）
 */
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, render, useInput } from "ink";
import {
  buildDeviceFingerprint,
  checkSeatAccess,
  getCarpoolHall,
  getMySeat,
  releaseSeat,
  releaseSeatByReceipt,
  resolveSeatCredentials,
  switchSeat,
  verifySwitchReceipt,
  type CarpoolHallResponse,
  type CarpoolVehicleCard,
  type SeatStatusResponse,
} from "../../../clients/agy-seat/gateway-client";
import {
  acquireSeatLock,
  clearSeatReceipt,
  readSeatReceipt,
  readSwitchProof,
} from "../../../clients/agy-seat/session";
import { restorePersonalOrClearPlaceholder } from "../../../clients/agy-seat/tokens";
import { formatSeatError } from "../../../clients/agy-seat/cli-args";
import { getLocale } from "../../../i18n";
import { Divider } from "./LauncherChrome";

export interface SeatTuiLaunchAction {
  client: "cli" | "hub";
  accountCode?: string;
  projectPath?: string;
  restoreOnExit: boolean;
}

export type SeatMenuItem =
  | { kind: "action"; id: "start-cli" | "start-hub" | "switch-auto" | "release"; label: string; hint: string; accent: string }
  | { kind: "vehicle"; vehicle: CarpoolVehicleCard };

function fmtPct(v: number | undefined | null): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return "--";
  return `${Math.round(v)}%`;
}

export function formatSeatVehicleRow(v: CarpoolVehicleCard): {
  badge: string;
  badgeColor: string;
  title: string;
  quota: string;
  capacity: string;
} {
  const totalU = Math.max(1, v.total_units || v.pro_units || 1);
  const availU = Math.max(0, v.available_units ?? Math.max(0, totalU - (v.sold_units ?? 0)));
  const maxC = Math.max(1, v.max_carpoolers || v.max_seats || 3);
  const actC = v.active_carpoolers ?? (v.active_seats + v.reserved_seats);
  const maxDev = v.max_devices || 8;
  const unitPrice = v.unit_seat_price_cny || 75;

  let badge = "可拼";
  let badgeColor = "green";
  if (v.is_current_lease) {
    badge = "★当前";
    badgeColor = "cyan";
  } else if (v.is_pinned_by_me) {
    badge = "我的车";
    badgeColor = "blue";
  } else if (v.is_exclusive_locked) {
    badge = "独享";
    badgeColor = "yellow";
  } else if (v.status !== "active") {
    badge = "冷却";
    badgeColor = "gray";
  } else if (availU <= 0 || actC >= maxC) {
    badge = "满员";
    badgeColor = "gray";
  }

  const quota = v.quota_known
    ? `5h ${fmtPct(v.window_5h_pct)} / 周 ${fmtPct(v.window_7d_pct)}${
        v.my_usable_5h_pct !== undefined ? ` · 我的5h ${fmtPct(v.my_usable_5h_pct)}` : ""
      }`
    : "待探活";

  const capacity = `剩 ${availU}/${totalU}席 · 拼 ${actC}/${maxC}人 · 限${maxDev}台 · ¥${unitPrice}/席`;

  return {
    badge,
    badgeColor,
    title: v.account_code,
    quota,
    capacity,
  };
}

export function buildSeatMenuItems(
  status: SeatStatusResponse | null,
  hall: CarpoolHallResponse | null,
  zh: boolean,
): SeatMenuItem[] {
  const isActive = Boolean(status?.active && status.lease);
  const items: SeatMenuItem[] = [
    {
      kind: "action",
      id: "start-cli",
      label: zh ? "⚡ 自动领高额度席位启动 Antigravity CLI" : "⚡ Launch Antigravity CLI (auto highest quota)",
      hint: zh ? "退出自动还原个人号" : "auto-restore personal auth",
      accent: "green",
    },
    {
      kind: "action",
      id: "start-hub",
      label: zh ? "🖥 自动领高额度席位启动 Antigravity 桌面版" : "🖥 Launch Antigravity Desktop Hub (auto seat)",
      hint: zh ? "桌面版免重启切席" : "desktop zero-restart",
      accent: "cyan",
    },
    {
      kind: "action",
      id: "switch-auto",
      label: zh ? "🔄 零重启热切换至更高额度车舱 (switch auto)" : "🔄 Zero-restart hot switch (switch auto)",
      hint: isActive ? (zh ? "立即切换并刷新" : "switch now") : (zh ? "需先持有在线席位" : "requires active seat"),
      accent: "yellow",
    },
  ];
  if (isActive) {
    items.push({
      kind: "action",
      id: "release",
      label: zh ? "↩ 归还云端坐席并无损还原个人登录态" : "↩ Release Cloud Seat & restore personal auth",
      hint: zh ? "安全释放占位" : "safe restore",
      accent: "red",
    });
  }
  const geminiVehicles = (hall?.vehicles ?? []).filter(
    (v) => v.provider.toLowerCase() === "gemini",
  );
  for (const vehicle of geminiVehicles) {
    items.push({ kind: "vehicle", vehicle });
  }
  return items;
}

interface SeatMenuViewProps {
  projectPath?: string;
  gatewayUrl?: string;
  token?: string;
  onLaunch: (action: SeatTuiLaunchAction) => void;
  onBack: () => void;
}

export function SeatMenuView({
  projectPath,
  gatewayUrl,
  token,
  onLaunch,
  onBack,
}: SeatMenuViewProps) {
  const zh = getLocale() === "zh";
  const creds = useMemo(
    () => resolveSeatCredentials({ token, gatewayUrl }),
    [token, gatewayUrl],
  );
  const [loading, setLoading] = useState(true);
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<SeatStatusResponse | null>(null);
  const [hall, setHall] = useState<CarpoolHallResponse | null>(null);
  const [cursor, setCursor] = useState(0);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [stRes, hallRes] = await Promise.allSettled([
        creds.token ? getMySeat(creds.gatewayUrl, creds.token, "gemini") : Promise.resolve(null),
        getCarpoolHall(creds.gatewayUrl, creds.token || undefined),
      ]);
      if (stRes.status === "fulfilled") {
        setStatus(stRes.value);
      } else {
        setError(formatSeatError(stRes.reason));
      }
      if (hallRes.status === "fulfilled") {
        setHall(hallRes.value);
      } else if (stRes.status === "fulfilled") {
        setError(formatSeatError(hallRes.reason));
      }
    } catch (err) {
      setError(formatSeatError(err));
    } finally {
      setLoading(false);
    }
  }, [creds.gatewayUrl, creds.token]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const items = useMemo(
    () => buildSeatMenuItems(status, hall, zh),
    [status, hall, zh],
  );

  useEffect(() => {
    if (cursor >= items.length) {
      setCursor(Math.max(0, items.length - 1));
    }
  }, [cursor, items.length]);

  const executeSwitch = useCallback(
    async (targetAccount: string) => {
      if (!creds.token) {
        setError(zh ? "未检测到 Tako 登录凭证" : "No Tako credential found");
        return;
      }
      setBusyMsg(zh ? `正在零重启切换到 ${targetAccount}...` : `Switching to ${targetAccount}...`);
      setError(null);
      setNotice(null);
      try {
        const proof = readSwitchProof(creds.homeDir, creds.stateDir);
        const switched = await switchSeat(creds.gatewayUrl, creds.token, {
          provider: "gemini",
          account_code: targetAccount,
          client_kind: "agy-cli",
          device_fingerprint: buildDeviceFingerprint(creds.homeDir),
          lease_token: proof.leaseToken,
          from_account_code: proof.receipt.account_code,
          auto_switch: true,
        });
        verifySwitchReceipt(switched, proof.receipt.account_code);
        setNotice(
          switched.switched
            ? `✓ 已零重启热切换到 ${switched.account_code}（#${switched.lease.slot_no} 席）`
            : `当前已在最优席位 ${switched.account_code}（#${switched.lease.slot_no} 席）`,
        );
        await loadData();
      } catch (err) {
        setError(formatSeatError(err));
      } finally {
        setBusyMsg(null);
      }
    },
    [creds, loadData, zh],
  );

  const executeRelease = useCallback(async () => {
    setBusyMsg(zh ? "正在归还坐席并还原个人登录态..." : "Releasing seat...");
    setError(null);
    setNotice(null);
    let lock: ReturnType<typeof acquireSeatLock> | null = null;
    try {
      lock = acquireSeatLock(creds.homeDir);
      const receipt = readSeatReceipt(creds.homeDir);
      const devFp = buildDeviceFingerprint(creds.homeDir);
      if (receipt) {
        await releaseSeatByReceipt(creds.gatewayUrl, creds.token, {
          provider: "gemini",
          device_fingerprint: devFp,
          expected_token_hash: receipt.token_hash,
        });
      } else if (creds.token) {
        await releaseSeat(creds.gatewayUrl, creds.token, "gemini");
      }
      restorePersonalOrClearPlaceholder(creds.homeDir, creds.stateDir);
      clearSeatReceipt(creds.homeDir);
      setNotice(zh ? "✓ 已归还云端坐席并无损还原个人登录态" : "✓ Seat released and personal auth restored");
      await loadData();
    } catch (err) {
      setError(formatSeatError(err));
    } finally {
      lock?.release();
      setBusyMsg(null);
    }
  }, [creds, loadData, zh]);

  useInput((input, key) => {
    if (busyMsg) return;
    if (key.escape || input === "q") {
      onBack();
      return;
    }
    if (input === "r") {
      void loadData();
      return;
    }
    if (key.upArrow) {
      setCursor((c) => (c > 0 ? c - 1 : Math.max(0, items.length - 1)));
      return;
    }
    if (key.downArrow) {
      setCursor((c) => (c < items.length - 1 ? c + 1 : 0));
      return;
    }
    const cur = items[cursor];
    if (!cur) return;

    if (input === "h" && cur.kind === "vehicle") {
      onLaunch({
        client: "hub",
        accountCode: cur.vehicle.account_code,
        projectPath,
        restoreOnExit: true,
      });
      return;
    }
    if (input === "w" && cur.kind === "vehicle") {
      void executeSwitch(cur.vehicle.account_code);
      return;
    }
    if (key.return) {
      if (cur.kind === "action") {
        if (cur.id === "start-cli") {
          onLaunch({ client: "cli", projectPath, restoreOnExit: true });
        } else if (cur.id === "start-hub") {
          onLaunch({ client: "hub", projectPath, restoreOnExit: true });
        } else if (cur.id === "switch-auto") {
          void executeSwitch("auto");
        } else if (cur.id === "release") {
          void executeRelease();
        }
      } else {
        onLaunch({
          client: "cli",
          accountCode: cur.vehicle.account_code,
          projectPath,
          restoreOnExit: true,
        });
      }
    }
  });

  const activeLease = status?.active ? status.lease : undefined;
  const userName = hall?.user?.username || status?.tako_user?.username || "Tako";
  const remainCNY = hall?.user?.remain_cny;
  const vehicleStartIdx = items.findIndex((it) => it.kind === "vehicle");

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} paddingY={0}>
        <Box justifyContent="space-between">
          <Box gap={1}>
            <Text bold color="cyan">☁ Tako 云端坐席</Text>
            <Text dimColor>│</Text>
            <Text dimColor>{creds.gatewayUrl}</Text>
          </Box>
          <Box gap={1}>
            <Text dimColor>{userName}</Text>
            {remainCNY !== undefined && (
              <Text color="green" bold>¥{remainCNY.toFixed(2)}</Text>
            )}
          </Box>
        </Box>

        <Box marginTop={0} gap={1}>
          <Text dimColor>{zh ? "当前持席:" : "Active Seat:"}</Text>
          {activeLease ? (
            <Text color="green" bold>
              ★ {activeLease.account_code || `account#${activeLease.account_id}`} (#{activeLease.slot_no}席 · {activeLease.client_kind})
            </Text>
          ) : (
            <Text dimColor>{zh ? "未入座（按回车立即自动领最高额度车位）" : "Idle (press Enter to auto-acquire)"}</Text>
          )}
        </Box>

        <Divider color="cyan" />

        {loading && !hall && !status ? (
          <Box paddingLeft={1} paddingY={1}>
            <Text color="yellow">⏳ {zh ? "正在同步云端坐席与车舱余量..." : "Syncing Cloud Seats..."}</Text>
          </Box>
        ) : (
          <Box flexDirection="column">
            {items.map((item, idx) => {
              const focused = idx === cursor;
              if (item.kind === "action") {
                return (
                  <Box key={item.id} paddingLeft={1}>
                    <Box flexGrow={1} gap={1}>
                      <Text color={focused ? item.accent : undefined} bold={focused}>
                        {focused ? "▸" : " "}
                      </Text>
                      <Text color={focused ? item.accent : undefined} bold={focused}>
                        {item.label}
                      </Text>
                    </Box>
                    <Text dimColor>{item.hint}</Text>
                  </Box>
                );
              }

              const row = formatSeatVehicleRow(item.vehicle);
              return (
                <React.Fragment key={item.vehicle.account_code}>
                  {idx === vehicleStartIdx && (
                    <Box marginTop={1} paddingLeft={1}>
                      <Text dimColor bold>
                        {zh
                          ? "── 可见车舱（Enter 终端启动 · h 桌面版 · w 热切到此车）──"
                          : "── Visible Vehicles (Enter CLI · h Desktop · w Hot-Switch) ──"}
                      </Text>
                    </Box>
                  )}
                  <Box paddingLeft={1}>
                    <Box flexGrow={1} gap={1}>
                      <Text color={focused ? "cyan" : undefined} bold={focused}>
                        {focused ? "▸" : " "}
                      </Text>
                      <Text color={row.badgeColor}>[{row.badge}]</Text>
                      <Text bold={focused} color={focused ? "cyan" : undefined}>
                        {row.title}
                      </Text>
                      <Text dimColor>│</Text>
                      <Text>{row.quota}</Text>
                    </Box>
                    <Text dimColor>{row.capacity}</Text>
                  </Box>
                </React.Fragment>
              );
            })}

            {vehicleStartIdx === -1 && !loading && (
              <Box marginTop={1} paddingLeft={1}>
                <Text dimColor>
                  {zh
                    ? "提示：当前仅显示自用/受邀车舱，直接回车即可自动分配最高可用额度坐席；购买席位请前往 https://tako.shiroha.tech/seats"
                    : "Tip: Press Enter above to auto-acquire your highest-quota seat. Manage plans at https://tako.shiroha.tech/seats"}
                </Text>
              </Box>
            )}
          </Box>
        )}

        {busyMsg && (
          <Box marginTop={1} paddingLeft={1}>
            <Text color="yellow">⏳ {busyMsg}</Text>
          </Box>
        )}
        {notice && (
          <Box marginTop={1} paddingLeft={1}>
            <Text color="green">{notice}</Text>
          </Box>
        )}
        {error && (
          <Box marginTop={1} paddingLeft={1}>
            <Text color="red">✗ {error}</Text>
          </Box>
        )}
      </Box>

      <Box paddingX={2} justifyContent="center" gap={2}>
        <Text dimColor bold>↑↓</Text><Text dimColor>{zh ? "选择" : "select"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>Enter</Text><Text dimColor>{zh ? "启动/执行" : "run"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>h</Text><Text dimColor>{zh ? "桌面版" : "hub"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>w</Text><Text dimColor>{zh ? "热切此车" : "switch"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>r</Text><Text dimColor>{zh ? "刷新" : "refresh"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>Esc</Text><Text dimColor>{zh ? "返回" : "back"}</Text>
      </Box>
    </Box>
  );
}

/**
 * 独立启动云端坐席 TUI（供 `tako agy seat` 无参数在 TTY 下直接调用）
 */
export function startSeatTui(opts?: {
  gatewayUrl?: string;
  token?: string;
}): Promise<SeatTuiLaunchAction | null> {
  return new Promise((resolve) => {
    let instance: ReturnType<typeof render> | null = null;

    function cleanup() {
      instance?.clear();
      instance?.unmount();
      instance = null;
      try {
        process.stdin.removeAllListeners();
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.pause();
        process.stdin.unref();
      } catch {
        // ignore
      }
    }

    instance = render(
      <SeatMenuView
        gatewayUrl={opts?.gatewayUrl}
        token={opts?.token}
        onLaunch={(action) => {
          cleanup();
          resolve(action);
        }}
        onBack={() => {
          cleanup();
          resolve(null);
        }}
      />,
    );
  });
}

export function useSeatWhitelistAccess(): boolean {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const creds = resolveSeatCredentials();
    if (!creds.token) return;
    void checkSeatAccess(creds.gatewayUrl, creds.token).then((res) => {
      if (!cancelled) setAllowed(res.allowed);
    });
    return () => { cancelled = true; };
  }, []);
  return allowed;
}
