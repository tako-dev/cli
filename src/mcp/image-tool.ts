import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import {
  TAKO_DEFAULT_IMAGE_MODEL,
  TAKO_FLOW_IMAGE_ASPECT_RATIOS,
  TAKO_IMAGE_ASPECT_RATIOS,
  TAKO_IMAGE_THINKING_LEVELS,
  TAKO_IMAGE_UPSCALES,
  type McpContentItem,
  type McpToolDeps,
  type McpToolResult,
} from "./schemas";
import {
  detectImageFormatFromBytes,
  detectImageMimeType,
  errorResult,
  extensionForMimeType,
  fetchApiNoRedirect,
  fetchCdnBytes,
  resolveOutputFilePath,
  resolveTakoMcpCredentials,
  resolveUserPath,
  truncateText,
  writeOutputFileAtomic,
} from "./shared";

const VALID_ASPECT_RATIO_SET = new Set<string>(TAKO_IMAGE_ASPECT_RATIOS);
const VALID_FLOW_ASPECT_RATIO_SET = new Set<string>(TAKO_FLOW_IMAGE_ASPECT_RATIOS);
const VALID_UPSCALE_SET = new Set<string>(TAKO_IMAGE_UPSCALES);
const VALID_THINKING_SET = new Set<string>(TAKO_IMAGE_THINKING_LEVELS);

/** Upper bound for `models[]` to avoid accidentally burning a lot of quota. */
export const TAKO_MAX_PARALLEL_IMAGE_MODELS = 4;

/** Filesystem-safe model identifier used to keep parallel outputs distinct. */
export function imageModelSlug(model: string): string {
  const slug = model
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "model";
}

/**
 * Resolve the models requested by the caller.
 *
 * - `models: ["a", "b"]` → parallel generation across each entry (deduped, max 4).
 * - otherwise `model` (explicit user choice, never overridden) or the default.
 */
