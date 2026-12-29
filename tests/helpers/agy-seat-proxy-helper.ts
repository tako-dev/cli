import net from "node:net";
import tls from "node:tls";

export async function httpsViaConnectProxy(opts: {
  proxyPort: number;
  targetHost: string;
  path: string;
  method?: string;
  caPem: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const raw = net.connect(opts.proxyPort, "127.0.0.1", () => {
      raw.write(`CONNECT ${opts.targetHost}:443 HTTP/1.1\r\nHost: ${opts.targetHost}:443\r\n\r\n`);
    });
    raw.on("error", reject);

    let connectBuf = Buffer.alloc(0);
    const onConnectData = (chunk: Buffer) => {
      connectBuf = Buffer.concat([connectBuf, chunk]);
      const idx = connectBuf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      raw.off("data", onConnectData);
      const head = connectBuf.subarray(0, idx).toString("utf8");
      if (!head.includes("200")) {
        raw.destroy();
        reject(new Error(`CONNECT failed: ${head}`));
        return;
      }
      const leftover = connectBuf.subarray(idx + 4);
      if (leftover.length > 0) raw.unshift(leftover);

      const tlsSock = tls.connect({
        socket: raw,
        servername: opts.targetHost,
        ca: opts.caPem,
        rejectUnauthorized: true,
      });
      tlsSock.on("error", reject);
      tlsSock.once("secureConnect", () => {
        const method = opts.method || "GET";
        const bodyBuf = opts.body ? Buffer.from(opts.body, "utf8") : null;
        const hdrLines = [`Host: ${opts.targetHost}`, "Connection: close"];
        for (const [k, v] of Object.entries(opts.headers || {})) {
          hdrLines.push(`${k}: ${v}`);
        }
        if (bodyBuf) hdrLines.push(`Content-Length: ${bodyBuf.length}`);
        tlsSock.write(`${method} ${opts.path} HTTP/1.1\r\n${hdrLines.join("\r\n")}\r\n\r\n`);
        if (bodyBuf) tlsSock.write(bodyBuf);
      });

      const chunks: Buffer[] = [];
      tlsSock.on("data", (c) => chunks.push(Buffer.from(c)));
      tlsSock.on("end", () => {
        const respRaw = Buffer.concat(chunks).toString("utf8");
        const sep = respRaw.indexOf("\r\n\r\n");
        if (sep === -1) {
          reject(new Error(`Invalid HTTP response: ${respRaw}`));
          return;
        }
        const rawHdrLines = respRaw.slice(0, sep).split("\r\n");
        const statusLine = rawHdrLines[0] || "";
        const status = Number(statusLine.split(" ")[1] || 0);
        const respHeaders: Record<string, string> = {};
        for (const line of rawHdrLines.slice(1)) {
          const colon = line.indexOf(":");
          if (colon > 0) {
            respHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
          }
        }
        let body = respRaw.slice(sep + 4);
        if ((respHeaders["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
          let decoded = "";
          let pos = 0;
          while (pos < body.length) {
            const crlf = body.indexOf("\r\n", pos);
            if (crlf === -1) break;
            const size = parseInt(body.slice(pos, crlf).trim(), 16);
            if (!size) break;
            decoded += body.slice(crlf + 2, crlf + 2 + size);
            pos = crlf + 2 + size + 2;
          }
          body = decoded;
        }
        resolve({ status, body, headers: respHeaders });
      });
    };
    raw.on("data", onConnectData);
  });
}
