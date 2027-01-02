/**
 * UI 模块入口 — Ink 单实例路由
 */

import { startApp } from "./ink";
import { runPreLaunchSetup, handleLaunchResult } from "./shared/launch";

/**
 * 主入口
 */
export async function main(): Promise<void> {
  await runPreLaunchSetup();

  // Ink 单实例主循环（无 provider 时 LauncherView 会显示提示，不阻塞）
  while (true) {
    const result = await startApp();

    if (!result) break; // exit

    // seat-launch — Ink 已 unmount，按选定云端坐席启动 agy
    if (result.type === "seat-launch") {
      const prevCwd = process.cwd();
      try {
        if (result.projectPath) process.chdir(result.projectPath);
      } catch {
        // ignore missing directory
      }
      let seatHandoffWritten = false;
      try {
        const { runAgySeatCommand } = await import("../clients/agy-seat");
        const { AGY_SKIP_PERMISSIONS_FLAG, agySeatMenuArgs } = await import("../clients/agy");
        const seatArgs = ["start", result.client];
        if (result.accountCode) seatArgs.push("--account", result.accountCode);
        if (result.restoreOnExit) seatArgs.push("--restore-on-exit");
        if (
          result.client === "cli" &&
          Array.isArray(result.selectedOptionIds) &&
          !result.selectedOptionIds.includes("skip-permissions") &&
          !result.args?.includes(AGY_SKIP_PERMISSIONS_FLAG)
        ) {
          seatArgs.push("--no-skip-permissions");
        }
        const args = result.client === "cli" ? agySeatMenuArgs(result.args ?? []) : result.args;
        if (args?.length) seatArgs.push("--", ...args);
        await runAgySeatCommand(seatArgs, {
          interactiveLauncher: true,
          onWindowsHandoffWritten: () => {
            seatHandoffWritten = true;
          },
        });
      } catch (err) {
        const { outputError, waitForSeatErrorAck } = await import("../clients/agy-seat");
        outputError(false, err);
        await waitForSeatErrorAck({ context: "launcher" });
      } finally {
        try {
          process.chdir(prevCwd);
        } catch {
          // ignore
        }
      }
      if (seatHandoffWritten) process.exit(0);
      continue;
    }

    // launch — Ink 已 unmount，处理启动
    if (result.type !== "launch") continue;

    const shouldExit = await handleLaunchResult(result);
    if (shouldExit) process.exit(0);
    // 循环回 startApp()，重新渲染主菜单（非 Windows / 无 handoff 路径）
  }
}
