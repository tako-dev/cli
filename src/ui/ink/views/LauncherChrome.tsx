/**
 * Launcher 装饰与子区域组件（Header 徽章、配额行、参数列表、底部快捷键栏）
 */
import React from "react";
import { Box, Text, useStdout } from "ink";
import type { LaunchOption } from "../../../clients";
import type { Provider } from "../../../providers/types";
import type { OfficialQuota } from "../../../quota";
import { apiErrorText } from "../../../api-error";
import { getGroupSelection } from "../../shared/launch-options";
import type { OptionRow } from "../../shared/types";
import type { LauncherClientData } from "../../shared/types";
import type { LauncherFocus } from "../launcher-keys";
import { formatAgySeatSummary, type AgySeatMode, type AgySeatModeState } from "../../../clients/agy-seat/mode";
import { getDisplayWidth } from "../../../utils/display-width";

export interface LauncherLayout {
  compactTabs: boolean;
  maxProjects: number;
  searchBoxVisible: boolean;
}

export function computeLauncherLayout(opts: {
  rows: number;
  columns: number;
  optionRowCount: number;
  hasProviders: boolean;
  showInstallBanner: boolean;
  hasSeatNotice: boolean;
}): LauncherLayout {
  const rows = Math.max(10, opts.rows || 24);
  const columns = Math.max(40, opts.columns || 80);
  const compactTabs = rows <= 22 || columns < 88;
  const searchBoxVisible = rows >= 16;
  const fixedRows =
    2 + // outer round border (top + bottom)
    1 + // header
    (opts.hasProviders ? 0 : (rows <= 22 ? 1 : 2)) +
    (compactTabs ? 2 : 5) + // tabs + divider
    (opts.showInstallBanner ? 1 : 0) +
    (searchBoxVisible ? 1 : 0) +
    (opts.optionRowCount > 0 ? 1 + opts.optionRowCount + (opts.hasSeatNotice ? 1 : 0) : 0) +
    1 + // footer
    1; // keep total height <= rows - 1
  return { compactTabs, maxProjects: Math.max(1, rows - fixedRows), searchBoxVisible };
}

export function sliceVisibleProjects<T>(
  projects: readonly T[],
  projectIdx: number,
  maxProjects: number,
): { start: number; items: T[] } {
  const limit = Math.max(1, maxProjects);
  if (projects.length <= limit) return { start: 0, items: [...projects] };
  const start = Math.max(0, Math.min(projectIdx - limit + 1, projects.length - limit));
  return { start, items: projects.slice(start, start + limit) };
}

export interface LauncherFooterItem {
  id: string;
  key: string;
  label: string;
  priority: number;
  color?: string;
}

