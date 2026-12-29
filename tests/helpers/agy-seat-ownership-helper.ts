import { existsSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { sha256Hex } from "../../src/clients/agy-seat";

export async function startSimpleSeatGateway() {
  let acquireCount = 0;
  let releaseCount = 0;
  let switchCount = 0;
  let currentToken = "";
  let currentAccount = "pool-alpha";
  const acquireBodies: Array<Record<string, unknown>> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const url = req.url || "";
      const raw = Buffer.concat(chunks).toString("utf8");
      if (url === "/api/v1/leases/acquire") {
        acquireCount++;
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        acquireBodies.push(parsed);
        if (currentToken) {
          const priorHash = sha256Hex(currentToken);
          const gotHash =
            typeof parsed.expected_token_hash === "string"
              ? parsed.expected_token_hash
              : typeof parsed.lease_token === "string"
                ? sha256Hex(parsed.lease_token)
                : "";
          if (gotHash !== priorHash) {
            res.writeHead(409, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ code: "SEAT_IN_USE", error: "missing holder proof" }));
            return;
          }
        }
        currentToken = `ya29.tako-seat.own-${acquireCount}`;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            lease_id: 200 + acquireCount,
            provider: "gemini",
            lease_token: currentToken,
            account_code: currentAccount,
            account_email: "seat-own@tako.local",
            slot_no: 1,
            max_seats: 20,
            auto_switch: true,
            billing_covered: true,
            expires_at: "2099-01-01T00:00:00Z",
            remain_quota: 500_000,
            remain_cny: 100,
            reused_existing: acquireCount > 1,
          }),
        );
        return;
      }
      if (url === "/api/v1/leases/switch") {
        switchCount++;
        const parsed = raw ? (JSON.parse(raw) as { account_code?: string }) : {};
        const prev = currentAccount;
        currentAccount = parsed.account_code && parsed.account_code !== "auto" ? parsed.account_code : "pool-beta";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            switched: true,
            already_switched: false,
            account_code: currentAccount,
            lease: { id: 200 + acquireCount, provider: "gemini", account_code: currentAccount, slot_no: 2 },
            switch_event: {
              lease_id: 200 + acquireCount,
              from_account_code: prev,
              to_account_code: currentAccount,
              to_slot_no: 2,
            },
          }),
        );
        return;
      }
      if (url === "/api/v1/leases/release" || url === "/api/v1/leases/release-receipt") {
        releaseCount++;
        currentToken = "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, released: true }));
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
    get releaseCount() { return releaseCount; },
    get switchCount() { return switchCount; },
    acquireBodies,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export function writeStayMockAgy(dir: string): string {
  const scriptPath = join(dir, "mock-agy-own.ts");
  writeFileSync(
    scriptPath,
    `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ctrlDir = process.argv[2]!;
const name = process.argv[3]!;
const extra = process.argv.slice(4);
writeFileSync(
  join(ctrlDir, name + ".ready.json"),
  JSON.stringify({
    name,
    pid: process.pid,
    proxyUrl: process.env.HTTPS_PROXY || "",
    args: extra,
  }),
  "utf8",
);
const stopFile = join(ctrlDir, name + ".stop");
while (!existsSync(stopFile)) {
  await new Promise((r) => setTimeout(r, 25));
}
process.exit(0);
`,
    "utf8",
  );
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
