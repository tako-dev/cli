import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  TAKO_MCP_BRIDGE_HEADER,
  TAKO_MCP_TOOLS,
  clearCloudMcpBridgeCache,
  handleMcpRequest,
  type CloudMcpCatalog,
  type McpServerDeps,
} from "../src/mcp";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const M4A_BYTES = Buffer.from("\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00musicdata", "binary");
const WAV_BYTES = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data", "binary");
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function makeCloudCatalog(etag = "etag-v1"): CloudMcpCatalog {
  return {
    schema_version: 1,
    protocol_version: "2025-11-25",
    etag,
    instructions: "Cloud authoritative instructions v2 (includes future tako_generate_3d).",
    tools: [
      {
        name: "tako_generate_image",
        description: "Cloud authoritative image generator (includes future models).",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            input_image_path: { type: "string" },
            output_path: { type: "string" },
          },
          required: ["prompt"],
        },
        _meta: {
          tako: {
            category: "image",
            paid_non_idempotent: true,
            default_model: "gpt-image-2",
            local_inputs: [
              {
                field: "input_image_path",
                kind: "path",
                max_bytes: 20 * 1024 * 1024,
                accept_urls: true,
                accept_data_uri: true,
                mime_prefix: "image/",
              },
            ],
          },
        },
      },
      {
        name: "tako_generate_3d",
        description: "Brand new cloud-only 3D generator added without updating client.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            reference_image_path: { type: "string" },
            output_path: { type: "string" },
          },
          required: ["prompt"],
        },
        _meta: {
          tako: {
            category: "3d",
            paid_non_idempotent: true,
            local_inputs: [
              {
                field: "reference_image_path",
                kind: "path",
                max_bytes: 20 * 1024 * 1024,
                mime_prefix: "image/",
              },
            ],
          },
        },
      },
      {
        name: "tako_generate_music",
        description: "Cloud music generator with sibling WAV/cover & split_stems artifacts.",
        inputSchema: {
          type: "object",
          properties: {
            prompt: { type: "string" },
            mode: { type: "string" },
            output_path: { type: "string" },
            output_dir: { type: "string" },
          },
        },
        _meta: {
          tako: {
            category: "music",
            paid_non_idempotent: true,
          },
        },
      },
    ],
  };
}

