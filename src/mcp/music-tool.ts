import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import {
  TAKO_DEFAULT_MUSIC_MODEL,
  TAKO_MUSIC_FORMATS,
  TAKO_MUSIC_MODES,
  type McpToolDeps,
  type McpToolResult,
} from "./schemas";
import {
  detectAudioMimeType,
  detectImageFormatFromBytes,
  errorResult,
  fetchApiNoRedirect,
  formatTimestamp,
  resolveOutputFilePath,
  resolveTakoMcpCredentials,
  resolveUserPath,
  sleepMs,
  truncateText,
  writeOutputFileAtomic,
} from "./shared";

const MAX_REFERENCE_AUDIO_BYTES = 40 * 1024 * 1024;
const VALID_MUSIC_MODES = new Set<string>(TAKO_MUSIC_MODES);
const VALID_MUSIC_FORMATS = new Set<string>(TAKO_MUSIC_FORMATS);

interface MusicFileMeta {
  artifact_key: string;
  filename: string;
  mime_type: string;
  stem_type?: string;
}

function normalizeMusicModel(raw: unknown): { model?: string; error?: string } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || trimmed.toLowerCase() === TAKO_DEFAULT_MUSIC_MODEL) {
    return { model: TAKO_DEFAULT_MUSIC_MODEL };
  }
  return { error: `Unsupported music model "${trimmed}"; only ${TAKO_DEFAULT_MUSIC_MODEL} is supported.` };
}

function normalizeMusicMode(raw: unknown, hasRef: boolean): { mode?: string; error?: string } {
  const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!trimmed) return { mode: hasRef ? "cover" : "generate" };
  if (trimmed === "create" || trimmed === "vocal" || trimmed === "instrumental") {
    return { mode: hasRef ? "cover" : "generate" };
  }
  if (trimmed === "remix") return { mode: "cover" };
  if (trimmed === "inpaint") return { mode: "replace" };
  if (trimmed === "stems" || trimmed === "stem_split") return { mode: "split_stems" };
  if (VALID_MUSIC_MODES.has(trimmed)) return { mode: trimmed };
  return {
    error: `Unsupported music mode "${trimmed}". Supported: ${TAKO_MUSIC_MODES.join(", ")}.`,
  };
}

function extractMusicTaskId(body: Record<string, unknown>): string | null {
  const candidates = [
    body.task_id,
    body.id,
    (body.task as Record<string, unknown> | undefined)?.task_id,
    (body.task as Record<string, unknown> | undefined)?.id,
    (body.data as Record<string, unknown> | undefined)?.task_id,
    (body.data as Record<string, unknown> | undefined)?.id,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim();
  }
  return null;
}

function classifyMusicPollState(body: Record<string, unknown>): {
  status: string;
  progress: number;
  outcome: "completed" | "pending" | "failed";
  reason?: string;
} {
  const statusRaw = [
    body.status,
    body.state,
    body.task_status,
    (body.task as Record<string, unknown> | undefined)?.status,
    (body.data as Record<string, unknown> | undefined)?.status,
  ].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  const status = statusRaw?.trim() || "unknown";

  const progressRaw = [
    body.progress,
    (body.task as Record<string, unknown> | undefined)?.progress,
    (body.data as Record<string, unknown> | undefined)?.progress,
  ].find((v) => typeof v === "number" && Number.isFinite(v)) as number | undefined;
  const progress = progressRaw ?? 0;

  const lower = status.toLowerCase();
  if (["success", "succeeded", "done", "completed", "finished", "ok"].includes(lower)) {
    return { status, progress, outcome: "completed" };
  }
  if (["failure", "failed", "error", "cancelled", "canceled", "rejected", "expired"].includes(lower)) {
    const errObj =
      body.error && typeof body.error === "object"
        ? (body.error as Record<string, unknown>).message
        : body.error;
    const reason = [
      body.fail_reason,
      errObj,
      body.message,
      (body.task as Record<string, unknown> | undefined)?.fail_reason,
      (body.data as Record<string, unknown> | undefined)?.fail_reason,
    ].find((v) => typeof v === "string" && v.trim()) as string | undefined;
    return { status, progress, outcome: "failed", reason: reason?.trim() || "Google Flow music task failed" };
  }
  return { status, progress, outcome: "pending" };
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

function isValidM4aBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const limit = Math.min(bytes.length - 4, 32);
  for (let i = 0; i <= limit; i++) {
    if (bytes[i] === 0x66 && bytes[i + 1] === 0x74 && bytes[i + 2] === 0x79 && bytes[i + 3] === 0x70) {
      return true;
    }
  }
  return false;
}

