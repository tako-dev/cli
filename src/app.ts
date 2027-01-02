// 导入客户端（自动注册）
import "./clients";

// 导入模块
import { checkAndUpdate, runUpdateCommand, repairWindowsWrapperIfStale } from "./updater";
import { getClient } from "./clients/base";
import { launchClientUnified } from "./launcher";
import { t } from "./i18n";
import { track, identify, shutdown } from "./analytics";
import { statusLineCommand, injectStatusLineConfig, injectAgyStatusLineConfig } from "./statusline";
import { runTakoMcpServer, injectAgyMcpConfig } from "./mcp";
import { syncAgyFeedbackPreset, runAgyFeedbackCommand } from "./clients/agy-feedback-toggle";
import { selectProviderForClient } from "./ui/providers";
import { buildPassthroughArgs } from "./quick-launch-args";
import { loadCatalog, refreshCatalog } from "./models";
import { getGeminiRetiredMessage, updateAgyClient } from "./installer";
import { listAvailableVersions, installAtVersion, getInstalledVersion } from "./installer-versions";
import { IS_DEV } from "./config";

const VERSION = process.env.VERSION || "dev";
const STARTUP_AUTO_UPDATE_ENABLED = true;

type UiMain = () => Promise<void>;

function isEnvTruthy(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

export function shouldRunStartupUpdate(
  isDev: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!STARTUP_AUTO_UPDATE_ENABLED || isDev) return false;
  if (isEnvTruthy(env.TAKO_NO_UPDATE) || isEnvTruthy(env.TAKO_SKIP_UPDATE)) return false;
  return true;
}

/** Official install lives at ~/.tako/cli/node_modules/tako-cli/. Sidecars like tako2 must not self-update. */
export function isOfficialCliEntry(entryPath: string): boolean {
  return entryPath.replace(/\\/g, "/").includes("/cli/node_modules/tako-cli/");
}

async function maybeStartupUpdate(
  isDev: boolean,
  opts?: { spawnBackgroundRefresh?: boolean; skipUpdate?: boolean },
): Promise<void> {
  if (opts?.skipUpdate) return;
  if (!shouldRunStartupUpdate(isDev)) return;
  if (!isOfficialCliEntry(process.argv[1] ?? "")) return;
  await checkAndUpdate(opts);
}

const SUBCOMMAND_CLIENTS: Record<string, { clientId: string; clientName: string }> = {
  agy: { clientId: "agy", clientName: "Antigravity (agy)" },
  claude: { clientId: "claude-code", clientName: "Claude Code" },
  "claude-code": { clientId: "claude-code", clientName: "Claude Code" },
  codex: { clientId: "codex", clientName: "Codex" },
  pi: { clientId: "pi", clientName: "Pi" },
  "pi-web": { clientId: "pi-web", clientName: "Pi Web" },
  grok: { clientId: "grok", clientName: "Grok Build" },
};

const FLAG_CLIENTS: ReadonlyArray<{ flag: string; clientId: string; clientName: string }> = [
  { flag: "--claude", clientId: "claude-code", clientName: "Claude Code" },
  { flag: "--codex", clientId: "codex", clientName: "Codex" },
  { flag: "--pi", clientId: "pi", clientName: "Pi" },
  { flag: "--pi-web", clientId: "pi-web", clientName: "Pi Web" },
  { flag: "--grok", clientId: "grok", clientName: "Grok Build" },
  { flag: "--agy", clientId: "agy", clientName: "Antigravity (agy)" },
];

export function extractNoUpdateFlag(args: string[]): { skipUpdate: boolean; args: string[] } {
  const sepIndex = args.indexOf("--");
  const limit = sepIndex === -1 ? args.length : sepIndex;
  let skipUpdate = false;
  const filtered: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (i < limit && args[i] === "--no-update") {
      skipUpdate = true;
      continue;
    }
    filtered.push(args[i]);
  }
  return { skipUpdate, args: filtered };
}

