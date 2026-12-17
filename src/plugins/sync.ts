import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, win32 as win32Path } from "node:path";
import { TAKO_MESH_SKILL_MARKDOWN } from "./bundled-mesh-skill";
import {
  ALL_PLUGIN_TARGET_CLIENTS,
  type ClientPluginSyncReport,
  type PluginSyncOptions,
  type PluginTargetClientId,
  type TakoPluginDefinition,
  type TakoPluginId,
} from "./types";

const MANAGED_SKILL_MARKER = "<!-- managed-by: tako-cli -->";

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
  return { command: wrapper, prefixArgs: [] };
}

async function readJsonObject(path: string): Promise<Record<string, any>> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeJsonPretty(path: string, obj: Record<string, any>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function upsertTomlManagedBlock(source: string, blockId: string, blockBody: string): { next: string; changed: boolean } {
  const startTag = `# --- tako-managed:${blockId}:start ---`;
  const endTag = `# --- tako-managed:${blockId}:end ---`;
  const wrapped = `${startTag}\n${blockBody.trim()}\n${endTag}`;
  const startIdx = source.indexOf(startTag);
  const endIdx = source.indexOf(endTag);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const existing = source.slice(startIdx, endIdx + endTag.length);
    if (existing === wrapped) return { next: source, changed: false };
    const next = `${source.slice(0, startIdx)}${wrapped}${source.slice(endIdx + endTag.length)}`;
    return { next, changed: true };
  }
  const sep = source.length === 0 || source.endsWith("\n\n") ? "" : source.endsWith("\n") ? "\n" : "\n\n";
  return { next: `${source}${sep}${wrapped}\n`, changed: true };
}

function removeTomlManagedBlock(source: string, blockId: string): { next: string; changed: boolean } {
  const startTag = `# --- tako-managed:${blockId}:start ---`;
  const endTag = `# --- tako-managed:${blockId}:end ---`;
  const startIdx = source.indexOf(startTag);
  const endIdx = source.indexOf(endTag);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { next: source, changed: false };
  }
  const before = source.slice(0, startIdx).replace(/\n+$/, "\n");
  const after = source.slice(endIdx + endTag.length).replace(/^\n+/, "");
  const combined = `${before}${after}`.trim();
  return { next: combined ? `${combined}\n` : "", changed: true };
}

function tomlEscape(value: string): string {
  return JSON.stringify(value);
}

