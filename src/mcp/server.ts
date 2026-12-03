import {
  TAKO_MCP_INITIALIZE_INSTRUCTIONS,
  TAKO_MCP_TOOLS,
  executeTakoAccountStatus,
  executeTakoConsult,
  executeTakoGenerateAudio,
  executeTakoGenerateImage,
  executeTakoGenerateMusic,
  executeTakoGenerateVideo,
  executeTakoWebSearch,
  resolveTakoMcpCredentials,
  type McpToolDeps,
  type TakoMcpCredentials,
} from "./tools";
import {
  type CloudMcpCatalog,
  executeCloudMcpTool,
  fetchCloudMcpCatalog,
  isCloudBridgeDisabled,
  stripToolMeta,
} from "./bridge";

const LOCAL_BUILTIN_TOOL_NAMES = new Set(TAKO_MCP_TOOLS.map((t) => t.name));

async function tryResolveCloudCatalog(
  deps?: McpServerDeps,
  opts?: { timeoutMs?: number },
): Promise<{ creds: TakoMcpCredentials; catalog: CloudMcpCatalog } | null> {
  if (isCloudBridgeDisabled(deps)) return null;
  const creds = await resolveTakoMcpCredentials({ env: deps?.env, takoHome: deps?.takoHome });
  if (!creds.apiKey || !creds.baseUrl) return null;
  const catalog = await fetchCloudMcpCatalog(creds, deps, opts);
  if (!catalog) return null;
  return { creds, catalog };
}

export const MCP_DEFAULT_PROTOCOL_VERSION = "2025-11-25" as const;

export interface McpServerDeps extends McpToolDeps {
  version?: string;
}

export interface RunTakoMcpServerOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  deps?: McpServerDeps;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizeToolArguments(raw: unknown): { args?: Record<string, unknown>; valid: boolean } {
  if (raw === undefined) return { args: {}, valid: true };
  let cur: unknown = raw;
  for (let i = 0; i < 4; i++) {
    if (typeof cur === "string") {
      const trimmed = cur.trim();
      if (!trimmed) return { args: {}, valid: true };
      try {
        cur = JSON.parse(trimmed);
        continue;
      } catch {
        return { valid: false };
      }
    }
    if (isPlainObject(cur)) {
      const keys = Object.keys(cur);
      if (keys.length === 1 && (keys[0] === "Arguments" || keys[0] === "arguments")) {
        const inner = cur[keys[0]];
        if (typeof inner === "string" || isPlainObject(inner)) {
          cur = inner;
          continue;
        }
      }
      return { args: cur, valid: true };
    }
    return { valid: false };
  }
  return isPlainObject(cur) ? { args: cur, valid: true } : { valid: false };
}

function jsonRpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  };
}

/**
 * 纯函数 JSON-RPC 2.0 MCP 请求处理器：
 * - 通知（无 id）返回 null，不输出任何响应
 * - 未知方法（含 agy 1.5.12 的 server/discover）立即返回 -32601，绝不挂起
 */
