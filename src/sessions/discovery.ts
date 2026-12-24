import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { readdir, readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { agyConversationIdFromPath, isAgyTranscriptPath } from "./adapters/agy";
import { discoverClineAndRooSessions } from "./adapters/cline";
import { discoverCursorSessions } from "./adapters/cursor";
import { isDshSessionPath } from "./adapters/dsh-tako";
import { discoverKiroSessions } from "./adapters/kiro";
import { discoverTraeDesktopSessions } from "./adapters/traex";
import { discoverVscodeSessions } from "./adapters/vscode";
import { discoverWindsurfSessions } from "./adapters/windsurf";
import type { NativeSessionSource } from "./types";
import type { SessionIndexCandidate } from "./indexer";

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  }
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

async function walk(root: string, accept: (path: string) => boolean): Promise<string[]> {
  const output: string[] = [];
  async function visit(dir: string): Promise<void> {
    let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) subdirs.push(path);
      else if (accept(path)) output.push(path);
    }
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map((d) => visit(d)));
    }
  }
  await visit(root);
  return output;
}

async function geminiCwd(path: string): Promise<string | undefined> {
  let dir = dirname(path);
  for (let i = 0; i < 3; i++, dir = dirname(dir)) {
    try { return (await readFile(join(dir, ".project_root"), "utf8")).trim() || undefined; } catch {}
  }
  return undefined;
}

export function isGeminiSessionPath(path: string): boolean {
  return /[\\/]chats[\\/]session-.*\.jsonl?$/.test(path);
}

const PI_SESSION_ID_RE =
  /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export function isPiSessionPath(path: string): boolean {
  return PI_SESSION_ID_RE.test(path);
}

export function piSessionIdFromPath(path: string): string | undefined {
  return path.match(PI_SESSION_ID_RE)?.[1];
}

const GROK_SESSION_ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";

export function isGrokSessionPath(path: string): boolean {
  return new RegExp(`[\\\\/]sessions[\\\\/].+[\\\\/]${GROK_SESSION_ID}[\\\\/]updates\\.jsonl$`, "i").test(path);
}

export function grokSessionIdFromPath(path: string): string | undefined {
  return path.match(new RegExp(`${GROK_SESSION_ID}[\\\\/]updates\\.jsonl$`, "i"))?.[1];
}

export function grokCwdFromEncodedName(encoded: string): string | undefined {
  try {
    const decoded = decodeURIComponent(encoded);
    if (decoded.startsWith("/") || /^[A-Za-z]:[\\/]/.test(decoded)) return decoded;
  } catch {}
  return undefined;
}

async function grokCwd(path: string): Promise<string | undefined> {
  const groupDir = dirname(dirname(path));
  try {
    const fromFile = (await readFile(join(groupDir, ".cwd"), "utf8")).trim();
    if (fromFile) return fromFile;
  } catch {}
  return grokCwdFromEncodedName(groupDir.replace(/\\/g, "/").split("/").pop() ?? "");
}

