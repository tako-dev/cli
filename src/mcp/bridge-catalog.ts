import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { McpToolDefinition, McpToolDeps, TakoMcpCredentials } from "./schemas";
import { fetchApiNoRedirect, writeOutputFileAtomic } from "./shared";

export const TAKO_MCP_BRIDGE_HEADER = "X-Tako-MCP-Bridge";
const CATALOG_MEMORY_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_PROBE_TTL_MS = 60 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 4000;

export interface CloudLocalInputSpec {
  field: string;
  kind: "path" | "path_array";
  max_items?: number;
  max_bytes: number;
  accept_urls?: boolean;
  accept_data_uri?: boolean;
  mime_prefix?: string;
}

export interface CloudLocalOutputSpec {
  field: string;
  kind: "file" | "dir";
  default_prefix?: string;
  default_ext?: string;
}

export interface CloudToolTakoMeta {
  category?: string;
  paid_non_idempotent?: boolean;
  default_model?: string;
  supported_models?: string[];
  available_models?: string[];
  local_inputs?: CloudLocalInputSpec[];
  local_outputs?: CloudLocalOutputSpec[];
}

export interface CloudToolDefinition extends McpToolDefinition {
  _meta?: {
    tako?: CloudToolTakoMeta;
  };
}

export interface CloudMcpCatalog {
  schema_version: number;
  protocol_version: string;
  etag: string;
  instructions: string;
  tools: CloudToolDefinition[];
}

export interface CloudAsyncMeta {
  status: "pending" | "completed";
  poll_tool?: string;
  task_id?: string;
  poll_args?: Record<string, unknown>;
  interval_ms?: number;
  default_timeout_secs?: number;
  resume_hint?: string;
}

export interface CloudArtifactMeta {
  role?: string;
  target_field?: string;
  target_dir_field?: string;
  sibling_of?: string;
  sibling_ext?: string;
  sibling_suffix?: string;
  default_prefix?: string;
  default_ext?: string;
  filename?: string;
  download_url: string;
  external?: boolean;
  mime_type?: string;
  magic_check?: "image" | "mp4" | "wav" | "audio" | "any";
  inline_image?: boolean;
  result_key?: string;
  metadata?: Record<string, unknown>;
}

interface DiskCatalogCacheEntry {
  baseUrl: string;
  keyFingerprint: string;
  fetchedAt: number;
  catalog: CloudMcpCatalog;
}

interface MemoryCatalogState {
  fetchedAt: number;
  unsupportedUntil?: number;
  catalog?: CloudMcpCatalog;
}

const memoryCatalogCache = new Map<string, MemoryCatalogState>();

export function clearCloudMcpBridgeCache(): void {
  memoryCatalogCache.clear();
}

export function isCloudBridgeDisabled(deps?: McpToolDeps): boolean {
  const env = deps?.env ?? process.env;
  const raw = env.TAKO_MCP_CLOUD_BRIDGE?.trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

function keyFingerprint(apiKey: string): string {
  if (!apiKey) return "anon";
  const prefix = apiKey.slice(0, 8);
  const suffix = apiKey.slice(-4);
  return `${prefix}:${suffix}:${apiKey.length}`;
}

function resolveCacheFilePath(deps?: McpToolDeps): string | null {
  const env = deps?.env ?? process.env;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const takoHome = deps?.takoHome?.trim() || env.TAKO_HOME?.trim() || join(home, ".tako");
  if (!takoHome) return null;
  return join(takoHome, "mcp-catalog-cache.json");
}

function cacheKeyFor(creds: TakoMcpCredentials, deps?: McpToolDeps): string {
  const scope = resolveCacheFilePath(deps) ?? "";
  return `${scope}::${creds.baseUrl}::${keyFingerprint(creds.apiKey)}`;
}

function isValidCatalog(raw: unknown): raw is CloudMcpCatalog {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.schema_version === "number" &&
    obj.schema_version >= 1 &&
    Array.isArray(obj.tools) &&
    obj.tools.length > 0 &&
    typeof obj.instructions === "string"
  );
}

function isJsonResponse(res: Response): boolean {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  return ct.includes("application/json") || ct.includes("+json");
}

