import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SeatLocalCA } from "../src/clients/agy-seat/ca";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Minimal DER helpers solely for synthesizing legacy self-signed CA fixtures
// without depending on an external `openssl` binary (works on Windows/Linux/macOS).
function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const derTag = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
const derSeq = (...items: Buffer[]) => derTag(0x30, Buffer.concat(items));
const derSet = (...items: Buffer[]) => derTag(0x31, Buffer.concat(items));
const derBitString = (content: Buffer, unusedBits = 0) =>
  derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
const derOctet = (content: Buffer) => derTag(0x04, content);
const derUtf8 = (s: string) => derTag(0x0c, Buffer.from(s, "utf8"));
function derInt(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  let trimmed = buf.subarray(start);
  if (trimmed[0]! & 0x80) trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  return derTag(0x02, trimmed);
}
function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    if (v < 128) out.push(v);
    else {
      const enc: number[] = [v & 0x7f];
      v >>= 7;
      while (v > 0) {
        enc.unshift((v & 0x7f) | 0x80);
        v >>= 7;
      }
      out.push(...enc);
    }
  }
  return derTag(0x06, Buffer.from(out));
}
function derUtcTime(date: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, "0");
  return derTag(
    0x17,
    Buffer.from(
      `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`,
      "ascii",
    ),
  );
}
function derExt(oid: string, critical: boolean, value: Buffer): Buffer {
  const parts = [derOid(oid)];
  if (critical) parts.push(Buffer.from([0x01, 0x01, 0xff]));
  parts.push(derOctet(value));
  return derSeq(...parts);
}
function keyIdFromSpki(spkiDer: Buffer): Buffer {
  let off = 1;
  let lenByte = spkiDer[off++]!;
  if (lenByte & 0x80) off += lenByte & 0x7f;
  if (spkiDer[off] === 0x30) {
    off++;
    let algLen = spkiDer[off++]!;
    if (algLen & 0x80) {
      const n = algLen & 0x7f;
      algLen = 0;
      for (let i = 0; i < n; i++) algLen = (algLen << 8) | spkiDer[off++]!;
    }
    off += algLen;
  }
  if (spkiDer[off] === 0x03) {
    off++;
    let bsLen = spkiDer[off++]!;
    if (bsLen & 0x80) {
      const n = bsLen & 0x7f;
      bsLen = 0;
      for (let i = 0; i < n; i++) bsLen = (bsLen << 8) | spkiDer[off++]!;
    }
    return createHash("sha1").update(spkiDer.subarray(off + 1, off + bsLen)).digest();
  }
  return createHash("sha1").update(spkiDer).digest();
}

function writeCustomCa(
  caDir: string,
  rdns: ReadonlyArray<[oid: string, value: string]>,
): { certPath: string; keyPath: string; certPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  const ski = keyIdFromSpki(spkiDer);
  const nameDer = derSeq(...rdns.map(([oid, val]) => derSet(derSeq(derOid(oid), derUtf8(val)))));
  const alg = derSeq(derOid("1.2.840.10045.4.3.2"));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) || 1;
  const now = new Date();
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([2]))),
    derInt(serial),
    alg,
    nameDer,
    derSeq(
      derUtcTime(new Date(now.getTime() - 86_400_000)),
      derUtcTime(new Date(now.getTime() + 30 * 86_400_000)),
    ),
    nameDer,
    spkiDer,
    derTag(
      0xa3,
      derSeq(
        derExt("2.5.29.19", true, derSeq(Buffer.from([0x01, 0x01, 0xff]))),
        derExt("2.5.29.15", true, derBitString(Buffer.from([0x06]), 1)),
        derExt("2.5.29.14", false, derOctet(ski)),
        derExt("2.5.29.35", false, derSeq(derTag(0x80, ski))),
      ),
    ),
  );
  const sig = sign("sha256", tbs, keyPem);
  const certDer = derSeq(tbs, alg, derBitString(sig, 0));
  const b64 = certDer.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  const certPath = join(caDir, "ca.crt");
  const keyPath = join(caDir, "ca.key");
  writeFileSync(keyPath, keyPem, { mode: 0o600 });
  writeFileSync(certPath, certPem, { mode: 0o644 });
  return { certPath, keyPath, certPem };
}

