import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";

// Minimal zero-dependency RFC 5280 ASN.1 DER encoder for ECDSA P-256 X.509v3 certificates.
// Works identically across macOS, Windows, and Linux with zero external openssl dependency.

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

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derExplicit(tagNo: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNo, content);
}

function derInt(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  let trimmed = buf.subarray(start);
  if (trimmed[0]! & 0x80) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  }
  return derTag(0x02, trimmed);
}

function derSmallInt(n: number): Buffer {
  return derInt(Buffer.from([n]));
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derOctetString(content: Buffer): Buffer {
  return derTag(0x04, content);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((s) => Number(s));
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    if (v < 128) {
      out.push(v);
    } else {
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

function derUtf8(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, "utf8"));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function derName(cn: string, org: string): Buffer {
  const orgAttr = derSet(derSeq(derOid("2.5.4.10"), derUtf8(org)));
  const cnAttr = derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn)));
  return derSeq(orgAttr, cnAttr);
}

function derExt(oid: string, critical: boolean, value: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)];
  if (critical) parts.push(Buffer.from([0x01, 0x01, 0xff]));
  parts.push(derOctetString(value));
  return derSeq(...parts);
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

function pemToDer(pem: string): Buffer {
  const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  return Buffer.from(body, "base64");
}

export interface DerTlv {
  tag: number;
  length: number;
  contentStart: number;
  end: number;
}

export function readDerTlv(buf: Buffer, offset: number): DerTlv {
  if (!Number.isInteger(offset) || offset < 0 || offset + 2 > buf.length) {
    throw new RangeError(`Malformed DER TLV at offset ${offset}: truncated header (buf.length=${buf.length})`);
  }
  const tag = buf[offset]!;
  const firstLenByte = buf[offset + 1]!;
  let contentStart = offset + 2;
  let len: number;

  if ((firstLenByte & 0x80) === 0) {
    len = firstLenByte;
  } else {
    const numBytes = firstLenByte & 0x7f;
    if (numBytes < 1 || numBytes > 4) {
      throw new RangeError(`Malformed DER TLV at offset ${offset}: unsupported length byte count ${numBytes}`);
    }
    if (contentStart + numBytes > buf.length) {
      throw new RangeError(
        `Malformed DER TLV at offset ${offset}: truncated length field (need ${numBytes}, remaining=${buf.length - contentStart})`,
      );
    }
    len = buf.readUIntBE(contentStart, numBytes);
    contentStart += numBytes;
  }

  if (!Number.isSafeInteger(len) || len < 0 || contentStart + len > buf.length) {
    throw new RangeError(
      `Malformed DER TLV at offset ${offset}: content length ${len} exceeds buffer bounds (remaining=${buf.length - contentStart})`,
    );
  }
  const end = contentStart + len;
  return { tag, length: len, contentStart, end };
}

export function extractSpkiBitStringPayload(spkiDer: Buffer): Buffer {
  // Parse outer SEQUENCE { AlgorithmIdentifier, BIT STRING } to get raw public key bytes for SKI.
  const outer = readDerTlv(spkiDer, 0);
  if (outer.tag !== 0x30) {
    throw new RangeError(`Malformed SPKI DER: expected outer SEQUENCE (0x30), got 0x${outer.tag.toString(16)}`);
  }
  const alg = readDerTlv(spkiDer, outer.contentStart);
  if (alg.tag !== 0x30 || alg.end > outer.end) {
    throw new RangeError(`Malformed SPKI DER: expected AlgorithmIdentifier SEQUENCE (0x30) within outer SEQUENCE`);
  }
  const bitString = readDerTlv(spkiDer, alg.end);
  if (bitString.tag !== 0x03 || bitString.end > outer.end) {
    throw new RangeError(`Malformed SPKI DER: expected BIT STRING (0x03) within outer SEQUENCE`);
  }
  if (bitString.length < 1) {
    throw new RangeError("Malformed SPKI DER: BIT STRING missing unused-bits octet");
  }
  const unusedBits = spkiDer[bitString.contentStart]!;
  if (unusedBits > 7) {
    throw new RangeError(`Malformed SPKI DER: invalid BIT STRING unused-bits count ${unusedBits}`);
  }
  // Skip unused-bits byte (0x00)
  return spkiDer.subarray(bitString.contentStart + 1, bitString.end);
}

function keyIdFromSpki(spkiDer: Buffer): Buffer {
  return createHash("sha1").update(extractSpkiBitStringPayload(spkiDer)).digest();
}

function randomSerial(): Buffer {
  const b = randomBytes(16);
  b[0] = b[0]! & 0x7f;
  if (b[0] === 0) b[0] = 1;
  return b;
}

const ECDSA_SHA256_ALG = derSeq(derOid("1.2.840.10045.4.3.2"));

function encodeSanExtension(dnsNames: string[]): Buffer {
  const entries = dnsNames.map((name) => derTag(0x82, Buffer.from(name, "ascii")));
  return derExt("2.5.29.17", false, derSeq(...entries));
}

