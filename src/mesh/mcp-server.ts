import { createInterface } from "node:readline";
import { MeshBus } from "./bus";
import type { LiveSessionStatus } from "../sessions/types";
import { ALLOWED_LAUNCH_CLIENTS, type LaunchFormMode } from "./launcher";
import type { InteractionAction, InteractionAnswers } from "./protocol";

const ALLOWED_LAUNCH_MODES: ReadonlySet<string> = new Set(["headless", "terminal", "gui"]);
const ALLOWED_INTERACT_ACTIONS: ReadonlySet<string> = new Set(["approve", "reject", "answer", "pause", "cancel"]);

export const TAKO_MESH_MCP_TOOLS = [
  {
    name: "tako_session_list",
    description:
      "List local AI coding sessions across all CLI and Desktop IDE tools (Claude Code, Codex, Antigravity/agy, WorkBuddy, Grok, Pi, Trae, DSH Tako, Cursor, VS Code, Cline, Roo Code, Windsurf, Kiro), showing online/resumable status and marking your own session with isSelf=true.",
    inputSchema: {
      type: "object",
      properties: {
        client: {
          type: "string",
          description:
            "Optional filter by client source (agy, claude, workbuddy, codex, grok, pi, traex, dsh-tako, cursor, vscode, cline, roo, windsurf, kiro).",
        },
        cwd: {
          type: "string",
          description: "Optional substring filter on working directory.",
        },
        status: {
          type: "string",
          enum: ["running", "waiting_approval", "idle_online", "offline_resumable"],
          description: "Optional filter by session status.",
        },
        query: {
          type: "string",
          description: "Optional keyword search across title, preview, and project name.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          default: 25,
        },
      },
    },
  },
  {
    name: "tako_session_launch",
    description:
      "Launch a new AI session in any local CLI or Desktop IDE (with optional isolated Git worktree so parallel collaborators do not conflict on files).",
    inputSchema: {
      type: "object",
      required: ["client", "cwd"],
      properties: {
        client: {
          type: "string",
          enum: [...ALLOWED_LAUNCH_CLIENTS],
          description: "Target client to launch (claude, workbuddy, codex, agy, grok, pi, antigravity, dsh-tako).",
        },
        cwd: {
          type: "string",
          description: "Working directory path for the new session.",
        },
        prompt: {
          type: "string",
          description: "Initial task prompt to run in headless mode.",
        },
        mode: {
          type: "string",
          enum: ["headless", "terminal", "gui"],
          default: "headless",
        },
        model: {
          type: "string",
          description: "Optional model identifier override.",
        },
        isolate_worktree: {
          type: "boolean",
          default: false,
          description: "Create a clean sibling Git worktree automatically before launching.",
        },
        name: {
          type: "string",
          description: "Optional short name for worktree branch slug.",
        },
      },
    },
  },
  {
    name: "tako_session_chat",
    description:
      "Send a message to another local CLI or IDE session (auto-selecting in-place Local RPC wake, managed PTY socket, hook mailbox, or headless resume) and optionally wait for its reply.",
    inputSchema: {
      type: "object",
      required: ["session_id", "message"],
      properties: {
        session_id: {
          type: "string",
          description: "Target sessionId from tako_session_list (e.g. 'workbuddy:uuid' or 'claude:uuid').",
        },
        message: {
          type: "string",
          description: "Prompt or question to deliver to the target session.",
        },
        wait: {
          type: "boolean",
          default: true,
          description: "Wait synchronously for the reply (true) or dispatch asynchronously (false).",
        },
        timeout_ms: {
          type: "integer",
          minimum: 1000,
          maximum: 600000,
          default: 120000,
        },
        model: {
          type: "string",
          description: "Optional model identifier override for this turn.",
        },
      },
    },
  },
  {
    name: "tako_session_read",
    description:
      "Read normalized conversation turns (including structured tool calls, live status, pending interactions, and last turn summary) from a local CLI or IDE session incrementally by turn cursor.",
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        session_id: {
          type: "string",
          description: "Target sessionId from tako_session_list.",
        },
        since_turn: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Return turns with ordinal >= since_turn. When 0 (default), returns the latest tail window unless from_start=true.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          default: 20,
        },
        from_start: {
          type: "boolean",
          default: false,
          description: "When true with since_turn=0, paginate forward from the oldest turn instead of returning the latest tail window.",
        },
      },
    },
  },
  {
    name: "tako_session_interact",
    description:
      "Respond remotely to a session's pending approval request (approve/reject), interactive ask_question prompt (answer), or gracefully pause/cancel a running session (pause/cancel).",
    inputSchema: {
      type: "object",
      required: ["session_id", "action"],
      properties: {
        session_id: {
          type: "string",
          description: "Target sessionId from tako_session_list.",
        },
        action: {
          type: "string",
          enum: ["approve", "reject", "answer", "pause", "cancel"],
          description: "Interaction decision: approve, reject, answer, pause, or cancel.",
        },
        interaction_id: {
          type: "string",
          description: "Optional pendingInteraction.id for optimistic concurrency validation.",
        },
        message: {
          type: "string",
          description: "Optional reason (for approve/reject) or freeform reply text (for answer).",
        },
        answers: {
          type: "string",
          description:
            "Optional JSON-encoded object/array of answers (or plain answer text) for ask_question interactions.",
        },
        wait: {
          type: "boolean",
          default: false,
          description:
            "For ask_question remote answers delivered via chat, whether to wait synchronously for the next reply.",
        },
      },
    },
  },
] as const;

