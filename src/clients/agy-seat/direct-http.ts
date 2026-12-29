import net from "node:net";
import tls from "node:tls";
import {
  ChunkedBodyDecoder,
  decodeResponseBody,
  isChunkedTransfer,
  parseContentLength,
  parseResponseHead,
  type ParsedResponseHead,
} from "./direct-http-codec";
import {
  DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS,
  DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES,
} from "./timeouts";

export { DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS, DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES };

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_HEADER_BYTES = 128 * 1024;

export interface DirectNodeFetchOptions extends RequestInit {
  idleTimeoutMs?: number;
  maxResponseBytes?: number;
}

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[|\]$/g, "");
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

function normalizeRequestHeaders(raw?: HeadersInit): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (!raw) return out;
  if (raw instanceof Headers) {
    raw.forEach((v, k) => out.push([k, v]));
  } else if (Array.isArray(raw)) {
    for (const [k, v] of raw) out.push([k, v]);
  } else {
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined) out.push([k, String(v)]);
    }
  }
  return out;
}

async function resolveRequestBody(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<{ bodyBuf: Buffer | null; defaultContentType?: string }> {
  const rawBody = init?.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === "string") return { bodyBuf: Buffer.from(rawBody, "utf8") };
    if (Buffer.isBuffer(rawBody)) return { bodyBuf: rawBody };
    if (ArrayBuffer.isView(rawBody)) {
      return { bodyBuf: Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength) };
    }
    if (rawBody instanceof ArrayBuffer) return { bodyBuf: Buffer.from(rawBody) };
    if (rawBody instanceof URLSearchParams) {
      return {
        bodyBuf: Buffer.from(rawBody.toString(), "utf8"),
        defaultContentType: "application/x-www-form-urlencoded;charset=UTF-8",
      };
    }
    if (typeof Blob !== "undefined" && rawBody instanceof Blob) {
      return {
        bodyBuf: Buffer.from(await rawBody.arrayBuffer()),
        defaultContentType: rawBody.type || undefined,
      };
    }
    return { bodyBuf: Buffer.from(String(rawBody), "utf8") };
  }
  if (input instanceof Request && input.body !== null) {
    return { bodyBuf: Buffer.from(await input.clone().arrayBuffer()) };
  }
  return { bodyBuf: null };
}

