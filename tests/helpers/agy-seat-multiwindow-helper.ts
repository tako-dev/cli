import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { sha256Hex } from "../../src/clients/agy-seat";

export function writeMockAgyScript(dir: string): string {
  const scriptPath = join(dir, "mock-agy.ts");
  const code = `
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";

const controlDir = process.argv[2]!;
const name = process.argv[3]!;
const mode = process.argv[4] || "stay";

if (mode === "fast-fail") {
  console.error("mock agy immediate crash");
  process.exit(2);
}

const proxyUrl = process.env.HTTPS_PROXY || "";
const caCertPath = process.env.AGY_CA_CERT || "";
const caPem = caCertPath && existsSync(caCertPath) ? readFileSync(caCertPath, "utf8") : "";

async function probeOnce(path: string): Promise<{ status: number; body: string }> {
  const u = new URL(proxyUrl);
  return new Promise((resolve, reject) => {
    const raw = net.connect(Number(u.port), u.hostname, () => {
      raw.write("CONNECT daily-cloudcode-pa.googleapis.com:443 HTTP/1.1\\r\\nHost: daily-cloudcode-pa.googleapis.com:443\\r\\n\\r\\n");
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
        servername: "daily-cloudcode-pa.googleapis.com",
        ca: caPem,
        rejectUnauthorized: true,
      });
      sock.on("error", reject);
      sock.once("secureConnect", () => {
        sock.write(
          \`GET \${path} HTTP/1.1\\r\\nHost: daily-cloudcode-pa.googleapis.com\\r\\nAuthorization: Bearer ya29.placeholder\\r\\nConnection: close\\r\\n\\r\\n\`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      sock.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const sep = text.indexOf("\\r\\n\\r\\n");
        const statusLine = text.slice(0, sep).split("\\r\\n")[0] || "";
        const status = Number(statusLine.split(" ")[1] || 0);
        resolve({ status, body: text.slice(sep + 4) });
      });
    };
    raw.on("data", onHead);
  });
}

const initial = await probeOnce("/v1internal:ping?win=" + encodeURIComponent(name));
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
    const reqPath = readFileSync(probeReqFile, "utf8").trim() || "/v1internal:reprobe";
    unlinkSync(probeReqFile);
    try {
      const r = await probeOnce(reqPath);
      writeFileSync(probeResFile, JSON.stringify({ ok: true, ...r }), "utf8");
    } catch (err) {
      writeFileSync(probeResFile, JSON.stringify({ ok: false, error: String(err) }), "utf8");
    }
  }
  await new Promise((r) => setTimeout(r, 30));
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
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

export async function waitUntil(pred: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export interface MockGatewayOptions {
  acquireMode?: "ok" | "seat_in_use" | "device_limit";
}

export async function startMockSeatGateway(opts: MockGatewayOptions = {}) {
  let acquireCount = 0;
  let proxyCount = 0;
  let releaseCount = 0;
  let switchCount = 0;
  let currentToken = "";
  let currentAccount = "seat-pool-a";
  const acquireBodies: Array<Record<string, unknown>> = [];
  const seenProxyWindows: string[] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const url = req.url || "";
      const rawBody = Buffer.concat(chunks).toString("utf8");
      if (url === "/api/v1/leases/acquire") {
        acquireCount++;
        let parsedBody: Record<string, unknown> = {};
        try { parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {}; } catch { parsedBody = {}; }
        acquireBodies.push(parsedBody);
        if (opts.acquireMode === "seat_in_use") {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "SEAT_IN_USE", error: "该账号已在另一终端占用活跃席位，请先在原终端归还后再领席" }));
          return;
        }
        if (opts.acquireMode === "device_limit") {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            code: "MONTHLY_DEVICE_LIMIT_REACHED",
            error: "本月已达设备上限（4/4 台，30 天滚动计算）；解绑不立即返还当月名额，请勿频繁换设备或加购席位扩容",
          }));
          return;
        }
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
        currentToken = `ya29.tako-seat.lease-${acquireCount}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          lease_id: 100 + acquireCount, provider: "gemini", lease_token: currentToken,
          account_code: currentAccount, account_email: "seat-user@tako.local",
          slot_no: 4, max_seats: 20, auto_switch: true, billing_covered: true,
          installation_id: "cloud-iid-multiwindow", expires_at: "2099-01-01T00:00:00Z",
          remain_quota: 500_000, remain_cny: 100, reused_existing: acquireCount > 1,
        }));
        return;
      }

      if (url === "/api/v1/leases/switch") {
        switchCount++;
        const parsed = rawBody ? (JSON.parse(rawBody) as { account_code?: string }) : {};
        const prevAcc = currentAccount;
        currentAccount = parsed.account_code && parsed.account_code !== "auto" ? parsed.account_code : "seat-pool-b";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          ok: true, switched: true, already_switched: false, account_code: currentAccount, remaining_pct: 95,
          lease: { id: 100 + acquireCount, provider: "gemini", account_code: currentAccount, slot_no: 2 },
          switch_event: { lease_id: 100 + acquireCount, from_account_code: prevAcc, to_account_code: currentAccount, to_slot_no: 2 },
        }));
        return;
      }

      if (url === "/api/v1/leases/release") {
        releaseCount++;
        currentToken = "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, released: true }));
        return;
      }

      if (url.startsWith("/proxy/daily-cloudcode-pa.googleapis.com/")) {
        proxyCount++;
        if (String(req.headers.authorization || "") !== `Bearer ${currentToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { code: 401, message: "TAKO_SEAT_LEASE_EXPIRED_OR_REVOKED" } }));
          return;
        }
        seenProxyWindows.push(url);
        res.writeHead(200, { "Content-Type": "application/json", "X-Tako-Seat-Account": currentAccount });
        res.end(JSON.stringify({ ok: true, lease: currentToken, account: currentAccount, url }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    get acquireCount() { return acquireCount; },
    get proxyCount() { return proxyCount; },
    get releaseCount() { return releaseCount; },
    get switchCount() { return switchCount; },
    acquireBodies,
    seenProxyWindows,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