export async function dispatchTakoMeshToolCall(
  bus: MeshBus,
  toolName: string,
  args: Record<string, any>,
  callerPid = process.ppid,
): Promise<{ isError?: boolean; content: Array<{ type: "text"; text: string }> }> {
  try {
    if (toolName === "tako_session_list") {
      const sessions = await bus.listSessions({
        client: typeof args.client === "string" ? args.client : undefined,
        cwd: typeof args.cwd === "string" ? args.cwd : undefined,
        status: typeof args.status === "string" ? (args.status as LiveSessionStatus) : undefined,
        query: typeof args.query === "string" ? args.query : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        callerPid,
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, count: sessions.length, sessions }, null, 2) }],
      };
    }

    if (toolName === "tako_session_launch") {
      const client = typeof args.client === "string" ? args.client.trim() : "";
      if (!ALLOWED_LAUNCH_CLIENTS.has(client)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Unsupported or disallowed client '${client}'. Allowed clients: ${[...ALLOWED_LAUNCH_CLIENTS].join(", ")}`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      if (args.mode !== undefined && (typeof args.mode !== "string" || !ALLOWED_LAUNCH_MODES.has(args.mode))) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Invalid launch mode '${String(args.mode)}'. Allowed modes: headless, terminal, gui`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      const res = await bus.launchSession({
        client,
        cwd: typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : process.cwd(),
        prompt: typeof args.prompt === "string" ? args.prompt : undefined,
        mode: typeof args.mode === "string" ? (args.mode as LaunchFormMode) : undefined,
        model: typeof args.model === "string" ? args.model : undefined,
        isolateWorktree: Boolean(args.isolate_worktree),
        name: typeof args.name === "string" ? args.name : undefined,
      });
      return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    }

    if (toolName === "tako_session_chat") {
      const res = await bus.chatSession({
        sessionId: String(args.session_id ?? ""),
        message: String(args.message ?? ""),
        wait: args.wait !== false,
        timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
        model: typeof args.model === "string" ? args.model : undefined,
        callerPid,
      });
      return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    }

    if (toolName === "tako_session_read") {
      const res = await bus.readSession({
        sessionId: String(args.session_id ?? ""),
        sinceTurn: typeof args.since_turn === "number" ? args.since_turn : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        fromStart: typeof args.from_start === "boolean" ? args.from_start : undefined,
      });
      return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    }

    if (toolName === "tako_session_interact") {
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: false, error: "Missing required non-empty 'session_id'." }, null, 2),
            },
          ],
        };
      }
      const action = typeof args.action === "string" ? args.action.trim() : "";
      if (!ALLOWED_INTERACT_ACTIONS.has(action)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: false,
                  error: `Invalid interaction action '${action}'. Allowed actions: approve, reject, answer, pause, cancel`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      let parsedAnswers: InteractionAnswers | undefined;
      if (typeof args.answers === "string" && args.answers.trim()) {
        try {
          const decoded = JSON.parse(args.answers);
          if (Array.isArray(decoded)) {
            parsedAnswers = decoded.map((v) => (Array.isArray(v) ? v.map((item) => String(item)) : String(v)));
          } else if (decoded && typeof decoded === "object") {
            parsedAnswers = decoded as Record<string, string | string[]>;
          } else {
            parsedAnswers = [args.answers.trim()];
          }
        } catch {
          parsedAnswers = [args.answers.trim()];
        }
      } else if (Array.isArray(args.answers) || (args.answers && typeof args.answers === "object")) {
        parsedAnswers = args.answers;
      }
      const res = await bus.interactSession({
        sessionId,
        action: action as InteractionAction,
        interactionId: typeof args.interaction_id === "string" ? args.interaction_id : undefined,
        message: typeof args.message === "string" ? args.message : undefined,
        answers: parsedAnswers,
        wait: typeof args.wait === "boolean" ? args.wait : undefined,
        callerPid,
      });
      return {
        isError: !res.ok,
        content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
      };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
    };
  } catch (err) {
    return {
      isError: true,
      content: [{ type: "text", text: `Tool execution error: ${(err as Error).message}` }],
    };
  }
}

