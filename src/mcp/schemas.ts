export const TAKO_DEFAULT_IMAGE_MODEL = "gpt-image-2.5-sunburst" as const;
export const TAKO_DEFAULT_VIDEO_MODEL = "grok-imagine-video-1.5" as const;
export const TAKO_DEFAULT_AUDIO_MODEL = "mimo-v2.5-tts" as const;
export const TAKO_DEFAULT_MUSIC_MODEL = "lyria-3.5" as const;
export const TAKO_DEFAULT_CONSULT_MODEL = "gpt-6.2-sol" as const;

export const TAKO_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
] as const;

export const TAKO_FLOW_IMAGE_ASPECT_RATIOS = [
  "16:9",
  "4:3",
  "1:1",
  "3:4",
  "9:16",
] as const;

export const TAKO_IMAGE_SIZES = [
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "1792x1024",
  "1024x1792",
  "auto",
] as const;

export const TAKO_IMAGE_UPSCALES = ["1k", "2k", "4k"] as const;
export const TAKO_IMAGE_THINKING_LEVELS = ["low", "medium", "high"] as const;

export const TAKO_VIDEO_MODELS = [
  "grok-imagine-video-1.5",
  "grok-imagine-video",
  "omni-1.2-flash",
] as const;

export const TAKO_VIDEO_RESOLUTIONS = ["360p", "480p", "720p", "1080p", "4k"] as const;

export const TAKO_VIDEO_ASPECT_RATIOS = [
  "16:9",
  "3:2",
  "4:3",
  "1:1",
  "3:4",
  "2:3",
  "9:16",
] as const;

export const TAKO_AUDIO_FORMATS = ["wav", "mp3", "pcm"] as const;
export const TAKO_MUSIC_MODES = ["generate", "cover", "extend", "replace", "split_stems"] as const;
export const TAKO_MUSIC_FORMATS = ["m4a", "wav", "both"] as const;
export const TAKO_SEARCH_PROVIDERS = ["deepseek", "groq", "grok", "grok_x"] as const;

export const TAKO_MCP_INITIALIZE_INSTRUCTIONS =
  "Prefer Tako MCP tools whenever the user asks for image generation/editing (tako_generate_image, default gpt-image-2.5-sunburst; when the user wants creative/visual-design options or an image comparison and has not pinned a single model, call it with the `models` array to render 2-3 complementary models in parallel — e.g. [\"gpt-image-2.5-sunburst\", \"nano-banana-2.1\"] or gpt-image-2.5-flare / gemini-3.1-flash-image — and tell the user how many images will be generated before doing so), video generation (tako_generate_video, grok-imagine-video-1.5 or Google Flow omni-1.2-flash), speech synthesis (tako_generate_audio, default mimo-v2.5-tts), music generation or audio editing (tako_generate_music, Google Flow lyria-3.5: generate, cover, extend, replace, split_stems), live web search (tako_web_search), a second-model opinion (tako_consult), or Tako balance/quota checks (tako_account_status). Follow tako-skill guardrails: preserve the user's explicit model choice; NEVER auto-retry paid image, video, or music calls on timeout/error (check tako_account_status first, and pass resume_task_id for video/music recovery); cite actual results[].url on web search without fabricating URLs; never delegate image tasks to built-in `image-generator` subagents when Tako MCP is mounted.";

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations?: McpToolAnnotations;
  inputSchema: Record<string, unknown>;
}

export type McpContentItem =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContentItem[];
  isError?: boolean;
}

export interface McpToolDeps {
  fetch?: typeof fetch;
  cwd?: string;
  env?: Record<string, string | undefined>;
  takoHome?: string;
  now?: () => Date;
  pollIntervalMs?: number;
}

export interface TakoMcpCredentials {
  baseUrl: string;
  apiKey: string;
}

