import {
  TAKO_MCP_BRIDGE_HEADER,
  clearCloudMcpBridgeCache,
  fetchCloudMcpCatalog,
  isCloudBridgeDisabled,
  isCloudEndpointMissing,
  stripToolMeta,
  type CloudArtifactMeta,
  type CloudAsyncMeta,
  type CloudLocalInputSpec,
  type CloudLocalOutputSpec,
  type CloudMcpCatalog,
  type CloudToolDefinition,
  type CloudToolTakoMeta,
} from "./bridge-catalog";
import { prepareCloudArguments, processCloudArtifacts } from "./bridge-io";
import type { McpContentItem, McpToolDeps, McpToolResult, TakoMcpCredentials } from "./schemas";
import { errorResult, fetchApiNoRedirect, sleepMs, truncateText } from "./shared";

export {
  TAKO_MCP_BRIDGE_HEADER,
  clearCloudMcpBridgeCache,
  fetchCloudMcpCatalog,
  isCloudBridgeDisabled,
  stripToolMeta,
  type CloudLocalInputSpec,
  type CloudLocalOutputSpec,
  type CloudMcpCatalog,
  type CloudToolDefinition,
  type CloudToolTakoMeta,
};

async function callCloudRpc(
  toolName: string,
  args: Record<string, unknown>,
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<{
  unsupported?: boolean;
  rpcError?: string;
  result?: { content: McpContentItem[]; isError?: boolean; _meta?: Record<string, unknown> };
}> {
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${creds.apiKey}`,
        [TAKO_MCP_BRIDGE_HEADER]: "1",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    });
  } catch (err) {
    return {
      rpcError: `Cloud MCP request failed (do NOT auto-retry paid calls): ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (isCloudEndpointMissing(res)) {
    return { unsupported: true };
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      rpcError: `Cloud MCP returned HTTP ${res.status}: ${truncateText(errText)}`,
    };
  }

  let parsed: {
    jsonrpc?: string;
    result?: { content?: McpContentItem[]; isError?: boolean; _meta?: Record<string, unknown> };
    error?: { code?: number; message?: string };
  };
  try {
    parsed = (await res.json()) as typeof parsed;
  } catch (err) {
    return {
      rpcError: `Failed to parse Cloud MCP JSON-RPC response: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (parsed.jsonrpc !== "2.0") {
    return { unsupported: true };
  }
  if (parsed.error) {
    return { rpcError: parsed.error.message || `Cloud MCP JSON-RPC error (${parsed.error.code ?? "unknown"})` };
  }
  if (!parsed.result || !Array.isArray(parsed.result.content)) {
    return { rpcError: "Cloud MCP response missing result.content." };
  }
  return {
    result: {
      content: parsed.result.content,
      isError: parsed.result.isError,
      _meta: parsed.result._meta,
    },
  };
}

export interface CloudBridgeCallOutcome {
  handled: boolean;
  result?: McpToolResult;
}

/**
 * Execute a tool via the Cloud MCP Gateway bridge:
 * 1) Upload declared local_inputs to POST /v1/mcp/uploads
 * 2) Invoke POST /v1/mcp (X-Tako-MCP-Bridge: 1)
 * 3) Poll _meta.tako_async until completed or timeout
 * 4) Download, verify, and atomically write _meta.tako_artifacts to user-controlled paths
 *
 * Returns `{ handled: false }` ONLY when the server does not implement `/v1/mcp`
 * (404 / 405 / 501 / HTML), so callers can safely fall back to local execution without
 * ever risking duplicate paid submissions.
 */
export async function executeCloudMcpTool(
  toolName: string,
  originalArgs: Record<string, unknown>,
  catalog: CloudMcpCatalog,
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<CloudBridgeCallOutcome> {
  const toolDef = catalog.tools.find((t) => t.name === toolName);
  const localInputs = toolDef?._meta?.tako?.local_inputs;

  // Step 1: Upload local input paths to ephemeral server storage
  const prepared = await prepareCloudArguments(originalArgs, localInputs, creds, deps);
  if (prepared.unsupported) {
    return { handled: false };
  }
  if (prepared.error || !prepared.args) {
    return { handled: true, result: errorResult(prepared.error ?? "Invalid tool arguments.") };
  }

  // Step 2: Execute cloud RPC
  const initial = await callCloudRpc(toolName, prepared.args, creds, deps);
  if (initial.unsupported) {
    return { handled: false };
  }
  if (initial.rpcError || !initial.result) {
    return { handled: true, result: errorResult(initial.rpcError ?? "Cloud MCP call failed.") };
  }
  let currentResult = initial.result;

  // Step 3: Generic async polling loop (_meta.tako_async)
  let asyncMeta = currentResult._meta?.tako_async as CloudAsyncMeta | undefined;
  if (!currentResult.isError && asyncMeta?.status === "pending" && asyncMeta.poll_tool) {
    const requestedTimeout =
      typeof originalArgs.wait_timeout_secs === "number" && Number.isFinite(originalArgs.wait_timeout_secs)
        ? Math.max(5, Math.min(600, Math.floor(originalArgs.wait_timeout_secs)))
        : (asyncMeta.default_timeout_secs ?? 180);
    const deadline = Date.now() + requestedTimeout * 1000;

    while (!currentResult.isError && asyncMeta?.status === "pending" && asyncMeta.poll_tool) {
      if (Date.now() >= deadline) {
        return {
          handled: true,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: "processing",
                    task_id: asyncMeta.task_id ?? null,
                    message:
                      asyncMeta.resume_hint ??
                      "Task is still processing. Pass resume_task_id later instead of submitting a new paid job.",
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        };
      }
      const interval = deps?.pollIntervalMs ?? asyncMeta.interval_ms ?? 3000;
      await sleepMs(interval);

      const pollOutcome = await callCloudRpc(
        asyncMeta.poll_tool,
        (asyncMeta.poll_args ?? {}) as Record<string, unknown>,
        creds,
        deps,
      );
      if (pollOutcome.rpcError || !pollOutcome.result) {
        return {
          handled: true,
          result: errorResult(
            `${pollOutcome.rpcError ?? "Polling failed"} (task_id=${asyncMeta.task_id ?? "unknown"}; pass resume_task_id to recover, do NOT resubmit).`,
          ),
        };
      }
      currentResult = pollOutcome.result;
      asyncMeta = currentResult._meta?.tako_async as CloudAsyncMeta | undefined;
    }
  }

  if (currentResult.isError) {
    return {
      handled: true,
      result: {
        isError: true,
        content: currentResult.content,
      },
    };
  }

  // Step 4: Download & write _meta.tako_artifacts safely to local disk
  const artifacts = currentResult._meta?.tako_artifacts as CloudArtifactMeta[] | undefined;
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    return {
      handled: true,
      result: { content: currentResult.content },
    };
  }

  const finalResult = await processCloudArtifacts(
    artifacts,
    currentResult.content,
    originalArgs,
    creds,
    deps,
  );
  return { handled: true, result: finalResult };
}
