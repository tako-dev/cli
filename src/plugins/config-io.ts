import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { TakoPluginDefinition } from "./types";

export const MANAGED_SKILL_MARKER = "<!-- managed-by: tako-cli -->";

export type JsonReadResult =
  | { ok: true; exists: boolean; data: Record<string, any> }
  | { ok: false; error: string };

export function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export async function readJsonObjectStrict(path: string): Promise<JsonReadResult> {
  if (!existsSync(path)) {
    return { ok: true, exists: false, data: {} };
  }
  try {
    const raw = await readFile(path, "utf8");
    if (!raw.trim()) {
      return { ok: true, exists: true, data: {} };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: `Refusing to overwrite ${path}: root JSON value is not an object` };
    }
    return { ok: true, exists: true, data: parsed };
  } catch (err) {
    return {
      ok: false,
      error: `Refusing to overwrite ${path}: failed to parse JSON (${(err as Error).message})`,
    };
  }
}

export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, path);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function writeJsonPretty(path: string, obj: Record<string, any>): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(obj, null, 2)}\n`);
}

export async function writeJsonPrettyIfChanged(path: string, obj: Record<string, any>): Promise<boolean> {
  const serialized = `${JSON.stringify(obj, null, 2)}\n`;
  if (existsSync(path)) {
    try {
      const existing = await readFile(path, "utf8");
      if (existing === serialized) return false;
    } catch {}
  }
  await writeFileAtomic(path, serialized);
  return true;
}

export function upsertTomlManagedBlock(
  source: string,
  blockId: string,
  blockBody: string,
): { next: string; changed: boolean; conflict?: string } {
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
  if (source.trim()) {
    try {
      const parsed = parseToml(source) as Record<string, unknown>;
      const mcpServers = parsed?.mcp_servers;
      if (
        mcpServers &&
        typeof mcpServers === "object" &&
        !Array.isArray(mcpServers) &&
        Object.prototype.hasOwnProperty.call(mcpServers, blockId)
      ) {
        return {
          next: source,
          changed: false,
          conflict: `Unmanaged [mcp_servers.${blockId}] already exists in config.toml; skipping to avoid duplicate TOML table`,
        };
      }
    } catch (err) {
      return {
        next: source,
        changed: false,
        conflict: `Existing config.toml could not be parsed (${(err as Error).message}); skipping`,
      };
    }
  }
  const sep = source.length === 0 || source.endsWith("\n\n") ? "" : source.endsWith("\n") ? "\n" : "\n\n";
  const next = `${source}${sep}${wrapped}\n`;
  try {
    parseToml(next);
  } catch (err) {
    return {
      next: source,
      changed: false,
      conflict: `Cannot safely append [mcp_servers.${blockId}] to config.toml (${(err as Error).message}); skipping`,
    };
  }
  return { next, changed: true };
}

export function removeTomlManagedBlock(source: string, blockId: string): { next: string; changed: boolean } {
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

export function tomlEscape(value: string): string {
  return JSON.stringify(value);
}

export async function syncSkillFile(
  skillDir: string,
  filename: string,
  content: string,
  remove: boolean,
): Promise<boolean> {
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
    await writeFileAtomic(filePath, content);
    return true;
  } catch {
    return false;
  }
}

export async function syncClaudeStyleHooks(
  settingsPath: string,
  hookCmd: string,
  remove: boolean,
): Promise<{ changed: boolean; error?: string }> {
  if (remove && !existsSync(settingsPath)) return { changed: false };
  const readRes = await readJsonObjectStrict(settingsPath);
  if (!readRes.ok) {
    return { changed: false, error: readRes.error };
  }
  const settings = readRes.data;
  if (settings.hooks !== undefined && !isPlainObject(settings.hooks)) {
    return { changed: false, error: `Refusing to overwrite ${settingsPath}: 'hooks' field is not an object` };
  }
  const hooks = isPlainObject(settings.hooks) ? { ...settings.hooks } : {};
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

  if (!changed) return { changed: false };
  if (Object.keys(hooks).length > 0) settings.hooks = hooks;
  else delete settings.hooks;
  await writeJsonPretty(settingsPath, settings);
  return { changed: true };
}

export async function syncJsonMcpServersFile(opts: {
  mcpPath: string;
  plugins: ReadonlyArray<TakoPluginDefinition>;
  bin: { command: string; prefixArgs: string[] };
  remove: boolean;
  removeUnmanagedTakoKeys: boolean;
  actions: string[];
  errors: string[];
}): Promise<boolean> {
  const readRes = await readJsonObjectStrict(opts.mcpPath);
  if (!readRes.ok) {
    opts.errors.push(readRes.error);
    opts.actions.push(`skipped ${opts.mcpPath} (parse error)`);
    return false;
  }
  const cfg = readRes.data;
  if (cfg.mcpServers !== undefined && !isPlainObject(cfg.mcpServers)) {
    opts.errors.push(`Refusing to overwrite ${opts.mcpPath}: 'mcpServers' field is not an object`);
    opts.actions.push(`skipped ${opts.mcpPath} (invalid mcpServers)`);
    return false;
  }
  const servers = isPlainObject(cfg.mcpServers) ? { ...cfg.mcpServers } : {};
  let mcpDirty = false;

  for (const plugin of opts.plugins) {
    const key = plugin.mcpServerKey;
    if (opts.remove) {
      const canRemove = opts.removeUnmanagedTakoKeys
        ? Boolean(servers[key] && (servers[key].__managed_by === "tako" || key === "tako" || key === "tako_mesh"))
        : servers[key]?.__managed_by === "tako";
      if (canRemove) {
        delete servers[key];
        mcpDirty = true;
        opts.actions.push(`removed mcpServers.${key}`);
      }
    } else {
      const desired = {
        command: opts.bin.command,
        args: [...opts.bin.prefixArgs, ...plugin.mcpSubcommandArgs],
        __managed_by: "tako",
      };
      if (JSON.stringify(servers[key]) !== JSON.stringify(desired)) {
        servers[key] = desired;
        mcpDirty = true;
        opts.actions.push(`synced mcpServers.${key}`);
      }
    }
  }

  if (!mcpDirty) return false;
  cfg.mcpServers = servers;
  await writeJsonPretty(opts.mcpPath, cfg);
  return true;
}