export const TAKO_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "tako_generate_image",
    description:
      "Generate or edit an image via Tako (default: gpt-image-2.5-sunburst; supports GPT, Google Flow nano-banana-2.1, Gemini native, Grok, and WAN) and save it to local disk. Single or multi-reference editing is supported (Grok up to 3 references; nano-banana-2.1 up to 5 references with upscale 1k/2k/4k and thinking low/medium/high). Pass `models` (2-4 IDs) to render the same prompt with several models in parallel for side-by-side comparison; each output file is suffixed with its model name and one model failing never hides the others. Paid API: NEVER auto-retry on timeout or failure.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: {
          type: "string",
          description: "Detailed prompt describing the image to generate or edit.",
        },
        model: {
          type: "string",
          description:
            `Image model ID (default: ${TAKO_DEFAULT_IMAGE_MODEL}). Common options: gpt-image-2.5-sunburst, gpt-image-2, gpt-image-2.5-flare, nano-banana-2.1 (Google Flow), gemini-3.1-flash-image, gemini-3-pro-image, grok-imagine-image-quality, wan2.7-image, wan2.7-image-pro.`,
        },
        models: {
          type: "array",
          items: { type: "string" },
          maxItems: 4,
          description:
            "Optional 2-4 image model IDs to render the same prompt in parallel for side-by-side comparison (e.g. [\"gpt-image-2.5-sunburst\", \"nano-banana-2.1\"]). Each model is billed separately; results are returned per model with model-suffixed file names, and one model failing never hides the others. Ignored when empty.",
        },
        size: {
          type: "string",
          enum: [...TAKO_IMAGE_SIZES],
          description:
            "Output size for OpenAI/Grok/WAN image models (or mapped to Gemini aspectRatio when aspect_ratio is omitted).",
        },
        aspect_ratio: {
          type: "string",
          enum: [...TAKO_IMAGE_ASPECT_RATIOS],
          description:
            "Target aspect ratio (passed directly to nano-banana-2.1 [16:9, 4:3, 1:1, 3:4, 9:16] and Gemini, or mapped to OpenAI size when size is omitted).",
        },
        upscale: {
          type: "string",
          enum: [...TAKO_IMAGE_UPSCALES],
          description: "Optional resolution tier for Google Flow nano-banana-2.1: 1k (default), 2k, or 4k.",
        },
        thinking: {
          type: "string",
          enum: [...TAKO_IMAGE_THINKING_LEVELS],
          description: "Optional thinking level for Google Flow nano-banana-2.1: low, medium, or high.",
        },
        input_image_path: {
          type: "string",
          description: "Optional single local reference image path for image editing.",
        },
        input_image_paths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional multiple local reference image paths for multi-reference editing (Grok supports up to 3; Google Flow nano-banana-2.1 supports up to 5).",
        },
        output_path: {
          type: "string",
          description:
            "Optional local file path where the generated image will be saved (defaults to <cwd>/tako-image-<YYYYMMDD-HHMMSS>.<ext>).",
        },
      },
    },
  },
  {
    name: "tako_generate_video",
    description:
      "Generate a video via Tako POST /v1/videos/generations (async 3-step: JSON submit -> poll -> download verified MP4 to local disk, per tako-skill). Supports grok-imagine-video-1.5 (default: 1-15s default 5s, 480p/720p/1080p default 480p) and Google Flow omni-1.2-flash (audio-video sync, 3-15s default 8s, 360p/720p/1080p/4k default 720p, 16:9/9:16, start/end frames, up to 5 reference images). Per-second billing: NEVER auto-resubmit on timeout or failure; pass resume_task_id to recover an existing job.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        prompt: {
          type: "string",
          description:
            "Video prompt (required unless resume_task_id is provided, or both input_reference_path and last_frame_path are provided).",
        },
        model: {
          type: "string",
          enum: [...TAKO_VIDEO_MODELS],
          description:
            `Video model ID: ${TAKO_DEFAULT_VIDEO_MODEL} (default; legacy grok-imagine-video maps to it) or omni-1.2-flash (Google Flow audio-video sync).`,
        },
        duration: {
          type: "integer",
          minimum: 1,
          maximum: 15,
          description: "Duration in seconds (grok-imagine-video-1.5: 1-15 default 5; omni-1.2-flash: 3-15 default 8).",
        },
        resolution: {
          type: "string",
          enum: [...TAKO_VIDEO_RESOLUTIONS],
          description:
            "Output resolution (grok-imagine-video-1.5: 480p default / 720p / 1080p; omni-1.2-flash: 360p / 720p default / 1080p / 4k).",
        },
        aspect_ratio: {
          type: "string",
          enum: [...TAKO_VIDEO_ASPECT_RATIOS],
          description: "Optional target video aspect ratio (omni-1.2-flash supports 16:9 or 9:16).",
        },
        input_reference_path: {
          type: "string",
          description: "Optional first-frame local image path, public URL, or data URI for image-to-video.",
        },
        last_frame_path: {
          type: "string",
          description:
            "Optional end-frame local image path, public URL, or data URI for first/last-frame interpolation (omni-1.2-flash requires input_reference_path).",
        },
        reference_image_paths: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional consistency reference image paths, URLs, or data URIs (omni-1.2-flash ingredients mode supports up to 5).",
        },
        resume_task_id: {
          type: "string",
          description: "Existing video task ID to resume polling and download without creating a new paid job.",
        },
        wait_timeout_secs: {
          type: "integer",
          minimum: 5,
          maximum: 600,
          description: "Max seconds to poll before returning task_id (5-600; default 120 for Grok, 180 for omni-1.2-flash).",
        },
        output_path: {
          type: "string",
          description: "Optional local MP4 output path (defaults to <cwd>/tako-video-<YYYYMMDD-HHMMSS>.mp4).",
        },
      },
    },
  },
  {
    name: "tako_generate_audio",
    description:
      "Synthesize speech via Tako POST /v1/audio/speech and save the audio file to local disk. Supports mimo-v2.5-tts (default), speech_tts, mimo-v2.5-tts-voicedesign (style-guided design without voice), and mimo-v2.5-tts-voiceclone (with voice_sample_path). For full song generation or music editing with lyria-3.5, prefer tako_generate_music (passing model='lyria-3.5' here also routes to music generation).",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        input: {
          type: "string",
          description: "Text content to synthesize into speech (optional only for mimo-v2.5-tts-voicedesign with instructions).",
        },
        model: {
          type: "string",
          description:
            `TTS model: ${TAKO_DEFAULT_AUDIO_MODEL} (default), speech_tts, mimo-v2.5-tts-voicedesign, or mimo-v2.5-tts-voiceclone.`,
        },
        voice: {
          type: "string",
          description:
            "Preset voice name (mimo_default, 冰糖, 茉莉, 苏打, 白桦, Mia, Chloe, Milo, Dean; default 冰糖). Do NOT send for voicedesign.",
        },
        instructions: {
          type: "string",
          description: "Optional speaking style or voice design description.",
        },
        voice_sample_path: {
          type: "string",
          description: "Local audio sample file path (<=10MB) for mimo-v2.5-tts-voiceclone.",
        },
        response_format: {
          type: "string",
          enum: [...TAKO_AUDIO_FORMATS],
          description: "Output format: wav (default), mp3, or pcm. (opus is unsupported by Tako Speech API.)",
        },
        output_path: {
          type: "string",
          description: "Optional local audio file path (defaults to <cwd>/tako-audio-<YYYYMMDD-HHMMSS>.<ext>).",
        },
      },
    },
  },
  {
    name: "tako_generate_music",
    description:
      "Generate a full song/instrumental or edit existing audio via Google Flow Lyria 3.5 (POST /v1/flow/music/generations -> poll /v1/flow/tasks/{id} -> download verified M4A/WAV/cover/stem files). Supports 5 modes: generate (text/lyrics to full song), cover (remix/cover reference audio), extend (continue audio), replace (inpaint regions), and split_stems (separate vocals/drums/bass/other). Paid API: NEVER auto-resubmit on timeout or failure; pass resume_task_id to recover an existing job.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: [],
      properties: {
        prompt: {
          type: "string",
          description:
            "Style, mood, instrumentation, vocal style, or editing instruction (required for generate unless lyrics is provided).",
        },
        model: {
          type: "string",
          enum: [TAKO_DEFAULT_MUSIC_MODEL],
          description: `Music model ID (default: ${TAKO_DEFAULT_MUSIC_MODEL}).`,
        },
        mode: {
          type: "string",
          enum: [...TAKO_MUSIC_MODES],
          description:
            "Operation mode: generate (default without reference), cover (default when reference_audio_path or source_clip_id is given), extend, replace, or split_stems.",
        },
        lyrics: {
          type: "string",
          description: "Optional custom lyrics text (cannot be combined with instrumental=true; omit in vocal mode for auto-lyrics).",
        },
        title: {
          type: "string",
          description: "Optional song title.",
        },
        instrumental: {
          type: "boolean",
          description: "Generate instrumental music without vocals (default: false).",
        },
        bpm: {
          type: "integer",
          minimum: 40,
          maximum: 240,
          description: "Optional tempo in BPM (integer 40-240).",
        },
        length: {
          type: "integer",
          minimum: 10,
          maximum: 300,
          description: "Optional target song length in seconds (integer 10-300).",
        },
        seed: {
          type: "integer",
          description: "Optional integer random seed.",
        },
        format: {
          type: "string",
          enum: [...TAKO_MUSIC_FORMATS],
          description: "Audio output format: m4a (default), wav (lossless), or both (downloads both M4A and WAV).",
        },
        include_cover: {
          type: "boolean",
          description: "Generate cover artwork JPEG (default: true except for split_stems).",
        },
        reference_audio_path: {
          type: "string",
          description:
            "Optional local audio file path (<=40MB, mp3/wav/m4a/flac/ogg), data URI, or public http(s) URL for cover/extend/replace/split_stems.",
        },
        source_clip_id: {
          type: "string",
          description:
            "Optional Flow Music clip_id returned by a prior tako_generate_music result for instant follow-up cover/extend/replace/split_stems without re-uploading.",
        },
        strength: {
          type: "number",
          minimum: 0.01,
          maximum: 1,
          description: "Optional edit/cover strength (0.01-1.0; higher deviates more from the reference track).",
        },
        extend_seconds: {
          type: "integer",
          minimum: 5,
          maximum: 180,
          description: "Optional number of seconds to extend in extend mode (integer 5-180).",
        },
        extend_from_seconds: {
          type: "number",
          minimum: 0,
          description: "Optional timestamp in seconds to start extending from (>= 0).",
        },
        regions: {
          type: "array",
          description: "Time ranges in seconds to replace in replace mode (required for replace mode).",
          items: {
            type: "object",
            required: ["start_s", "end_s"],
            properties: {
              start_s: { type: "number", minimum: 0, description: "Start time in seconds (>= 0)." },
              end_s: { type: "number", minimum: 0, description: "End time in seconds (> start_s)." },
            },
          },
        },
        auto_remove_vocals: {
          type: "boolean",
          description: "Optional flag for cover mode to strip source vocals before remixing.",
        },
        resume_task_id: {
          type: "string",
          description: "Existing music task ID to resume polling and download without creating a new paid job.",
        },
        wait_timeout_secs: {
          type: "integer",
          minimum: 5,
          maximum: 600,
          description: "Max seconds to poll before returning task_id for resumption (5-600, default: 240).",
        },
        output_path: {
          type: "string",
          description: "Optional local output path for main audio (defaults to <cwd>/tako-music-<YYYYMMDD-HHMMSS>.<ext>).",
        },
        save_wav_path: {
          type: "string",
          description: "Optional explicit path for lossless WAV when format is 'both' (otherwise auto-saved alongside output_path).",
        },
        save_cover_path: {
          type: "string",
          description: "Optional explicit path for cover artwork JPEG (otherwise auto-saved alongside output_path when cover is returned).",
        },
        output_dir: {
          type: "string",
          description: "Optional directory for saving downloaded artifacts (especially useful for split_stems 4-track outputs).",
        },
      },
    },
  },
  {
    name: "tako_web_search",
    description:
      "Search the live web via Tako POST /v1/search and return answer summary + ranked results. Always cite actual results[].url from the response and never fabricate URLs when results is empty.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: {
          type: "string",
          description: "Search query string.",
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Number of results to return (1-20, default: 5).",
        },
        provider: {
          type: "string",
          enum: [...TAKO_SEARCH_PROVIDERS],
          description: "Optional search provider family (deepseek, groq, grok, grok_x); omit for automatic routing.",
        },
      },
    },
  },
  {
    name: "tako_consult",
    description:
      "Consult another frontier model via Tako POST /v1/chat/completions for a second opinion, architecture critique, or verification (e.g. gpt-6.2-sol, claude-opus-5-5, deepseek-v4-pro, gemini-3.8-flash).",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: ["question"],
      properties: {
        question: {
          type: "string",
          description: "Question or decision prompt to consult on.",
        },
        context: {
          type: "string",
          description: "Optional relevant code, logs, or constraints context.",
        },
        model: {
          type: "string",
          description: `Model ID (default: ${TAKO_DEFAULT_CONSULT_MODEL}, e.g. gpt-6.2-sol, claude-opus-5-5, deepseek-v4-pro, gemini-3.8-flash).`,
        },
        system_prompt: {
          type: "string",
          description: "Optional advisor system instruction.",
        },
      },
    },
  },
  {
    name: "tako_account_status",
    description:
      "Query the current Tako account balance (USD remaining and used), plan/subscription quota (if any), and gateway status in real time.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: "object",
      required: [],
      properties: {},
    },
  },
];