export function buildLauncherFooterItems(opts: {
  focus: LauncherFocus;
  resumeUnsupported: boolean;
  agyModeActive?: boolean;
  showProvider?: boolean;
  seatAllowed?: boolean;
  seatCloudActive?: boolean;
  zh: boolean;
}): LauncherFooterItem[] {
  const { focus, resumeUnsupported, agyModeActive = false, showProvider = true, seatAllowed = false, seatCloudActive = false, zh } = opts;
  if (focus === "search") {
    return [
      { id: "sel", key: "↑↓", label: zh ? "选择" : "select", priority: 1 },
      { id: "ent", key: "Enter", label: resumeUnsupported ? (zh ? "查看" : "open") : (zh ? "续接" : "resume"), priority: 1 },
      { id: "det", key: "→", label: zh ? "详情" : "details", priority: 2 },
      { id: "tab", key: "Tab", label: zh ? "切区" : "zone", priority: 2 },
      { id: "esc", key: "Esc", label: zh ? "返回" : "back", priority: 1 },
    ];
  }
  if (focus === "options") {
    const items: LauncherFooterItem[] = [
      { id: "spc", key: "Space", label: zh ? "开关" : "toggle", priority: 1 },
      { id: "ent", key: "Enter", label: zh ? "启动" : "launch", priority: 1 },
      { id: "tab", key: "Tab", label: zh ? "切区" : "zone", priority: 2 },
      { id: "sch", key: "/", label: zh ? "搜会话" : "sessions", priority: 3 },
    ];
    if (!agyModeActive) items.push({ id: "mdl", key: "m", label: zh ? "模型" : "model", priority: 3 });
    if (showProvider) items.push({ id: "prv", key: "p", label: zh ? "服务商" : "provider", priority: 3 });
    if (agyModeActive) {
      items.push({ id: "mod", key: "e", label: zh ? "切模式" : "mode", priority: 2, color: "cyan" });
      if (seatAllowed && seatCloudActive) {
        items.push({ id: "buy", key: "o", label: zh ? "购席" : "buy", priority: 2, color: "cyan" });
      }
    }
    items.push(
      { id: "ver", key: "v", label: zh ? "版本" : "version", priority: 4 },
      { id: "q", key: "q", label: zh ? "退出" : "quit", priority: 1 },
    );
    return items;
  }
  const items: LauncherFooterItem[] = [
    { id: "ent", key: "Enter", label: zh ? "启动" : "launch", priority: 1 },
    { id: "tab", key: "Tab", label: zh ? "切区" : "zone", priority: 2 },
    { id: "sch", key: "/", label: zh ? "搜会话" : "sessions", priority: 2 },
    { id: "tol", key: "←→", label: zh ? "工具" : "tool", priority: 2 },
    { id: "mdl", key: "m", label: zh ? "模型" : "model", priority: 4 },
  ];
  if (showProvider) items.push({ id: "prv", key: "p", label: zh ? "服务商" : "provider", priority: 4 });
  if (agyModeActive) {
    items.push({ id: "mod", key: "e", label: zh ? "切模式" : "mode", priority: 3, color: "cyan" });
    if (seatAllowed && seatCloudActive) {
      items.push({ id: "buy", key: "o", label: zh ? "购席" : "buy", priority: 3, color: "cyan" });
    }
  }
  items.push(
    { id: "ver", key: "v", label: zh ? "版本" : "version", priority: 5 },
    { id: "agt", key: "a", label: "agent", priority: 5 },
    { id: "sts", key: "s", label: zh ? "统计" : "stats", priority: 5 },
    { id: "q", key: "q", label: zh ? "退出" : "quit", priority: 1 },
  );
  return items;
}

export function selectLauncherFooterItems(
  items: LauncherFooterItem[],
  columns: number,
): { selected: LauncherFooterItem[]; separator: string } {
  const maxWidth = Math.max(20, (columns || 80) - 4);
  const sep = maxWidth >= 68 ? " │ " : "│";
  const sepWidth = getDisplayWidth(sep);
  const indexed = items.map((item, idx) => ({
    item,
    idx,
    width: getDisplayWidth(`${item.key} ${item.label}`),
  }));
  const byPriority = [...indexed].sort((a, b) => a.item.priority - b.item.priority || a.idx - b.idx);
  const chosen = new Set<number>();
  let used = 0;
  for (const entry of byPriority) {
    const extra = chosen.size === 0 ? entry.width : sepWidth + entry.width;
    if (chosen.size === 0 || used + extra <= maxWidth) {
      chosen.add(entry.idx);
      used += extra;
    }
  }
  return {
    selected: indexed.filter((entry) => chosen.has(entry.idx)).map((entry) => entry.item),
    separator: sep,
  };
}

export const CLIENT_STYLE: Record<string, { icon: string; color: string }> = {
  "claude-code": { icon: "✦", color: "yellow" },
  codex:         { icon: "◈", color: "blue" },
  agy:           { icon: "▲", color: "green" },
  grok:          { icon: "✶", color: "white" },
  pi:            { icon: "π", color: "magenta" },
  "pi-web":      { icon: "◎", color: "magenta" },
};
export const DEFAULT_STYLE = { icon: "▪", color: "white" };