async function verifyRealTlsHandshake(caPem: string, leaf: { certPem: string; keyPem: string }, servername: string) {
  const server = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const body = await new Promise<string>((resolve, reject) => {
      const req = https.request(
        { host: "127.0.0.1", port, path: "/healthz", servername, ca: caPem, rejectUnauthorized: true },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.from(c)));
          res.on("end", () => {
            if (res.statusCode !== 200) {
              reject(new Error(`unexpected status ${res.statusCode}`));
              return;
            }
            resolve(Buffer.concat(chunks).toString("utf8"));
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(JSON.parse(body)).toEqual({ ok: true });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("agy-seat CA issuer preservation & --no-update routing", () => {
  test("preserves existing CA subject CN/O (O,CN order) as leaf issuer and passes strict TLS handshake", async () => {
    const caDir = makeTempDir("tako-seat-ca-legacy-ocn-");
    const custom = writeCustomCa(caDir, [
      ["2.5.4.10", "HQ Fleet Seat Bridge"],
      ["2.5.4.3", "HQ Antigravity Seat Local CA"],
    ]);

    const ca = SeatLocalCA.loadOrCreate(caDir);
    expect(ca.certPem).toBe(custom.certPem);
    expect(ca.issuerCn).toBe("HQ Antigravity Seat Local CA");
    expect(ca.issuerOrg).toBe("HQ Fleet Seat Bridge");

    const leaf = ca.issueLeaf("oauth2.googleapis.com");
    const caX509 = new X509Certificate(ca.certPem);
    const leafX509 = new X509Certificate(leaf.certPem);
    expect(leafX509.issuer).toBe(caX509.subject);
    expect(leafX509.verify(caX509.publicKey)).toBe(true);
    await verifyRealTlsHandshake(ca.certPem, leaf, "oauth2.googleapis.com");
  });

  test("preserves existing CA subject RDN order when CN precedes O and passes strict TLS handshake", async () => {
    const caDir = makeTempDir("tako-seat-ca-legacy-cno-");
    const custom = writeCustomCa(caDir, [
      ["2.5.4.3", "HQ Antigravity Seat Local CA"],
      ["2.5.4.10", "HQ Fleet Seat Bridge"],
    ]);

    const ca = SeatLocalCA.loadOrCreate(caDir);
    expect(ca.certPem).toBe(custom.certPem);
    expect(ca.issuerCn).toBe("HQ Antigravity Seat Local CA");
    expect(ca.issuerOrg).toBe("HQ Fleet Seat Bridge");

    const leaf = ca.issueLeaf("oauth2.googleapis.com");
    const caX509 = new X509Certificate(ca.certPem);
    const leafX509 = new X509Certificate(leaf.certPem);
    expect(leafX509.issuer).toBe(caX509.subject);
    expect(leafX509.verify(caX509.publicKey)).toBe(true);
    await verifyRealTlsHandshake(ca.certPem, leaf, "oauth2.googleapis.com");
  });

  test("fresh CA uses default Tako CN/O and matches leaf issuer", () => {
    const caDir = makeTempDir("tako-seat-ca-fresh-");
    const ca = SeatLocalCA.loadOrCreate(caDir);
    expect(ca.issuerCn).toBe("Tako Antigravity Seat Local CA");
    expect(ca.issuerOrg).toBe("Tako Enterprise Seat Bridge");

    const leaf = ca.issueLeaf("oauth2.googleapis.com");
    const caX509 = new X509Certificate(ca.certPem);
    const leafX509 = new X509Certificate(leaf.certPem);
    expect(leafX509.issuer).toBe(caX509.subject);
    expect(leafX509.verify(caX509.publicKey)).toBe(true);
    expect(readFileSync(ca.bundlePath, "utf8")).toContain(ca.certPem.trim());
  });

  test("preserves escaped DN chars when reloading existing CA", () => {
    const caDir = makeTempDir("tako-seat-ca-escaped-");
    const custom = writeCustomCa(caDir, [
      ["2.5.4.10", "Legacy, Inc."],
      ["2.5.4.3", "Seat=CA"],
    ]);

    const ca = SeatLocalCA.loadOrCreate(caDir);
    expect(ca.certPem).toBe(custom.certPem);
    expect(ca.issuerOrg).toBe("Legacy, Inc.");
    expect(ca.issuerCn).toBe("Seat=CA");

    const leaf = ca.issueLeaf("oauth2.googleapis.com");
    const caX509 = new X509Certificate(ca.certPem);
    const leafX509 = new X509Certificate(leaf.certPem);
    expect(leafX509.issuer).toBe(caX509.subject);
    expect(leafX509.verify(caX509.publicKey)).toBe(true);
  });

  test("routes `tako --no-update agy seat help` to agy seat help with exit code 0", () => {
    const entryPath = join(process.cwd(), "src", "index.ts");
    const fakeHome = makeTempDir("tako-cli-home-");
    const res = spawnSync(process.execPath, [entryPath, "--no-update", "agy", "seat", "help"], {
      encoding: "utf8",
      env: { ...process.env, TAKO_HOME: fakeHome },
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("tako agy seat");
    expect(res.stdout).toContain("tako agy seat start");
  });

  test("routes `tako --no-update antigravity seat help` consistently with exit code 0", () => {
    const entryPath = join(process.cwd(), "src", "index.ts");
    const fakeHome = makeTempDir("tako-cli-home-");
    const res = spawnSync(process.execPath, [entryPath, "--no-update", "antigravity", "seat", "help"], {
      encoding: "utf8",
      env: { ...process.env, TAKO_HOME: fakeHome },
      timeout: 15_000,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("tako agy seat");
  });
});
