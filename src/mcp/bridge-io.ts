import { access, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import type { CloudArtifactMeta, CloudLocalInputSpec } from "./bridge-catalog";
import { isCloudEndpointMissing } from "./bridge-catalog";
import type { McpContentItem, McpToolDeps, McpToolResult, TakoMcpCredentials } from "./schemas";
import {
  detectAudioMimeType,
  detectImageFormatFromBytes,
  detectImageMimeType,
  errorResult,
  fetchApiNoRedirect,
  fetchCdnBytes,
  formatTimestamp,
  isValidMp4Bytes,
  resolveOutputFilePath,
  resolveUserPath,
  truncateText,
  writeOutputFileAtomic,
} from "./shared";

const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

function detectUploadMimeType(filePath: string, bytes: Uint8Array, mimePrefix?: string): string {
  if (mimePrefix?.startsWith("image/")) {
    return detectImageMimeType(filePath, bytes);
  }
  if (mimePrefix?.startsWith("audio/")) {
    return detectAudioMimeType(filePath);
  }
  const img = detectImageFormatFromBytes(bytes);
  if (img) return img.mimeType;
  const ext = extname(filePath).toLowerCase();
  if ([".mp3", ".m4a", ".wav", ".ogg", ".opus", ".flac", ".aac"].includes(ext)) {
    return detectAudioMimeType(filePath);
  }
  return "application/octet-stream";
}

async function uploadLocalInputFile(
  rawPath: string,
  spec: CloudLocalInputSpec,
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<{ ref?: string; unsupported?: boolean; error?: string }> {
  const trimmed = rawPath.trim();
  if (!trimmed) return { ref: trimmed };
  if (trimmed.startsWith("tako_upload://")) return { ref: trimmed };
  if (/^data:/i.test(trimmed)) {
    if (spec.accept_data_uri === false) {
      return { error: `Field '${spec.field}' does not accept data URIs.` };
    }
    return { ref: trimmed };
  }
  if (/^https?:\/\//i.test(trimmed)) {
    if (!spec.accept_urls) {
      return { error: `Field '${spec.field}' requires a local file path (URLs are not accepted).` };
    }
    return { ref: trimmed };
  }

  const filePath = resolveUserPath(trimmed, deps);
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (err) {
    return {
      error: `Failed to read ${spec.field} "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (bytes.length === 0) {
    return { error: `Input file is empty for ${spec.field}: ${filePath}` };
  }
  if (spec.max_bytes > 0 && bytes.length > spec.max_bytes) {
    return {
      error: `Input file for ${spec.field} exceeds limit (${bytes.length} > ${spec.max_bytes} bytes): ${filePath}`,
    };
  }

  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const mimeType = detectUploadMimeType(filePath, bytes, spec.mime_prefix);
  const safeFileName = basename(filePath) || "upload.bin";

  let res: Response;
  try {
    res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/mcp/uploads`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${creds.apiKey}`,
        "Content-Type": mimeType,
        "X-Filename": encodeURIComponent(safeFileName),
      },
      body: new Uint8Array(bytes),
    });
  } catch (err) {
    return {
      error: `Failed to upload ${spec.field} "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (isCloudEndpointMissing(res)) {
    return { unsupported: true };
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return {
      error: `Upload for ${spec.field} returned HTTP ${res.status}: ${truncateText(errText)}`,
    };
  }
  const body = (await res.json()) as { ref?: string; upload_id?: string };
  const ref = body.ref?.trim() || (body.upload_id ? `tako_upload://${body.upload_id}` : "");
  if (!ref) {
    return { error: `Upload endpoint returned empty reference for ${spec.field}.` };
  }
  return { ref };
}

export async function prepareCloudArguments(
  args: Record<string, unknown>,
  specs: readonly CloudLocalInputSpec[] | undefined,
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<{ args?: Record<string, unknown>; unsupported?: boolean; error?: string }> {
  const next: Record<string, unknown> = { ...args };
  if (!specs || specs.length === 0) {
    return { args: next };
  }

  for (const spec of specs) {
    const val = next[spec.field];
    if (val === undefined || val === null || val === "") continue;

    if (spec.kind === "path") {
      if (typeof val !== "string") {
        return { error: `'${spec.field}' must be a string.` };
      }
      const uploaded = await uploadLocalInputFile(val, spec, creds, deps);
      if (uploaded.unsupported) return { unsupported: true };
      if (uploaded.error) return { error: uploaded.error };
      next[spec.field] = uploaded.ref;
    } else if (spec.kind === "path_array") {
      if (!Array.isArray(val)) {
        return { error: `'${spec.field}' must be an array of strings.` };
      }
      if (spec.max_items && val.length > spec.max_items) {
        return { error: `'${spec.field}' supports at most ${spec.max_items} items.` };
      }
      const replaced: string[] = [];
      for (const item of val) {
        if (typeof item !== "string" || !item.trim()) continue;
        const uploaded = await uploadLocalInputFile(item, spec, creds, deps);
        if (uploaded.unsupported) return { unsupported: true };
        if (uploaded.error) return { error: uploaded.error };
        if (uploaded.ref) replaced.push(uploaded.ref);
      }
      next[spec.field] = replaced;
    }
  }
  return { args: next };
}

function isValidWavBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  );
}

function validateMagicBytes(bytes: Buffer, check?: CloudArtifactMeta["magic_check"]): string | null {
  if (bytes.length === 0) return "Downloaded artifact is empty.";
  switch (check) {
    case "image": {
      const img = detectImageFormatFromBytes(bytes);
      const isGif = bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
      if (!img && !isGif) {
        return `Downloaded artifact failed image header check (${bytes.length} bytes).`;
      }
      return null;
    }
    case "mp4":
      if (!isValidMp4Bytes(bytes)) {
        return `Downloaded artifact failed MP4 (ftyp) header check (${bytes.length} bytes).`;
      }
      return null;
    case "wav":
      if (!isValidWavBytes(bytes)) {
        return `Downloaded artifact failed WAV (RIFF/WAVE) header check (${bytes.length} bytes).`;
      }
      return null;
    case "audio": {
      const lead = bytes.subarray(0, Math.min(bytes.length, 32)).toString("utf8").trimStart();
      if (lead.startsWith("{") || lead.startsWith("<!DOCTYPE") || lead.startsWith("<html")) {
        return `Downloaded audio artifact looks like text/JSON error: ${truncateText(bytes.toString("utf8"), 200)}`;
      }
      return null;
    }
    default:
      return null;
  }
}

function sanitizeSafeLeafFilename(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\\/g, "/");
  const leaf = basename(cleaned).replace(/[\x00-\x1f<>:"|?*]/g, "_").trim();
  if (!leaf || leaf === "." || leaf === "..") return fallback;
  return leaf;
}

function replaceExtAndSuffix(filePath: string, suffix: string, extWithDot: string): string {
  const dir = dirname(filePath);
  const currentExt = extname(filePath);
  const stem = basename(filePath, currentExt);
  return join(dir, `${stem}${suffix}${extWithDot}`);
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function downloadArtifactBytes(
  art: CloudArtifactMeta,
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<{ bytes?: Buffer; error?: string }> {
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const rawUrl = art.download_url.trim();
  if (!rawUrl) {
    return { error: "Artifact descriptor missing download_url." };
  }

  // Strict credential boundary: only send Bearer token to same-origin relative paths on Tako baseUrl.
  if (art.external || /^https?:\/\//i.test(rawUrl)) {
    try {
      const bytes = await fetchCdnBytes(fetchFn, rawUrl);
      return { bytes };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (!rawUrl.startsWith("/")) {
    return { error: `Refused unsafe artifact download_url: ${rawUrl}` };
  }

  let res: Response;
  try {
    res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}${rawUrl}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${creds.apiKey}` },
    });
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return { error: `Artifact download ${rawUrl} returned HTTP ${res.status}: ${truncateText(errText)}` };
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  const raw = Buffer.from(await res.arrayBuffer());

  // Unwrap JSON video content proxy payloads ({ url } / { b64_json }) without sending auth to CDN.
  if (art.magic_check === "mp4" && (contentType.includes("json") || raw[0] === 0x7b)) {
    try {
      const meta = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      const dataObj = meta.data as Record<string, unknown> | undefined;
      const firstArr = Array.isArray(meta.data) ? (meta.data[0] as Record<string, unknown> | undefined) : undefined;
      const b64 = [meta.b64_json, meta.video_base64, dataObj?.b64_json, firstArr?.b64_json].find(
        (v) => typeof v === "string" && v.trim(),
      ) as string | undefined;
      const cdnUrl = [meta.url, meta.video_url, dataObj?.url, firstArr?.url].find(
        (v) => typeof v === "string" && v.trim(),
      ) as string | undefined;
      if (b64) return { bytes: Buffer.from(b64.trim(), "base64") };
      if (cdnUrl) return { bytes: await fetchCdnBytes(fetchFn, cdnUrl.trim()) };
      return { error: "Video download JSON missing url or b64_json." };
    } catch (err) {
      return { error: `Failed to parse video content JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  return { bytes: raw };
}

export async function processCloudArtifacts(
  artifacts: readonly CloudArtifactMeta[],
  originalContent: readonly McpContentItem[],
  originalArgs: Record<string, unknown>,
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<McpToolResult> {
  const forbidOverwrite = originalArgs.overwrite === false;
  const savedByField = new Map<string, string>();
  const savedSummaryAdditions: Record<string, unknown> = {};
  const savedStemFiles: Array<Record<string, unknown>> = [];
  const extraContent: McpContentItem[] = [];
  const cwd = deps?.cwd || process.cwd();
  const now = deps?.now ? deps.now() : new Date();
  let defaultStemsDir: string | null = null;

  for (let i = 0; i < artifacts.length; i++) {
    const art = artifacts[i]!;
    const dl = await downloadArtifactBytes(art, creds, deps);
    if (dl.error || !dl.bytes) {
      return errorResult(`Failed to download artifact (${art.role ?? "file"}): ${dl.error ?? "empty"}`);
    }

    const magicErr = validateMagicBytes(dl.bytes, art.magic_check);
    if (magicErr) {
      return errorResult(magicErr);
    }

    let destPath: string;
    if (art.target_dir_field) {
      const rawDir = originalArgs[art.target_dir_field];
      let targetDir: string;
      if (typeof rawDir === "string" && rawDir.trim()) {
        targetDir = resolveUserPath(rawDir, deps);
      } else if (typeof originalArgs.output_path === "string" && originalArgs.output_path.trim()) {
        targetDir = dirname(resolveUserPath(originalArgs.output_path, deps));
      } else {
        if (!defaultStemsDir) {
          defaultStemsDir = join(cwd, `${art.default_prefix || "tako-artifacts"}-${formatTimestamp(now)}`);
        }
        targetDir = defaultStemsDir;
      }
      const safeLeaf = sanitizeSafeLeafFilename(art.filename || `file_${i + 1}.bin`, `file_${i + 1}.bin`);
      const resolvedDir = resolve(targetDir);
      destPath = resolve(resolvedDir, safeLeaf);
      if (destPath !== resolvedDir && !destPath.startsWith(resolvedDir + sep)) {
        return errorResult(`Refused unsafe artifact destination filename: ${safeLeaf}`);
      }
      await mkdir(resolvedDir, { recursive: true });
    } else {
      const explicitTarget = art.target_field ? originalArgs[art.target_field] : undefined;
      if (typeof explicitTarget === "string" && explicitTarget.trim()) {
        destPath = resolveUserPath(explicitTarget, deps);
      } else if (art.sibling_of && savedByField.has(art.sibling_of)) {
        const primaryPath = savedByField.get(art.sibling_of)!;
        if (art.sibling_suffix) {
          const ext = extname(art.sibling_suffix) || ".bin";
          const suffixStem = art.sibling_suffix.slice(0, art.sibling_suffix.length - ext.length);
          destPath = replaceExtAndSuffix(primaryPath, suffixStem, ext);
        } else {
          destPath = replaceExtAndSuffix(primaryPath, "", art.sibling_ext || art.default_ext || ".bin");
        }
      } else {
        let ext = art.default_ext || ".bin";
        if (art.magic_check === "image") {
          const detected = detectImageFormatFromBytes(dl.bytes);
          if (detected) ext = detected.ext;
        }
        destPath = resolveOutputFilePath(undefined, art.default_prefix || "tako-output", ext, deps);
      }
    }

    if (forbidOverwrite && (await fileExists(destPath))) {
      return errorResult(`Refusing to overwrite existing file "${destPath}" because overwrite=false.`);
    }

    try {
      await writeOutputFileAtomic(destPath, dl.bytes);
    } catch (err) {
      return errorResult(
        `Failed to write artifact to "${destPath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (art.target_field) {
      savedByField.set(art.target_field, destPath);
    }
    if (art.role === "stem") {
      savedStemFiles.push({
        ...(art.metadata ?? {}),
        saved_path: destPath,
        bytes: dl.bytes.length,
      });
    } else if (art.result_key) {
      savedSummaryAdditions[art.result_key] = destPath;
      if (art.role === "primary") {
        savedSummaryAdditions.bytes = dl.bytes.length;
      }
    }

    if (art.inline_image && dl.bytes.length <= MAX_INLINE_IMAGE_BYTES) {
      const detected = detectImageFormatFromBytes(dl.bytes);
      extraContent.push({
        type: "image",
        data: dl.bytes.toString("base64"),
        mimeType: detected?.mimeType || art.mime_type || "image/png",
      });
    }
  }

  if (savedStemFiles.length > 0) {
    savedSummaryAdditions.saved_files = savedStemFiles;
  }

  // Merge local saved paths into the returned text JSON summary.
  const finalContent: McpContentItem[] = [];
  let mergedIntoFirstText = false;
  for (const item of originalContent) {
    if (!mergedIntoFirstText && item.type === "text") {
      mergedIntoFirstText = true;
      try {
        const parsed = JSON.parse(item.text) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          finalContent.push({
            type: "text",
            text: JSON.stringify({ ...parsed, ...savedSummaryAdditions }, null, 2),
          });
          continue;
        }
      } catch {
        // Non-JSON text: append saved paths below.
      }
      finalContent.push({
        type: "text",
        text: `${item.text}\n${JSON.stringify(savedSummaryAdditions, null, 2)}`,
      });
    } else {
      finalContent.push(item);
    }
  }
  if (!mergedIntoFirstText) {
    finalContent.push({ type: "text", text: JSON.stringify(savedSummaryAdditions, null, 2) });
  }
  finalContent.push(...extraContent);

  return { content: finalContent };
}