export function useTerminalSize(): { columns: number; rows: number } {
  const { stdout } = useStdout();
  const [size, setSize] = React.useState<{ columns: number; rows: number }>(() => ({
    columns: stdout.columns || 80,
    rows: stdout.rows || 24,
  }));
  React.useEffect(() => {
    const onResize = () => {
      const columns = stdout.columns || 80;
      const rows = stdout.rows || 24;
      setSize((prev) => (prev.columns === columns && prev.rows === rows ? prev : { columns, rows }));
    };
    onResize();
    if (typeof stdout.on === "function") {
      stdout.on("resize", onResize);
      return () => {
        if (typeof stdout.off === "function") stdout.off("resize", onResize);
      };
    }
    return undefined;
  }, [stdout]);
  return size;
}

export function Divider({ color }: { color?: string }) {
  const { columns } = useTerminalSize();
  const w = Math.max(columns - 6, 20);
  return <Box marginY={0}><Text dimColor color={color}>{"─".repeat(w)}</Text></Box>;
}

function remainColor(remainPct: number): string {
  return remainPct > 30 ? "green" : remainPct > 10 ? "yellow" : "red";
}

function balanceColor(balanceUsd: number): string {
  return balanceUsd > 5 ? "green" : balanceUsd > 1 ? "yellow" : "red";
}

export function ProviderBadge({ provider, agyMode, zh }: { provider: Provider | undefined; agyMode?: AgySeatMode; zh: boolean }) {
  if (agyMode === "cloud") {
    return <Text color="cyan" bold wrap="truncate-end">☁ {zh ? "云端坐席" : "Cloud Seat"}</Text>;
  }
  if (agyMode === "local") {
    return <Text color="green" wrap="truncate-end">👤 {zh ? "本地个人号" : "Local Google"}</Text>;
  }
  if (!provider) {
    return <Text color="yellow" wrap="truncate-end">⚠ {zh ? "未绑定" : "no provider"}</Text>;
  }
  const TYPE_LABELS: Record<string, { zh: string; en: string; color: string; icon: string }> = {
    "tako":                  { zh: "Tako 代理",     en: "Tako Proxy",      color: "cyan",    icon: "🐙" },
    "claude-subscription":   { zh: "Claude 官方",   en: "Claude Official", color: "yellow",  icon: "✦"  },
    "codex-subscription":    { zh: "Codex 官方",    en: "Codex Official",  color: "blue",    icon: "◈"  },
    "anthropic":             { zh: "Anthropic 直连", en: "Anthropic Direct", color: "yellow", icon: "✦"  },
    "deepseek":              { zh: "DeepSeek",      en: "DeepSeek",        color: "magenta", icon: "◇"  },
    "xiaomi":                { zh: "小米 MiMo",     en: "Xiaomi MiMo",     color: "yellow",  icon: "🟠" },
    "custom":                { zh: "自定义",        en: "Custom",          color: "gray",    icon: "▪"  },
  };
  const meta = TYPE_LABELS[provider.type] ?? TYPE_LABELS.custom;
  const label = zh ? meta.zh : meta.en;
  let email = provider.email ?? "";
  if (email.length > 0) {
    const [local, domain] = email.split("@");
    if (local && domain) email = local.length > 14 ? `${local.slice(0, 12)}…@${domain}` : email;
  }
  return (
    <Text wrap="truncate-end">
      <Text color={meta.color}>{meta.icon} {label}</Text>
      {email && <Text dimColor> · {email}</Text>}
    </Text>
  );
}