export function isCloudEndpointMissing(res: Response): boolean {
  if (res.status === 404 || res.status === 405 || res.status === 501) return true;
  if (res.status >= 200 && res.status < 300 && !isJsonResponse(res)) return true;
  return false;
}

async function readDiskCatalogCache(
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
): Promise<CloudMcpCatalog | null> {
  const filePath = resolveCacheFilePath(deps);
  if (!filePath) return null;
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DiskCatalogCacheEntry>;
    if (
      parsed.baseUrl === creds.baseUrl &&
      parsed.keyFingerprint === keyFingerprint(creds.apiKey) &&
      isValidCatalog(parsed.catalog)
    ) {
      return parsed.catalog;
    }
  } catch {
    // Missing or corrupt cache file is non-fatal.
  }
  return null;
}

async function writeDiskCatalogCache(
  creds: TakoMcpCredentials,
  catalog: CloudMcpCatalog,
  deps?: McpToolDeps,
): Promise<void> {
  const filePath = resolveCacheFilePath(deps);
  if (!filePath) return;
  const entry: DiskCatalogCacheEntry = {
    baseUrl: creds.baseUrl,
    keyFingerprint: keyFingerprint(creds.apiKey),
    fetchedAt: Date.now(),
    catalog,
  };
  try {
    await writeOutputFileAtomic(filePath, Buffer.from(JSON.stringify(entry, null, 2), "utf8"));
  } catch {
    // Disk cache writes are best-effort.
  }
}

export function stripToolMeta(tools: readonly CloudToolDefinition[]): McpToolDefinition[] {
  return tools.map((tool) => {
    const { _meta: _ignored, ...rest } = tool;
    return rest;
  });
}

/**
 * Fetch the authoritative MCP tool catalog from `{baseUrl}/v1/mcp/capabilities`
 * using ETag / If-None-Match caching. Returns null when the gateway does not
 * expose cloud MCP endpoints (404 / SPA HTML / network error), allowing callers
 * to fall back to built-in local execution cleanly.
 */
export async function fetchCloudMcpCatalog(
  creds: TakoMcpCredentials,
  deps?: McpToolDeps,
  opts?: { forceRefresh?: boolean; timeoutMs?: number },
): Promise<CloudMcpCatalog | null> {
  if (isCloudBridgeDisabled(deps) || !creds.baseUrl || !creds.apiKey) return null;

  const key = cacheKeyFor(creds, deps);
  const now = Date.now();
  const mem = memoryCatalogCache.get(key);

  if (!opts?.forceRefresh) {
    if (mem?.unsupportedUntil && now < mem.unsupportedUntil) {
      return null;
    }
    if (mem?.catalog && now - mem.fetchedAt < CATALOG_MEMORY_TTL_MS) {
      return mem.catalog;
    }
  }

  const cachedCatalog = mem?.catalog ?? (await readDiskCatalogCache(creds, deps)) ?? undefined;
  const fetchFn = deps?.fetch ?? globalThis.fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${creds.apiKey}`,
    Accept: "application/json",
  };
  if (cachedCatalog?.etag) {
    headers["If-None-Match"] = `"${cachedCatalog.etag}"`;
  }

  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchApiNoRedirect(fetchFn, `${creds.baseUrl}/v1/mcp/capabilities`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (res.status === 304 && cachedCatalog) {
      memoryCatalogCache.set(key, { fetchedAt: now, catalog: cachedCatalog });
      return cachedCatalog;
    }
    if (isCloudEndpointMissing(res)) {
      memoryCatalogCache.set(key, { fetchedAt: now, unsupportedUntil: now + NEGATIVE_PROBE_TTL_MS });
      return null;
    }
    if (!res.ok) {
      return cachedCatalog ?? null;
    }
    const parsed = (await res.json()) as unknown;
    if (!isValidCatalog(parsed)) {
      memoryCatalogCache.set(key, { fetchedAt: now, unsupportedUntil: now + NEGATIVE_PROBE_TTL_MS });
      return null;
    }
    memoryCatalogCache.set(key, { fetchedAt: now, catalog: parsed });
    await writeDiskCatalogCache(creds, parsed, deps);
    return parsed;
  } catch {
    if (cachedCatalog) {
      memoryCatalogCache.set(key, { fetchedAt: now, catalog: cachedCatalog });
      return cachedCatalog;
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