function parseRegions(raw: unknown): { regions?: Array<{ start_s: number; end_s: number }>; error?: string } {
  if (raw === undefined || raw === null) return { regions: [] };
  if (!Array.isArray(raw)) return { error: "'regions' must be an array of { start_s, end_s } objects." };
  const out: Array<{ start_s: number; end_s: number }> = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { error: `regions[${i}] must be an object with start_s and end_s.` };
    }
    const obj = entry as Record<string, unknown>;
    const start = Number(obj.start_s ?? obj.start);
    const end = Number(obj.end_s ?? obj.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      return { error: `regions[${i}] must satisfy 0 <= start_s < end_s.` };
    }
    out.push({ start_s: start, end_s: end });
  }
  return { regions: out };
}

async function resolveReferenceAudioInput(
  raw: string,
  deps?: McpToolDeps,
): Promise<{ value?: unknown; error?: string }> {
  const trimmed = raw.trim();
  if (/^(?:https?:\/\/|data:)/i.test(trimmed)) {
    return { value: trimmed };
  }
  const filePath = resolveUserPath(trimmed, deps);
  try {
    const bytes = await readFile(filePath);
    if (bytes.length === 0) return { error: `Reference audio file is empty: ${filePath}` };
    if (bytes.length > MAX_REFERENCE_AUDIO_BYTES) {
      return { error: `Reference audio exceeds 40MB limit (${bytes.length} bytes).` };
    }
    return {
      value: {
        b64: bytes.toString("base64"),
        mime_type: detectAudioMimeType(filePath),
      },
    };
  } catch (err) {
    return { error: `Failed to read reference_audio_path "${filePath}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function fetchMusicArtifactBytes(
  fetchFn: typeof fetch,
  baseUrl: string,
  apiKey: string,
  taskId: string,
  artifactKey: string,
): Promise<{ bytes?: Buffer; error?: string }> {
  const url = `${baseUrl}/v1/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifactKey)}/content`;
  let res: Response;
  try {
    res = await fetchApiNoRedirect(fetchFn, url, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
    });
  } catch (err) {
    return { error: `Failed to download ${artifactKey} for task ${taskId} (pass resume_task_id to retry): ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return { error: `Downloading ${artifactKey} for task ${taskId} returned HTTP ${res.status} (pass resume_task_id to retry): ${truncateText(errText)}` };
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) {
    return { error: `Downloaded ${artifactKey} artifact is empty (task_id=${taskId}).` };
  }
  const trimmedLead = bytes.subarray(0, Math.min(bytes.length, 32)).toString("utf8").trimStart();
  if (trimmedLead.startsWith("{")) {
    return { error: `API returned JSON error instead of ${artifactKey} binary (task_id=${taskId}): ${truncateText(bytes.toString("utf8"))}` };
  }
  return { bytes };
}

