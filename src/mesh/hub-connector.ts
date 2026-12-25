import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MeshBus, MeshSessionView } from "./bus";
import {
  isSessionAllowedForUplink,
  loadMeshConfig,
  redactSecretsForUplink,
  resolveMeshDir,
  type TakoMeshConfig,
} from "./config";
import type { PendingInteraction, ToolStepMeta } from "./protocol";

function sanitizePendingInteractionForUplink(p: PendingInteraction): PendingInteraction {
  return {
    ...p,
    summary: redactSecretsForUplink(p.summary),
    ...(p.command ? { command: redactSecretsForUplink(p.command) } : {}),
    ...(p.diffPreview ? { diffPreview: redactSecretsForUplink(p.diffPreview) } : {}),
    ...(Array.isArray(p.questions)
      ? {
          questions: p.questions.map((q) => ({
            ...q,
            question: redactSecretsForUplink(q.question),
            options: q.options.map((opt) => redactSecretsForUplink(opt)),
          })),
        }
      : {}),
  };
}

function sanitizeToolStepForUplink(tool: ToolStepMeta): ToolStepMeta {
  return {
    ...tool,
    summary: redactSecretsForUplink(tool.summary),
    ...(tool.argsPreview ? { argsPreview: redactSecretsForUplink(tool.argsPreview) } : {}),
    ...(tool.outputPreview ? { outputPreview: redactSecretsForUplink(tool.outputPreview) } : {}),
  };
}

export interface HubRemoteCommand {
  command_id: string;
  action: "chat" | "launch" | "read";
  session_id?: string;
  client?: string;
  cwd?: string;
  message?: string;
  model?: string;
  wait?: boolean;
}

function expandTilde(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return p;
}

export async function resolveHubBearerToken(config: TakoMeshConfig): Promise<string | undefined> {
  const hub = config.hub;
  if (!hub) return undefined;
  if (hub.tokenEnv && process.env[hub.tokenEnv]?.trim()) {
    return process.env[hub.tokenEnv]!.trim();
  }
  if (hub.tokenFile) {
    const p = expandTilde(hub.tokenFile);
    try {
      if (existsSync(p)) {
        const tok = (await readFile(p, "utf8")).trim();
        if (tok) return tok;
      }
    } catch {}
  }
  return undefined;
}

export class MeshHubConnector {
  private readonly bus: MeshBus;
  private readonly takoHome?: string;
  private readonly fetchFn: typeof fetch;

  constructor(bus: MeshBus, opts?: { takoHome?: string; fetchFn?: typeof fetch }) {
    this.bus = bus;
    this.takoHome = opts?.takoHome;
    this.fetchFn = opts?.fetchFn ?? fetch;
  }

  /**
   * Produces standardized session caller headers for remote MCP gateways.
   * Respects privacy gate: if caller repo is disallowed by allowedGitOrgs, repo/cwd details are omitted.
   */
  async buildRemoteMcpIdentityHeaders(callerPid = process.ppid): Promise<Record<string, string>> {
    const cfg = await loadMeshConfig(this.takoHome);
    const who = await this.bus.whois(callerPid);
    const allowed = isSessionAllowedForUplink({ cwd: who.cwd, gitOrg: who.gitOrg }, cfg.privacy);
    const headers: Record<string, string> = {
      "X-Mesh-Caller-Origin": "local-session",
      "X-Mesh-Device-Id": cfg.deviceId,
    };
    if (who.client) {
      headers["X-Mesh-Caller-Client"] = who.client;
    }
    if (who.sessionId && allowed) {
      headers["X-Mesh-Caller-Session"] = who.sessionId;
    }
    if (who.gitRepo && allowed) {
      headers["X-Mesh-Caller-Repo"] = who.gitRepo;
    }
    return headers;
  }

  /**
   * Filters local sessions strictly through the physical PrivacyFilter before any byte leaves localhost.
   */
  async collectSanitizedUplinkSessions(): Promise<MeshSessionView[]> {
    const cfg = await loadMeshConfig(this.takoHome);
    const sessions = await this.bus.listSessions({ limit: 50 });
    return sessions
      .filter((s) => isSessionAllowedForUplink({ cwd: s.cwd, gitOrg: s.gitOrg }, cfg.privacy))
      .map((s) => ({
        ...s,
        title: s.title ? redactSecretsForUplink(s.title) : undefined,
        preview: redactSecretsForUplink(s.preview),
        ...(s.currentActivity ? { currentActivity: redactSecretsForUplink(s.currentActivity) } : {}),
        ...(s.pendingInteraction
          ? { pendingInteraction: sanitizePendingInteractionForUplink(s.pendingInteraction) }
          : {}),
      }));
  }