function buildRequestHeadBytes(
  method: string,
  parsed: URL,
  rawHeaders: Array<[string, string]>,
  bodyBuf: Buffer | null,
  defaultContentType?: string,
): Buffer {
  const requestTarget = `${parsed.pathname || "/"}${parsed.search}`;
  if (/[\r\n]/.test(method) || /[\r\n\s]/.test(requestTarget)) {
    throw new TypeError("Invalid HTTP request method or target");
  }
  const lines: string[] = [`${method} ${requestTarget} HTTP/1.1`];
  let hasHost = false;
  let hasContentLength = false;
  let hasContentType = false;

  for (const [k, v] of rawHeaders) {
    if (!k || /[\r\n:]/.test(k) || /[\r\n]/.test(v)) throw new TypeError(`Invalid HTTP header: ${k}`);
    const lower = k.toLowerCase();
    if (lower === "connection") continue;
    if (lower === "host") hasHost = true;
    if (lower === "content-length") hasContentLength = true;
    if (lower === "content-type") hasContentType = true;
    lines.push(`${k}: ${v}`);
  }
  if (!hasHost) lines.push(`Host: ${parsed.host}`);
  if (!hasContentType && defaultContentType) lines.push(`Content-Type: ${defaultContentType}`);
  if (!hasContentLength) {
    if (bodyBuf !== null) lines.push(`Content-Length: ${bodyBuf.length}`);
    else if (method === "POST" || method === "PUT" || method === "PATCH") lines.push("Content-Length: 0");
  }
  lines.push("Connection: close");
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

function resolvePositiveOrDefault(raw: number | undefined, fallback: number): number {
  if (raw === undefined || raw <= 0 || !Number.isFinite(raw)) return fallback;
  return raw;
}

/**
 * Single-hop direct HTTP/1.1 transport built directly on `node:net` and `node:tls`.
 * Raw TCP/TLS sockets completely ignore process-level `HTTP_PROXY` / `HTTPS_PROXY` /
 * `ALL_PROXY` / `NO_PROXY` environment variables under both Bun and Node runtimes.
 */
export async function directNodeFetch(
  input: string | URL | Request,
  init?: DirectNodeFetchOptions,
): Promise<Response> {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const parsed = new URL(urlStr);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError(`directNodeFetch only supports http/https URLs, got: ${parsed.protocol}`);
  }

  const isHttps = parsed.protocol === "https:";
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  const redirectMode = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
  const idleTimeoutMs = resolvePositiveOrDefault(init?.idleTimeoutMs, DEFAULT_DIRECT_HTTP_IDLE_TIMEOUT_MS);
  const maxResponseBytes = resolvePositiveOrDefault(init?.maxResponseBytes, DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES);
  const rawHeaders = normalizeRequestHeaders(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

  if (signal?.aborted) throw createAbortError(signal.reason);
  const { bodyBuf, defaultContentType } = await resolveRequestBody(input, init);
  if (signal?.aborted) throw createAbortError(signal.reason);

  const headBytes = buildRequestHeadBytes(method, parsed, rawHeaders, bodyBuf, defaultContentType);
  const rawHostname = stripIpv6Brackets(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;

  return await new Promise<Response>((resolveResp, rejectResp) => {
    let settled = false;
    let phase: "head" | "body" = "head";
    let headBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let parsedHead: ParsedResponseHead | null = null;
    let framing: "none" | "chunked" | "content-length" | "eof" = "eof";
    let expectedLength = 0;
    let receivedBodyBytes = 0;
    const bodyChunks: Buffer[] = [];
    let chunkDecoder: ChunkedBodyDecoder | null = null;

    const socket: net.Socket = isHttps
      ? tls.connect({
          host: rawHostname,
          port,
          servername: net.isIP(rawHostname) ? undefined : rawHostname,
          ALPNProtocols: ["http/1.1"],
          rejectUnauthorized: true,
        })
      : net.connect({ host: rawHostname, port });

    const finishResolve = (resp: Response) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      socket.setTimeout(0);
      socket.destroy();
      resolveResp(resp);
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      socket.setTimeout(0);
      socket.destroy();
      rejectResp(err);
    };

    socket.setTimeout(idleTimeoutMs);
    socket.on("timeout", () => {
      finishReject(new Error(`Direct HTTP socket idle timeout after ${idleTimeoutMs}ms`));
    });

    const finalizeResponse = (rawBody: Buffer | null) => {
      if (!parsedHead) return finishReject(new Error("Missing parsed HTTP response head"));
      try {
        const { status, statusText, headers, headerMap } = parsedHead;
        if (status < 200 || status > 599) throw new Error(`Unsupported HTTP status code: ${status}`);
        const respHeaders = new Headers();
        for (const [k, v] of headers) respHeaders.append(k, v);
        if (framing === "chunked") respHeaders.delete("transfer-encoding");
        const nullBodyStatus = status === 204 || status === 205 || status === 304 || method === "HEAD";
        let payload: Buffer | null = null;
        if (!nullBodyStatus) {
          const { body, decoded } = decodeResponseBody(
            rawBody ?? Buffer.alloc(0),
            headerMap.get("content-encoding"),
            maxResponseBytes,
          );
          payload = body;
          if (decoded) {
            respHeaders.delete("content-encoding");
            respHeaders.delete("content-length");
          }
        }
        finishResolve(
          new Response(payload ? new Uint8Array(payload) : null, { status, statusText, headers: respHeaders }),
        );
      } catch (err) {
        finishReject(err);
      }
    };

    const feedBodyChunk = (chunk: Buffer) => {
      if (settled) return;
      if (framing === "chunked") {
        try {
          if (chunkDecoder!.feed(chunk)) finalizeResponse(chunkDecoder!.toBuffer());
        } catch (err) {
          finishReject(err);
        }
        return;
      }
      if (framing === "content-length") {
        if (chunk.length > 0) {
          const remaining = Math.max(0, expectedLength - receivedBodyBytes);
          const bounded = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
          if (bounded.length > 0) {
            bodyChunks.push(bounded);
            receivedBodyBytes += bounded.length;
          }
        }
        if (receivedBodyBytes >= expectedLength) {
          const merged = bodyChunks.length === 1 ? bodyChunks[0]! : Buffer.concat(bodyChunks);
          finalizeResponse(merged.subarray(0, expectedLength));
        }
        return;
      }
      if (chunk.length > 0) {
        receivedBodyBytes += chunk.length;
        if (receivedBodyBytes > maxResponseBytes) {
          finishReject(new Error(`HTTP response body exceeds maximum allowed size (${maxResponseBytes} bytes)`));
          return;
        }
        bodyChunks.push(chunk);
      }
    };

    const onAbort = () => finishReject(createAbortError(signal?.reason));
    signal?.addEventListener("abort", onAbort, { once: true });

    socket.on("error", (err) => {
      if (settled) return;
      finishReject(signal?.aborted ? createAbortError(signal.reason) : err);
    });

    socket.once(isHttps ? "secureConnect" : "connect", () => {
      if (settled) return;
      if (isHttps) {
        const tlsSock = socket as tls.TLSSocket;
        if (tlsSock.authorized === false) {
          return finishReject(tlsSock.authorizationError ?? new Error("TLS certificate verification failed"));
        }
      }
      socket.write(headBytes);
      if (bodyBuf && bodyBuf.length > 0) socket.write(bodyBuf);
    });

    socket.on("data", (rawChunk: Buffer | string) => {
      if (settled) return;
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (phase === "body") return feedBodyChunk(chunk);

      headBuf = headBuf.length > 0 ? Buffer.concat([headBuf, chunk]) : chunk;
      while (phase === "head" && !settled) {
        const sepIdx = headBuf.indexOf("\r\n\r\n");
        if (sepIdx === -1) {
          if (headBuf.length > MAX_HEADER_BYTES) {
            finishReject(new Error("HTTP response headers exceed maximum allowed size"));
          }
          return;
        }
        const rawHead = headBuf.subarray(0, sepIdx).toString("latin1");
        headBuf = headBuf.subarray(sepIdx + 4);

        let head: ParsedResponseHead;
        try {
          head = parseResponseHead(rawHead);
        } catch (err) {
          return finishReject(err);
        }
        if (head.status >= 100 && head.status < 200 && head.status !== 101) continue;

        parsedHead = head;
        if (redirectMode === "error" && REDIRECT_STATUS_CODES.has(head.status)) {
          return finishReject(
            new TypeError(`Unexpected redirect response (HTTP ${head.status}) when redirect="error"`),
          );
        }
        if (
          method === "HEAD" ||
          head.status === 204 ||
          head.status === 205 ||
          head.status === 304 ||
          (head.status >= 100 && head.status < 200)
        ) {
          framing = "none";
          return finalizeResponse(null);
        }

        const leftover = headBuf;
        headBuf = Buffer.alloc(0);
        phase = "body";

        if (isChunkedTransfer(head.headerMap.get("transfer-encoding"))) {
          framing = "chunked";
          chunkDecoder = new ChunkedBodyDecoder(maxResponseBytes);
          return feedBodyChunk(leftover);
        }
        let contentLength: number | null;
        try {
          contentLength = parseContentLength(head.headerMap.get("content-length"));
        } catch (err) {
          return finishReject(err);
        }
        if (contentLength !== null) {
          if (contentLength > maxResponseBytes) {
            return finishReject(
              new Error(`HTTP response body exceeds maximum allowed size (${maxResponseBytes} bytes)`),
            );
          }
          framing = "content-length";
          expectedLength = contentLength;
          if (expectedLength === 0) return finalizeResponse(Buffer.alloc(0));
          return feedBodyChunk(leftover);
        }
        framing = "eof";
        return feedBodyChunk(leftover);
      }
    });

    socket.on("end", () => {
      if (settled) return;
      if (phase === "head") return finishReject(new Error("Connection closed before HTTP response headers"));
      if (framing === "chunked") {
        if (chunkDecoder?.isDone()) return finalizeResponse(chunkDecoder.toBuffer());
        return finishReject(new Error("Truncated chunked HTTP response"));
      }
      if (framing === "content-length") {
        if (receivedBodyBytes >= expectedLength) {
          const merged = bodyChunks.length === 1 ? bodyChunks[0]! : Buffer.concat(bodyChunks);
          return finalizeResponse(merged.subarray(0, expectedLength));
        }
        return finishReject(
          new Error(`Truncated HTTP response body: expected ${expectedLength} bytes, got ${receivedBodyBytes}`),
        );
      }
      finalizeResponse(bodyChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(bodyChunks));
    });

    socket.on("close", (hadError) => {
      if (settled) return;
      if (signal?.aborted) return finishReject(createAbortError(signal.reason));
      if (!hadError && phase === "body" && framing === "eof") {
        return finalizeResponse(bodyChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(bodyChunks));
      }
      finishReject(new Error("Socket closed unexpectedly before HTTP response completed"));
    });
  });
}
