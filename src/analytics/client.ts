/**
 * Tako Telemetry HTTP Client
 *
 * Sends anonymized CLI usage events and core errors directly to the unified
 * Tako Telemetry service (https://telemetry.lven.asia), sharing user deduplication
 * (user_id_hash) with Tako Switch Desktop and Tako Web.
 */

import { createHash, randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join, resolve } from "path";

export const DEFAULT_TELEMETRY_BASE_URL = "https://telemetry.lven.asia";
export const TELEMETRY_APP_NAME = "tako-cli";
const DEVICE_ID_FILENAME = "cli-device-id";
const REQUEST_TIMEOUT_MS = 2500;
const SHUTDOWN_TIMEOUT_MS = 1200;

export interface TelemetryEventPayload {
  device_id: string;
  app_name: string;
  app_version: string;
  os: string;
  arch: string;
  user_id_hash?: string;
  events: Array<{
    event_name: string;
    target_app?: string;
    ok: boolean;
    duration_ms?: number;
    event_time: number;
    props?: Record<string, unknown>;
  }>;
}

export interface TelemetryErrorInput {
  source: string;
  category: string;
  error_type: string;
  message: string;
  location?: string;
  stack?: string;
  fingerprint?: string;
  context?: Record<string, unknown>;
}

export interface TelemetryErrorPayload {
  device_id: string;
  app_name: string;
  app_version: string;
  os: string;
  arch: string;
  errors: TelemetryErrorInput[];
}

export type TelemetryTransport = (url: string, body: unknown) => Promise<void>;

let cachedDeviceId: string | null = null;
let testTransport: TelemetryTransport | null = null;
const pending: Promise<unknown>[] = [];

const SENSITIVE_KEY_RE = /(email|api[_-]?key|token|secret|password|passwd|auth|cookie|session)/i;
const DEVICE_ID_RE = /^[A-Za-z0-9._-]{8,96}$/;

function getTakoHomeDir(): string {
  return resolve(process.env.TAKO_HOME || join(homedir(), ".tako"));
}

export function getTelemetryBaseUrl(): string {
  const raw = (process.env.TAKO_TELEMETRY_URL || DEFAULT_TELEMETRY_BASE_URL).trim();
  return raw.replace(/\/+$/, "");
}

export function getCliVersion(): string {
  return (process.env.VERSION || "dev").trim() || "dev";
}

export function normalizeTelemetryOS(platform: string = process.platform): string {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return platform || "unknown";
}

export function normalizeTelemetryArch(arch: string = process.arch): string {
  if (arch === "arm64") return "aarch64";
  if (arch === "x64") return "x86_64";
  if (arch === "ia32") return "x86";
  return arch || "unknown";
}

/**
 * Computes cross-surface user_id_hash matching Tako Switch Desktop exactly:
 *   hex(sha256("tako-uid:" + apiId)[0..8 bytes]) -> 16 lowercase hex chars.
 */
export function computeUserIdHash(apiId: string | undefined | null): string {
  const clean = String(apiId || "").trim();
  if (!clean) return "";
  return createHash("sha256").update(`tako-uid:${clean}`).digest("hex").slice(0, 16);
}

/**
 * Suppresses telemetry in unit tests, CI pipelines, dev builds, or explicit opt-out.
 */
export function isTelemetrySuppressed(): boolean {
  if (testTransport) return false;
  if (process.env.TAKO_NO_TELEMETRY === "1" || process.env.TAKO_NO_TELEMETRY === "true") {
    return true;
  }
  if (process.env.DO_NOT_TRACK === "1") return true;
  if (
    process.env.NODE_ENV === "test" ||
    process.env.BUN_TEST === "1" ||
    process.env.VITEST === "true" ||
    Boolean(process.env.JEST_WORKER_ID)
  ) {
    return true;
  }
  if (
    (Boolean(process.env.CI) || Boolean(process.env.GITHUB_ACTIONS)) &&
    process.env.TAKO_TELEMETRY_ALLOW_CI !== "1"
  ) {
    return true;
  }
  if (getCliVersion() === "dev" && process.env.TAKO_TELEMETRY_ALLOW_DEV !== "1") {
    return true;
  }
  if (process.argv.some((arg) => arg === "test" || arg.endsWith(".test.ts") || arg.endsWith(".test.js"))) {
    return true;
  }
  return false;
}

