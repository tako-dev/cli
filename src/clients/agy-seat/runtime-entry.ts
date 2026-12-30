#!/usr/bin/env node
import { outputError, printSeatHelp } from "./cli-args";
import { KNOWN_SEAT_SUBCOMMANDS, runHeadlessAgySeatCommand } from "./headless-command";
import { runSharedBridgeDaemon } from "./shared-bridge";

const VERSION = process.env.VERSION || "dev";

const CLIENT_SHORTCUTS = new Set([
  "cli",
  "hub",
  "ide",
  "desktop",
  "antigravity-hub",
  "antigravity-ide",
  "antigravity-desktop",
]);

function normalizeRuntimeArgs(rawArgs: string[]): string[] {
  const dashIdx = rawArgs.indexOf("--");
  const preLimit = dashIdx === -1 ? rawArgs.length : dashIdx;
  const pre: string[] = [];
  for (let i = 0; i < preLimit; i++) {
    if (rawArgs[i] === "--no-update") continue;
    pre.push(rawArgs[i]!);
  }
  const post = dashIdx === -1 ? [] : rawArgs.slice(dashIdx);

  const first = pre[0]?.toLowerCase();
  const second = pre[1]?.toLowerCase();
  if ((first === "agy" || first === "antigravity") && second === "seat") {
    return [...pre.slice(2), ...post];
  }
  if ((first === "agy" || first === "antigravity") && second === "--seat") {
    return ["start", "cli", ...pre.slice(2), ...post];
  }
  return [...pre, ...post];
}

async function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  if (!stream || stream.writableLength === 0) return;
  await new Promise<void>((resolve) => {
    stream.once("drain", resolve);
    setTimeout(resolve, 100).unref?.();
  });
}

export async function runStandaloneSeatRuntime(rawArgs: string[]): Promise<number> {
  const args = normalizeRuntimeArgs(rawArgs);
  const first = args[0]?.toLowerCase();

  if (first === "--version" || first === "-v" || first === "version") {
    console.log(`tako-agy-seat-runtime v${VERSION}`);
    return 0;
  }

  if (!first || first === "help" || first === "--help" || first === "-h") {
    printSeatHelp();
    return 0;
  }

  if (first === "_bridge-daemon") {
    return runSharedBridgeDaemon();
  }

  if (!KNOWN_SEAT_SUBCOMMANDS.has(first) && !CLIENT_SHORTCUTS.has(first) && !first.startsWith("-")) {
    return outputError(
      args.includes("--json"),
      new Error(`未知坐席子命令: ${args[0]}（支持 start | switch | release | restore-personal | status）`),
    );
  }

  return runHeadlessAgySeatCommand(args);
}

const exitCode = await runStandaloneSeatRuntime(process.argv.slice(2));
await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
process.exit(exitCode);
