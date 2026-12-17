import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { parse as parseToml } from "smol-toml";
import { getAgyMcpConfigPath } from "../mcp/agy-config";
import { TAKO_MESH_SKILL_MARKDOWN } from "./bundled-mesh-skill";
import {
  isPlainObject,
  readJsonObjectStrict,
  removeTomlManagedBlock,
  syncClaudeStyleHooks,
  syncJsonMcpServersFile,
  syncSkillFile,
  tomlEscape,
  upsertTomlManagedBlock,
  writeFileAtomic,
  writeJsonPretty,
  writeJsonPrettyIfChanged,
} from "./config-io";
import {
  ALL_PLUGIN_TARGET_CLIENTS,
  type ClientPluginSyncReport,
  type PluginSyncOptions,
  type PluginTargetClientId,
  type TakoPluginDefinition,
  type TakoPluginId,
} from "./types";

export const BUILTIN_TAKO_PLUGINS: ReadonlyArray<TakoPluginDefinition> = [
  {
    id: "tako-core",
    name: "Tako Multimodal & Cloud MCP",
    description: "Multimodal image/video/audio/music generation, web search, consult & cloud MCP bridge",
    mcpServerKey: "tako",
    mcpSubcommandArgs: ["mcp-server"],
  },
  {
    id: "tako-mesh",
    name: "Tako Session Mesh",
    description: "Cross-client CLI/IDE session discovery, launch, in-place wake, peer chat & Remote Hub uplink",
    mcpServerKey: "tako_mesh",
    mcpSubcommandArgs: ["mesh", "mcp"],
    skill: {
      name: "tako-mesh",
      filename: "SKILL.md",
      content: TAKO_MESH_SKILL_MARKDOWN,
    },
    injectLifecycleHooks: true,
  },
];

function joinPath(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  if (/^[A-Za-z]:[\\/]/.test(base) || base.startsWith("\\\\")) {
    return win32Path.join(base, ...parts);
  }
  return (platform === "win32" ? win32Path : posixPath).join(base, ...parts);
}

export function resolveTakoBinaryCommand(opts?: {
  home?: string;
  takoHome?: string;
  platform?: NodeJS.Platform;
}): { command: string; prefixArgs: string[] } {
  const platform = opts?.platform ?? process.platform;
  const home = opts?.home ?? homedir();
  const takoHome = opts?.takoHome ?? process.env.TAKO_HOME?.trim() ?? joinPath(platform, home, ".tako");
  const bunBin = joinPath(platform, takoHome, "bun", "bin", platform === "win32" ? "bun.exe" : "bun");
  const entryJs = joinPath(platform, takoHome, "cli", "node_modules", "tako-cli", "dist", "index.js");
  if (existsSync(bunBin) && existsSync(entryJs)) {
    return { command: bunBin, prefixArgs: [entryJs] };
  }
  const wrapper = joinPath(platform, takoHome, "bin", platform === "win32" ? "tako.cmd" : "tako");
  if (existsSync(wrapper)) {
    return { command: wrapper, prefixArgs: [] };
  }
  return { command: "tako", prefixArgs: [] };
}

function clientRootDir(client: PluginTargetClientId, home: string, platform: NodeJS.Platform): string {
  switch (client) {
    case "agy":
      return joinPath(platform, home, ".gemini", "antigravity-cli");
    case "antigravity":
      return joinPath(platform, home, ".gemini", "antigravity");
    case "claude-code":
      return joinPath(platform, home, ".claude");
    case "claude-desktop":
      return platform === "darwin"
        ? joinPath(platform, home, "Library", "Application Support", "Claude")
        : platform === "win32"
          ? joinPath(platform, home, "AppData", "Roaming", "Claude")
          : joinPath(platform, home, ".config", "Claude");
    case "workbuddy":
      return joinPath(platform, home, ".workbuddy");
    case "codex":
      return joinPath(platform, home, ".codex");
    case "traex":
      return joinPath(platform, home, ".trae");
    case "grok":
      return joinPath(platform, home, ".grok");
    case "pi":
      return joinPath(platform, home, ".pi", "agent");
    case "dsh-tako":
      return joinPath(platform, home, ".dsh-tako");
  }
}