export async function runTakoMeshMcpServer(opts?: {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  bus?: MeshBus;
  callerPid?: number;
}): Promise<void> {
  const stdin = opts?.stdin ?? process.stdin;
  const stdout = opts?.stdout ?? process.stdout;
  const bus = opts?.bus ?? new MeshBus();
  const callerPid = opts?.callerPid ?? process.ppid;

  const writeMsg = (payload: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let req: any;
    try {
      req = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!req || typeof req !== "object") continue;
    const id = req.id;
    const method = req.method;

    if (method === "notifications/initialized" || id === undefined) {
      continue;
    }

    if (method === "initialize") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: req.params?.protocolVersion || "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "tako-mesh", version: process.env.VERSION || "0.4.0" },
          instructions:
            "Tako Mesh connects all local CLI and Desktop IDE AI sessions on this machine. Use tako_session_list, tako_session_read, tako_session_launch, tako_session_chat, and tako_session_interact to inspect, collaborate, and respond to pending approvals or questions across tools.",
        },
      });
      continue;
    }

    if (method === "ping") {
      writeMsg({ jsonrpc: "2.0", id, result: {} });
      continue;
    }

    if (method === "tools/list") {
      writeMsg({
        jsonrpc: "2.0",
        id,
        result: { tools: TAKO_MESH_MCP_TOOLS },
      });
      continue;
    }

    if (method === "tools/call") {
      const toolName = String(req.params?.name ?? "");
      const rawArgs = req.params?.arguments;
      let parsedArgs: Record<string, any>;
      if (rawArgs === undefined || rawArgs === null) {
        parsedArgs = {};
      } else if (typeof rawArgs === "string") {
        try {
          const decoded = JSON.parse(rawArgs || "{}");
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            writeMsg({
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "Invalid params: tool arguments must decode to a JSON object" },
            });
            continue;
          }
          parsedArgs = decoded;
        } catch (err) {
          writeMsg({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32602,
              message: `Invalid params: malformed tool arguments JSON (${(err as Error).message})`,
            },
          });
          continue;
        }
      } else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        parsedArgs = rawArgs;
      } else {
        writeMsg({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: tool arguments must be a JSON object" },
        });
        continue;
      }
      const result = await dispatchTakoMeshToolCall(bus, toolName, parsedArgs, callerPid);
      writeMsg({ jsonrpc: "2.0", id, result });
      continue;
    }

    writeMsg({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}
