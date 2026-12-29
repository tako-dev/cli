const SEAT_TUI_STDIN_EVENTS = ["data", "readable", "keypress"] as const;

type StdinListenerFn = ((...args: unknown[]) => void) & { listener?: (...args: unknown[]) => void };

export interface SeatTuiStdinLike {
  isTTY?: boolean;
  rawListeners?: (event: string) => unknown[];
  listeners?: (event: string) => unknown[];
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  setRawMode?: (mode: boolean) => unknown;
  pause?: () => unknown;
  unref?: () => unknown;
}

export function snapshotStdinInputListeners(
  stdin: SeatTuiStdinLike = process.stdin,
): Map<string, Set<(...args: unknown[]) => void>> {
  const snapshot = new Map<string, Set<(...args: unknown[]) => void>>();
  for (const ev of SEAT_TUI_STDIN_EVENTS) {
    const raw =
      typeof stdin.rawListeners === "function"
        ? stdin.rawListeners(ev)
        : typeof stdin.listeners === "function"
          ? stdin.listeners(ev)
          : [];
    const set = new Set<(...args: unknown[]) => void>();
    for (const item of raw) {
      if (typeof item === "function") {
        const fn = item as StdinListenerFn;
        set.add(fn);
        if (typeof fn.listener === "function") set.add(fn.listener);
      }
    }
    snapshot.set(ev, set);
  }
  return snapshot;
}

export function detachAddedStdinInputListeners(
  stdin: SeatTuiStdinLike,
  before: ReadonlyMap<string, ReadonlySet<(...args: unknown[]) => void>>,
): void {
  try {
    // Remove only named input listeners added while this TUI was mounted so Bun's internal
    // "resume" listener stays intact across subsequent PTY reads.
    for (const ev of SEAT_TUI_STDIN_EVENTS) {
      const prev = before.get(ev);
      const current =
        typeof stdin.rawListeners === "function"
          ? stdin.rawListeners(ev)
          : typeof stdin.listeners === "function"
            ? stdin.listeners(ev)
            : [];
      for (const item of current) {
        if (typeof item !== "function") continue;
        const fn = item as StdinListenerFn;
        if (prev?.has(fn) || (fn.listener && prev?.has(fn.listener))) continue;
        const target = fn.listener ?? fn;
        if (typeof stdin.off === "function") stdin.off(ev, target);
        else stdin.removeListener?.(ev, target);
      }
    }
    if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
    stdin.pause?.();
    stdin.unref?.();
  } catch {
    // ignore
  }
}
