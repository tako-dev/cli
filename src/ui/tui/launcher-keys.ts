export type LauncherFocus = "search" | "projects" | "options";

export function nextLauncherFocus(
  current: LauncherFocus,
  reverse: boolean,
  hasOptions: boolean,
): LauncherFocus {
  const order: LauncherFocus[] = hasOptions
    ? ["projects", "options", "search"]
    : ["projects", "search"];
  const idx = order.indexOf(current);
  const base = idx >= 0 ? idx : 0;
  const delta = reverse ? -1 : 1;
  return order[(base + delta + order.length) % order.length]!;
}