export function resolveImageModels(args: Record<string, unknown>): { models: string[]; error?: string } {
  const models: string[] = [];
  const seen = new Set<string>();
  const rawModels = args?.models;
  if (rawModels !== undefined && rawModels !== null) {
    if (!Array.isArray(rawModels)) {
      return { models: [], error: "'models' must be an array of model ID strings." };
    }
    for (const item of rawModels) {
      if (typeof item !== "string") {
        return { models: [], error: "'models' must be an array of model ID strings." };
      }
      // Whitespace-only entries are treated like an absent `model`.
      const trimmed = item.trim().replace(/^models\//i, "");
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      models.push(trimmed);
    }
    if (models.length > TAKO_MAX_PARALLEL_IMAGE_MODELS) {
      return {
        models: [],
        error: `'models' supports at most ${TAKO_MAX_PARALLEL_IMAGE_MODELS} models per call to avoid burning quota.`,
      };
    }
  }
  if (models.length === 0) {
    const rawModel = typeof args?.model === "string" ? args.model.trim() : "";
    models.push(rawModel ? rawModel.replace(/^models\//i, "") : TAKO_DEFAULT_IMAGE_MODEL);
  }
  return { models };
}

/** Structured metadata filled by a successful single-model generation. */
interface ImageExecutionMeta {
  savedPath?: string;
  mimeType?: string;
  bytes?: number;
  referencesUsed?: number;
  note?: string;
}

function isFlowImageModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower === "nano-banana-2.1" || lower.startsWith("nano-banana");
}

type ImageRequestMode = "gemini-native" | "json-generation" | "multipart-edit" | "json-edits";

function aspectRatioForGemini(aspectRatio?: string, size?: string): string | undefined {
  if (aspectRatio) return aspectRatio;
  switch (size) {
    case "1024x1024":
      return "1:1";
    case "1536x1024":
      return "3:2";
    case "1024x1536":
      return "2:3";
    case "1792x1024":
      return "16:9";
    case "1024x1792":
      return "9:16";
    default:
      return undefined;
  }
}

function sizeForOpenAiImage(size?: string, aspectRatio?: string): string | undefined {
  if (size && size !== "auto") return size;
  switch (aspectRatio) {
    case "16:9":
      return "1792x1024";
    case "9:16":
      return "1024x1792";
    case "3:2":
    case "4:3":
      return "1536x1024";
    case "2:3":
    case "3:4":
      return "1024x1536";
    case "1:1":
      return "1024x1024";
    default:
      return undefined;
  }
}

function collectReferenceImages(args: Record<string, unknown>, deps?: McpToolDeps): { paths: string[]; error?: string } {
  const collected: string[] = [];
  const seen = new Set<string>();

  if (args.input_image_path !== undefined && args.input_image_path !== null && args.input_image_path !== "") {
    if (typeof args.input_image_path !== "string" || !args.input_image_path.trim()) {
      return { paths: [], error: "'input_image_path' must be a non-empty file path string." };
    }
    const resolvedPath = resolveUserPath(args.input_image_path, deps);
    if (!seen.has(resolvedPath)) {
      seen.add(resolvedPath);
      collected.push(resolvedPath);
    }
  }

  if (args.input_image_paths !== undefined && args.input_image_paths !== null) {
    if (!Array.isArray(args.input_image_paths)) {
      return { paths: [], error: "'input_image_paths' must be an array of file path strings." };
    }
    for (const item of args.input_image_paths) {
      if (typeof item !== "string" || !item.trim()) continue;
      const resolvedPath = resolveUserPath(item, deps);
      if (!seen.has(resolvedPath)) {
        seen.add(resolvedPath);
        collected.push(resolvedPath);
      }
    }
  }

  return { paths: collected };
}

function imageRequestMode(model: string, refCount: number): { mode?: ImageRequestMode; error?: string } {
  const lower = model.trim().toLowerCase();
  if (lower.startsWith("gemini-")) return { mode: "gemini-native" };
  if (isFlowImageModel(lower)) {
    if (refCount > 5) return { error: "Google Flow nano-banana-2.1 supports at most 5 reference images." };
    return { mode: refCount === 0 ? "json-generation" : "json-edits" };
  }
  if (refCount === 0) return { mode: "json-generation" };
  if (lower.startsWith("grok-")) {
    if (refCount > 3) return { error: "Grok image editing supports at most 3 reference images." };
    return { mode: "json-edits" };
  }
  return { mode: refCount > 1 ? "json-edits" : "multipart-edit" };
}

export async function readImageRef(filePath: string): Promise<{ bytes: Buffer; mimeType: string; dataUri: string }> {
  const bytes = await readFile(filePath);
  if (bytes.length === 0) throw new Error(`Input image file is empty: ${filePath}`);
  const mimeType = detectImageMimeType(filePath, bytes);
  return { bytes, mimeType, dataUri: `data:${mimeType};base64,${bytes.toString("base64")}` };
}

async function generateSingleImage(
  args: Record<string, unknown>,
  model: string,
  deps: McpToolDeps | undefined,
  meta: ImageExecutionMeta,
  fileSuffix?: string,
): Promise<McpToolResult> {
  const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) return errorResult("'prompt' is required and must be a non-empty string.");

  let aspectRatio: string | undefined;
  if (args?.aspect_ratio !== undefined && args.aspect_ratio !== null && args.aspect_ratio !== "") {
    if (typeof args.aspect_ratio !== "string" || !VALID_ASPECT_RATIO_SET.has(args.aspect_ratio.trim())) {
      return errorResult(`Invalid aspect_ratio "${String(args.aspect_ratio)}". Supported values: ${TAKO_IMAGE_ASPECT_RATIOS.join(", ")}.`);
    }
    aspectRatio = args.aspect_ratio.trim();
  }
  const flowModel = isFlowImageModel(model);
  if (flowModel && aspectRatio && !VALID_FLOW_ASPECT_RATIO_SET.has(aspectRatio)) {
    return errorResult(`Invalid aspect_ratio "${aspectRatio}" for ${model}. Supported values: ${TAKO_FLOW_IMAGE_ASPECT_RATIOS.join(", ")}.`);
  }
  const sizeArg = typeof args?.size === "string" && args.size.trim() ? args.size.trim() : undefined;

  let upscale: string | undefined;
  if (args?.upscale !== undefined && args.upscale !== null && args.upscale !== "") {
    const val = typeof args.upscale === "string" ? args.upscale.trim().toLowerCase() : "";
    if (!VALID_UPSCALE_SET.has(val)) {
      return errorResult(`Invalid upscale "${String(args.upscale)}". Supported values: ${TAKO_IMAGE_UPSCALES.join(", ")}.`);
    }
    upscale = val;
  }
  let thinking: string | undefined;
  if (args?.thinking !== undefined && args.thinking !== null && args.thinking !== "") {
    const val = typeof args.thinking === "string" ? args.thinking.trim().toLowerCase() : "";
    if (!VALID_THINKING_SET.has(val)) {
      return errorResult(`Invalid thinking "${String(args.thinking)}". Supported values: ${TAKO_IMAGE_THINKING_LEVELS.join(", ")}.`);
    }
    thinking = val;
  }

  const refCollected = collectReferenceImages(args, deps);
  if (refCollected.error) return errorResult(refCollected.error);
  const { mode, error: modeErr } = imageRequestMode(model, refCollected.paths.length);
  if (modeErr || !mode) return errorResult(modeErr ?? "Unsupported image request mode.");

  const creds = await resolveTakoMcpCredentials({ env: deps?.env, takoHome: deps?.takoHome });
  if (!creds.apiKey) return errorResult("Tako API key is not configured. Set TAKO_MCP_API_KEY or configure ~/.tako/config.json.");
  if (!creds.baseUrl) return errorResult("Tako base URL is not configured.");

  const fetchFn = deps?.fetch ?? globalThis.fetch;

  if (mode === "gemini-native") {
    const parts: Array<Record<string, unknown>> = [];
    for (const refPath of refCollected.paths) {
      try {
        const ref = await readImageRef(refPath);
        parts.push({ inlineData: { mimeType: ref.mimeType, data: ref.bytes.toString("base64") } });
      } catch (err) {
        return errorResult(`Failed to read reference image "${refPath}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    parts.push({ text: prompt });

    const generationConfig: Record<string, unknown> = { responseModalities: ["TEXT", "IMAGE"] };
    const geminiAspect = aspectRatioForGemini(aspectRatio, sizeArg);
    if (geminiAspect) generationConfig.imageConfig = { aspectRatio: geminiAspect };

    let res: Response;
    try {
      res = await fetchApiNoRedirect(
        fetchFn,
        `${creds.baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": creds.apiKey },
          body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
        },
      );
    } catch (err) {
      return errorResult(`Request to Tako image API failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (!res.ok) {
      const bodyText = await res.text().catch(() => "");
      return errorResult(`Tako image API returned HTTP ${res.status}${bodyText ? `: ${truncateText(bodyText)}` : ""}`);
    }

    let payload: Record<string, unknown>;
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch (err) {
      return errorResult(`Failed to parse Tako image API JSON response: ${err instanceof Error ? err.message : String(err)}`);
    }

    const candidates = Array.isArray(payload?.candidates) ? (payload.candidates as Array<Record<string, unknown>>) : [];
    const firstParts = Array.isArray((candidates[0]?.content as Record<string, unknown> | undefined)?.parts)
      ? ((candidates[0].content as Record<string, unknown>).parts as Array<Record<string, unknown>>)
      : [];

    let imageData = "";
    let mimeType = "image/jpeg";
    let hasExplicitMime = false;
    const captions: string[] = [];
    for (const part of firstParts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string" && part.text.trim()) captions.push(part.text.trim());
      if (!imageData) {
        const inline = (part.inlineData ?? part.inline_data) as Record<string, unknown> | undefined;
        if (inline && typeof inline.data === "string" && inline.data.trim()) {
          imageData = inline.data.trim();
          const rawMime = inline.mimeType ?? inline.mime_type;
          if (typeof rawMime === "string" && rawMime.trim()) {
            mimeType = rawMime.trim();
            hasExplicitMime = true;
          }
        }
      }
    }

    if (!imageData) {
      const detail = captions.length > 0 ? ` Model response: ${truncateText(captions.join(" "))}` : "";
      return errorResult(`No image data returned by model "${model}".${detail}`);
    }

    const imageBytes = Buffer.from(imageData, "base64");
    if (imageBytes.length === 0) return errorResult("Decoded image data is empty.");

    const detected = detectImageFormatFromBytes(imageBytes);
    const finalMime = hasExplicitMime ? mimeType : (detected?.mimeType ?? mimeType);
    const ext = hasExplicitMime ? extensionForMimeType(finalMime) : (detected?.ext ?? extensionForMimeType(finalMime));
    const outputPath = resolveOutputFilePath(args?.output_path, "tako-image", ext, deps, fileSuffix);

    try {
      await writeOutputFileAtomic(outputPath, imageBytes);
    } catch (err) {
      return errorResult(`Failed to write generated image to "${outputPath}": ${err instanceof Error ? err.message : String(err)}`);
    }

    meta.savedPath = outputPath;
    meta.mimeType = finalMime;
    meta.bytes = imageBytes.length;
    meta.referencesUsed = refCollected.paths.length;
    if (captions.length > 0) meta.note = captions.join("\n");

    const summaryLines = [
      `Image saved to: ${outputPath}`,
      `Model: ${model}`,
      `MIME type: ${finalMime}`,
      `Size: ${imageBytes.length} bytes`,
      ...(captions.length > 0 ? [`Caption: ${captions.join("\n")}`] : []),
    ];
    return {
      content: [
        { type: "text", text: summaryLines.join("\n") },
        { type: "image", data: imageBytes.toString("base64"), mimeType: finalMime },
      ],
    };
  }

  // OpenAI / Grok / WAN / Google Flow via /v1/images/generations or /v1/images/edits
  const resolvedSize = flowModel
    ? (sizeArg && sizeArg !== "auto" && !aspectRatio ? sizeArg : undefined)
    : sizeForOpenAiImage(sizeArg, aspectRatio);
  const flowExtra: Record<string, unknown> = {
    ...(flowModel && aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(upscale ? { upscale } : {}),
    ...(thinking ? { thinking } : {}),
  };
  let res: Response;
  try {
    if (mode === "multipart-edit") {
      const refPath = refCollected.paths[0]!;
      const ref = await readImageRef(refPath);
      const form = new FormData();
      form.append("model", model);
      form.append("prompt", prompt);
      form.append("n", "1");
      form.append("response_format", "b64_json");
      if (resolvedSize) form.append("size", resolvedSize);
      if (upscale) form.append("upscale", upscale);
      if (thinking) form.append("thinking", thinking);
      form.append("image", new Blob([new Uint8Array(ref.bytes)], { type: ref.mimeType }), basename(refPath) || "input.png");

      res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/images/edits`, {
        method: "POST",
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        body: form,
      });
    } else if (mode === "json-edits") {
      const images: Array<{ image_url: string }> = [];
      for (const refPath of refCollected.paths) {
        const ref = await readImageRef(refPath);
        images.push({ image_url: ref.dataUri });
      }
      res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/images/edits`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}` },
        body: JSON.stringify({
          model,
          prompt,
          n: 1,
          response_format: "b64_json",
          images,
          ...(resolvedSize ? { size: resolvedSize } : {}),
          ...flowExtra,
        }),
      });
    } else {
      res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/images/generations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}` },
        body: JSON.stringify({
          model,
          prompt,
          n: 1,
          response_format: "b64_json",
          ...(resolvedSize ? { size: resolvedSize } : {}),
          ...flowExtra,
        }),
      });
    }
  } catch (err) {
    return errorResult(`Image request failed (do NOT auto-retry): ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    return errorResult(`Tako image API returned HTTP ${res.status}${bodyText ? `: ${truncateText(bodyText)}` : ""}`);
  }

  let body: { data?: Array<{ b64_json?: string; url?: string }> };
  try {
    body = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
  } catch (err) {
    return errorResult(`Failed to parse image response JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  const first = Array.isArray(body?.data) ? body.data[0] : undefined;
  let imageBytes: Buffer;
  try {
    if (typeof first?.b64_json === "string" && first.b64_json.trim()) {
      imageBytes = Buffer.from(first.b64_json.trim(), "base64");
    } else if (typeof first?.url === "string" && first.url.trim()) {
      imageBytes = await fetchCdnBytes(fetchFn, first.url.trim());
    } else {
      return errorResult(`Image response contained neither b64_json nor url: ${truncateText(JSON.stringify(body))}`);
    }
  } catch (err) {
    return errorResult(`Failed to obtain image bytes (do NOT auto-retry): ${err instanceof Error ? err.message : String(err)}`);
  }

  const detected = detectImageFormatFromBytes(imageBytes);
  if (!detected) {
    return errorResult("Downloaded image bytes failed PNG/JPEG/WebP header check; do NOT auto-retry.");
  }

  const outputPath = resolveOutputFilePath(args?.output_path, "tako-image", detected.ext, deps, fileSuffix);
  try {
    await writeOutputFileAtomic(outputPath, imageBytes);
  } catch (err) {
    return errorResult(`Failed to write generated image to "${outputPath}": ${err instanceof Error ? err.message : String(err)}`);
  }

  meta.savedPath = outputPath;
  meta.mimeType = detected.mimeType;
  meta.bytes = imageBytes.length;
  meta.referencesUsed = refCollected.paths.length;

  const summary = JSON.stringify({
    saved_path: outputPath,
    model,
    mime_type: detected.mimeType,
    bytes: imageBytes.length,
    references_used: refCollected.paths.length,
  }, null, 2);
  return {
    content: [
      { type: "text", text: summary },
      { type: "image", data: imageBytes.toString("base64"), mimeType: detected.mimeType },
    ],
  };
}

export async function executeTakoGenerateImage(
  args: Record<string, unknown>,
  deps?: McpToolDeps,
): Promise<McpToolResult> {
  const resolved = resolveImageModels(args);
  if (resolved.error) return errorResult(resolved.error);
  const models = resolved.models;
  for (const model of models) {
    if (!model || /[\\/]/.test(model)) return errorResult(`Invalid model ID "${model}".`);
  }

  // Single model keeps the exact legacy behavior and output shape.
  if (models.length === 1) {
    return generateSingleImage(args, models[0]!, deps, {});
  }

  // Each model is an independent paid request. Per-model failures are collected and
  // never retried, and never cancel or hide the other models' successful images.
  const settled = await Promise.all(
    models.map(async (model) => {
      const meta: ImageExecutionMeta = {};
      let result: McpToolResult;
      try {
        result = await generateSingleImage(args, model, deps, meta, imageModelSlug(model));
      } catch (err) {
        result = errorResult(`Image request failed (do NOT auto-retry): ${err instanceof Error ? err.message : String(err)}`);
      }
      return { model, result, meta };
    }),
  );

  const results: Array<Record<string, unknown>> = [];
  const images: McpContentItem[] = [];
  let succeeded = 0;
  for (const { model, result, meta } of settled) {
    if (result.isError || !meta.savedPath) {
      const errorText = result.content.find((item) => item.type === "text") as { text?: string } | undefined;
      results.push({ model, ok: false, error: errorText?.text ?? "image generation failed" });
      continue;
    }
    succeeded += 1;
    results.push({
      model,
      ok: true,
      saved_path: meta.savedPath,
      mime_type: meta.mimeType,
      bytes: meta.bytes,
      references_used: meta.referencesUsed ?? 0,
      ...(meta.note ? { note: meta.note } : {}),
    });
    const imageItem = result.content.find((item) => item.type === "image");
    if (imageItem) images.push(imageItem);
  }

  const summary = JSON.stringify(
    {
      models,
      succeeded,
      failed: results.length - succeeded,
      results,
    },
    null,
    2,
  );
  if (succeeded === 0) {
    return errorResult(`All image models failed (do NOT auto-retry): ${summary}`);
  }
  return { content: [{ type: "text", text: summary }, ...images] };
}