export function scrubTelemetryText(input: string, maxLen = 512): string {
  let out = String(input || "");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted]");
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]");
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[jwt]");
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]");
  out = out.replace(/(\/Users\/|\/home\/|C:\\Users\\)[^\/\\\s"']+/gi, "$1~");
  if (out.length > maxLen) {
    out = out.slice(0, maxLen) + "...";
  }
  return out;
}

export function sanitizeTelemetryProps(
  props: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!props || typeof props !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(props)) {
    if (SENSITIVE_KEY_RE.test(key)) continue;
    if (val === undefined || val === null) continue;
    if (typeof val === "string") {
      out[key] = scrubTelemetryText(val, 256);
    } else if (typeof val === "number" || typeof val === "boolean") {
      out[key] = val;
    } else if (Array.isArray(val)) {
      out[key] = val.slice(0, 16).map((item) =>
        typeof item === "string" ? scrubTelemetryText(item, 128) : item,
      );
    }
  }
  return out;
}

export function getOrCreateDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  try {
    const dir = getTakoHomeDir();
    const idPath = join(dir, DEVICE_ID_FILENAME);
    if (existsSync(idPath)) {
      const existing = readFileSync(idPath, "utf8").trim();
      if (DEVICE_ID_RE.test(existing)) {
        cachedDeviceId = existing;
        return existing;
      }
    }
    const fresh = `cli-${randomUUID()}`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(idPath, `${fresh}\n`, { encoding: "utf8", mode: 0o600 });
    cachedDeviceId = fresh;
    return fresh;
  } catch {
    cachedDeviceId = `cli-${randomUUID()}`;
    return cachedDeviceId;
  }
}

async function postJson(path: string, body: unknown): Promise<void> {
  const url = `${getTelemetryBaseUrl()}${path}`;
  if (testTransport) {
    await testTransport(url, body);
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": `${TELEMETRY_APP_NAME}/${getCliVersion()}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    // Telemetry is strictly best-effort and silent.
  } finally {
    clearTimeout(timer);
  }
}

function enqueue(promise: Promise<unknown>): void {
  const tracked = promise.catch(() => {});
  pending.push(tracked);
  tracked.finally(() => {
    const idx = pending.indexOf(tracked);
    if (idx >= 0) pending.splice(idx, 1);
  });
}

export function trackEvent(
  name: string,
  userIdHash: string,
  properties: Record<string, unknown>,
  meta?: { targetApp?: string; ok?: boolean; durationMs?: number },
): void {
  if (isTelemetrySuppressed()) return;
  const payload: TelemetryEventPayload = {
    device_id: getOrCreateDeviceId(),
    app_name: TELEMETRY_APP_NAME,
    app_version: getCliVersion(),
    os: normalizeTelemetryOS(),
    arch: normalizeTelemetryArch(),
    ...(userIdHash ? { user_id_hash: userIdHash } : {}),
    events: [
      {
        event_name: name,
        ...(meta?.targetApp ? { target_app: meta.targetApp } : {}),
        ok: meta?.ok ?? true,
        ...(typeof meta?.durationMs === "number" && meta.durationMs >= 0
          ? { duration_ms: Math.round(meta.durationMs) }
          : {}),
        event_time: Math.floor(Date.now() / 1000),
        props: sanitizeTelemetryProps(properties),
      },
    ],
  };
  enqueue(postJson("/v1/events", payload));
}

export function reportError(error: TelemetryErrorInput): void {
  if (isTelemetrySuppressed()) return;
  const payload: TelemetryErrorPayload = {
    device_id: getOrCreateDeviceId(),
    app_name: TELEMETRY_APP_NAME,
    app_version: getCliVersion(),
    os: normalizeTelemetryOS(),
    arch: normalizeTelemetryArch(),
    errors: [
      {
        source: error.source || "cli",
        category: error.category || "cli_runtime",
        error_type: error.error_type || "CliError",
        message: scrubTelemetryText(error.message, 600),
        ...(error.location ? { location: scrubTelemetryText(error.location, 180) } : {}),
        ...(error.stack ? { stack: scrubTelemetryText(error.stack, 1800) } : {}),
        ...(error.fingerprint ? { fingerprint: error.fingerprint } : {}),
        ...(error.context ? { context: sanitizeTelemetryProps(error.context) } : {}),
      },
    ],
  };
  enqueue(postJson("/v1/errors", payload));
}

export async function shutdown(timeoutMs: number = SHUTDOWN_TIMEOUT_MS): Promise<void> {
  if (pending.length === 0) return;
  const snapshot = pending.slice();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      Promise.allSettled(snapshot),
      new Promise<void>((resolveTimer) => {
        timer = setTimeout(resolveTimer, Math.max(50, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    pending.length = 0;
  }
}

export function resetClientForTest(): void {
  cachedDeviceId = null;
  pending.length = 0;
}

export function setTelemetryTransportForTest(transport: TelemetryTransport | null): void {
  testTransport = transport;
}
