import { createHash, randomBytes } from "node:crypto";

// Minimal zero-dependency RFC 5280 ASN.1 DER encoder/decoder for ECDSA P-256 X.509v3 certificates.
// Works identically across macOS, Windows, and Linux with zero external openssl dependency.

export function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

export function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

export function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

export function derExplicit(tagNo: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNo, content);
}

export function derInt(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  let trimmed = buf.subarray(start);
  if (trimmed[0]! & 0x80) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  }
  return derTag(0x02, trimmed);
}

export function derSmallInt(n: number): Buffer {
  return derInt(Buffer.from([n]));
}

export function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

export function derOctetString(content: Buffer): Buffer {
  return derTag(0x04, content);
}

export function derOid(oid: string): Buffer {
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

export function derUtf8(s: string): Buffer {
  return derTag(0x0c, Buffer.from(s, "utf8"));
}

export function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

export function derName(cn: string, org: string): Buffer {
  const orgAttr = derSet(derSeq(derOid("2.5.4.10"), derUtf8(org)));
  const cnAttr = derSet(derSeq(derOid("2.5.4.3"), derUtf8(cn)));
  return derSeq(orgAttr, cnAttr);
}

export function derExt(oid: string, critical: boolean, value: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)];
  if (critical) parts.push(Buffer.from([0x01, 0x01, 0xff]));
  parts.push(derOctetString(value));
  return derSeq(...parts);
}

export function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export function pemToDer(pem: string): Buffer {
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
  return { tag, length: len, contentStart, end: contentStart + len };
}

export function extractSpkiBitStringPayload(spkiDer: Buffer): Buffer {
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
  return spkiDer.subarray(bitString.contentStart + 1, bitString.end);
}

export function keyIdFromSpki(spkiDer: Buffer): Buffer {
  return createHash("sha1").update(extractSpkiBitStringPayload(spkiDer)).digest();
}

export function randomSerial(): Buffer {
  const b = randomBytes(16);
  b[0] = b[0]! & 0x7f;
  if (b[0] === 0) b[0] = 1;
  return b;
}

export const ECDSA_SHA256_ALG = derSeq(derOid("1.2.840.10045.4.3.2"));

export function encodeSanExtension(dnsNames: string[]): Buffer {
  const entries = dnsNames.map((name) => derTag(0x82, Buffer.from(name, "ascii")));
  return derExt("2.5.29.17", false, derSeq(...entries));
}

export function extractSubjectDer(certDer: Buffer): Buffer | undefined {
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