  async syncOnce(opts?: {
    executeCommands?: boolean;
    timeoutMs?: number;
  }): Promise<{
    ok: boolean;
    uploadedSessions: number;
    executedCommands: number;
    error?: string;
  }> {
    const executeCommands = opts?.executeCommands !== false;
    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const cfg = await loadMeshConfig(this.takoHome);
    if (!cfg.enabled || !cfg.hub?.url) {
      return { ok: true, uploadedSessions: 0, executedCommands: 0 };
    }
    const token = await resolveHubBearerToken(cfg);
    const baseUrl = cfg.hub.url.replace(/\/+$/, "");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Mesh-Device-Id": cfg.deviceId,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    const allowedSessions = await this.collectSanitizedUplinkSessions();

    // 1. Heartbeat + active allowed sessions snapshot
    const hbRes = await this.fetchFn(`${baseUrl}/heartbeat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        device_id: cfg.deviceId,
        platform: process.platform,
        timestamp: Date.now(),
        sessions: allowedSessions,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!hbRes.ok) {
      return {
        ok: false,
        uploadedSessions: 0,
        executedCommands: 0,
        error: `Hub heartbeat failed with HTTP ${hbRes.status}`,
      };
    }
    const hbData = (await hbRes.json().catch(() => ({}))) as {
      context_snippet?: string;
      commands?: HubRemoteCommand[];
    };

    if (typeof hbData.context_snippet === "string") {
      const meshDir = resolveMeshDir(this.takoHome);
      await mkdir(meshDir, { recursive: true, mode: 0o700 });
      await writeFile(join(meshDir, "hub-context.md"), hbData.context_snippet, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    if (!executeCommands) {
      return {
        ok: true,
        uploadedSessions: allowedSessions.length,
        executedCommands: 0,
      };
    }

    // 2. Poll or drain remote mailbox commands
    let commands: HubRemoteCommand[] = Array.isArray(hbData.commands) ? hbData.commands : [];
    if (commands.length === 0) {
      const pollRes = await this.fetchFn(`${baseUrl}/mailbox/poll`, {
        method: "POST",
        headers,
        body: JSON.stringify({ device_id: cfg.deviceId, limit: 5 }),
        signal: AbortSignal.timeout(timeoutMs),
      }).catch(() => null);
      if (pollRes?.ok) {
        const pollJson = (await pollRes.json().catch(() => ({}))) as { commands?: HubRemoteCommand[] };
        if (Array.isArray(pollJson.commands)) commands = pollJson.commands;
      }
    }

    let executed = 0;
    for (const cmd of commands) {
      if (!cmd?.command_id) continue;
      let outcome: Record<string, unknown>;
      try {
        if (cmd.action === "chat" && cmd.session_id && cmd.message) {
          const target = allowedSessions.find((s) => s.sessionId === cmd.session_id || s.nativeId === cmd.session_id);
          if (!target) {
            outcome = { ok: false, error: "Target session not found or restricted by local privacy policy." };
          } else {
            const res = await this.bus.chatSession({
              sessionId: target.sessionId,
              message: cmd.message,
              wait: cmd.wait !== false,
              ...(cmd.model ? { model: cmd.model } : {}),
              callerSessionId: "hub:remote",
            });
            outcome = {
              ok: res.ok,
              driver: res.driver,
              reply_text: res.replyText ? redactSecretsForUplink(res.replyText) : undefined,
              queued: res.queued,
              error: res.error,
            };
          }
        } else if (cmd.action === "read" && cmd.session_id) {
          const target = allowedSessions.find((s) => s.sessionId === cmd.session_id || s.nativeId === cmd.session_id);
          if (!target) {
            outcome = { ok: false, error: "Target session not found or restricted by local privacy policy." };
          } else {
            const res = await this.bus.readSession({ sessionId: target.sessionId, limit: 10 });
            outcome = {
              ok: res.ok,
              ...(res.status ? { status: res.status } : {}),
              ...(res.currentActivity ? { current_activity: redactSecretsForUplink(res.currentActivity) } : {}),
              ...(res.pendingInteraction
                ? { pending_interaction: sanitizePendingInteractionForUplink(res.pendingInteraction) }
                : {}),
              turns: res.turns.map((t) => ({
                ...t,
                text: redactSecretsForUplink(t.text),
                ...(t.tool ? { tool: sanitizeToolStepForUplink(t.tool) } : {}),
              })),
              next_turn: res.nextTurn,
              error: res.error,
            };
          }
        } else {
          outcome = { ok: false, error: `Unsupported remote command action: ${cmd.action}` };
        }
      } catch (err) {
        outcome = { ok: false, error: (err as Error).message };
      }

      await this.fetchFn(`${baseUrl}/mailbox/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          device_id: cfg.deviceId,
          command_id: cmd.command_id,
          result: outcome,
        }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {});
      executed++;
    }

    return {
      ok: true,
      uploadedSessions: allowedSessions.length,
      executedCommands: executed,
    };
  }
}
