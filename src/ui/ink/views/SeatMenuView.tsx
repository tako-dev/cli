/**
 * Tako Cloud Seat Interactive TUI (Ink) — CLI-only
 *
 * 复用于两个入口：
 *   1. `tako` 主 TUI 菜单（白名单用户可见，按 `e` 或在 Antigravity 选项卡选择「云端坐席」）
 *   2. `tako agy seat`（TTY 无参数直接进入交互式选号面板）
 *
 * 注：桌面版 Antigravity 启动与模式切换统一由 Tako Switch 管理，CLI 内只负责命令行模式。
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
  client: "cli";
  accountCode?: string;
  projectPath?: string;
  restoreOnExit: boolean;
}

export type SeatMenuItem =
  | { kind: "action"; id: "start-cli" | "switch-auto" | "release"; label: string; hint: string; accent: string }
  | { kind: "vehicle"; vehicle: CarpoolVehicleCard };

function fmtPct(v: number | undefined | null): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return "--";
  return `${Math.round(v)}%`;
}

export function formatSeatVehicleRow(v: CarpoolVehicleCard, zh = true): {
  badge: string;
  badgeColor: string;
  title: string;
  quota: string;
  statusText: string;
} {
  const onlineCount = Math.max(0, v.active_seats ?? 0);

  let badge = zh ? "可用" : "ready";
  let badgeColor = "green";
  if (v.is_current_lease) {
    badge = zh ? "★当前" : "★active";
    badgeColor = "cyan";
  } else if (v.status !== "active") {
    badge = zh ? "冷却中" : "cooldown";
    badgeColor = "gray";
  } else if (v.is_pinned_by_me) {
    badge = zh ? "已绑定" : "pinned";
    badgeColor = "blue";
  }

  const quota = v.quota_known
    ? `5h ${fmtPct(v.window_5h_pct)} / ${zh ? "周" : "7d"} ${fmtPct(v.window_7d_pct)}`
    : zh
      ? "额度检测中"
      : "probing";

  const scope = v.visibility === "invite_only" ? (zh ? "私有" : "private") : (zh ? "共享" : "shared");
  const statusText =
    v.status !== "active"
      ? `${scope} · ${zh ? "暂不可用" : "cooling"}`
      : onlineCount > 0
        ? `${scope} · ${zh ? `${onlineCount} 台在线` : `${onlineCount} online`}`
        : `${scope} · ${zh ? "空闲" : "idle"}`;

  return {
    badge,
    badgeColor,
    title: v.account_code,
    quota,
    statusText,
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
      label: isActive
        ? zh
          ? "▶ 用当前云端号启动 agy 命令行"
          : "▶ Start agy CLI with current cloud seat"
        : zh
          ? "▶ 用云端号启动 agy 命令行（自动选高额度）"
          : "▶ Start agy CLI with cloud seat (auto highest quota)",
      hint: zh ? "仅本次终端走云端，退出自动还原" : "this CLI session only, auto-restores on exit",
      accent: "green",
    },
  ];

  if (isActive) {
    items.push(
      {
        kind: "action",
        id: "switch-auto",
        label: zh ? "↻ 换一个额度更高的云端账号" : "↻ Switch to a higher-quota cloud account",
        hint: zh ? "立即切换并刷新" : "switch now",
        accent: "yellow",
      },
      {
        kind: "action",
        id: "release",
        label: zh ? "↩ 退出云端坐席，恢复我自己的个人号" : "↩ Exit cloud seat & restore personal account",
        hint: zh ? "释放占位并还原登录" : "release & restore",
        accent: "red",
      },
    );
  }

  const geminiVehicles = (hall?.vehicles ?? [])
    .filter((v) => v.provider.toLowerCase() === "gemini")
    .sort((a, b) => {
      if (a.is_current_lease !== b.is_current_lease) return a.is_current_lease ? -1 : 1;
      const aActive = a.status === "active" ? 1 : 0;
      const bActive = b.status === "active" ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return (b.window_5h_pct ?? -1) - (a.window_5h_pct ?? -1);
    });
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
      setBusyMsg(zh ? `正在切换到 ${targetAccount}...` : `Switching to ${targetAccount}...`);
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
            ? `✓ 已切换到云端账号 ${switched.account_code}`
            : `当前已在使用最高额度账号 ${switched.account_code}`,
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
    setBusyMsg(zh ? "正在退出云端坐席并恢复个人号..." : "Releasing cloud seat...");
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
      setNotice(zh ? "✓ 已退出云端坐席，恢复为你的本地个人号" : "✓ Cloud seat exited and personal account restored");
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

    if (input === "w" && cur.kind === "vehicle") {
      void executeSwitch(cur.vehicle.account_code);
      return;
    }
    if (key.return) {
      if (cur.kind === "action") {
        if (cur.id === "start-cli") {
          onLaunch({ client: "cli", projectPath, restoreOnExit: true });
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
  const vehicleStartIdx = items.findIndex((it) => it.kind === "vehicle");

  return (
    <Box flexDirection="column">
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} paddingY={0}>
        <Box justifyContent="space-between">
          <Box gap={1}>
            <Text bold color="cyan">☁ Antigravity CLI · {zh ? "云端坐席" : "Cloud Seat"}</Text>
          </Box>
          <Text dimColor>{userName}</Text>
        </Box>

        <Box marginTop={0} gap={1}>
          <Text dimColor>{zh ? "当前模式:" : "Mode:"}</Text>
          {activeLease ? (
            <Text color="green" bold>
              {zh
                ? `☁ 云端坐席已就绪（${activeLease.account_code || `account#${activeLease.account_id}`}）`
                : `☁ Cloud Seat Ready (${activeLease.account_code || `account#${activeLease.account_id}`})`}
            </Text>
          ) : (
            <Text color="yellow">
              {zh ? "👤 本地默认模式（未启用云端坐席）" : "👤 Local Default (cloud seat inactive)"}
            </Text>
          )}
        </Box>
        <Box>
          <Text dimColor>
            {zh
              ? "提示：这里仅控制命令行 agy，退出即还原原账号；桌面版请在 Tako Switch 里切换"
              : "CLI only: exits restore your personal account; use Tako Switch for desktop app"}
          </Text>
        </Box>

        <Divider color="cyan" />

        {loading && !hall && !status ? (
          <Box paddingLeft={1} paddingY={1}>
            <Text color="yellow">⏳ {zh ? "正在查询云端账号与实时额度..." : "Loading cloud accounts..."}</Text>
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

              const row = formatSeatVehicleRow(item.vehicle, zh);
              return (
                <React.Fragment key={item.vehicle.account_code}>
                  {idx === vehicleStartIdx && (
                    <Box marginTop={1} paddingLeft={1}>
                      <Text dimColor bold>
                        {zh
                          ? "── 可选云端账号（回车用该号启动 agy CLI · w 设为当前号）──"
                          : "── Cloud Accounts (Enter launch agy CLI · w switch) ──"}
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
                    <Text dimColor>{row.statusText}</Text>
                  </Box>
                </React.Fragment>
              );
            })}

            {vehicleStartIdx === -1 && !loading && (
              <Box marginTop={1} paddingLeft={1}>
                <Text dimColor>
                  {zh
                    ? "当前暂无手动列表，直接按回车自动分配最高可用额度账号启动 agy CLI"
                    : "Press Enter above to auto-pick the highest-quota account for agy CLI"}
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
        <Text dimColor bold>w</Text><Text dimColor>{zh ? "切换此号" : "switch"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>r</Text><Text dimColor>{zh ? "刷新" : "refresh"}</Text>
        <Text dimColor>│</Text>
        <Text dimColor bold>Esc</Text><Text dimColor>{zh ? "返回" : "back"}</Text>
      </Box>
    </Box>
  );
}

/**
 * 独立启动云端坐席 TUI（供 `tako agy seat` 无参数在 TTY 下直接调用，纯 CLI 模式）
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