export function resolveQuickLaunchClient(args: string[]): {
  clientId: string;
  clientName: string;
  triggerArg: string;
  isSubcommand: boolean;
} | null {
  const first = args[0];
  if (first && Object.prototype.hasOwnProperty.call(SUBCOMMAND_CLIENTS, first)) {
    const entry = SUBCOMMAND_CLIENTS[first];
    return {
      clientId: entry.clientId,
      clientName: entry.clientName,
      triggerArg: first,
      isSubcommand: true,
    };
  }
  for (const entry of FLAG_CLIENTS) {
    if (args.includes(entry.flag)) {
      return {
        clientId: entry.clientId,
        clientName: entry.clientName,
        triggerArg: entry.flag,
        isSubcommand: false,
      };
    }
  }
  return null;
}

function showHelp() {
  console.log(`
${t("cli.version", { version: VERSION })}

${t("cli.usage")}

${t("cli.options")}
${t("cli.optionVersion")}
${t("cli.optionHelp")}

${t("cli.shortcuts")}
${t("cli.shortcutClaude")}
${t("cli.shortcutCodex")}
${t("cli.shortcutPi")}
${t("cli.shortcutPiWeb")}
${t("cli.shortcutGrok")}
${t("cli.shortcutAgy")}

Commands:
  tako update                  Update Tako CLI to the latest version
  tako update agy [--check]    Independently check/update Antigravity (agy) via Tako managed channel
  tako agy feedback [on|off]   Toggle the Antigravity progress preset in ~/.gemini/GEMINI.md (persistent)
  tako agy seat [cli|hub|ide]  Launch Antigravity via Tako Cloud Seat Mode (reuses ~/.tako/config.json)
  tako install <client>        Install AI coding tool
  tako quota                   Print Tako quota as JSON
  tako agent [--model X]       Start agent mode
  tako sessions [search]       Search and resume native sessions
  tako plugin <sync|list>      Sync Tako MCP, skills & hooks across local CLI/IDE clients
  tako mesh <list|status|mcp>  Local cross-client AI Session Mesh & Remote Hub uplink
  tako skill list              List available skills
  tako skill install <name>    Install skill to current project
  tako models [--refresh]      List models exposed by Tako providers

${t("cli.examples")}
${t("cli.exampleInteractive")}
${t("cli.exampleClaude")}
${t("cli.exampleClaudeModel")}
${t("cli.exampleCodex")}
${t("cli.examplePi")}
${t("cli.examplePiWeb")}
${t("cli.exampleGrok")}
${t("cli.exampleAgy")}
`);
}

/**
 * tako install <client> [version]
 *  - 仅 client：列出该 client 对应 npm 包的所有版本（标记当前安装版本）
 *  - client+version：安装指定版本到 TOOLS_DIR/<client>
 */
