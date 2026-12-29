import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, render, useInput } from "ink";
import { AGY_SKIP_PERMISSIONS_FLAG } from "../../../clients/agy";
import {
  SEAT_PURCHASE_URL,
  executeSeatRelease,
  executeSeatRestorePersonal,
  executeSeatSwitch,
  formatAgySeatSummary,
  formatSeatError,
  getCarpoolHall,
  getMySeat,
  getSavedAgySeatMode,
  inspectLocalSeatHealth,
  maybeSyncAgySeatShim,
  nextAgySeatMode,
  openExternalUrl,
  persistAgySeatMode,
  resolveMySeatSummary,
  resolveSeatCredentials,
  useSeatWhitelistAccess,
  useSeatWhitelistAccessState,
  type AgySeatMode,
  type CarpoolHallResponse,
  type LocalSeatHealth,
  type SeatStatusResponse,
} from "../../../clients/agy-seat";
import { getLocale } from "../../../i18n";
import { enterAlternateScreen, leaveAlternateScreen } from "../../../terminal-control";
import { Divider } from "./LauncherChrome";
import {
  assertSeatReleaseConfirmed,
  buildSeatMenuItems,
  resolveSeatShimSyncFeedback,
  type SeatMenuItem,
  type SeatTuiLaunchAction,
} from "./seat-menu-model";
import {
  detachAddedStdinInputListeners,
  snapshotStdinInputListeners,
  type SeatTuiStdinLike,
} from "./seat-menu-stdin";

export {
  assertSeatReleaseConfirmed,
  buildSeatMenuItems,
  detachAddedStdinInputListeners,
  resolveSeatShimSyncFeedback,
  snapshotStdinInputListeners,
  useSeatWhitelistAccess,
  useSeatWhitelistAccessState,
  type SeatMenuItem,
  type SeatTuiLaunchAction,
  type SeatTuiStdinLike,
};