function extractMusicFilesFromPoll(body: Record<string, unknown>, mode: string, format: string, includeCover: boolean): MusicFileMeta[] {
  const rawFiles = Array.isArray(body.files) ? body.files : [];
  const parsed: MusicFileMeta[] = [];
  for (const item of rawFiles) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.artifact_key === "string" ? obj.artifact_key.trim() : "";
    if (!key) continue;
    parsed.push({
      artifact_key: key,
      filename: typeof obj.filename === "string" ? obj.filename.trim() : "",
      mime_type: typeof obj.mime_type === "string" ? obj.mime_type.trim().toLowerCase() : "",
      stem_type: typeof obj.stem_type === "string" && obj.stem_type.trim() ? obj.stem_type.trim() : undefined,
    });
  }
  if (parsed.length > 0) return parsed;

  const fallback: MusicFileMeta[] = [
    {
      artifact_key: "audio",
      filename: format === "wav" ? "music.wav" : "music.m4a",
      mime_type: format === "wav" ? "audio/wav" : "audio/mp4",
    },
  ];
  if (format === "both") {
    fallback.push({ artifact_key: "audio_wav", filename: "music.wav", mime_type: "audio/wav" });
  }
  if (includeCover && mode !== "split_stems") {
    fallback.push({ artifact_key: "cover", filename: "cover.jpg", mime_type: "image/jpeg" });
  }
  return fallback;
}

function replacePathExtAndSuffix(filePath: string, suffix: string, extWithDot: string): string {
  const dir = dirname(filePath);
  const currentExt = extname(filePath);
  const stem = basename(filePath, currentExt);
  return join(dir, `${stem}${suffix}${extWithDot}`);
}

