/**
 * In-process Mock Tako Gateway for zero-cost CLI upstream contract probes.
 *
 * Implements minimal wire-compatible responses for:
 *  - GET  /v1/models
 *  - POST /v1/messages          (Anthropic Messages API, JSON + SSE)
 *  - POST /v1/responses         (OpenAI Responses API, JSON + SSE)
 *  - POST /v1/chat/completions  (OpenAI Chat Completions, JSON + SSE)
 *
 * Enforces API key authentication so auth-dropping regressions surface as 401,
 * and records every request (with secret headers redacted) for contract checks.
 */

export interface CapturedGatewayRequest {
  method: string;
  path: string;
  authScheme: "bearer" | "x-api-key" | "none";
  authMatched: boolean;
  model: string | null;
  stream: boolean;
  userAgent: string;
  status: number;
  timestamp: string;
}

export interface MockTakoGatewayOptions {
  apiKey: string;
  replyText?: string;
}

export interface MockTakoGatewayHandle {
  url: string;
  v1Url: string;
  port: number;
  requests: CapturedGatewayRequest[];
  reset(): void;
  stop(): void;
}

function extractAuth(req: Request, expectedKey: string): {
  authScheme: "bearer" | "x-api-key" | "none";
  authMatched: boolean;
} {
  const authHeader = (req.headers.get("authorization") ?? "").trim();
  const xApiKey = (req.headers.get("x-api-key") ?? "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    return { authScheme: "bearer", authMatched: token === expectedKey };
  }
  if (xApiKey) {
    return { authScheme: "x-api-key", authMatched: xApiKey === expectedKey };
  }
  return { authScheme: "none", authMatched: false };
}

