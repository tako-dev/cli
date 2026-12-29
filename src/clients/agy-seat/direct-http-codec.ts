import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES } from "./timeouts";

const MAX_CHUNK_LINE_BYTES = 16 * 1024;
const MAX_TRAILER_BYTES = 64 * 1024;

export interface ParsedResponseHead {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  headerMap: Map<string, string[]>;
}

export function decodeResponseBody(
  buf: Buffer,
  encodingValues: string[] | undefined,
  maxOutputBytes: number,
): { body: Buffer; decoded: boolean } {
  if (buf.length === 0 || !encodingValues?.length) return { body: buf, decoded: false };
  const encodings = encodingValues
    .join(",")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && s !== "identity");
  if (encodings.length === 0) return { body: buf, decoded: false };
  if (!encodings.every((e) => e === "gzip" || e === "x-gzip" || e === "deflate" || e === "br")) {
    return { body: buf, decoded: false };
  }
  const zlibOpts = { maxOutputLength: maxOutputBytes };
  let current = buf;
  for (const enc of encodings.reverse()) {
    try {
      if (enc === "gzip" || enc === "x-gzip") {
        current = gunzipSync(current, zlibOpts);
      } else if (enc === "deflate") {
        try {
          current = inflateSync(current, zlibOpts);
        } catch (inflateErr) {
          if ((inflateErr as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
            throw inflateErr;
          }
          current = inflateRawSync(current, zlibOpts);
        }
      } else {
        current = brotliDecompressSync(current, zlibOpts);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE") {
        throw new Error(`HTTP response body exceeds maximum allowed size (${maxOutputBytes} bytes)`);
      }
      throw err;
    }
    if (current.length > maxOutputBytes) {
      throw new Error(`HTTP response body exceeds maximum allowed size (${maxOutputBytes} bytes)`);
    }
  }
  return { body: current, decoded: true };
}

export function parseResponseHead(rawHead: string): ParsedResponseHead {
  const lines = rawHead.split("\r\n");
  const statusLine = lines[0] ?? "";
  const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s+(.*))?$/i.exec(statusLine);
  if (!match) throw new Error(`Invalid HTTP/1.1 status line: ${statusLine.slice(0, 120)}`);
  const status = Number(match[1]);
  const statusText = (match[2] ?? "").trim();
  const headers: Array<[string, string]> = [];
  const headerMap = new Map<string, string[]>();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!name) continue;
    headers.push([name, value]);
    const lower = name.toLowerCase();
    const list = headerMap.get(lower);
    if (list) list.push(value);
    else headerMap.set(lower, [value]);
  }
  return { status, statusText, headers, headerMap };
}

export function parseContentLength(values: string[] | undefined): number | null {
  if (!values?.length) return null;
  const tokens = values.join(",").split(",").map((v) => v.trim()).filter(Boolean);
  if (tokens.length === 0) return null;
  let resolved: number | null = null;
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) throw new Error(`Invalid Content-Length header: ${token}`);
    const num = Number(token);
    if (!Number.isSafeInteger(num) || num < 0) throw new Error(`Invalid Content-Length value: ${token}`);
    if (resolved !== null && resolved !== num) {
      throw new Error(`Conflicting Content-Length headers: ${resolved} vs ${num}`);
    }
    resolved = num;
  }
  return resolved;
}

export function isChunkedTransfer(teValues: string[] | undefined): boolean {
  if (!teValues?.length) return false;
  const codings = teValues.join(",").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return codings.length > 0 && codings[codings.length - 1] === "chunked";
}

export class ChunkedBodyDecoder {
  private buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private readonly chunks: Buffer[] = [];
  private state: "size" | "data" | "data-crlf" | "trailers" | "done" = "size";
  private remaining = 0;
  private totalBytes = 0;
  private readonly maxBodyBytes: number;

  constructor(maxBodyBytes = DEFAULT_DIRECT_HTTP_MAX_BODY_BYTES) {
    this.maxBodyBytes = maxBodyBytes;
  }

  feed(input: Buffer): boolean {
    if (input.length > 0) this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, input]) : input;
    while (true) {
      if (this.state === "done") return true;
      if (this.state === "size") {
        const crlf = this.buf.indexOf("\r\n");
        if (crlf === -1) {
          if (this.buf.length > MAX_CHUNK_LINE_BYTES) throw new Error("HTTP chunk size line exceeds limit");
          return false;
        }
        const sizeHex = this.buf.subarray(0, crlf).toString("latin1").split(";", 1)[0]!.trim();
        this.buf = this.buf.subarray(crlf + 2);
        if (!/^[0-9a-fA-F]+$/.test(sizeHex)) throw new Error(`Malformed HTTP chunk size: ${sizeHex.slice(0, 32)}`);
        const size = Number.parseInt(sizeHex, 16);
        if (!Number.isSafeInteger(size) || size < 0) throw new Error("HTTP chunk size out of range");
        if (this.totalBytes + size > this.maxBodyBytes) {
          throw new Error(`HTTP response body exceeds maximum allowed size (${this.maxBodyBytes} bytes)`);
        }
        if (size === 0) {
          this.state = "trailers";
        } else {
          this.remaining = size;
          this.state = "data";
        }
      } else if (this.state === "data") {
        if (this.buf.length === 0) return false;
        const take = Math.min(this.buf.length, this.remaining);
        this.totalBytes += take;
        if (this.totalBytes > this.maxBodyBytes) {
          throw new Error(`HTTP response body exceeds maximum allowed size (${this.maxBodyBytes} bytes)`);
        }
        this.chunks.push(this.buf.subarray(0, take));
        this.buf = this.buf.subarray(take);
        this.remaining -= take;
        if (this.remaining === 0) this.state = "data-crlf";
        else return false;
      } else if (this.state === "data-crlf") {
        if (this.buf.length < 2) return false;
        if (this.buf[0] !== 0x0d || this.buf[1] !== 0x0a) throw new Error("Malformed HTTP chunk CRLF terminator");
        this.buf = this.buf.subarray(2);
        this.state = "size";
      } else {
        if (this.buf.length >= 2 && this.buf[0] === 0x0d && this.buf[1] === 0x0a) {
          this.buf = this.buf.subarray(2);
          this.state = "done";
          return true;
        }
        const endIdx = this.buf.indexOf("\r\n\r\n");
        if (endIdx === -1) {
          if (this.buf.length > MAX_TRAILER_BYTES) throw new Error("HTTP chunked trailer section exceeds limit");
          return false;
        }
        this.buf = this.buf.subarray(endIdx + 4);
        this.state = "done";
        return true;
      }
    }
  }

  isDone(): boolean {
    return this.state === "done";
  }

  toBuffer(): Buffer {
    return this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks);
  }
}