export async function executeTakoGenerateMusic(
  args: Record<string, unknown>,
  deps?: McpToolDeps,
): Promise<McpToolResult> {
  const { model, error: modelErr } = normalizeMusicModel(args?.model);
  if (modelErr || !model) return errorResult(modelErr ?? "Invalid music model.");

  const creds = await resolveTakoMcpCredentials({ env: deps?.env, takoHome: deps?.takoHome });
  if (!creds.apiKey) return errorResult("Tako API key is not configured.");
  if (!creds.baseUrl) return errorResult("Tako base URL is not configured.");

  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const pollIntervalMs = deps?.pollIntervalMs ?? 4000;
  const waitSecs =
    typeof args?.wait_timeout_secs === "number" && Number.isFinite(args.wait_timeout_secs)
      ? Math.max(5, Math.min(600, Math.floor(args.wait_timeout_secs)))
      : 240;

  const rawFormat = typeof args?.format === "string" ? args.format.trim().toLowerCase() : "";
  const format = rawFormat || "m4a";
  if (!VALID_MUSIC_FORMATS.has(format)) {
    return errorResult(`Unsupported music format "${rawFormat}". Supported: ${TAKO_MUSIC_FORMATS.join(", ")}.`);
  }

  let taskId = typeof args?.resume_task_id === "string" ? args.resume_task_id.trim() : "";
  let mode = typeof args?.mode === "string" ? args.mode.trim().toLowerCase() : "";
  let includeCover = typeof args?.include_cover === "boolean" ? args.include_cover : true;

  if (!taskId) {
    const rawRefAudio =
      typeof args?.reference_audio_path === "string" && args.reference_audio_path.trim()
        ? args.reference_audio_path.trim()
        : typeof args?.reference_audio === "string" && args.reference_audio.trim()
          ? args.reference_audio.trim()
          : "";
    const sourceClipId = typeof args?.source_clip_id === "string" ? args.source_clip_id.trim() : "";
    const hasRef = Boolean(rawRefAudio || sourceClipId);

    const modeNorm = normalizeMusicMode(args?.mode, hasRef);
    if (modeNorm.error || !modeNorm.mode) return errorResult(modeNorm.error ?? "Invalid music mode.");
    mode = modeNorm.mode;

    if (typeof args?.include_cover !== "boolean") {
      includeCover = mode !== "split_stems";
    }

    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    const lyrics = typeof args?.lyrics === "string" ? args.lyrics.trim() : "";
    const title = typeof args?.title === "string" ? args.title.trim() : "";
    const instrumental = Boolean(args?.instrumental);

    if (instrumental && lyrics) {
      return errorResult("'instrumental' cannot be combined with 'lyrics'.");
    }
    if (mode === "generate" && !prompt && !lyrics) {
      return errorResult("'prompt' or 'lyrics' is required for lyria-3.5 music generation (or pass resume_task_id).");
    }
    if (mode !== "generate" && !hasRef) {
      return errorResult(`'reference_audio_path' or 'source_clip_id' is required for ${mode} mode.`);
    }

    const payload: Record<string, unknown> = {
      model,
      mode,
      instrumental,
      format,
      include_cover: includeCover,
    };
    if (prompt) payload.prompt = prompt;
    if (lyrics) payload.lyrics = lyrics;
    if (title) payload.title = title;

    if (rawRefAudio) {
      const refResolved = await resolveReferenceAudioInput(rawRefAudio, deps);
      if (refResolved.error) return errorResult(refResolved.error);
      payload.reference_audio = refResolved.value;
    }
    if (sourceClipId) payload.source_clip_id = sourceClipId;

    if (args?.bpm !== undefined && args.bpm !== null) {
      const bpm = Number(args.bpm);
      if (!Number.isInteger(bpm) || bpm < 40 || bpm > 240) {
        return errorResult("'bpm' must be an integer between 40 and 240.");
      }
      payload.bpm = bpm;
    }
    if (args?.length !== undefined && args.length !== null) {
      const length = Number(args.length);
      if (!Number.isInteger(length) || length < 10 || length > 300) {
        return errorResult("'length' must be an integer between 10 and 300 seconds.");
      }
      payload.length = length;
    }
    if (args?.seed !== undefined && args.seed !== null) {
      const seed = Number(args.seed);
      if (!Number.isInteger(seed)) return errorResult("'seed' must be an integer.");
      payload.seed = seed;
    }
    if (args?.strength !== undefined && args.strength !== null) {
      const strength = Number(args.strength);
      if (!Number.isFinite(strength) || strength < 0.01 || strength > 1) {
        return errorResult("'strength' must be a number between 0.01 and 1.0.");
      }
      payload.strength = strength;
    }
    if (args?.extend_seconds !== undefined && args.extend_seconds !== null) {
      const extSec = Number(args.extend_seconds);
      if (!Number.isInteger(extSec) || extSec < 5 || extSec > 180) {
        return errorResult("'extend_seconds' must be an integer between 5 and 180.");
      }
      payload.extend_seconds = extSec;
    }
    if (args?.extend_from_seconds !== undefined && args.extend_from_seconds !== null) {
      const extFrom = Number(args.extend_from_seconds);
      if (!Number.isFinite(extFrom) || extFrom < 0) {
        return errorResult("'extend_from_seconds' must be a number >= 0.");
      }
      payload.extend_from_seconds = extFrom;
    }

    const parsedRegions = parseRegions(args?.regions);
    if (parsedRegions.error) return errorResult(parsedRegions.error);
    if (mode === "replace" && (!parsedRegions.regions || parsedRegions.regions.length === 0)) {
      return errorResult("'regions' (at least one { start_s, end_s } interval) is required for replace mode.");
    }
    if (parsedRegions.regions && parsedRegions.regions.length > 0) {
      payload.regions = parsedRegions.regions;
    }
    if (typeof args?.auto_remove_vocals === "boolean") {
      payload.auto_remove_vocals = args.auto_remove_vocals;
    }

    try {
      const submitRes = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/flow/music/generations`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.apiKey}` },
        body: JSON.stringify(payload),
      });
      if (!submitRes.ok) {
        const errText = await submitRes.text().catch(() => "");
        return errorResult(`Music submission returned HTTP ${submitRes.status} (do NOT auto-retry): ${truncateText(errText)}`);
      }
      const submitBody = (await submitRes.json()) as Record<string, unknown>;
      taskId = extractMusicTaskId(submitBody) ?? "";
      if (!taskId) {
        return errorResult(`Music submission response missing task_id: ${truncateText(JSON.stringify(submitBody))}`);
      }
    } catch (err) {
      return errorResult(`Music submission failed (do NOT auto-retry): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const deadline = Date.now() + waitSecs * 1000;
  let lastStatus = "queued";
  let lastProgress = 0;
  let finalPollBody: Record<string, unknown> = {};

  while (true) {
    let pollBody: Record<string, unknown>;
    try {
      const pollRes = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/flow/tasks/${encodeURIComponent(taskId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${creds.apiKey}` },
      });
      if (!pollRes.ok) {
        const errText = await pollRes.text().catch(() => "");
        return errorResult(
          `Polling music task ${taskId} returned HTTP ${pollRes.status} (pass resume_task_id to recover; do NOT resubmit): ${truncateText(errText)}`,
        );
      }
      pollBody = (await pollRes.json()) as Record<string, unknown>;
    } catch (err) {
      return errorResult(
        `Polling music task ${taskId} failed (pass resume_task_id to recover; do NOT resubmit): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    finalPollBody = pollBody;
    const classified = classifyMusicPollState(pollBody);
    lastStatus = classified.status;
    lastProgress = classified.progress;

    if (classified.outcome === "completed") break;
    if (classified.outcome === "failed") {
      return errorResult(`Music task ${taskId} failed (do NOT auto-resubmit): ${classified.reason}`);
    }
    if (Date.now() >= deadline) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify(
            {
              status: lastStatus,
              progress: lastProgress,
              task_id: taskId,
              model,
              ...(mode ? { mode } : {}),
              message:
                "Polling timed out while music is still generating. Do NOT resubmit; call tako_generate_music again with resume_task_id to recover artifacts.",
            },
            null,
            2,
          ),
        }],
      };
    }
    await sleepMs(pollIntervalMs);
  }

  const effectiveMode = (typeof finalPollBody.mode === "string" && finalPollBody.mode.trim()) || mode || "generate";
  const filesMeta = extractMusicFilesFromPoll(finalPollBody, effectiveMode, format, includeCover);
  const isStemOutput = effectiveMode === "split_stems" || filesMeta.some((f) => Boolean(f.stem_type));

  const outDirRaw = typeof args?.output_dir === "string" ? args.output_dir.trim() : "";
  const baseDir = outDirRaw ? resolveUserPath(outDirRaw, deps) : (deps?.cwd || process.cwd());
  const nowSlug = formatTimestamp(deps?.now ? deps.now() : new Date());

  const savedFiles: Array<{
    artifact_key: string;
    stem_type?: string;
    mime_type: string;
    saved_path: string;
    bytes: number;
  }> = [];

  let primaryAudioPath: string | undefined;
  let savedWavPath: string | undefined;
  let savedCoverPath: string | undefined;

  for (const fileMeta of filesMeta) {
    const dl = await fetchMusicArtifactBytes(fetchFn, creds.baseUrl, creds.apiKey, taskId, fileMeta.artifact_key);
    if (dl.error || !dl.bytes) return errorResult(dl.error ?? `Failed to download ${fileMeta.artifact_key}`);
    const bytes = dl.bytes;

    const isCover = fileMeta.artifact_key.startsWith("cover") || fileMeta.mime_type.startsWith("image/");
    if (isCover) {
      const detectedImg = detectImageFormatFromBytes(bytes);
      if (!detectedImg) {
        return errorResult(`Downloaded ${fileMeta.artifact_key} failed image header check (task_id=${taskId}).`);
      }
      const explicitCover = typeof args?.save_cover_path === "string" && args.save_cover_path.trim() ? args.save_cover_path.trim() : "";
      let targetPath: string;
      if (explicitCover && fileMeta.artifact_key === "cover") {
        targetPath = resolveUserPath(explicitCover, deps);
      } else if (primaryAudioPath) {
        targetPath = replacePathExtAndSuffix(primaryAudioPath, "-cover", detectedImg.ext);
      } else {
        targetPath = join(baseDir, `tako-music-${nowSlug}-${fileMeta.artifact_key}${detectedImg.ext}`);
      }
      await writeOutputFileAtomic(targetPath, bytes);
      if (!savedCoverPath) savedCoverPath = targetPath;
      savedFiles.push({
        artifact_key: fileMeta.artifact_key,
        mime_type: detectedImg.mimeType,
        saved_path: targetPath,
        bytes: bytes.length,
      });
      continue;
    }

    const isWav = isValidWavBytes(bytes);
    const isM4a = !isWav && isValidM4aBytes(bytes);
    if (!isWav && !isM4a) {
      return errorResult(
        `Downloaded ${fileMeta.artifact_key} failed M4A/WAV binary validation (task_id=${taskId}, bytes=${bytes.length}). Pass resume_task_id to inspect.`,
      );
    }
    const ext = isWav ? ".wav" : ".m4a";
    const mime = isWav ? "audio/wav" : "audio/mp4";

    let targetPath: string;
    if (isStemOutput) {
      const stemTag = fileMeta.stem_type || fileMeta.artifact_key;
      const stemDir = outDirRaw
        ? baseDir
        : typeof args?.output_path === "string" && args.output_path.trim()
          ? dirname(resolveUserPath(args.output_path, deps))
          : baseDir;
      targetPath = join(stemDir, `tako-music-${nowSlug}-${stemTag}${ext}`);
    } else if (fileMeta.artifact_key === "audio_wav") {
      const explicitWav = typeof args?.save_wav_path === "string" && args.save_wav_path.trim() ? args.save_wav_path.trim() : "";
      if (explicitWav) {
        targetPath = resolveUserPath(explicitWav, deps);
      } else if (primaryAudioPath) {
        targetPath = replacePathExtAndSuffix(primaryAudioPath, "", ".wav");
      } else {
        targetPath = join(baseDir, `tako-music-${nowSlug}.wav`);
      }
    } else if (fileMeta.artifact_key === "audio") {
      if (typeof args?.output_path === "string" && args.output_path.trim()) {
        targetPath = resolveOutputFilePath(args.output_path, "tako-music", ext, deps);
      } else {
        targetPath = join(baseDir, `tako-music-${nowSlug}${ext}`);
      }
    } else {
      targetPath = join(baseDir, `tako-music-${nowSlug}-${fileMeta.artifact_key}${ext}`);
    }

    await writeOutputFileAtomic(targetPath, bytes);
    if (!primaryAudioPath) primaryAudioPath = targetPath;
    if (fileMeta.artifact_key === "audio_wav" || (isWav && !savedWavPath)) savedWavPath = targetPath;
    savedFiles.push({
      artifact_key: fileMeta.artifact_key,
      ...(fileMeta.stem_type ? { stem_type: fileMeta.stem_type } : {}),
      mime_type: mime,
      saved_path: targetPath,
      bytes: bytes.length,
    });
  }

  const result: Record<string, unknown> = {
    status: "completed",
    task_id: taskId,
    model,
    mode: effectiveMode,
    ...(typeof finalPollBody.clip_id === "string" && finalPollBody.clip_id ? { clip_id: finalPollBody.clip_id } : {}),
    ...(typeof finalPollBody.source_clip_id === "string" && finalPollBody.source_clip_id
      ? { source_clip_id: finalPollBody.source_clip_id }
      : {}),
    ...(typeof finalPollBody.title === "string" && finalPollBody.title ? { title: finalPollBody.title } : {}),
    ...(typeof finalPollBody.duration_sec === "number" && finalPollBody.duration_sec > 0
      ? { duration_sec: finalPollBody.duration_sec }
      : {}),
    ...(typeof finalPollBody.lyrics === "string" && finalPollBody.lyrics ? { lyrics: finalPollBody.lyrics } : {}),
    ...(typeof finalPollBody.instrumental === "boolean" ? { instrumental: finalPollBody.instrumental } : {}),
    ...(primaryAudioPath ? { saved_path: primaryAudioPath } : {}),
    ...(savedWavPath ? { saved_wav_path: savedWavPath } : {}),
    ...(savedCoverPath ? { saved_cover_path: savedCoverPath } : {}),
    saved_files: savedFiles,
  };

  return {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}
