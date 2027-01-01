import { formatRestorePersonalMessage, runHeadlessAgySeatCommand } from "./headless-command";
import type { RunSeatSessionOptions } from "./runner";

export { findDesktopAntigravityBinary, formatSeatError, type SeatClientKind } from "./cli-args";
export { formatRestorePersonalMessage };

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
    return runHeadlessAgySeatCommand(nextArgs, opts);
  }

  return runHeadlessAgySeatCommand(rawArgs, opts);
}