const DEFAULT_CA_CN = "Tako Antigravity Seat Local CA";
const DEFAULT_CA_ORG = "Tako Enterprise Seat Bridge";

function unescapeX509Value(value: string): string {
  return value.replace(/\\([,+="<>#;\\])/g, "$1");
}

function parseCaIssuer(certPem: string): { issuerCn: string; issuerOrg: string } {
  try {
    const subject = new X509Certificate(certPem).subject;
    let issuerCn = "";
    let issuerOrg = "";
    for (const rawLine of subject.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("CN=")) {
        issuerCn = unescapeX509Value(line.slice(3));
      } else if (line.startsWith("O=")) {
        issuerOrg = unescapeX509Value(line.slice(2));
      }
    }
    return {
      issuerCn: issuerCn || DEFAULT_CA_CN,
      issuerOrg: issuerOrg || DEFAULT_CA_ORG,
    };
  } catch {
    return { issuerCn: DEFAULT_CA_CN, issuerOrg: DEFAULT_CA_ORG };
  }
}

function extractSubjectDer(certDer: Buffer): Buffer | undefined {
  try {
    const cert = readDerTlv(certDer, 0);
    if (cert.tag !== 0x30) return undefined;
    const tbs = readDerTlv(certDer, cert.contentStart);
    if (tbs.tag !== 0x30 || tbs.end > cert.end) return undefined;

    let off = tbs.contentStart;
    let field = readDerTlv(certDer, off);
    if (field.end > tbs.end) return undefined;
    if (field.tag === 0xa0) {
      off = field.end;
      field = readDerTlv(certDer, off);
      if (field.end > tbs.end) return undefined;
    }
    for (let i = 0; i < 4; i++) {
      off = field.end;
      field = readDerTlv(certDer, off);
      if (field.end > tbs.end) return undefined;
    }
    if (field.tag !== 0x30) return undefined;
    return Buffer.from(certDer.subarray(off, field.end));
  } catch {
    return undefined;
  }
}

function buildSignedCert(opts: {
  subjectCn: string;
  subjectOrg: string;
  issuerCn: string;
  issuerOrg: string;
  issuerNameDer?: Buffer;
  subjectSpkiDer: Buffer;
  issuerKeyPem: string;
  issuerKeyId: Buffer;
  isCa: boolean;
  dnsNames?: string[];
  validDays: number;
}): string {
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + opts.validDays * 24 * 60 * 60 * 1000);
  const subjectKeyId = keyIdFromSpki(opts.subjectSpkiDer);

  const extensions: Buffer[] = [
    // BasicConstraints: CA:TRUE / CA:FALSE
    derExt("2.5.29.19", true, opts.isCa ? derSeq(Buffer.from([0x01, 0x01, 0xff])) : derSeq()),
    // KeyUsage: CA = keyCertSign(bit 5) | cRLSign(bit 6) => 0x06 with 1 unused bit; Leaf = digitalSignature(bit 0) => 0x80 with 7 unused bits
    derExt(
      "2.5.29.15",
      true,
      opts.isCa ? derBitString(Buffer.from([0x06]), 1) : derBitString(Buffer.from([0x80]), 7),
    ),
    // SubjectKeyIdentifier
    derExt("2.5.29.14", false, derOctetString(subjectKeyId)),
    // AuthorityKeyIdentifier [0] keyIdentifier
    derExt("2.5.29.35", false, derSeq(derTag(0x80, opts.issuerKeyId))),
  ];

  if (!opts.isCa) {
    // ExtendedKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
    extensions.push(derExt("2.5.29.37", false, derSeq(derOid("1.3.6.1.5.5.7.3.1"))));
    if (opts.dnsNames && opts.dnsNames.length > 0) {
      extensions.push(encodeSanExtension(opts.dnsNames));
    }
  }

  const tbs = derSeq(
    derExplicit(0, derSmallInt(2)), // v3
    derInt(randomSerial()),
    ECDSA_SHA256_ALG,
    opts.issuerNameDer ?? derName(opts.issuerCn, opts.issuerOrg),
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    derName(opts.subjectCn, opts.subjectOrg),
    opts.subjectSpkiDer,
    derExplicit(3, derSeq(...extensions)),
  );

  const signature = sign("sha256", tbs, opts.issuerKeyPem);
  const certDer = derSeq(tbs, ECDSA_SHA256_ALG, derBitString(signature, 0));
  return derToPem("CERTIFICATE", certDer);
}

export interface LeafCert {
  certPem: string;
  keyPem: string;
}

function writeCaBundle(bundlePath: string, seatCaPem: string): void {
  const parts: string[] = [];
  if (Array.isArray(rootCertificates) && rootCertificates.length > 0) {
    parts.push(...rootCertificates);
  } else {
    for (const sysPath of [
      "/etc/ssl/cert.pem",
      "/etc/ssl/certs/ca-certificates.crt",
      "/etc/pki/tls/certs/ca-bundle.crt",
    ]) {
      if (existsSync(sysPath)) {
        try {
          const raw = readFileSync(sysPath, "utf8");
          if (raw.includes("BEGIN CERTIFICATE")) {
            parts.push(raw.trim());
            break;
          }
        } catch {
          // ignore
        }
      }
    }
  }
  parts.push(seatCaPem.trim());
  writeFileSync(bundlePath, `${parts.join("\n")}\n`, { mode: 0o644 });
}

export class SeatLocalCA {
  readonly certPath: string;
  readonly bundlePath: string;
  readonly keyPath: string;
  readonly certPem: string;
  readonly issuerCn: string;
  readonly issuerOrg: string;
  private readonly issuerNameDer?: Buffer;
  private readonly keyPem: string;
  private readonly caKeyId: Buffer;
  private readonly leafCache = new Map<string, LeafCert>();

  private constructor(
    certPath: string,
    bundlePath: string,
    keyPath: string,
    certPem: string,
    keyPem: string,
    caKeyId: Buffer,
    issuerCn: string = DEFAULT_CA_CN,
    issuerOrg: string = DEFAULT_CA_ORG,
    issuerNameDer?: Buffer,
  ) {
    this.certPath = certPath;
    this.bundlePath = bundlePath;
    this.keyPath = keyPath;
    this.certPem = certPem;
    this.keyPem = keyPem;
    this.caKeyId = caKeyId;
    this.issuerCn = issuerCn;
    this.issuerOrg = issuerOrg;
    this.issuerNameDer = issuerNameDer;
  }

  static loadOrCreate(caDir: string): SeatLocalCA {
    mkdirSync(caDir, { recursive: true, mode: 0o700 });
    const certPath = join(caDir, "ca.crt");
    const bundlePath = join(caDir, "ca-bundle.pem");
    const keyPath = join(caDir, "ca.key");

    if (existsSync(certPath) && existsSync(keyPath)) {
      try {
        const certPem = readFileSync(certPath, "utf8");
        const keyPem = readFileSync(keyPath, "utf8");
        if (certPem.includes("BEGIN CERTIFICATE") && keyPem.includes("BEGIN PRIVATE KEY")) {
          // Derive CA key id identically to fresh creation (SHA-1 of SPKI BIT STRING payload)
          // so reloaded leaf certs carry an AuthorityKeyIdentifier matching the CA's SubjectKeyIdentifier.
          const spkiDer = createPublicKey(keyPem).export({ type: "spki", format: "der" }) as Buffer;
          const caKeyId = keyIdFromSpki(spkiDer);
          const certDer = pemToDer(certPem);
          if (certDer.includes(caKeyId)) {
            const { issuerCn, issuerOrg } = parseCaIssuer(certPem);
            const issuerNameDer = extractSubjectDer(certDer);
            writeCaBundle(bundlePath, certPem);
            return new SeatLocalCA(
              certPath,
              bundlePath,
              keyPath,
              certPem,
              keyPem,
              caKeyId,
              issuerCn,
              issuerOrg,
              issuerNameDer,
            );
          }
        }
      } catch {
        // Fall through to fresh CA generation if corrupted
      }
    }

    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
    const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    const caKeyId = keyIdFromSpki(spkiDer);

    const certPem = buildSignedCert({
      subjectCn: DEFAULT_CA_CN,
      subjectOrg: DEFAULT_CA_ORG,
      issuerCn: DEFAULT_CA_CN,
      issuerOrg: DEFAULT_CA_ORG,
      subjectSpkiDer: spkiDer,
      issuerKeyPem: keyPem,
      issuerKeyId: caKeyId,
      isCa: true,
      validDays: 3650,
    });

    writeFileSync(keyPath, keyPem, { mode: 0o600 });
    writeFileSync(certPath, certPem, { mode: 0o644 });
    writeCaBundle(bundlePath, certPem);
    return new SeatLocalCA(
      certPath,
      bundlePath,
      keyPath,
      certPem,
      keyPem,
      caKeyId,
      DEFAULT_CA_CN,
      DEFAULT_CA_ORG,
    );
  }

  issueLeaf(hostname: string): LeafCert {
    const cleanHost = hostname.toLowerCase().trim();
    const cached = this.leafCache.get(cleanHost);
    if (cached) return cached;

    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
    const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

    const certPem = buildSignedCert({
      subjectCn: cleanHost,
      subjectOrg: DEFAULT_CA_ORG,
      issuerCn: this.issuerCn,
      issuerOrg: this.issuerOrg,
      issuerNameDer: this.issuerNameDer,
      subjectSpkiDer: spkiDer,
      issuerKeyPem: this.keyPem,
      issuerKeyId: this.caKeyId,
      isCa: false,
      dnsNames: [cleanHost],
      validDays: 365,
    });

    const leaf: LeafCert = { certPem, keyPem };
    this.leafCache.set(cleanHost, leaf);
    return leaf;
  }
}