describe("Cloud MCP Thin Bridge (tako-dev-cli)", () => {
  let tmpDir: string;
  let takoHome: string;
  let workDir: string;

  beforeEach(() => {
    clearCloudMcpBridgeCache();
    tmpDir = mkdtempSync(join(tmpdir(), "tako-mcp-bridge-"));
    takoHome = join(tmpDir, ".tako");
    workDir = join(tmpDir, "work");
    const fs = require("node:fs") as typeof import("node:fs");
    fs.mkdirSync(takoHome, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
  });

  afterEach(() => {
    clearCloudMcpBridgeCache();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function baseDeps(fetchFn: typeof fetch, extraEnv?: Record<string, string>): McpServerDeps {
    return {
      version: "0.3.72",
      takoHome,
      cwd: workDir,
      pollIntervalMs: 1,
      fetch: fetchFn,
      env: {
        HOME: tmpDir,
        TAKO_HOME: takoHome,
        TAKO_MCP_BASE_URL: "https://api.tako.test",
        TAKO_MCP_API_KEY: "cr_test_cloud_bridge_1234",
        ...extraEnv,
      },
    };
  }

  it("fetches cloud catalog, strips _meta on tools/list, uses cloud instructions, and supports ETag 304 + disk cache", async () => {
    let capCalls = 0;
    const seenIfNoneMatch: Array<string | null> = [];
    const catalog = makeCloudCatalog("etag-abc");

    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://api.tako.test/v1/mcp/capabilities") {
        capCalls += 1;
        const headers = new Headers(init?.headers);
        seenIfNoneMatch.push(headers.get("If-None-Match"));
        if (headers.get("If-None-Match") === '"etag-abc"') {
          return new Response(null, { status: 304, headers: { ETag: '"etag-abc"' } });
        }
        return new Response(JSON.stringify(catalog), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"etag-abc"' },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const deps = baseDeps(fetchMock);

    const initResp = await handleMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
      deps,
    );
    expect((initResp?.result as Record<string, unknown>).instructions).toBe(catalog.instructions);

    const listResp = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }, deps);
    const tools = (listResp?.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["tako_generate_image", "tako_generate_3d", "tako_generate_music"]);
    // Internal _meta MUST be stripped before handing tool list to agent
    expect(tools.every((t) => !("_meta" in t))).toBe(true);
    // Memory cache avoided duplicate capabilities fetch
    expect(capCalls).toBe(1);

    // Simulate process restart: clear memory cache, verify disk cache sends If-None-Match and handles 304
    clearCloudMcpBridgeCache();
    const listResp2 = await handleMcpRequest({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps);
    const tools2 = (listResp2?.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools2.map((t) => t.name)).toEqual(["tako_generate_image", "tako_generate_3d", "tako_generate_music"]);
    expect(capCalls).toBe(2);
    expect(seenIfNoneMatch).toEqual([null, '"etag-abc"']);
  });

  it("executes a brand-new cloud-only tool end-to-end: upload local file -> bridge RPC -> async poll -> artifact download without leaking auth to CDN", async () => {
    const refImgPath = join(workDir, "concept.png");
    writeFileSync(refImgPath, PNG_BYTES);
    const outPath = join(workDir, "model-preview.png");

    const catalog = makeCloudCatalog("etag-3d");
    let pollCalls = 0;
    let sawUploadAuth = false;
    let sawUploadRef = "";
    let sawBridgeHeader = false;
    let cdnAuthHeader: string | null = null;

    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);

      if (url === "https://api.tako.test/v1/mcp/capabilities") {
        return new Response(JSON.stringify(catalog), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"etag-3d"' },
        });
      }

      if (url === "https://api.tako.test/v1/mcp/uploads") {
        sawUploadAuth = headers.get("Authorization") === "Bearer cr_test_cloud_bridge_1234";
        expect(headers.get("Content-Type")).toBe("image/png");
        return new Response(
          JSON.stringify({
            upload_id: "upl_3d_001",
            ref: "tako_upload://upl_3d_001",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url === "https://api.tako.test/v1/mcp") {
        sawBridgeHeader = headers.get(TAKO_MCP_BRIDGE_HEADER) === "1";
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};

        if (name === "tako_generate_3d" && !args.resume_task_id) {
          sawUploadRef = String(args.reference_image_path ?? "");
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [{ type: "text", text: JSON.stringify({ status: "pending", task_id: "task_3d_99" }) }],
                _meta: {
                  tako_async: {
                    status: "pending",
                    poll_tool: "tako_generate_3d",
                    task_id: "task_3d_99",
                    poll_args: { resume_task_id: "task_3d_99" },
                    interval_ms: 1,
                    default_timeout_secs: 10,
                  },
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (name === "tako_generate_3d" && args.resume_task_id === "task_3d_99") {
          pollCalls += 1;
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ status: "completed", task_id: "task_3d_99", model: "tako-3d-v1" }),
                  },
                ],
                _meta: {
                  tako_async: { status: "completed", task_id: "task_3d_99" },
                  tako_artifacts: [
                    {
                      role: "primary",
                      target_field: "output_path",
                      download_url: "https://cdn.external.example/assets/render.png",
                      external: true,
                      mime_type: "image/png",
                      magic_check: "image",
                      inline_image: true,
                      result_key: "saved_path",
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
      }

      if (url === "https://cdn.external.example/assets/render.png") {
        cdnAuthHeader = headers.get("Authorization");
        return new Response(PNG_BYTES, { status: 200, headers: { "Content-Type": "image/png" } });
      }

      return new Response(`unexpected ${url}`, { status: 404 });
    }) as typeof fetch;

    const resp = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "tako_generate_3d",
          arguments: {
            prompt: "cute cyber octopus figurine",
            reference_image_path: refImgPath,
            output_path: outPath,
          },
        },
      },
      baseDeps(fetchMock),
    );

    const res = resp?.result as { isError?: boolean; content: Array<Record<string, unknown>> };
    expect(res.isError).toBeUndefined();
    expect(sawUploadAuth).toBe(true);
    expect(sawBridgeHeader).toBe(true);
    expect(sawUploadRef).toBe("tako_upload://upl_3d_001");
    expect(pollCalls).toBe(1);
    // Strict security boundary: Bearer token MUST NOT leak to external CDN
    expect(cdnAuthHeader).toBeNull();

    // Artifact saved atomically to user path + inline image preview attached
    expect(readFileSync(outPath)).toEqual(PNG_BYTES);
    const summary = JSON.parse(String(res.content[0]?.text)) as Record<string, unknown>;
    expect(summary.saved_path).toBe(outPath);
    expect(summary.bytes).toBe(PNG_BYTES.length);
    expect(res.content[1]).toEqual({
      type: "image",
      data: PNG_BYTES.toString("base64"),
      mimeType: "image/png",
    });
  });

  it("writes sibling music artifacts (m4a + wav + cover) and sanitizes stem filenames inside output_dir", async () => {
    const catalog = makeCloudCatalog("etag-music");
    const songOut = join(workDir, "kpop.m4a");
    const stemsDir = join(workDir, "stems");

    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);

      if (url === "https://api.tako.test/v1/mcp/capabilities") {
        return new Response(JSON.stringify(catalog), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"etag-music"' },
        });
      }
      if (url === "https://api.tako.test/v1/mcp") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          params?: { arguments?: Record<string, unknown> };
        };
        const mode = body.params?.arguments?.mode;
        if (mode === "split_stems") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [{ type: "text", text: JSON.stringify({ mode: "split_stems", task_id: "t_stem" }) }],
                _meta: {
                  tako_artifacts: [
                    {
                      role: "stem",
                      target_dir_field: "output_dir",
                      filename: "../../evil/vocals.wav",
                      download_url: "/v1/mcp/artifacts/stem_vocals",
                      mime_type: "audio/wav",
                      magic_check: "wav",
                      metadata: { stem: "vocals" },
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: JSON.stringify({ model: "lyria-3.5", task_id: "t_song" }) }],
              _meta: {
                tako_artifacts: [
                  {
                    role: "primary",
                    target_field: "output_path",
                    download_url: "/v1/mcp/artifacts/song_m4a",
                    mime_type: "audio/mp4",
                    magic_check: "audio",
                    result_key: "saved_path",
                  },
                  {
                    role: "wav",
                    target_field: "save_wav_path",
                    sibling_of: "output_path",
                    sibling_ext: ".wav",
                    download_url: "/v1/mcp/artifacts/song_wav",
                    mime_type: "audio/wav",
                    magic_check: "wav",
                    result_key: "wav_path",
                  },
                  {
                    role: "cover",
                    target_field: "save_cover_path",
                    sibling_of: "output_path",
                    sibling_suffix: "-cover.jpg",
                    download_url: "/v1/mcp/artifacts/song_cover",
                    mime_type: "image/jpeg",
                    magic_check: "image",
                    result_key: "cover_path",
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // Same-origin relative artifact URLs MUST receive Bearer auth
      expect(headers.get("Authorization")).toBe("Bearer cr_test_cloud_bridge_1234");
      if (url.endsWith("/song_m4a")) return new Response(M4A_BYTES, { status: 200 });
      if (url.endsWith("/song_wav") || url.endsWith("/stem_vocals")) return new Response(WAV_BYTES, { status: 200 });
      if (url.endsWith("/song_cover")) return new Response(JPG_BYTES, { status: 200 });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const deps = baseDeps(fetchMock);
    const resp = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "tako_generate_music", arguments: { prompt: "kpop", output_path: songOut } },
      },
      deps,
    );
    const summary = JSON.parse(String(((resp?.result as { content: Array<{ text: string }> }).content[0]).text));
    expect(summary.saved_path).toBe(songOut);
    expect(summary.wav_path).toBe(join(workDir, "kpop.wav"));
    expect(summary.cover_path).toBe(join(workDir, "kpop-cover.jpg"));
    expect(readFileSync(songOut)).toEqual(M4A_BYTES);
    expect(readFileSync(join(workDir, "kpop.wav"))).toEqual(WAV_BYTES);
    expect(readFileSync(join(workDir, "kpop-cover.jpg"))).toEqual(JPG_BYTES);

    // Stem traversal filename must be clamped to stemsDir/vocals.wav
    const stemResp = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "tako_generate_music", arguments: { mode: "split_stems", output_dir: stemsDir } },
      },
      deps,
    );
    const stemSummary = JSON.parse(String(((stemResp?.result as { content: Array<{ text: string }> }).content[0]).text));
    expect(stemSummary.saved_files).toEqual([
      { stem: "vocals", saved_path: join(stemsDir, "vocals.wav"), bytes: WAV_BYTES.length },
    ]);
    expect(readFileSync(join(stemsDir, "vocals.wav"))).toEqual(WAV_BYTES);
  });

  it("falls back cleanly to local tools on legacy 404/HTML gateway, and NEVER double-submits on cloud RPC 500 error", async () => {
    // 1. Legacy gateway returns SPA HTML on /v1/mcp/capabilities -> falls back to local tools & local image generation
    let legacyImageCalls = 0;
    const legacyFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/mcp/capabilities")) {
        return new Response("<!doctype html><html><body>SPA</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      if (url.endsWith("/v1/images/generations")) {
        legacyImageCalls += 1;
        return new Response(JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString("base64") }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const legacyDeps = baseDeps(legacyFetch);
    const listResp = await handleMcpRequest({ jsonrpc: "2.0", id: 1, method: "tools/list" }, legacyDeps);
    expect((listResp?.result as { tools: unknown[] }).tools).toEqual(TAKO_MCP_TOOLS);

    const legacyOut = join(workDir, "legacy.png");
    const callResp = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "tako_generate_image", arguments: { prompt: "cat", output_path: legacyOut } },
      },
      legacyDeps,
    );
    expect((callResp?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(legacyImageCalls).toBe(1);
    expect(readFileSync(legacyOut)).toEqual(PNG_BYTES);

    // 2. Cloud gateway returns 500 on POST /v1/mcp -> MUST NOT fall back to local /v1/images/generations!
    clearCloudMcpBridgeCache();
    let accidentalLocalCalls = 0;
    const errorCloudFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/v1/mcp/capabilities")) {
        return new Response(JSON.stringify(makeCloudCatalog("etag-err")), {
          status: 200,
          headers: { "Content-Type": "application/json", ETag: '"etag-err"' },
        });
      }
      if (url.endsWith("/v1/mcp")) {
        return new Response("upstream timeout", { status: 500 });
      }
      if (url.endsWith("/v1/images/generations")) {
        accidentalLocalCalls += 1;
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const errResp = await handleMcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "tako_generate_image", arguments: { prompt: "cat" } },
      },
      baseDeps(errorCloudFetch),
    );
    expect((errResp?.result as { isError?: boolean }).isError).toBe(true);
    expect(accidentalLocalCalls).toBe(0);
  });

  it("discovers and executes a cloud-only tool over real `bun src/index.ts mcp-server` stdio with zero stdout noise", async () => {
    const catalog = makeCloudCatalog("etag-stdio-1");
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/v1/mcp/capabilities") {
          return new Response(JSON.stringify(catalog), {
            status: 200,
            headers: { "Content-Type": "application/json", ETag: '"etag-stdio-1"' },
          });
        }
        if (req.method === "POST" && url.pathname === "/v1/mcp") {
          expect(req.headers.get(TAKO_MCP_BRIDGE_HEADER)).toBe("1");
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [{ type: "text", text: JSON.stringify({ ok: true, model: "tako-3d-v1" }) }],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const entry = resolve(import.meta.dir, "../src/index.ts");
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const proc = Bun.spawn([process.execPath, entry, "mcp-server"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          ...process.env,
          HOME: workDir,
          USERPROFILE: workDir,
          TAKO_HOME: join(workDir, ".tako"),
          TAKO_MCP_BASE_URL: baseUrl,
          TAKO_MCP_API_KEY: "cr_stdio_cloud_key",
          TAKO_MCP_CLOUD_BRIDGE: "1",
        },
      });

      proc.stdin.write(
        [
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
          JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "tako_generate_3d", arguments: { prompt: "hello" } },
          }),
          "",
        ].join("\n"),
      );
      proc.stdin.end();

      const [stdoutText, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
      ]);
      expect(exitCode).toBe(0);
      const lines = stdoutText.trim().split("\n");
      expect(lines).toHaveLength(3);
      const [initMsg, listMsg, callMsg] = lines.map((l) => JSON.parse(l) as Record<string, any>);
      expect(initMsg.result.instructions).toContain("Cloud authoritative instructions");
      expect(listMsg.result.tools.map((t: { name: string }) => t.name)).toContain("tako_generate_3d");
      expect(callMsg.result.isError).toBeUndefined();
      expect(JSON.parse(callMsg.result.content[0].text)).toEqual({ ok: true, model: "tako-3d-v1" });
    } finally {
      server.stop(true);
    }
  });
});