async function runInstallCommand(rest: string[]): Promise<void> {
  const [clientId, version] = rest;
  if (!clientId) {
    console.error("用法: tako install <client> [version]");
    console.error("  tako install claude-code              # 列出所有可用版本");
    console.error("  tako install claude-code 1.0.5        # 安装指定版本");
    process.exit(1);
  }
  if (clientId === "gemini") {
    console.error(getGeminiRetiredMessage());
    process.exit(1);
  }
  const client = getClient(clientId);
  if (!client) {
    console.error(`未知 client: ${clientId}`);
    process.exit(1);
  }

  if (client.install === "system") {
    if (!version && !client.oneClickInstall) {
      const current = await getInstalledVersion(client);
      console.log(`${client.name} 使用官方系统安装，不走 npm。`);
      console.log(current ? `当前版本: ${current}` : "未安装");
      console.log(`安装/更新最新: tako install ${clientId} latest`);
      console.log(`安装指定版本: tako install ${clientId} 0.2.93`);
      return;
    }
    const targetVersion = version || "latest";
    console.log(`正在安装 ${client.name}${targetVersion === "latest" ? "" : `@${targetVersion}`}...`);
    try {
      await installAtVersion(client, targetVersion);
      const current = await getInstalledVersion(client);
      console.log(`✓ ${client.name} 已就绪${current ? `（${current}）` : ""}`);
    } catch (e) {
      console.error("安装失败:", (e as Error).message);
      process.exit(1);
    }
    return;
  }

  if (!version) {
    try {
      const versions = await listAvailableVersions(client.package);
      const current = await getInstalledVersion(client);
      const top = versions.slice(0, 30);
      console.log(`${client.name} (${client.package}) 最近 ${top.length} 个版本：`);
      for (const v of top) {
        const marker = v.version === current ? " ← 当前" : "";
        const publishedAt = v.publishedAt ? `  ${v.publishedAt.slice(0, 10)}` : "";
        console.log(`  ${v.version}${publishedAt}${marker}`);
      }
      console.log(`\n安装：tako install ${clientId} <version>`);
    } catch (e) {
      console.error("获取版本列表失败:", (e as Error).message);
      process.exit(1);
    }
    return;
  }

  console.log(`正在安装 ${client.package}@${version} 到 ${client.id}...`);
  try {
    await installAtVersion(client, version);
    console.log(`✓ ${client.name} 已切换到 ${version}`);
  } catch (e) {
    console.error("安装失败:", (e as Error).message);
    process.exit(1);
  }
}

/**
 * 快捷启动（--claude, --codex, --pi, --pi-web, --grok, --agy）
 * 自动选 Provider，不弹交互式菜单
 */
async function quickLaunch(
  clientId: string,
  clientName: string,
  passthroughArgs: string[],
): Promise<void> {
  const client = getClient(clientId);
  if (!client) {
    console.error(t("cli.clientNotFound", { client: clientName }));
    process.exit(1);
  }

  const providerContext = await selectProviderForClient(clientId);
  if (!providerContext) {
    console.error("未配置可用的服务商");
    process.exit(1);
  }

  if (clientId === "agy") {
    await injectAgyStatusLineConfig().catch(() => {});
    if (process.env.TAKO_SKIP_AGY_FEEDBACK_PRESET !== "1") {
      await syncAgyFeedbackPreset().catch(() => {});
    }
    if (providerContext.type === "tako") {
      await injectAgyMcpConfig().catch(() => {});
    }
  }

  const result = await launchClientUnified(client, {
    providerContext,
    args: passthroughArgs,
    handoffOnWindows: true,
  });
  if (!result.success) {
    console.error(result.error);
    process.exit(1);
  }

  // Windows quick-launch writes a handoff script for the outer wrapper to run.
  // Exit explicitly so background analytics/stdin handles cannot keep Bun alive
  // and block the wrapper from starting Claude Code.
  process.exit(result.exitCode ?? 0);
}