async function syncSkillFile(skillDir: string, filename: string, content: string, remove: boolean): Promise<boolean> {
  const filePath = join(skillDir, filename);
  if (remove) {
    if (!existsSync(filePath)) return false;
    try {
      const existing = await readFile(filePath, "utf8");
      if (!existing.includes(MANAGED_SKILL_MARKER)) return false;
      await rm(skillDir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }
  try {
    if (existsSync(filePath)) {
      const existing = await readFile(filePath, "utf8");
      if (existing === content) return false;
      if (!existing.includes(MANAGED_SKILL_MARKER)) return false;
    }
    await mkdir(skillDir, { recursive: true });
    await writeFile(filePath, content, "utf8");
    return true;
  } catch {
    return false;
  }
}

async function syncClaudeStyleHooks(
  settingsPath: string,
  hookCmd: string,
  remove: boolean,
): Promise<boolean> {
  if (remove && !existsSync(settingsPath)) return false;
  const settings = await readJsonObject(settingsPath);
  const hooks = settings.hooks && typeof settings.hooks === "object" ? { ...settings.hooks } : {};
  let changed = false;

  for (const eventName of ["SessionStart", "Stop"]) {
    const arr = Array.isArray(hooks[eventName]) ? [...hooks[eventName]] : [];
    const filtered = arr.filter((entry: any) => {
      if (!entry || typeof entry !== "object") return true;
      if (entry.__managed_by === "tako-mesh") return false;
      const inner = Array.isArray(entry.hooks) ? entry.hooks : [];
      return !inner.some((h: any) => typeof h?.command === "string" && h.command.includes("mesh hook"));
    });
    if (remove) {
      if (filtered.length !== arr.length) {
        changed = true;
        if (filtered.length > 0) hooks[eventName] = filtered;
        else delete hooks[eventName];
      }
    } else {
      const desired = {
        __managed_by: "tako-mesh",
        hooks: [{ type: "command", command: `${hookCmd} --event ${eventName}` }],
      };
      const prevJson = JSON.stringify(arr);
      const nextArr = [...filtered, desired];
      if (prevJson !== JSON.stringify(nextArr)) {
        hooks[eventName] = nextArr;
        changed = true;
      }
    }
  }

  if (!changed) return false;
  if (Object.keys(hooks).length > 0) settings.hooks = hooks;
  else delete settings.hooks;
  await writeJsonPretty(settingsPath, settings);
  return true;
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
          if (existsSync(pluginBundleDir)) {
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
          await writeJsonPretty(joinPath(platform, pluginBundleDir, "plugin.json"), pluginJson);
          await writeJsonPretty(joinPath(platform, pluginBundleDir, "mcp_config.json"), mcpJson);
          await syncSkillFile(
            joinPath(platform, pluginBundleDir, "skills", "tako-mesh"),
            "SKILL.md",
            TAKO_MESH_SKILL_MARKDOWN,
            false,
          );
          changed = true;
          actions.push("synced native Antigravity plugin bundle tako-mesh");
        }
      }
      if (selectedIds.has("tako-core")) {
        const mcpPath = joinPath(platform, root, "mcp_config.json");
        const cfg = await readJsonObject(mcpPath);
        const servers = cfg.mcpServers && typeof cfg.mcpServers === "object" ? { ...cfg.mcpServers } : {};
        if (remove) {
          if (servers.tako) {
            delete servers.tako;
            cfg.mcpServers = servers;
            await writeJsonPretty(mcpPath, cfg);
            changed = true;
            actions.push("removed mcpServers.tako");
          }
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
      reports.push({ client, detected: true, changed, actions });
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
      const cfg = await readJsonObject(mcpPath);
      const servers = cfg.mcpServers && typeof cfg.mcpServers === "object" ? { ...cfg.mcpServers } : {};
      let mcpDirty = false;

      for (const plugin of plugins) {
        const key = plugin.mcpServerKey;
        if (remove) {
          if (servers[key] && (servers[key].__managed_by === "tako" || key === "tako" || key === "tako_mesh")) {
            delete servers[key];
            mcpDirty = true;
            actions.push(`removed mcpServers.${key}`);
          }
        } else {
          const desired = {
            command: bin.command,
            args: [...bin.prefixArgs, ...plugin.mcpSubcommandArgs],
            __managed_by: "tako",
          };
          if (JSON.stringify(servers[key]) !== JSON.stringify(desired)) {
            servers[key] = desired;
            mcpDirty = true;
            actions.push(`synced mcpServers.${key}`);
          }
        }
      }

      if (mcpDirty) {
        cfg.mcpServers = servers;
        await writeJsonPretty(mcpPath, cfg);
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
        const hookChanged = await syncClaudeStyleHooks(
          joinPath(platform, root, "settings.json"),
          hookCmd,
          remove,
        );
        if (hookChanged) {
          changed = true;
          actions.push(`${remove ? "removed" : "synced"} lifecycle hooks`);
        }
      }

      reports.push({ client, detected: true, changed, actions });
      continue;
    }

    // 3) TOML clients: codex, traex, grok
    if (client === "codex" || client === "traex" || client === "grok") {
      const tomlPath = joinPath(platform, root, "config.toml");
      let text = existsSync(tomlPath) ? await readFile(tomlPath, "utf8") : "";
      let tomlDirty = false;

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
          if (res.changed) {
            text = res.next;
            tomlDirty = true;
            actions.push(`synced [mcp_servers.${key}]`);
          }
        }
      }

      if (tomlDirty) {
        await mkdir(dirname(tomlPath), { recursive: true });
        await writeFile(tomlPath, text, "utf8");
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

      reports.push({ client, detected: true, changed, actions });
      continue;
    }

    // 4) Pi client: skills + mcp.json
    if (client === "pi") {
      const mcpPath = joinPath(platform, root, "mcp.json");
      const cfg = await readJsonObject(mcpPath);
      const servers = cfg.mcpServers && typeof cfg.mcpServers === "object" ? { ...cfg.mcpServers } : {};
      let mcpDirty = false;
      for (const plugin of plugins) {
        const key = plugin.mcpServerKey;
        if (remove) {
          if (servers[key]?.__managed_by === "tako") {
            delete servers[key];
            mcpDirty = true;
            actions.push(`removed mcpServers.${key}`);
          }
        } else {
          const desired = {
            command: bin.command,
            args: [...bin.prefixArgs, ...plugin.mcpSubcommandArgs],
            __managed_by: "tako",
          };
          if (JSON.stringify(servers[key]) !== JSON.stringify(desired)) {
            servers[key] = desired;
            mcpDirty = true;
            actions.push(`synced mcpServers.${key}`);
          }
        }
      }
      if (mcpDirty) {
        cfg.mcpServers = servers;
        await writeJsonPretty(mcpPath, cfg);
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
      reports.push({ client, detected: true, changed, actions });
    }
  }

  return reports;
}
