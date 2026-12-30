import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { sha256Hex } from "../../src/clients/agy-seat";

export function writeMockAgyScript(dir: string): string {
  const scriptPath = join(dir, "mock-agy-401.ts");
  const code = `
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";

const controlDir = process.argv[2]!;
const name = process.argv[3]!;
const proxyUrl = process.env.HTTPS_PROXY || "";
const caCertPath = process.env.AGY_CA_CERT || "";
const caPem = caCertPath && existsSync(caCertPath) ? readFileSync(caCertPath, "utf8") : "";

async function probeOnce(spec: { host?: string; method?: string; path: string; body?: string }): Promise<{ status: number; body: string }> {
  const targetHost = spec.host || "daily-cloudcode-pa.googleapis.com";
  const method = (spec.method || "GET").toUpperCase();
  const bodyStr = spec.body || "";
  const u = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const raw = net.connect(Number(u.port), u.hostname, () => {
      raw.write(\`CONNECT \${targetHost}:443 HTTP/1.1\\r\\nHost: \${targetHost}:443\\r\\n\\r\\n\`);
    });
    raw.on("error", reject);
    let buf = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf("\\r\\n\\r\\n");
      if (idx === -1) return;
      raw.off("data", onHead);
      const head = buf.subarray(0, idx).toString("utf8");
      if (!head.includes("200")) {
        raw.destroy();
        reject(new Error("CONNECT failed: " + head));
        return;
      }
      const sock = tls.connect({
        socket: raw,
        servername: targetHost,
        ca: caPem,
        rejectUnauthorized: true,
      });
      sock.on("error", reject);
      sock.once("secureConnect", () => {
        const extra = bodyStr
          ? \`Content-Type: application/x-www-form-urlencoded\\r\\nContent-Length: \${Buffer.byteLength(bodyStr)}\\r\\n\`
          : "";
        sock.write(
          \`\${method} \${spec.path} HTTP/1.1\\r\\nHost: \${targetHost}\\r\\nAuthorization: Bearer ya29.placeholder\\r\\n\${extra}Connection: close\\r\\n\\r\\n\${bodyStr}\`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      sock.on("end", () => {
        const rawBuf = Buffer.concat(chunks);
        const sep = rawBuf.indexOf("\\r\\n\\r\\n");
        const headText = (sep === -1 ? rawBuf : rawBuf.subarray(0, sep)).toString("latin1");
        const statusLine = headText.split("\\r\\n")[0] || "";
        const status = Number(statusLine.split(" ")[1] || 0);
        let bodyBuf = sep === -1 ? Buffer.alloc(0) : rawBuf.subarray(sep + 4);
        if (/^transfer-encoding:\\s*chunked/im.test(headText)) {
          const out: Buffer[] = [];
          let pos = 0;
          while (pos < bodyBuf.length) {
            const lineEnd = bodyBuf.indexOf("\\r\\n", pos);
            if (lineEnd === -1) break;
            const size = Number.parseInt(bodyBuf.subarray(pos, lineEnd).toString("latin1").split(";")[0]!.trim(), 16);
            if (!Number.isFinite(size) || size <= 0) break;
            out.push(bodyBuf.subarray(lineEnd + 2, lineEnd + 2 + size));
            pos = lineEnd + 2 + size + 2;
          }
          bodyBuf = Buffer.concat(out);
        }
        resolve({ status, body: bodyBuf.toString("utf8") });
      });
    };
    raw.on("data", onHead);
  });
}

const initial = await probeOnce({ path: "/v1internal:ping?win=" + encodeURIComponent(name) });
writeFileSync(
  join(controlDir, name + ".ready.json"),
  JSON.stringify({ name, pid: process.pid, proxyUrl, caCertPath, initialStatus: initial.status, initialBody: initial.body }),
  "utf8",
);

const stopFile = join(controlDir, name + ".stop");
const probeReqFile = join(controlDir, name + ".probe");
const probeResFile = join(controlDir, name + ".probe.json");

while (!existsSync(stopFile)) {
  if (existsSync(probeReqFile)) {
    const raw = readFileSync(probeReqFile, "utf8").trim();
    unlinkSync(probeReqFile);
    let spec: { host?: string; method?: string; path: string; body?: string };
    try { spec = raw.startsWith("{") ? JSON.parse(raw) : { path: raw || "/v1internal:reprobe" }; }
    catch { spec = { path: "/v1internal:reprobe" }; }
    try {
      const r = await probeOnce(spec);
      writeFileSync(probeResFile, JSON.stringify({ ok: true, ...r }), "utf8");
    } catch (err) {
      writeFileSync(probeResFile, JSON.stringify({ ok: false, error: String(err) }), "utf8");
    }
  }
  await new Promise((r) => setTimeout(r, 25));
}
process.exit(0);
`;
  writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

export async function waitForFileJson<T>(filePath: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      try {
        return JSON.parse(readFileSync(filePath, "utf8")) as T;
      } catch {
        // partial write race
      }
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

export async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export async function startRevocableSeatGateway() {
  let acquireCount = 0;
  let leasesMeCount = 0;
  let proxyCount = 0;
  let releaseCount = 0;
  let currentLeaseId = 0;
  let currentToken = "";
  let currentAccount = "seat-pool-a";
  let leasesMeMode: "normal" | "inactive" | "other_lease" | "401" | "404" = "normal";
  let acquireFailNext: { status: number; code: string; error: string } | null = null;
  let forceProxy401ForAll = false;
  let acquireDelayMs = 0;
  let acquireBarrier: Promise<void> | undefined;
  let firstExpiry = "2099-01-01T00:00:00Z";
  const proxyTokensSeen: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      void (async () => {
        const url = req.url || "";
        const rawBody = Buffer.concat(chunks).toString("utf8");

        if (url.startsWith("/api/v1/leases/me")) {
          leasesMeCount++;
          if (leasesMeMode === "404") { res.writeHead(404); res.end(); return; }
          if (leasesMeMode === "401") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "TAKO_SEAT_EXPIRED", error: "lease expired" }));
            return;
          }
          if (leasesMeMode === "inactive" || !currentToken || currentLeaseId <= 0) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ active: false, lease: null, active_leases: [] }));
            return;
          }
          if (leasesMeMode === "other_lease") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              active: true,
              lease: {
                id: currentLeaseId + 500, provider: "gemini", account_id: 2, account_code: "seat-pool-other",
                slot_no: 2, client_kind: "agy-cli", client_os: "darwin", status: "active",
                expires_at: "2099-01-01T00:00:00Z", last_active_at: new Date().toISOString(),
              },
            }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            active: true,
            lease: {
              id: currentLeaseId, provider: "gemini", account_id: 1, account_code: currentAccount,
              slot_no: 4, client_kind: "agy-cli", client_os: "darwin", status: "active",
              expires_at: "2099-01-01T00:00:00Z", last_active_at: new Date().toISOString(),
            },
          }));
          return;
        }

        if (url === "/api/v1/leases/acquire") {
          acquireCount++;
          if (acquireBarrier) {
            const pending = acquireBarrier;
            acquireBarrier = undefined;
            await pending;
          }
          if (acquireDelayMs > 0) await new Promise((r) => setTimeout(r, acquireDelayMs));
          if (acquireFailNext) {
            const fail = acquireFailNext;
            res.writeHead(fail.status, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: fail.code, error: fail.error }));
            return;
          }
          let parsedBody: Record<string, unknown> = {};
          try { parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}; } catch { parsedBody = {}; }
          if (currentToken) {
            const priorHash = sha256Hex(currentToken);
            const gotHash =
              typeof parsedBody.expected_token_hash === "string"
                ? parsedBody.expected_token_hash
                : typeof parsedBody.lease_token === "string"
                  ? sha256Hex(parsedBody.lease_token)
                  : "";
            if (gotHash !== priorHash) {
              res.writeHead(409, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ code: "SEAT_IN_USE", error: "missing holder proof" }));
              return;
            }
          }
          currentLeaseId = 100 + acquireCount;
          currentToken = `ya29.tako-seat.lease-${acquireCount}`;
          leasesMeMode = "normal";
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            lease_id: currentLeaseId, provider: "gemini", lease_token: currentToken,
            account_code: currentAccount, account_email: "seat-user@tako.local",
            slot_no: 4, max_seats: 20, auto_switch: true, billing_covered: true,
            installation_id: "cloud-iid-401",
            expires_at: acquireCount === 1 ? firstExpiry : "2099-01-01T00:00:00Z",
            remain_quota: 500_000, remain_cny: 100, reused_existing: false,
          }));
          return;
        }

        if (url === "/api/v1/leases/release") {
          releaseCount++;
          currentToken = "";
          currentLeaseId = 0;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, released: true }));
          return;
        }

        if (url.startsWith("/proxy/")) {
          proxyCount++;
          const auth = String(req.headers.authorization || "");
          proxyTokensSeen.push(auth);
          if (forceProxy401ForAll || !currentToken || auth !== `Bearer ${currentToken}`) {
            if (url === "/proxy/oauth2.googleapis.com/token") {
              res.writeHead(401, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: "invalid_grant", error_description: "TAKO_SEAT_EXPIRED" }));
              return;
            }
            res.writeHead(401, { "Content-Type": "application/json", "X-Tako-Seat-Error-Code": "TAKO_SEAT_EXPIRED" });
            res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_EXPIRED" } }));
            return;
          }
          const payload = JSON.stringify({ ok: true, lease_id: currentLeaseId, lease: currentToken, url, raw_body: rawBody });
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(payload)),
            "X-Tako-Seat-Account": currentAccount,
          });
          res.end(payload);
          return;
        }

        res.writeHead(404);
        res.end();
      })();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    revokeCurrentLease() { currentToken = ""; currentLeaseId = 0; },
    setLeasesMeMode(mode: typeof leasesMeMode) { leasesMeMode = mode; },
    setAcquireFail(fail: typeof acquireFailNext) { acquireFailNext = fail; },
    setForceProxy401ForAll(v: boolean) { forceProxy401ForAll = v; },
    setFirstExpiry(value: string) { firstExpiry = value; },
    holdNextAcquire() {
      let release!: () => void;
      acquireBarrier = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
    setAcquireDelayMs(ms: number) { acquireDelayMs = ms; },
    get acquireCount() { return acquireCount; },
    get leasesMeCount() { return leasesMeCount; },
    get proxyCount() { return proxyCount; },
    get releaseCount() { return releaseCount; },
    get currentLeaseId() { return currentLeaseId; },
    get currentToken() { return currentToken; },
    proxyTokensSeen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