export function QuotaLine({ quota, zh }: { quota: OfficialQuota; zh: boolean }) {
  if (quota.status === "unsupported") return null;

  if (quota.status === "error") {
    return <Text dimColor wrap="truncate-end">💰 {apiErrorText(quota.hint, zh ? "用量获取失败" : "quota unavailable")}</Text>;
  }

  if (quota.provider === "tako") {
    const hasLimits = !!(quota.primary?.costLimit || quota.secondary?.costLimit || quota.daily?.costLimit);
    if (!hasLimits) {
      if (typeof quota.balanceUsd === "number" && Number.isFinite(quota.balanceUsd)) {
        const safe = Math.max(0, quota.balanceUsd);
        return (
          <Text dimColor wrap="truncate-end">
            💰 {zh ? "余额" : "Balance"}: <Text color={balanceColor(safe)}>${safe.toFixed(2)}</Text>
          </Text>
        );
      }
      const slot = quota.daily ?? quota.primary ?? quota.secondary;
      if (!slot) return null;
      const used = slot.costUsed ?? 0;
      return (
        <Text dimColor wrap="truncate-end">
          💰 {zh ? "今日" : "Today"}: <Text color="green">${used.toFixed(2)}</Text>
        </Text>
      );
    }
  }

  const labelOf = (mins: number | undefined, fallbackH: number, fallbackD?: number): string => {
    if (mins && mins >= 1440) return `${Math.round(mins / 1440)}d`;
    if (mins) return `${Math.round(mins / 60)}h`;
    return fallbackD ? `${fallbackD}d` : `${fallbackH}h`;
  };
  const remainOf = (usedPct: number) => Math.max(0, Math.min(100, 100 - Math.round(usedPct)));

  const parts: React.ReactNode[] = [];
  const pushChunk = (key: string, label: string, usedPct: number) => {
    if (parts.length) parts.push(<Text key={`sep-${key}`} dimColor> · </Text>);
    const remain = remainOf(usedPct);
    parts.push(
      <React.Fragment key={key}>
        {`${label} 剩 `}<Text color={remainColor(remain)}>{remain}%</Text>
      </React.Fragment>,
    );
  };

  if (quota.primary) pushChunk("primary", labelOf(quota.primary.windowMinutes, 5), quota.primary.usedPct);
  if (quota.secondary) pushChunk("secondary", labelOf(quota.secondary.windowMinutes, 24, 7), quota.secondary.usedPct);
  if (quota.modelLimits?.opus) pushChunk("opus", "opus", quota.modelLimits.opus.usedPct);

  if (!parts.length) return null;
  return <Text dimColor wrap="truncate-end">💰 {parts}</Text>;
}

export function LauncherClientTabs({
  clients,
  clientIdx,
  color,
  showInstallBanner,
  installing,
  clientName,
  compact = false,
  zh,
}: {
  clients: LauncherClientData[];
  clientIdx: number;
  color: string;
  showInstallBanner: boolean;
  installing: boolean;
  clientName: string;
  compact?: boolean;
  zh: boolean;
}) {
  return (
    <>
      {compact ? (
        <Box marginTop={0} justifyContent="center" overflow="hidden">
          <Text wrap="truncate-end">
            <Text dimColor>‹ </Text>
            {clients.map((cd, i) => {
              const s = CLIENT_STYLE[cd.client.id] || DEFAULT_STYLE;
              const active = i === clientIdx;
              const label = cd.client.id === "agy" ? "agy" : cd.client.name;
              return (
                <React.Fragment key={cd.client.id}>
                  {i > 0 && <Text dimColor>{"  "}</Text>}
                  {active ? (
                    <Text color={s.color} bold>[{s.icon} {label}]</Text>
                  ) : (
                    <Text dimColor>{s.icon} {label}</Text>
                  )}
                </React.Fragment>
              );
            })}
            <Text dimColor> ›</Text>
          </Text>
        </Box>
      ) : (
        <Box marginTop={1} gap={1} justifyContent="center" overflow="hidden">
          <Text dimColor>‹</Text>
          {clients.map((cd, i) => {
            const s = CLIENT_STYLE[cd.client.id] || DEFAULT_STYLE;
            const active = i === clientIdx;
            return active ? (
              <Box key={cd.client.id} borderStyle="bold" borderColor={s.color} paddingX={1}>
                <Text color={s.color} bold wrap="truncate-end">{s.icon} {cd.client.name}</Text>
              </Box>
            ) : (
              <Box key={cd.client.id} borderStyle="single" borderColor="gray" paddingX={1}>
                <Text dimColor wrap="truncate-end">{s.icon} {cd.client.name}</Text>
              </Box>
            );
          })}
          <Text dimColor>›</Text>
        </Box>
      )}
      <Divider color={color} />
      {showInstallBanner && (
        <Box paddingLeft={1} overflow="hidden">
          {installing ? (
            <Text color="yellow" wrap="truncate-end">
              ⏳ {zh ? `正在安装 ${clientName}...` : `Installing ${clientName}...`}
            </Text>
          ) : (
            <Text color="yellow" wrap="truncate-end">
              ⚠ {zh
                ? `尚未安装 ${clientName} — 按 i 或直接回车一键安装`
                : `${clientName} is not installed — press i or Enter to install`}
            </Text>
          )}
        </Box>
      )}
    </>
  );
}

