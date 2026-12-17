import { BUILTIN_TAKO_PLUGINS, syncTakoPlugins } from "./sync";
import {
  ALL_PLUGIN_TARGET_CLIENTS,
  type PluginTargetClientId,
  type TakoPluginId,
} from "./types";

export async function runPluginCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? "list";
  const wantJson = args.includes("--json");

  if (sub === "list") {
    if (wantJson) {
      console.log(JSON.stringify({ plugins: BUILTIN_TAKO_PLUGINS, targets: ALL_PLUGIN_TARGET_CLIENTS }));
      return 0;
    }
    console.log("\nTako Built-in Plugins:\n");
    for (const p of BUILTIN_TAKO_PLUGINS) {
      console.log(`  ${p.id.padEnd(14)} (mcp: ${p.mcpServerKey}) — ${p.description}`);
    }
    console.log(`\nSupported clients: ${ALL_PLUGIN_TARGET_CLIENTS.join(", ")}`);
    console.log("Sync to all installed clients: tako plugin sync\n");
    return 0;
  }

  if (sub === "sync" || sub === "unsync") {
    let clientFilter: PluginTargetClientId[] | undefined;
    let pluginFilter: TakoPluginId[] | undefined;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === "--client" && args[i + 1]) {
        clientFilter = args[++i].split(",").map((s) => s.trim()) as PluginTargetClientId[];
      } else if (args[i] === "--only" && args[i + 1]) {
        pluginFilter = args[++i].split(",").map((s) => s.trim()) as TakoPluginId[];
      }
    }
    const reports = await syncTakoPlugins({
      clients: clientFilter,
      plugins: pluginFilter,
      remove: sub === "unsync",
    });
    const hasErrors = reports.some((r) => (r.errors?.length ?? 0) > 0);
    if (wantJson) {
      console.log(JSON.stringify({ ok: !hasErrors, mode: sub, reports }));
      return hasErrors ? 1 : 0;
    }
    for (const r of reports) {
      if (!r.detected) continue;
      const detail = r.actions.length > 0 ? r.actions.join(", ") : "up to date";
      console.log(`  ${r.changed ? "✓" : "·"} ${r.client.padEnd(16)} ${detail}`);
      for (const err of r.errors ?? []) {
        console.error(`    ! ${err}`);
      }
    }
    return hasErrors ? 1 : 0;
  }

  console.error(`Unknown plugin subcommand: ${sub}. Usage: tako plugin <list|sync|unsync> [--client <id>] [--only <plugin>] [--json]`);
  return 1;
}
