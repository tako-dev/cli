import type { LauncherFocus } from "../launcher-keys";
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
    2 +
    1 +
    (opts.hasProviders ? 0 : (rows <= 22 ? 1 : 2)) +
    (compactTabs ? 2 : 5) +
    (opts.showInstallBanner ? 1 : 0) +
    (searchBoxVisible ? 1 : 0) +
    (opts.optionRowCount > 0 ? 1 + opts.optionRowCount + (opts.hasSeatNotice ? 1 : 0) : 0) +
    1 +
    1;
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
