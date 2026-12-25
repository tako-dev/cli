import { Database } from "bun:sqlite";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveWorkBuddyEffectiveModel } from "./live-probe";

export function registerWorkBuddyDesktopSession(opts: {
  sessionId: string;
  cwd: string;
  prompt: string;
  model?: string;
  home?: string;
}): boolean {
  const wbHome = join(opts.home ?? homedir(), ".workbuddy");
  const projectsDir = join(wbHome, "projects");
  if (existsSync(projectsDir)) {
    try {
      for (const slug of readdirSync(projectsDir)) {
        const dir = join(projectsDir, slug);
        const jsonlPath = join(dir, `${opts.sessionId}.jsonl`);
        if (existsSync(jsonlPath)) {
          writeFileSync(
            join(dir, `${opts.sessionId}.acp-session.json`),
            JSON.stringify({ acpSessionId: opts.sessionId }) + "\n",
            "utf8",
          );
          break;
        }
      }
    } catch {}
  }

  const dbPath = join(wbHome, "workbuddy.db");
  if (!existsSync(dbPath)) return false;
  let db: Database | null = null;
  try {
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 3000");

    const cols = db.query("PRAGMA table_info(sessions)").all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    if (!Array.isArray(cols) || cols.length === 0) return false;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("id")) return false;

    const existing = db.query("SELECT 1 FROM sessions WHERE id = ? LIMIT 1").get(opts.sessionId);
    if (existing) return true;

    // Inspect all UNIQUE indexes and composite primary-key columns on sessions so we never clone UNIQUE values from templateRow.
    const uniqueCols = new Set<string>();
    for (const col of cols) {
      if (col.pk > 0 && col.name !== "id") uniqueCols.add(col.name);
    }
    const indexes = db.query("PRAGMA index_list(sessions)").all() as Array<{
      name: string;
      unique: number;
    }>;
    for (const idx of indexes) {
      if (idx.unique !== 1 || !idx.name) continue;
      const escapedIdx = idx.name.replace(/"/g, '""');
      const idxCols = db.query(`PRAGMA index_info("${escapedIdx}")`).all() as Array<{ name: string | null }>;
      for (const ic of idxCols) {
        if (ic.name && ic.name !== "id") uniqueCols.add(ic.name);
      }
    }

    const orderCol = colNames.has("updated_at") ? "updated_at" : "rowid";
    const templateRow = (db
      .query(`SELECT * FROM sessions ORDER BY ${orderCol} DESC LIMIT 1`)
      .get() ?? {}) as Record<string, unknown>;

    const effectiveModel = resolveWorkBuddyEffectiveModel(opts.model, opts.home ?? homedir()) ?? null;
    const title = opts.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "Tako Mesh Session";
    const now = Date.now();
    const overrides: Record<string, unknown> = {
      id: opts.sessionId,
      cwd: opts.cwd,
      user_id:
        typeof templateRow.user_id === "string" && templateRow.user_id.trim()
          ? templateRow.user_id
          : "anonymous",
      title,
      custom_title: null,
      status: "active",
      created_at: now,
      updated_at: now,
      last_activity_at: now,
      deleted_at: null,
      is_playground: 0,
      is_background_automation: null,
      source_mode: templateRow.source_mode ?? "craft",
      mode: templateRow.mode ?? "craft",
      model: effectiveModel ?? (templateRow.model as string | null) ?? null,
      permission_mode: templateRow.permission_mode ?? "default",
      use_sandbox_cli: templateRow.use_sandbox_cli ?? 1,
      addon_selection:
        templateRow.addon_selection ??
        JSON.stringify({
          version: 1,
          welcomeMode: "working",
          interactionMode: "craft",
          permissionMode: "default",
        }),
      thought_level: templateRow.thought_level ?? "medium",
      transport: "local",
      unread: 0,
      space_id: null,
      group_id: null,
      group_title: null,
      released_from_automation_id: null,
    };

    const insertCols: string[] = [];
    const insertVals: any[] = [];
    for (const col of cols) {
      let val: unknown;
      if (Object.prototype.hasOwnProperty.call(overrides, col.name)) {
        val = overrides[col.name];
      } else if (uniqueCols.has(col.name)) {
        // Never clone UNIQUE column values from an existing user session.
        if (col.dflt_value !== null) {
          continue;
        }
        if (col.notnull === 1) {
          const upperType = (col.type || "").toUpperCase();
          val =
            upperType.includes("INT") || upperType.includes("NUM") || upperType.includes("REAL")
              ? now + Math.floor(Math.random() * 100_000)
              : `mesh-${opts.sessionId}-${col.name}`;
        } else {
          val = null;
        }
      } else if (Object.prototype.hasOwnProperty.call(templateRow, col.name)) {
        val = templateRow[col.name];
      } else {
        val = undefined;
      }

      if (val === undefined || val === null) {
        if (col.dflt_value !== null) {
          continue;
        }
        if (col.notnull === 1) {
          const upperType = (col.type || "").toUpperCase();
          val = upperType.includes("INT") || upperType.includes("NUM") || upperType.includes("REAL") ? 0 : "";
        } else {
          val = null;
        }
      }

      insertCols.push(`"${col.name.replace(/"/g, '""')}"`);
      insertVals.push(val);
    }

    const placeholders = insertCols.map(() => "?").join(", ");
    const result = db
      .query(`INSERT OR IGNORE INTO sessions (${insertCols.join(", ")}) VALUES (${placeholders})`)
      .run(...insertVals);
    return result.changes > 0;
  } catch {
    return false;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