function sseResponse(events: Array<{ event?: string; data: string }>): Response {
  const payload = events
    .map((e) => (e.event ? `event: ${e.event}\ndata: ${e.data}\n\n` : `data: ${e.data}\n\n`))
    .join("");
  return new Response(payload, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

export function startMockTakoGateway(opts: MockTakoGatewayOptions): MockTakoGatewayHandle {
  const replyText = opts.replyText ?? "TAKO_CONTRACT_OK";
  const requests: CapturedGatewayRequest[] = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;
      const ua = req.headers.get("user-agent") ?? "";
      const { authScheme, authMatched } = extractAuth(req, opts.apiKey);

      let bodyJson: Record<string, any> = {};
      if (req.method === "POST") {
        try {
          const text = await req.text();
          if (text.trim()) bodyJson = JSON.parse(text);
        } catch {
          bodyJson = {};
        }
      }

      const model = typeof bodyJson.model === "string" ? bodyJson.model : null;
      const stream = Boolean(bodyJson.stream);

      const record = (status: number) => {
        requests.push({
          method: req.method,
          path,
          authScheme,
          authMatched,
          model,
          stream,
          userAgent: ua,
          status,
          timestamp: new Date().toISOString(),
        });
      };

      if (path === "/healthz") {
        return Response.json({ ok: true });
      }

      if ((path === "/api/catalog" || path === "/api/catalog/me") && req.method === "GET") {
        if (path === "/api/catalog/me" && !authMatched) {
          record(401);
          return Response.json(
            { error: { type: "authentication_error", message: "invalid api key (mock gateway)" } },
            { status: 401 },
          );
        }
        const etag = 'W/"mock-catalog-v2"';
        if (req.headers.get("if-none-match") === etag) {
          record(304);
          return new Response(null, { status: 304, headers: { etag } });
        }
        record(200);
        return Response.json(
          {
            success: true,
            schema_version: 2,
            catalog_version: "mock-v2",
            etag,
            models: [
              {
                id: "claude-sonnet-4-6",
                capability: "chat",
                endpoints: ["anthropic", "openai", "gemini"],
                context_window: 1000000,
                effective_context_window: 1000000,
                input_modalities: ["text", "image", "pdf"],
                output_modalities: ["text"],
              },
              {
                id: "claude-opus-4-6",
                capability: "chat",
                endpoints: ["anthropic", "openai", "gemini"],
                context_window: 1000000,
                effective_context_window: 950000,
                input_modalities: ["text", "image", "pdf"],
                output_modalities: ["text"],
              },
              {
                id: "gpt-5.5",
                capability: "chat",
                endpoints: ["openai", "openai-response", "anthropic", "gemini"],
                context_window: 272000,
                effective_context_window: 272000,
                reasoning_levels: ["low", "medium", "high"],
                input_modalities: ["text", "image"],
                output_modalities: ["text"],
              },
              {
                id: "gemini-3.8-flash",
                capability: "chat",
                endpoints: ["gemini", "openai", "anthropic"],
                context_window: 1048576,
                effective_context_window: 1048576,
                reasoning_levels: ["low", "medium", "high"],
                input_modalities: ["text", "image", "audio", "video", "pdf"],
                output_modalities: ["text"],
              },
              {
                id: "gemini-4-pro",
                capability: "chat",
                endpoints: ["gemini", "openai", "anthropic"],
                context_window: 1048576,
                effective_context_window: 1048576,
                reasoning_levels: ["low", "medium", "high", "xhigh"],
                input_modalities: ["text", "image", "audio", "video", "pdf"],
                output_modalities: ["text"],
              },
              {
                id: "mimo-v2.6-pro",
                capability: "chat",
                endpoints: ["openai", "anthropic", "gemini"],
                context_window: 1048576,
                effective_context_window: 1048576,
                input_modalities: ["text"],
                output_modalities: ["text"],
              },
              {
                id: "grok-imagine-video-1.5",
                capability: "video",
                endpoints: ["openai-video"],
              },
            ],
          },
          { headers: { etag } },
        );
      }

      if (path === "/v1/models" && req.method === "GET") {
        record(200);
        return Response.json({
          object: "list",
          data: [
            { id: "claude-sonnet-4-6", object: "model", owned_by: "tako" },
            { id: "claude-opus-4-6", object: "model", owned_by: "tako" },
            { id: "gpt-5.5", object: "model", owned_by: "tako" },
            { id: "gemini-3.8-flash", object: "model", owned_by: "tako" },
            { id: "gemini-4-pro", object: "model", owned_by: "tako" },
            { id: "mimo-v2.6-pro", object: "model", owned_by: "tako" },
          ],
        });
      }

      // Reject unauthenticated or mismatched-key requests on inference endpoints.
      if (!authMatched) {
        record(401);
        return Response.json(
          { error: { type: "authentication_error", message: "invalid api key (mock gateway)" } },
          { status: 401 },
        );
      }

      if (path === "/v1/messages" && req.method === "POST") {
        const usedModel = model ?? "unknown";
        const msgId = `msg_mock_${Date.now()}`;
        record(200);
        if (stream) {
          return sseResponse([
            {
              event: "message_start",
              data: JSON.stringify({
                type: "message_start",
                message: {
                  id: msgId,
                  type: "message",
                  role: "assistant",
                  model: usedModel,
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 12, output_tokens: 1 },
                },
              }),
            },
            {
              event: "content_block_start",
              data: JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: { type: "text", text: "" },
              }),
            },
            {
              event: "content_block_delta",
              data: JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: replyText },
              }),
            },
            {
              event: "content_block_stop",
              data: JSON.stringify({ type: "content_block_stop", index: 0 }),
            },
            {
              event: "message_delta",
              data: JSON.stringify({
                type: "message_delta",
                delta: { stop_reason: "end_turn", stop_sequence: null },
                usage: { output_tokens: 4 },
              }),
            },
            {
              event: "message_stop",
              data: JSON.stringify({ type: "message_stop" }),
            },
          ]);
        }
        return Response.json({
          id: msgId,
          type: "message",
          role: "assistant",
          model: usedModel,
          content: [{ type: "text", text: replyText }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 4 },
        });
      }

      if (path === "/v1/responses" && req.method === "POST") {
        const usedModel = model ?? "unknown";
        const respId = `resp_mock_${Date.now()}`;
        const itemId = `msg_mock_${Date.now()}`;
        const completedResp = {
          id: respId,
          object: "response",
          created_at: Math.floor(Date.now() / 1000),
          status: "completed",
          model: usedModel,
          output: [
            {
              id: itemId,
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: replyText, annotations: [] }],
            },
          ],
          output_text: replyText,
          usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 },
        };
        record(200);
        if (stream) {
          return sseResponse([
            {
              event: "response.created",
              data: JSON.stringify({
                type: "response.created",
                response: { ...completedResp, status: "in_progress", output: [] },
              }),
            },
            {
              event: "response.output_item.added",
              data: JSON.stringify({
                type: "response.output_item.added",
                output_index: 0,
                item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
              }),
            },
            {
              event: "response.content_part.added",
              data: JSON.stringify({
                type: "response.content_part.added",
                item_id: itemId,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              }),
            },
            {
              event: "response.output_text.delta",
              data: JSON.stringify({
                type: "response.output_text.delta",
                item_id: itemId,
                output_index: 0,
                content_index: 0,
                delta: replyText,
              }),
            },
            {
              event: "response.output_text.done",
              data: JSON.stringify({
                type: "response.output_text.done",
                item_id: itemId,
                output_index: 0,
                content_index: 0,
                text: replyText,
              }),
            },
            {
              event: "response.output_item.done",
              data: JSON.stringify({
                type: "response.output_item.done",
                output_index: 0,
                item: completedResp.output[0],
              }),
            },
            {
              event: "response.completed",
              data: JSON.stringify({
                type: "response.completed",
                response: completedResp,
              }),
            },
          ]);
        }
        return Response.json(completedResp);
      }

      if (path === "/v1/chat/completions" && req.method === "POST") {
        const usedModel = model ?? "unknown";
        const cid = `chatcmpl_mock_${Date.now()}`;
        record(200);
        if (stream) {
          return sseResponse([
            {
              data: JSON.stringify({
                id: cid,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: usedModel,
                choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }],
              }),
            },
            {
              data: JSON.stringify({
                id: cid,
                object: "chat.completion.chunk",
                created: Math.floor(Date.now() / 1000),
                model: usedModel,
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              }),
            },
            { data: "[DONE]" },
          ]);
        }
        return Response.json({
          id: cid,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: usedModel,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: replyText },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
        });
      }

      record(404);
      return Response.json({ error: { message: `unhandled mock route: ${req.method} ${path}` } }, { status: 404 });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    url: baseUrl,
    v1Url: `${baseUrl}/v1`,
    port: server.port,
    requests,
    reset() {
      requests.length = 0;
    },
    stop() {
      server.stop(true);
    },
  };
}