export async function handleMcpRequest(
  msg: unknown,
  deps?: McpServerDeps,
): Promise<Record<string, unknown> | null> {
  if (!isPlainObject(msg)) {
    return jsonRpcError(null, -32600, "Invalid Request");
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  const id = hasId ? msg.id : undefined;
  const method = msg.method;

  if (typeof method !== "string" || !method.trim()) {
    if (!hasId) {
      return null;
    }
    return jsonRpcError(id, -32600, "Invalid Request");
  }

  // Notifications carry no id and MUST NOT receive a response.
  if (!hasId) {
    return null;
  }

  const params = isPlainObject(msg.params) ? msg.params : {};

  switch (method) {
    case "initialize": {
      const clientProtocolVersion =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : MCP_DEFAULT_PROTOCOL_VERSION;
      const cloud = await tryResolveCloudCatalog(deps, { timeoutMs: 1500 });
      const instructions = cloud?.catalog.instructions?.trim() || TAKO_MCP_INITIALIZE_INSTRUCTIONS;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: clientProtocolVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: "tako",
            version: deps?.version ?? (process.env.VERSION || "dev"),
          },
          instructions,
        },
      };
    }

    case "ping":
      return {
        jsonrpc: "2.0",
        id,
        result: {},
      };

    case "tools/list": {
      const cloud = await tryResolveCloudCatalog(deps);
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: cloud ? stripToolMeta(cloud.catalog.tools) : TAKO_MCP_TOOLS },
      };
    }

    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name.trim() : "";
      if (!toolName) {
        return jsonRpcError(id, -32602, "Invalid params: missing tool name");
      }

      const normalized = normalizeToolArguments(params.arguments);
      if (!normalized.valid || !normalized.args) {
        return jsonRpcError(id, -32602, "Invalid params: arguments must be an object");
      }
      const toolArgs = normalized.args;

      const cloud = await tryResolveCloudCatalog(deps);
      if (cloud) {
        const hasCloudTool = cloud.catalog.tools.some((t) => t.name === toolName);
        if (hasCloudTool) {
          const outcome = await executeCloudMcpTool(
            toolName,
            toolArgs,
            cloud.catalog,
            cloud.creds,
            deps,
          );
          if (outcome.handled && outcome.result) {
            return { jsonrpc: "2.0", id, result: outcome.result };
          }
          // Only fall through to local implementation if the gateway doesn't expose /v1/mcp
          // (404 / 405 / 501 / non-JSON). Any RPC error or transport error returns above to
          // guarantee zero duplicate paid submissions.
        } else if (!LOCAL_BUILTIN_TOOL_NAMES.has(toolName)) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
            },
          };
        }
      }

      switch (toolName) {
        case "tako_generate_image":
          return { jsonrpc: "2.0", id, result: await executeTakoGenerateImage(toolArgs, deps) };
        case "tako_generate_video":
          return { jsonrpc: "2.0", id, result: await executeTakoGenerateVideo(toolArgs, deps) };
        case "tako_generate_audio":
          return { jsonrpc: "2.0", id, result: await executeTakoGenerateAudio(toolArgs, deps) };
        case "tako_generate_music":
          return { jsonrpc: "2.0", id, result: await executeTakoGenerateMusic(toolArgs, deps) };
        case "tako_web_search":
          return { jsonrpc: "2.0", id, result: await executeTakoWebSearch(toolArgs, deps) };
        case "tako_consult":
          return { jsonrpc: "2.0", id, result: await executeTakoConsult(toolArgs, deps) };
        case "tako_account_status":
          return { jsonrpc: "2.0", id, result: await executeTakoAccountStatus(toolArgs, deps) };
        default:
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
            },
          };
      }
    }

    case "resources/list":
      return {
        jsonrpc: "2.0",
        id,
        result: { resources: [] },
      };

    case "prompts/list":
      return {
        jsonrpc: "2.0",
        id,
        result: { prompts: [] },
      };

    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * 启动 stdio JSON-RPC 2.0 MCP Server：
 * - 按换行分帧，兼容 chunk 切分、单 chunk 多行、\r\n、空行与非法 JSON（返回 -32700）
 * - stdout 仅输出单行 JSON + '\n'，严禁使用 console.log
 * - stdin EOF 时等待在途请求完成后优雅退出
 */
export async function runTakoMcpServer(opts?: RunTakoMcpServerOptions): Promise<void> {
  const stdin = opts?.stdin ?? process.stdin;
  const stdout = opts?.stdout ?? process.stdout;
  const deps = opts?.deps;

  const writeResponse = (payload: Record<string, unknown>) => {
    stdout.write(`${JSON.stringify(payload)}\n`);
  };

  let buffer = "";
  let queue: Promise<void> = Promise.resolve();

  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line) return;

    queue = queue
      .then(async () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          writeResponse(jsonRpcError(null, -32700, "Parse error"));
          return;
        }

        const response = await handleMcpRequest(parsed, deps);
        if (response !== null) {
          writeResponse(response);
        }
      })
      .catch(() => {
        // Keep the stdio loop alive even if an unexpected error occurs.
      });
  };

  await new Promise<void>((resolveDone) => {
    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf("\n");
      }
    };

    const finish = () => {
      if (buffer.trim().length > 0) {
        processLine(buffer);
        buffer = "";
      }
      void queue.finally(() => {
        stdin.off("data", onData);
        stdin.off("end", onEnd);
        stdin.off("error", onError);
        resolveDone();
      });
    };

    const onEnd = () => finish();
    const onError = () => finish();

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onError);
    if (typeof stdin.resume === "function") {
      stdin.resume();
    }
  });
}