export async function syncTakoPlugins(
  opts: PluginSyncOptions & { remove?: boolean } = {},
): Promise<ClientPluginSyncReport[]> {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const remove = Boolean(opts.remove);
  const targets = opts.clients ?? ALL_PLUGIN_TARGET_CLIENTS;
  const selectedIds = new Set<TakoPluginId>(opts.plugins ?? ["tako-core", "tako-mesh"]);
  const plugins = BUILTIN_TAKO_PLUGINS.filter((p) => selectedIds.has(p.id));
  const bin = resolveTakoBinaryCommand({ home, takoHome: opts.takoHome, platform });
  const reports: ClientPluginSyncReport[] = [];

  for (const client of targets) {
    const root = clientRootDir(client, home, platform);
    const detected = existsSync(root) || Boolean(opts.createIfClientMissing);
    const actions: string[] = [];
    const errors: string[] = [];
    let changed = false;

    if (!detected) {
      reports.push({ client, detected: false, changed: false, actions });
      continue;
    }

    // 1) Antigravity native plugin bundle (~/.gemini/config/plugins/tako-mesh) + mcp_config.json
    if (client === "agy" || client === "antigravity") {
      if (selectedIds.has("tako-mesh")) {
        const pluginBundleDir = joinPath(platform, home, ".gemini", "config", "plugins", "tako-mesh");
        if (remove) {
          const sibling: PluginTargetClientId = client === "agy" ? "antigravity" : "agy";
          const siblingStillInstalled = existsSync(clientRootDir(sibling, home, platform));
          const siblingAlsoRemoving = targets.includes(sibling);
          if (siblingStillInstalled && !siblingAlsoRemoving) {
            actions.push(`kept shared ~/.gemini/config/plugins/tako-mesh (still used by ${sibling})`);
          } else if (existsSync(pluginBundleDir)) {
            await rm(pluginBundleDir, { recursive: true, force: true });
            changed = true;
            actions.push("removed ~/.gemini/config/plugins/tako-mesh");
          }
        } else {
          await mkdir(pluginBundleDir, { recursive: true });
          const pluginJson = {
            name: "tako-mesh",
            displayName: "Tako Session Mesh",
            description: "Cross-client local CLI & IDE session discovery, wake, peer chat, and Remote Hub uplink.",
            author: { name: "Tako" },
          };
          const mcpJson = {
            mcpServers: {
              mesh: {
                command: bin.command,
                args: [...bin.prefixArgs, "mesh", "mcp"],
              },
            },
          };
          const pChanged = await writeJsonPrettyIfChanged(joinPath(platform, pluginBundleDir, "plugin.json"), pluginJson);
          const mChanged = await writeJsonPrettyIfChanged(joinPath(platform, pluginBundleDir, "mcp_config.json"), mcpJson);
          const sChanged = await syncSkillFile(
            joinPath(platform, pluginBundleDir, "skills", "tako-mesh"),
            "SKILL.md",
            TAKO_MESH_SKILL_MARKDOWN,
            false,
          );
          if (pChanged || mChanged || sChanged) {
            changed = true;
            actions.push("synced native Antigravity plugin bundle tako-mesh");
          }
        }
      }
      if (selectedIds.has("tako-core")) {
        // Align `agy` strictly with src/mcp/agy-config.ts (~/.gemini/config/mcp_config.json).
        const mcpPath =
          client === "agy"
            ? platform === process.platform
              ? getAgyMcpConfigPath({ home })
              : joinPath(platform, home, ".gemini", "config", "mcp_config.json")
            : joinPath(platform, root, "mcp_config.json");
        const readRes = await readJsonObjectStrict(mcpPath);
        if (!readRes.ok) {
          errors.push(readRes.error);
          actions.push("skipped mcp_config.json (parse error)");
        } else if (readRes.data.mcpServers !== undefined && !isPlainObject(readRes.data.mcpServers)) {
          errors.push(`Refusing to overwrite ${mcpPath}: 'mcpServers' field is not an object`);
          actions.push("skipped mcp_config.json (invalid mcpServers)");
        } else {
          const cfg = readRes.data;
          const servers = isPlainObject(cfg.mcpServers) ? { ...cfg.mcpServers } : {};
          if (remove) {
            if (servers.tako) {
              delete servers.tako;
              cfg.mcpServers = servers;
              await writeJsonPretty(mcpPath, cfg);
              changed = true;
              actions.push("removed mcpServers.tako");
            }
          } else if (servers.tako && typeof servers.tako === "object" && servers.tako.disabled === true) {
            // Respect user opt-out (same contract as src/mcp/agy-config.ts).
            actions.push("preserved disabled mcpServers.tako");
          } else {
            const desired = { command: bin.command, args: [...bin.prefixArgs, "mcp-server"], disabled: false };
            if (JSON.stringify(servers.tako) !== JSON.stringify(desired)) {
              servers.tako = desired;
              cfg.mcpServers = servers;
              await writeJsonPretty(mcpPath, cfg);
              changed = true;
              actions.push("synced mcpServers.tako");
            }
          }
        }
      }
      reports.push({ client, detected: true, changed, actions, ...(errors.length > 0 ? { errors } : {}) });
      continue;
    }

    // 2) JSON mcpServers clients: claude-code, claude-desktop, workbuddy, dsh-tako
    if (
      client === "claude-code" ||
      client === "claude-desktop" ||
      client === "workbuddy" ||
      client === "dsh-tako"
    ) {
      const mcpPath =
        client === "claude-code"
          ? joinPath(platform, home, ".claude.json")
          : client === "claude-desktop"
            ? joinPath(platform, root, "claude_desktop_config.json")
            : joinPath(platform, root, "mcp.json");
      if (
        await syncJsonMcpServersFile({
          mcpPath,
          plugins,
          bin,
          remove,
          removeUnmanagedTakoKeys: true,
          actions,
          errors,
        })
      ) {
        changed = true;
      }

      if ((client === "claude-code" || client === "workbuddy") && selectedIds.has("tako-mesh")) {
        const skillChanged = await syncSkillFile(
          joinPath(platform, root, "skills", "tako-mesh"),
          "SKILL.md",
          TAKO_MESH_SKILL_MARKDOWN,
          remove,
        );
        if (skillChanged) {
          changed = true;
          actions.push(`${remove ? "removed" : "synced"} skills/tako-mesh/SKILL.md`);
        }
        const hookCmd = `"${bin.command}"${bin.prefixArgs.map((a) => ` "${a}"`).join("")} mesh hook --client ${client}`;
        const hookRes = await syncClaudeStyleHooks(
          joinPath(platform, root, "settings.json"),
          hookCmd,
          remove,
        );
        if (hookRes.error) {
          errors.push(hookRes.error);
          actions.push("skipped settings.json lifecycle hooks (parse error)");
        } else if (hookRes.changed) {
          changed = true;
          actions.push(`${remove ? "removed" : "synced"} lifecycle hooks`);
        }
      }

      reports.push({ client, detected: true, changed, actions, ...(errors.length > 0 ? { errors } : {}) });
      continue;
    }

    // 3) TOML clients: codex, traex, grok
    if (client === "codex" || client === "traex" || client === "grok") {
      const tomlPath = joinPath(platform, root, "config.toml");
      let text = "";
      let tomlReadFailed = false;
      if (existsSync(tomlPath)) {
        try {
          text = await readFile(tomlPath, "utf8");
          if (text.trim()) {
            parseToml(text);
          }
        } catch (err) {
          tomlReadFailed = true;
          errors.push(`Refusing to overwrite ${tomlPath}: failed to parse TOML (${(err as Error).message})`);
          actions.push("skipped config.toml (parse error)");
        }
      }
      let tomlDirty = false;

      if (!tomlReadFailed) {
        for (const plugin of plugins) {
          const key = plugin.mcpServerKey;
          if (remove) {
            const res = removeTomlManagedBlock(text, key);
            if (res.changed) {
              text = res.next;
              tomlDirty = true;
              actions.push(`removed [mcp_servers.${key}]`);
            }
          } else {
            const allArgs = [...bin.prefixArgs, ...plugin.mcpSubcommandArgs].map(tomlEscape).join(", ");
            const block = `[mcp_servers.${key}]\ncommand = ${tomlEscape(bin.command)}\nargs = [${allArgs}]`;
            const res = upsertTomlManagedBlock(text, key, block);
            if (res.conflict) {
              errors.push(res.conflict);
              actions.push(`skipped [mcp_servers.${key}] (unmanaged entry exists)`);
            } else if (res.changed) {
              text = res.next;
              tomlDirty = true;
              actions.push(`synced [mcp_servers.${key}]`);
            }
          }
        }
      }

      if (tomlDirty) {
        try {
          if (text.trim()) {
            parseToml(text);
          }
          await writeFileAtomic(tomlPath, text);
          changed = true;
        } catch (err) {
          errors.push(`Refusing to write invalid TOML to ${tomlPath}: ${(err as Error).message}`);
          actions.push("skipped config.toml (validation failed)");
        }
      }

      if (selectedIds.has("tako-mesh")) {
        const skillChanged = await syncSkillFile(
          joinPath(platform, root, "skills", "tako-mesh"),
          "SKILL.md",
          TAKO_MESH_SKILL_MARKDOWN,
          remove,
        );
        if (skillChanged) {
          changed = true;
          actions.push(`${remove ? "removed" : "synced"} skills/tako-mesh/SKILL.md`);
        }
      }

      reports.push({ client, detected: true, changed, actions, ...(errors.length > 0 ? { errors } : {}) });
      continue;
    }

    // 4) Pi client: skills + mcp.json
    if (client === "pi") {
      const mcpPath = joinPath(platform, root, "mcp.json");
      if (
        await syncJsonMcpServersFile({
          mcpPath,
          plugins,
          bin,
          remove,
          removeUnmanagedTakoKeys: false,
          actions,
          errors,
        })
      ) {
        changed = true;
      }
      if (selectedIds.has("tako-mesh")) {
        const skillChanged = await syncSkillFile(
          joinPath(platform, root, "skills", "tako-mesh"),
          "SKILL.md",
          TAKO_MESH_SKILL_MARKDOWN,
          remove,
        );
        if (skillChanged) {
          changed = true;
          actions.push(`${remove ? "removed" : "synced"} skills/tako-mesh/SKILL.md`);
        }
      }
      reports.push({ client, detected: true, changed, actions, ...(errors.length > 0 ? { errors } : {}) });
    }
  }

  return reports;
}