function parseAgyWorkspaceCwd(workspaceUrisRaw: unknown): string | undefined {
  if (typeof workspaceUrisRaw !== "string" || !workspaceUrisRaw.trim()) return undefined;
  try {
    const parsed = JSON.parse(workspaceUrisRaw);
    if (!Array.isArray(parsed)) return undefined;
    for (const item of parsed) {
      if (typeof item !== "string" || !/^file:\/\//i.test(item.trim())) continue;
      const uri = item.trim();
      try {
        return fileURLToPath(uri);
      } catch {
        if (/^file:\/\/\/[A-Za-z]:/i.test(uri)) {
          return decodeURIComponent(uri.replace(/^file:\/\/\//i, "")).replace(/\//g, "\\");
        }
      }
    }
  } catch {}
  return undefined;
}

export function readAgyConversationSummaries(
  agyHome: string,
): Map<string, { title?: string; cwd?: string; isSubagent: boolean }> {
  const result = new Map<string, { title?: string; cwd?: string; isSubagent: boolean }>();
  const dbPath = join(agyHome, "conversation_summaries.db");
  if (!existsSync(dbPath)) return result;

  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query(
        "SELECT conversation_id, title, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries",
      )
      .all() as Array<{
      conversation_id?: unknown;
      title?: unknown;
      workspace_uris?: unknown;
      parent_conversation_id?: unknown;
      nesting_depth?: unknown;
    }>;

    for (const row of rows) {
      const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
      if (!id) continue;
      const title = typeof row.title === "string" && row.title.trim() ? row.title.trim() : undefined;
      const cwd = parseAgyWorkspaceCwd(row.workspace_uris);
      const isSubagent =
        Number(row.nesting_depth) > 0 ||
        Boolean(row.parent_conversation_id && String(row.parent_conversation_id).trim());
      result.set(id, { title, cwd, isSubagent });
    }
  } catch {
    return new Map();
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return result;
}

function expandHomePrefix(pathValue: string, home: string): string {
  if (pathValue === "~") return home;
  if (pathValue.startsWith("~/") || pathValue.startsWith("~\\")) {
    return join(home, pathValue.slice(2));
  }
  return pathValue;
}

export async function discoverNativeSessions(home = homedir()): Promise<SessionIndexCandidate[]> {
  const claudeHome = home === homedir()
    ? (process.env.CLAUDE_CONFIG_DIR?.trim() || join(home, ".claude"))
    : join(home, ".claude");
  const grokHome = home === homedir() && process.env.GROK_HOME?.trim()
    ? expandHomePrefix(process.env.GROK_HOME.trim(), home)
    : join(home, ".grok");
  const codexHome = home === homedir()
    ? (process.env.CODEX_HOME?.trim() || join(home, ".codex"))
    : join(home, ".codex");
  const agyCliHome = home === homedir()
    ? (process.env.AGY_HOME?.trim() || join(home, ".gemini", "antigravity-cli"))
    : join(home, ".gemini", "antigravity-cli");
  const agyDesktopHome = join(home, ".gemini", "antigravity");
  const workbuddyHome = home === homedir()
    ? (process.env.WORKBUDDY_HOME?.trim() || join(home, ".workbuddy"))
    : join(home, ".workbuddy");
  const dshHome = home === homedir()
    ? (process.env.DSH_TAKO_HOME?.trim() || join(home, ".dsh-tako"))
    : join(home, ".dsh-tako");
  const traeHome = home === homedir()
    ? (process.env.TRAE_HOME?.trim() || join(home, ".trae"))
    : join(home, ".trae");
  const piAgentDir = home === homedir() && process.env.PI_CODING_AGENT_DIR?.trim()
    ? expandHomePrefix(process.env.PI_CODING_AGENT_DIR.trim(), home)
    : join(home, ".pi", "agent");
  const piSessionsDir = home === homedir() && process.env.PI_CODING_AGENT_SESSION_DIR?.trim()
    ? expandHomePrefix(process.env.PI_CODING_AGENT_SESSION_DIR.trim(), home)
    : join(piAgentDir, "sessions");

  const specs: Array<[NativeSessionSource, string, (path: string) => boolean]> = [
    ["claude", join(claudeHome, "projects"), (path) => path.endsWith(".jsonl")],
    ["workbuddy", join(workbuddyHome, "projects"), (path) => path.endsWith(".jsonl")],
    ["workbuddy", join(home, ".codebuddy", "projects"), (path) => path.endsWith(".jsonl")],
    ["codex", join(codexHome, "sessions"), (path) => path.endsWith(".jsonl")],
    ["traex", join(traeHome, "sessions"), (path) => path.endsWith(".jsonl")],
    ["gemini", join(home, ".gemini", "tmp"), isGeminiSessionPath],
    ["grok", join(grokHome, "sessions"), isGrokSessionPath],
    ["pi", piSessionsDir, isPiSessionPath],
    ["dsh-tako", join(dshHome, "sessions"), isDshSessionPath],
  ];
  const output: SessionIndexCandidate[] = [];
  await Promise.all(
    specs.map(async ([source, root, accept]) => {
      const paths = await walk(root, accept);
      const batch = await mapConcurrent(paths, 32, async (path): Promise<SessionIndexCandidate | null> => {
        try {
          const info = await stat(path);
          const cwd = source === "gemini"
            ? await geminiCwd(path)
            : source === "grok"
              ? await grokCwd(path)
              : undefined;
          return { source, path, size: info.size, mtimeMs: info.mtimeMs, cwd };
        } catch {
          return null;
        }
      });
      for (const item of batch) {
        if (item) output.push(item);
      }
    }),
  );

  // Antigravity (agy CLI + Antigravity.app Desktop): 枚举 brain/<dirent>/.system_generated/logs/transcript.jsonl
  const seenAgyIds = new Set<string>();
  const agyHomes = agyCliHome === agyDesktopHome ? [agyCliHome] : [agyCliHome, agyDesktopHome];
  for (const agyHome of agyHomes) {
    const agySummaries = readAgyConversationSummaries(agyHome);
    try {
      const brainDir = join(agyHome, "brain");
      const entries = await readdir(brainDir, { withFileTypes: true });
      const agyJobs: Array<{ transcriptPath: string; id: string; meta?: { title?: string; cwd?: string; isSubagent: boolean } }> = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const transcriptPath = join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl");
        if (!isAgyTranscriptPath(transcriptPath)) continue;
        const id = agyConversationIdFromPath(transcriptPath) ?? entry.name;
        const normId = id.toLowerCase();
        if (seenAgyIds.has(normId)) continue;
        const meta = agySummaries.get(id) ?? agySummaries.get(normId);
        if (meta?.isSubagent === true) continue;
        seenAgyIds.add(normId);
        agyJobs.push({ transcriptPath, id, meta });
      }
      const agyBatch = await mapConcurrent(agyJobs, 32, async ({ transcriptPath, meta }): Promise<SessionIndexCandidate | null> => {
        try {
          const info = await stat(transcriptPath);
          return {
            source: "agy",
            path: transcriptPath,
            size: info.size,
            mtimeMs: info.mtimeMs,
            cwd: meta?.cwd,
            title: meta?.title,
          };
        } catch {
          return null;
        }
      });
      for (const item of agyBatch) {
        if (item) output.push(item);
      }
    } catch {}
  }

  // Mainstream Desktop IDEs & Extensions (Cursor, VS Code Copilot Chat, Cline, Roo Code, Windsurf, Kiro, Trae / Trae CN)
  const ideBatches = await Promise.all([
    discoverCursorSessions(home).catch(() => []),
    discoverVscodeSessions(home).catch(() => []),
    discoverClineAndRooSessions(home).catch(() => []),
    discoverWindsurfSessions(home).catch(() => []),
    discoverKiroSessions(home).catch(() => []),
    discoverTraeDesktopSessions(home).catch(() => []),
  ]);
  for (const batch of ideBatches) {
    for (const item of batch) {
      output.push(item);
    }
  }

  return output;
}