export async function runCli(main: UiMain): Promise<void> {
  const { skipUpdate, args: effectiveArgs } = extractNoUpdateFlag(process.argv.slice(2));

  // statusline 命令（被 Claude Code 调用，需要快速响应）
  if (effectiveArgs[0] === "statusline") {
    loadCatalog(); // 同步加载模型目录（统计窗口大小用）
    await statusLineCommand();
    return;
  }

  // mcp-server 命令（被 agy 等客户端以 stdio JSON-RPC 模式调用，绝不可输出杂讯到 stdout）
  if (effectiveArgs[0] === "mcp-server") {
    await runTakoMcpServer();
    return;
  }

  // mesh 命令：tako mesh <mcp|list|status|whois|hook|hub-sync|daemon>
  if (effectiveArgs[0] === "mesh") {
    const { runMeshCommand } = await import("./mesh/cmd");
    const code = await runMeshCommand(effectiveArgs.slice(1));
    if (code !== 0) process.exit(code);
    return;
  }

  // plugin 命令：tako plugin <list|sync|unsync>
  if (effectiveArgs[0] === "plugin") {
    const { runPluginCommand } = await import("./plugins/cmd");
    const code = await runPluginCommand(effectiveArgs.slice(1));
    if (code !== 0) process.exit(code);
    return;
  }

  // install 命令：tako install <client> [version]
  // - 不带 version：列出 npm registry 上的所有版本
  // - 带 version：安装该版本到 TOOLS_DIR/<client>
  if (effectiveArgs[0] === "install") {
    await runInstallCommand(effectiveArgs.slice(1));
    return;
  }

  // quota 命令：tako quota
  // 脚本接口，stdout 固定输出 JSON；失败时 runQuotaCommand 返回非 0 code。
  if (effectiveArgs[0] === "quota") {
    const { runQuotaCommand } = await import("./quota/command");
    const code = await runQuotaCommand(effectiveArgs.slice(1));
    if (code !== 0) process.exit(code);
    return;
  }

  // update 命令：tako update [agy [--check] [--force] [--json]]
  if (effectiveArgs[0] === "update") {
    if (effectiveArgs[1] === "agy" || effectiveArgs[1] === "antigravity") {
      const code = await updateAgyClient(effectiveArgs.slice(2));
      if (code !== 0) process.exit(code);
      return;
    }
    await runUpdateCommand();
    return;
  }

  // agy / claude stop-hook 命令：客户端 Stop Hook 回调入口，必须严格只向 stdout 输出 JSON。
  if ((effectiveArgs[0] === "agy" || effectiveArgs[0] === "antigravity") && effectiveArgs[1] === "stop-hook") {
    const { runAgyStopHookCommand } = await import("./clients/agy-stop-hook");
    const code = await runAgyStopHookCommand();
    if (code !== 0) process.exit(code);
    return;
  }
  if ((effectiveArgs[0] === "claude" || effectiveArgs[0] === "claude-code") && effectiveArgs[1] === "stop-hook") {
    const { runClaudeStopHookCommand } = await import("./clients/agy-stop-hook");
    const code = await runClaudeStopHookCommand();
    if (code !== 0) process.exit(code);
    return;
  }

  // agy feedback 命令：tako agy feedback [on|off|status]
  // 持久化用户开关，必须先于 `tako agy` 快捷启动拦截。
  if ((effectiveArgs[0] === "agy" || effectiveArgs[0] === "antigravity") && effectiveArgs[1] === "feedback") {
    const code = await runAgyFeedbackCommand(effectiveArgs.slice(2));
    if (code !== 0) process.exit(code);
    return;
  }

  // agy seat 命令：tako agy seat [start|bridge|carpool|switch|status|release|inspect-personal|restore-personal]
  // 以及快捷写法 `tako agy --seat [...]`（自动复用 ~/.tako/config.json 凭据）
  // 支持前置 `--no-update`（如 `tako --no-update agy seat ...`）
  if (
    (effectiveArgs[0] === "agy" || effectiveArgs[0] === "antigravity") &&
    (effectiveArgs[1] === "seat" || effectiveArgs[1] === "--seat")
  ) {
    const seatArgs =
      effectiveArgs[1] === "--seat"
        ? ["start", "cli", ...effectiveArgs.slice(2)]
        : effectiveArgs.slice(2);
    const subLower = seatArgs[0]?.toLowerCase();
    if (subLower !== "_bridge-daemon" && subLower !== "daemon" && !seatArgs.includes("--json")) {
      await repairWindowsWrapperIfStale();
    }
    const { runAgySeatCommand } = await import("./clients/agy-seat");
    let seatHandoffWritten = false;
    const code = await runAgySeatCommand(seatArgs, {
      onWindowsHandoffWritten: () => {
        seatHandoffWritten = true;
      },
    });
    if (seatHandoffWritten) process.exit(0);
    if (code !== 0) process.exit(code);
    return;
  }

  // agent 命令：tako agent <subcmd> [...]
  if (effectiveArgs[0] === "agent") {
    loadCatalog();
    const { runAgentCommand } = await import("./agent/cmd");
    await runAgentCommand(effectiveArgs.slice(1));
    return;
  }

  if (effectiveArgs[0] === "sessions") {
    const { runSessionsCommand } = await import("./sessions/cmd");
    await runSessionsCommand(effectiveArgs.slice(1));
    return;
  }

  // skill 命令：tako skill list | tako skill install <name|--all>
  if (effectiveArgs[0] === "skill") {
    const { runSkillCommand } = await import("./skills/command");
    await runSkillCommand(effectiveArgs.slice(1));
    return;
  }

  // models 命令：tako models [list] [--refresh] [--json]
  if (effectiveArgs[0] === "models") {
    const { runModelsCommand } = await import("./models/command");
    const code = await runModelsCommand(effectiveArgs.slice(1));
    if (code !== 0) process.exit(code);
    return;
  }

  const quick = resolveQuickLaunchClient(effectiveArgs);

  if (!quick?.isSubcommand && (effectiveArgs[0] === "gemini" || effectiveArgs.includes("--gemini"))) {
    console.error(getGeminiRetiredMessage());
    process.exit(1);
  }

  if (!quick && (effectiveArgs.includes("-v") || effectiveArgs.includes("--version"))) {
    console.log(`Tako CLI v${VERSION}`);
    return;
  }

  if (!quick && (effectiveArgs.includes("-h") || effectiveArgs.includes("--help"))) {
    showHelp();
    return;
  }

  // Windows wrapper 自愈：老版本装的 tako.cmd 没有 handoff 逻辑，而自更新只替换
  // dist、从不重写 wrapper，于是 handoff 永久失效 —— 进入客户端后键盘无响应。
  // 本次进程已经在旧 wrapper 里跑了（拿不到 handoff 文件），launcher 会退化到
  // spawnSync 路径；重写后下一次启动就能走正常 handoff。best-effort，不阻塞。
  await repairWindowsWrapperIfStale();

  // dev 模式不自动更新：源码直跑（VERSION=dev）/ 显式 TAKO_DEV / localhost server
  const isDev = VERSION === "dev" || IS_DEV;

  // 初始化埋点
  identify();
  track("cli_started");

  // 快捷启动命令（支持 `tako <client> [args...]` 与 `tako --<client> [args...]`）
  if (quick) {
    await maybeStartupUpdate(isDev, { spawnBackgroundRefresh: false, skipUpdate });
    loadCatalog();
    await quickLaunch(
      quick.clientId,
      quick.clientName,
      await buildPassthroughArgs(quick.clientId, effectiveArgs, quick.triggerArg),
    );
    return;
  }

  await maybeStartupUpdate(isDev, { skipUpdate });

  // 注入 statusline 配置到 Claude Code，并同步 agy MCP 与默认进度提示词
  injectStatusLineConfig().catch(() => {});
  injectAgyMcpConfig().catch(() => {});
  if (process.env.TAKO_SKIP_AGY_FEEDBACK_PRESET !== "1") {
    syncAgyFeedbackPreset().catch(() => {});
  }

  // 模型目录：先同步加载本地缓存，再后台刷新最新（不阻塞主程序）
  loadCatalog();
  refreshCatalog().catch(() => {});

  // 交互式 TUI 需要 TTY（stdin raw mode）。pipe / 非终端环境无法运行。
  if (!process.stdin.isTTY) {
    console.log("Tako CLI v" + VERSION);
    console.log("\n安装成功！请在终端中直接运行 tako 启动交互界面。");
    console.log("  tako          — 交互式启动器");
    console.log("  tako --help   — 查看所有命令");
    return;
  }

  await main();
}

export async function runCliWithHandlers(main: UiMain): Promise<void> {
  process.on("beforeExit", async () => { await shutdown(); });
  process.on("SIGINT", async () => { await shutdown(); process.exit(0); });
  process.on("SIGTERM", async () => { await shutdown(); process.exit(0); });

  try {
    await runCli(main);
  } catch (error) {
    console.error(t("cli.cliError"), error);
    await shutdown();
    process.exit(1);
  }
}