export function SeatMenuView({
  gatewayUrl,
  token,
  projectPath,
  onBack,
  onLaunch,
}: {
  gatewayUrl?: string;
  token?: string;
  projectPath?: string;
  onBack: () => void;
  onLaunch: (action: SeatTuiLaunchAction) => void;
}) {
  const zh = getLocale() === "zh";
  const [mode, setMode] = useState<AgySeatMode>(() => getSavedAgySeatMode());
  const [status, setStatus] = useState<SeatStatusResponse | null>(null);
  const [hall, setHall] = useState<CarpoolHallResponse | null>(null);
  const [localHealth, setLocalHealth] = useState<LocalSeatHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);

  const creds = useMemo(() => resolveSeatCredentials({ gatewayUrl, token }), [gatewayUrl, token]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    setLocalHealth(
      inspectLocalSeatHealth({
        homeDir: creds.homeDir,
        stateDir: creds.stateDir,
        gatewayUrl: creds.gatewayUrl,
        takoToken: creds.token,
      }),
    );
    try {
      if (!creds.token) {
        setError(zh ? "未检测到 Tako API Key，请先配置凭证。" : "No Tako API key configured.");
        return;
      }
      const [st, hl] = await Promise.all([
        getMySeat(creds.gatewayUrl, creds.token).catch(() => null),
        getCarpoolHall(creds.gatewayUrl, creds.token),
      ]);
      setStatus(st);
      setHall(hl);
    } catch (err) {
      setError(formatSeatError(err));
    } finally {
      setLoading(false);
    }
  }, [creds.gatewayUrl, creds.token, zh]);

  useEffect(() => { void refresh(); }, [refresh]);

  const items = useMemo(
    () => buildSeatMenuItems(status, hall, mode, zh, localHealth),
    [status, hall, mode, zh, localHealth],
  );

  useEffect(() => {
    if (cursor >= items.length) setCursor(Math.max(0, items.length - 1));
  }, [cursor, items.length]);

  const myGem = resolveMySeatSummary(hall?.my_summary, "gemini");
  const summaryView = formatAgySeatSummary(
    {
      mode,
      loaded: !loading && hall !== null,
      totalSeats: myGem?.total_seats ?? 0,
      window5hPct: myGem?.usable_5h_pct ?? -1,
      window7dPct: myGem?.usable_7d_pct ?? -1,
      quotaKnown: Boolean(myGem && myGem.usable_5h_pct >= 0),
      devicesUsed: myGem?.monthly_devices_used ?? 0,
      deviceLimit: myGem?.monthly_devices_limit ?? 0,
    },
    zh,
  );

  const runAction = useCallback(
    async (id: SeatMenuItem["id"]) => {
      if (id === "toggle-mode") {
        const next = nextAgySeatMode(mode, true);
        setMode(next);
        persistAgySeatMode(next);
        const shimRes = maybeSyncAgySeatShim(next);
        const feedback = resolveSeatShimSyncFeedback(shimRes, zh);
        setError(feedback.error);
        setNotice(
          (next === "cloud"
            ? zh
              ? "已切换为云端坐席模式，下次在主界面启动 Antigravity 将自动领高额度席位"
              : "Switched to Cloud Seat mode"
            : next === "local"
              ? zh
                ? "已切换为本地个人号模式（启动时清空 Tako 网关变量直连本机 Google 账号）"
                : "Switched to Local Google Direct mode"
              : zh
                ? "已切换回 Tako 代理模式（走服务商按量计费网关）"
                : "Switched to Tako Proxy mode") + feedback.noticeSuffix,
        );
        return;
      }
      if (id === "start-cli") {
        onLaunch({ client: "cli", projectPath, restoreOnExit: true, args: [AGY_SKIP_PERMISSIONS_FLAG] });
        return;
      }
      if (id === "open-buy") {
        openExternalUrl(SEAT_PURCHASE_URL);
        setNotice(zh ? `已打开网页购买页：${SEAT_PURCHASE_URL}` : `Opened ${SEAT_PURCHASE_URL}`);
        return;
      }
      if (id === "switch-auto") {
        setBusy(zh ? "正在切换至更高额度节点..." : "Switching to highest-quota node...");
        setError(null);
        setNotice(null);
        try {
          const { response: switched } = await executeSeatSwitch(creds, { accountCode: "auto", autoSwitch: true });
          setNotice(
            switched.switched
              ? zh ? "已切换至当前最高额度云端节点" : "Switched to highest-quota node"
              : zh ? "当前已在最高额度节点，无需切换" : "Already on the highest-quota node",
          );
          await refresh();
        } catch (err) {
          setError(formatSeatError(err));
        } finally {
          setBusy(null);
        }
        return;
      }
      if (id === "restore-local") {
        setBusy(zh ? "正在清理残留坐席回执并恢复本地个人号..." : "Restoring local login & clearing receipt...");
        setError(null);
        setNotice(null);
        try {
          await executeSeatRestorePersonal(creds, { claimUntraced: false, forgetLease: true });
          setNotice(zh ? "已清理本地残留坐席回执并恢复个人登录态" : "Local seat receipt cleared & personal login restored");
          await refresh();
        } catch (err) {
          setError(formatSeatError(err));
        } finally {
          setBusy(null);
        }
        return;
      }
      if (id === "release") {
        setBusy(zh ? "正在归还云端坐席并恢复个人号..." : "Releasing cloud seat...");
        setError(null);
        setNotice(null);
        try {
          await executeSeatRelease(creds);
          setNotice(zh ? "已退出云端坐席并恢复本地个人号" : "Cloud seat released and local account restored");
          await refresh();
        } catch (err) {
          setError(formatSeatError(err));
        } finally {
          setBusy(null);
        }
      }
    },
    [creds, mode, onLaunch, projectPath, refresh, zh],
  );

  useInput((input, key) => {
    if (busy) return;
    if (key.escape || input === "q") { onBack(); return; }
    if (input === "r") { void refresh(); return; }
    if (input === "o") { void runAction("open-buy"); return; }
    if (key.upArrow) { setCursor((p) => (p > 0 ? p - 1 : items.length - 1)); return; }
    if (key.downArrow) { setCursor((p) => (p < items.length - 1 ? p + 1 : 0)); return; }
    if (key.return || input === " ") {
      const item = items[cursor];
      if (item) void runAction(item.id);
    }
  });

  return (
    <Box flexDirection="column" paddingX={1} paddingY={0}>
      <Box borderStyle="round" borderColor="cyan" flexDirection="column" paddingX={1}>
        <Box justifyContent="space-between">
          <Text bold color="cyan">
            {zh ? "☁ Antigravity 云端坐席（仅 CLI 模式）" : "☁ Antigravity Cloud Seat (CLI only)"}
          </Text>
          {hall?.user && (
            <Text dimColor>
              {hall.user.username} · ¥{hall.user.remain_cny.toFixed(2)}
            </Text>
          )}
        </Box>

        <Box gap={2} marginTop={0}>
          <Text color={mode === "cloud" ? "cyan" : "green"} bold>
            {summaryView.badge}
          </Text>
          <Text color={summaryView.needsPurchase ? "yellow" : undefined} dimColor={!summaryView.needsPurchase}>
            {summaryView.detail}
          </Text>
        </Box>

        <Divider color="cyan" />

        {loading && !hall ? (
          <Box paddingY={1}>
            <Text color="yellow">⏳ {zh ? "正在同步我的云端坐席状态..." : "Loading seat status..."}</Text>
          </Box>
        ) : (
          <Box flexDirection="column">
            {items.map((item, idx) => {
              const focused = idx === cursor;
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
            })}
          </Box>
        )}

        {busy && <Text color="yellow">⏳ {busy}</Text>}
        {notice && <Text color="green">✓ {notice}</Text>}
        {error && <Text color="red">✗ {error}</Text>}
        {!error && !notice && localHealth?.message && <Text color="yellow">⚠ {localHealth.message}</Text>}

        <Divider color="cyan" />
        <Box justifyContent="center" overflow="hidden">
          <Text wrap="truncate-end" dimColor>
            <Text bold>↑↓</Text> {zh ? "选择" : "select"}
            {" │ "}
            <Text bold>Enter</Text> {zh ? "执行" : "run"}
            {" │ "}
            <Text bold>o</Text> {zh ? "购席" : "buy"}
            {" │ "}
            <Text bold>r</Text> {zh ? "刷新" : "refresh"}
            {" │ "}
            <Text bold>Esc</Text> {zh ? "返回" : "back"}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

export function startSeatTui(opts?: {
  gatewayUrl?: string;
  token?: string;
  projectPath?: string;
}): Promise<SeatTuiLaunchAction | null> {
  return new Promise((resolve) => {
    let settled = false;
    let instance: ReturnType<typeof render> | null = null;
    const preExistingStdinListeners = snapshotStdinInputListeners(process.stdin);
    let altActive = enterAlternateScreen(process.stdout);
    const leaveAlt = () => {
      if (!altActive) return;
      altActive = false;
      leaveAlternateScreen(process.stdout);
    };
    const onProcessExit = () => leaveAlt();
    const cleanup = () => {
      if (settled) return;
      settled = true;
      process.off("exit", onProcessExit);
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
      instance?.clear();
      instance?.unmount();
      instance = null;
      leaveAlt();
      detachAddedStdinInputListeners(process.stdin, preExistingStdinListeners);
    };
    const onSigInt = () => { cleanup(); resolve(null); };
    const onSigTerm = () => { cleanup(); resolve(null); };
    process.once("exit", onProcessExit);
    process.once("SIGINT", onSigInt);
    process.once("SIGTERM", onSigTerm);
    instance = render(
      <SeatMenuView
        gatewayUrl={opts?.gatewayUrl}
        token={opts?.token}
        projectPath={opts?.projectPath}
        onBack={() => { cleanup(); resolve(null); }}
        onLaunch={(action) => { cleanup(); resolve(action); }}
      />,
    );
  });
}
