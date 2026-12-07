import { describe, expect, it } from "bun:test";
import { startMockTakoGateway } from "../scripts/lib/mock-tako-gateway";
import {
  evaluateAgyTierContract,
  evaluateClaudeContract,
  evaluateCodexContract,
} from "../scripts/testbench-cli-contract";

describe("CLI Upstream Contract Probe & Mock Tako Gateway", () => {
  it("enforces API key auth (401) and serves Anthropic + OpenAI JSON/SSE wire protocols", async () => {
    const gw = startMockTakoGateway({ apiKey: "sk-unit-test", replyText: "TAKO_OK" });
    try {
      // 1. /v1/models returns catalog
      const modelsRes = await fetch(`${gw.url}/v1/models`);
      expect(modelsRes.status).toBe(200);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      expect(modelsJson.data.some((m) => m.id === "mimo-v2.6-pro")).toBe(true);

      // 2. Missing / wrong auth rejected with 401
      const unauth = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "sk-wrong" },
        body: JSON.stringify({ model: "mimo-v2.6-pro", messages: [] }),
      });
      expect(unauth.status).toBe(401);

      // 3. Anthropic /v1/messages SSE stream
      const msgSse = await fetch(`${gw.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-unit-test" },
        body: JSON.stringify({ model: "mimo-v2.6-pro", stream: true, messages: [] }),
      });
      expect(msgSse.status).toBe(200);
      const sseText = await msgSse.text();
      expect(sseText).toContain("event: message_start");
      expect(sseText).toContain("TAKO_OK");
      expect(sseText).toContain("event: message_stop");

      // 4. OpenAI /v1/responses SSE stream
      const respSse = await fetch(`${gw.url}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sk-unit-test" },
        body: JSON.stringify({ model: "gpt-5.5", stream: true, input: "hi" }),
      });
      expect(respSse.status).toBe(200);
      const respText = await respSse.text();
      expect(respText).toContain("event: response.output_text.delta");
      expect(respText).toContain("TAKO_OK");
      expect(respText).toContain("event: response.completed");

      expect(gw.requests.filter((r) => r.status === 401).length).toBe(1);
      expect(gw.requests.filter((r) => r.path === "/v1/messages" && r.authMatched).length).toBe(1);
      expect(gw.requests.filter((r) => r.path === "/v1/responses" && r.authMatched).length).toBe(1);
    } finally {
      gw.stop();
    }
  });

  it("detects Claude Code model pin leaks and passes when all requests match pinned model", () => {
    const okRes = evaluateClaudeContract({
      version: "2.1.337",
      expectedModel: "mimo-v2.6-pro",
      requests: [
        {
          method: "POST",
          path: "/v1/messages",
          authScheme: "bearer",
          authMatched: true,
          model: "mimo-v2.6-pro",
          stream: true,
          userAgent: "claude-code",
          status: 200,
          timestamp: "2026-12-07T00:00:00Z",
        },
      ],
      exitCode: 0,
      stdout: '{"result":"TAKO_CONTRACT_OK"}',
      stderr: "",
      replyText: "TAKO_CONTRACT_OK",
    });
    expect(okRes.ok).toBe(true);

    const leakRes = evaluateClaudeContract({
      version: "2.1.337",
      expectedModel: "mimo-v2.6-pro",
      requests: [
        {
          method: "POST",
          path: "/v1/messages",
          authScheme: "bearer",
          authMatched: true,
          model: "claude-opus-4-6",
          stream: true,
          userAgent: "claude-code",
          status: 200,
          timestamp: "2026-12-07T00:00:00Z",
        },
      ],
      exitCode: 0,
      stdout: '{"result":"TAKO_CONTRACT_OK"}',
      stderr: "",
      replyText: "TAKO_CONTRACT_OK",
    });
    expect(leakRes.ok).toBe(false);
    expect(leakRes.detail).toContain("模型钉死泄露");
  });

  it("enforces Codex HTTP POST /v1/responses and forbids WebSocket config flags", () => {
    const wsBad = evaluateCodexContract({
      version: "0.174.0",
      expectedModel: "gpt-5.5",
      requests: [],
      configToml: 'model_provider = "tako"\nsupports_websockets = true\n',
      exitCode: 0,
      stdout: "TAKO_CONTRACT_OK",
      stderr: "",
      replyText: "TAKO_CONTRACT_OK",
    });
    expect(wsBad.ok).toBe(false);
    expect(wsBad.detail).toContain("WebSocket");

    const okRes = evaluateCodexContract({
      version: "0.174.0",
      expectedModel: "gpt-5.5",
      requests: [
        {
          method: "POST",
          path: "/v1/responses",
          authScheme: "bearer",
          authMatched: true,
          model: "gpt-5.5",
          stream: true,
          userAgent: "codex-cli",
          status: 200,
          timestamp: "2026-12-07T00:00:00Z",
        },
      ],
      configToml: 'model_provider = "tako"\nmodel = "gpt-5.5"\n',
      exitCode: 0,
      stdout: "TAKO_CONTRACT_OK",
      stderr: "",
      replyText: "TAKO_CONTRACT_OK",
    });
    expect(okRes.ok).toBe(true);
  });

  it("blocks expensive Claude models from leaking into AGY background FLASH tiers", () => {
    expect(
      evaluateAgyTierContract({
        pro: "gemini-4-pro-xhigh",
        flash: "gemini-3.8-flash",
        flashLite: "gemini-3.8-flash-lite",
      }).ok,
    ).toBe(true);

    const bad = evaluateAgyTierContract({
      pro: "gemini-4-pro-xhigh",
      flash: "claude-sonnet-4-6",
      flashLite: "gemini-3.8-flash-lite",
    });
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain("claude-sonnet-4-6");
  });
});
