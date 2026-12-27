import { loadConfig, PROXY_BASE_URL } from "../config";
import type { TranscriptSummary } from "./stop-guard-core";

const DEFAULT_JUDGE_MODEL = "deepseek-v4.1-flash";
const DEFAULT_JUDGE_TIMEOUT_MS = 5000;
const DEFAULT_TAKO_HOST = "tako.shiroha.tech";
const LOCAL_TAKO_PROXY_PORT = "18419";
const LOCAL_PLACEHOLDER_TOKEN = "tako-local-gateway";

function envDisabled(
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env[name]?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

function judgeTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number.parseInt(env.TAKO_AGY_STOP_JUDGE_TIMEOUT_MS ?? "", 10);
  if (!Number.isFinite(parsed)) return DEFAULT_JUDGE_TIMEOUT_MS;
  return Math.max(1000, Math.min(10_000, parsed));
}

function toChatCompletionsUrl(rawBase: string): string {
  const base = rawBase.trim().replace(/\/+$/, "");
  if (base.endsWith("/v1/chat/completions")) return base;
  if (base.endsWith("/v1")) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function isUsableKey(raw?: string): raw is string {
  const k = (raw ?? "").trim();
  return k.length > 0 && k !== LOCAL_PLACEHOLDER_TOKEN;
}

function parseHttpUrl(raw: string): URL | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

function isLocalTakoProxy(u: URL): boolean {
  return (
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost") &&
    u.port === LOCAL_TAKO_PROXY_PORT
  );
}

function effectivePort(u: URL): string {
  return u.port || (u.protocol === "https:" ? "443" : "80");
}

function isTakoOrigin(u: URL, takoBase: string): boolean {
  if (isLocalTakoProxy(u)) return true;
  if (u.hostname.toLowerCase() === DEFAULT_TAKO_HOST) return true;
  const tb = parseHttpUrl(takoBase);
  return Boolean(
    tb &&
      u.protocol === tb.protocol &&
      u.hostname.toLowerCase() === tb.hostname.toLowerCase() &&
      effectivePort(u) === effectivePort(tb),
  );
}

/**
 * Strictly resolves `(endpoint, apiKey)` as origin-paired tuples so third-party
 * custom providers or official non-Tako sessions NEVER leak keys or conversation
 * excerpts to Tako.
 */
export function resolveJudgeEndpointWith(
  isClaudeHook: boolean,
  env: Record<string, string | undefined>,
  takoBase: string,
  takoKey?: string,
): { endpoint: string; apiKey: string } | null {
  const get = (k: string) => env[k]?.trim() || "";
  const cfgBase = takoBase.trim();
  const cfgKey = isUsableKey(takoKey) ? takoKey.trim() : "";

  // 1. Explicit paired override: require BOTH URL and KEY together.
  const explicitUrl = get("TAKO_AGY_STOP_JUDGE_URL");
  const explicitKey = get("TAKO_AGY_STOP_JUDGE_KEY");
  if (explicitUrl || explicitKey) {
    if (explicitUrl && isUsableKey(explicitKey)) {
      return { endpoint: toChatCompletionsUrl(explicitUrl), apiKey: explicitKey };
    }
    return null;
  }

  // 2. Origin-verified Tako session pairing (fail-open null for custom/non-Tako providers).
  const sessionBase = isClaudeHook ? get("ANTHROPIC_BASE_URL") : get("AGY_LLM_GATEWAY_URL");
  if (!sessionBase) return null;
  const parsed = parseHttpUrl(sessionBase);
  if (!parsed || !isTakoOrigin(parsed, cfgBase)) return null;

  if (isLocalTakoProxy(parsed)) {
    if (!cfgBase) return null;
    const key = isClaudeHook
      ? cfgKey
      : cfgKey || (isUsableKey(get("AGY_LLM_GATEWAY_API_KEY")) ? get("AGY_LLM_GATEWAY_API_KEY") : "");
    return key ? { endpoint: toChatCompletionsUrl(cfgBase), apiKey: key } : null;
  }

  if (isClaudeHook) {
    const upstream = sessionBase.replace(/\/+$/, "").replace(/\/api$/, "");
    const auth = get("ANTHROPIC_AUTH_TOKEN");
    const apiKeyEnv = get("ANTHROPIC_API_KEY");
    const key = (isUsableKey(auth) ? auth : "") || (isUsableKey(apiKeyEnv) ? apiKeyEnv : "") || cfgKey;
    return key ? { endpoint: toChatCompletionsUrl(upstream), apiKey: key } : null;
  }

  const agyKey = get("AGY_LLM_GATEWAY_API_KEY");
  const key = (isUsableKey(agyKey) ? agyKey : "") || cfgKey;
  return key ? { endpoint: toChatCompletionsUrl(sessionBase), apiKey: key } : null;
}

async function resolveJudgeEndpoint(
  isClaudeHook: boolean,
  env: Record<string, string | undefined>,
): Promise<{ endpoint: string; apiKey: string } | null> {
  let cfgKey = "";
  try {
    const cfg = await loadConfig();
    cfgKey = (cfg.agyApiKey || cfg.apiKey || "").trim();
  } catch {
    // Ignore unreadable config.
  }
  return resolveJudgeEndpointWith(isClaudeHook, env, PROXY_BASE_URL, cfgKey);
}

export async function callFastJudge(
  isClaudeHook: boolean,
  userGoal: string,
  summary: TranscriptSummary,
  env: Record<string, string | undefined>,
): Promise<{ shouldContinue: boolean; reason: string } | null> {
  if (envDisabled("TAKO_AGY_STOP_JUDGE", env)) return null;
  const resolved = await resolveJudgeEndpoint(isClaudeHook, env);
  if (!resolved) return null;

  const model = env.TAKO_AGY_STOP_JUDGE_MODEL?.trim() || DEFAULT_JUDGE_MODEL;
  const prompt =
    "You are a strict Stop-Hook completion judge for a coding CLI agent.\n" +
    'Return ONLY compact JSON: {"should_continue": boolean, "reason": "brief"}\n' +
    "Rules:\n" +
    "- false if the task is completed & verified, OR user only asked for explanation/read-only analysis, " +
    "OR assistant is genuinely blocked (missing credentials/destructive confirmation/requirement contradiction).\n" +
    "- true ONLY if clear authorized code edits, bug fixes, or test runs remain unfinished.\n\n" +
    `User input:\n${userGoal.slice(0, 1000)}\n\n` +
    `Tools run this turn: ${summary.recentTools.slice(-12).join(", ")} (count=${summary.turnToolCalls}, last_exit_code=${summary.lastExitCode})\n\n` +
    `Assistant final message:\n${summary.lastReply.slice(0, 1400)}`;

  try {
    const resp = await fetch(resolved.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${resolved.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 96,
        temperature: 0,
        stream: false,
      }),
      signal: AbortSignal.timeout(judgeTimeoutMs(env)),
    });
    if (!resp.ok) return null;
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = data?.choices?.[0]?.message?.content ?? "";
    const start = content.indexOf("{");
    const end = content.lastIndexOf("}");
    if (start < 0 || end < start) return null;
    const parsed = JSON.parse(content.slice(start, end + 1)) as { should_continue?: unknown; reason?: unknown };
    if (typeof parsed.should_continue !== "boolean") return null;
    return {
      shouldContinue: parsed.should_continue,
      reason: typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "unfinished_work",
    };
  } catch {
    return null;
  }
}