export function LauncherOptionsSection({
  optionRows,
  options,
  enabled,
  focusedArea,
  optionIdx,
  color,
  currentProv,
  provName,
  agySeat,
  zh,
}: {
  optionRows: OptionRow[];
  options: LaunchOption[];
  enabled: Set<string>;
  focusedArea: boolean;
  optionIdx: number;
  color: string;
  currentProv: Provider | undefined;
  provName: string;
  agySeat?: AgySeatModeState;
  zh: boolean;
}) {
  return (
    <>
      <Divider color={color} />
      {optionRows.map((row, idx) => {
        const focused = focusedArea && idx === optionIdx;
        if (row.kind === "flag") {
          const opt = row.opt;
          const on = enabled.has(opt.id);
          return (
            <Box key={opt.id} paddingLeft={1} height={1} overflow="hidden">
              <Box flexGrow={1} gap={1} overflow="hidden">
                <Text color={focused ? color : undefined} bold={focused}>
                  {focused ? "▸" : " "}
                </Text>
                <Text color={on ? color : undefined} bold={on}>{on ? "◉" : "○"}</Text>
                <Text bold={focused} color={focused ? color : undefined} wrap="truncate-end">
                  {opt.label[zh ? "zh" : "en"] || opt.label.en}
                </Text>
                {(on || focused) && <Text dimColor wrap="truncate-end">{opt.flag}</Text>}
              </Box>
              {focused && (
                <Box flexShrink={1} marginLeft={1} overflow="hidden">
                  <Text dimColor wrap="truncate-end">{opt.description[zh ? "zh" : "en"] || opt.description.en}</Text>
                </Box>
              )}
            </Box>
          );
        }
        if (row.kind === "group") {
          const isNativeAgyModel = row.group === "model" && Boolean(agySeat && agySeat.mode !== "proxy");
          const cur = getGroupSelection(options, enabled, row.group);
          const curLabel = isNativeAgyModel
            ? (zh ? "跟随 agy 原生配置" : "Follow agy native")
            : cur ? cur.shortLabel : (zh ? "默认" : "Default");
          return (
            <Box key={`group-${row.group}`} paddingLeft={1} height={1} overflow="hidden">
              <Box flexGrow={1} gap={1} overflow="hidden">
                <Text color={focused ? color : undefined} bold={focused}>
                  {focused ? "▸" : " "}
                </Text>
                <Text bold={focused} color={focused ? color : undefined} wrap="truncate-end">
                  {row.title}:
                </Text>
                <Text color={!isNativeAgyModel && cur ? color : undefined} dimColor={isNativeAgyModel} wrap="truncate-end">
                  {curLabel}
                </Text>
                {!isNativeAgyModel && <Text dimColor>›</Text>}
              </Box>
              {focused && (
                <Box flexShrink={1} marginLeft={1} overflow="hidden">
                  <Text dimColor wrap="truncate-end">
                    {isNativeAgyModel
                      ? (zh ? "在 agy 内用 /model 切换" : "Use /model in agy")
                      : (zh ? "Enter 进入选择" : "Enter to pick")}
                  </Text>
                </Box>
              )}
            </Box>
          );
        }
        if (row.kind === "seat-mode" && agySeat) {
          const view = formatAgySeatSummary(agySeat, zh);
          const isCloud = agySeat.mode === "cloud";
          const badgeColor = view.needsPurchase ? "yellow" : isCloud ? "cyan" : agySeat.mode === "local" ? "green" : "magenta";
          return (
            <Box key="seat-mode-entry" flexDirection="column" overflow="hidden">
              <Box paddingLeft={1} height={1} overflow="hidden" justifyContent="space-between">
                <Box gap={1} overflow="hidden" flexShrink={1} height={1}>
                  <Text color={focused ? badgeColor : undefined} bold={focused}>
                    {focused ? "▸" : " "}
                  </Text>
                  <Text bold={focused} color={focused ? badgeColor : undefined} wrap="truncate-end">
                    {row.title}:
                  </Text>
                  <Text color={badgeColor} bold={isCloud || focused} wrap="truncate-end">
                    {view.badge}
                  </Text>
                  <Text dimColor>⇄</Text>
                </Box>
                <Box flexShrink={1} marginLeft={1} height={1} overflow="hidden">
                  <Text color={view.needsPurchase ? "yellow" : undefined} dimColor={!view.needsPurchase} wrap="truncate-end">
                    {view.detail}
                  </Text>
                </Box>
              </Box>
              {agySeat.notice && (
                <Box paddingLeft={3} height={1} overflow="hidden">
                  <Text color="yellow" wrap="truncate-end">{agySeat.notice}</Text>
                </Box>
              )}
            </Box>
          );
        }
        return (
          <Box key="provider-entry" paddingLeft={1} height={1} overflow="hidden">
            <Box flexGrow={1} gap={1} overflow="hidden">
              <Text color={focused ? color : undefined} bold={focused}>
                {focused ? "▸" : " "}
              </Text>
              <Text bold={focused} color={focused ? color : undefined}>
                {row.title}:
              </Text>
              <Text color={currentProv ? color : "yellow"} wrap="truncate-end">
                {currentProv ? provName : (zh ? "未配置" : "Not set")}
              </Text>
              <Text color="yellow">★</Text>
              <Text dimColor>›</Text>
            </Box>
            {focused && (
              <Box flexShrink={1} marginLeft={1} overflow="hidden">
                <Text dimColor wrap="truncate-end">{zh ? "Enter 切换或管理" : "Enter to switch / manage"}</Text>
              </Box>
            )}
          </Box>
        );
      })}
    </>
  );
}

export function LauncherFooter({
  focus,
  resumeUnsupported,
  agyModeActive = false,
  showProvider = true,
  seatAllowed = false,
  seatCloudActive = false,
  zh,
}: {
  focus: LauncherFocus;
  resumeUnsupported: boolean;
  agyModeActive?: boolean;
  showProvider?: boolean;
  seatAllowed?: boolean;
  seatCloudActive?: boolean;
  zh: boolean;
}) {
  const { columns } = useTerminalSize();
  const allItems = buildLauncherFooterItems({
    focus, resumeUnsupported, agyModeActive, showProvider, seatAllowed, seatCloudActive, zh,
  });
  const { selected, separator } = selectLauncherFooterItems(allItems, columns);

  return (
    <Box paddingX={1} marginTop={0} justifyContent="center" overflow="hidden">
      <Text wrap="truncate-end" dimColor>
        {selected.map((item, idx) => (
          <React.Fragment key={item.id}>
            {idx > 0 && <Text dimColor>{separator}</Text>}
            <Text bold color={item.color} dimColor={!item.color}>{item.key}</Text>
            <Text color={item.color} dimColor={!item.color}> {item.label}</Text>
          </React.Fragment>
        ))}
      </Text>
    </Box>
  );
}
