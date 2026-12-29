import {
  createPublicKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rootCertificates } from "node:tls";
import {
  derBitString,
  derExplicit,
  derExt,
  derInt,
  derName,
  derOctetString,
  derOid,
  derSeq,
  derSmallInt,
  derTag,
  derToPem,
  derUtcTime,
  ECDSA_SHA256_ALG,
  encodeSanExtension,
  extractSpkiBitStringPayload,
  extractSubjectDer,
  keyIdFromSpki,
  pemToDer,
  randomSerial,
  readDerTlv,
  type DerTlv,
} from "./ca-der";
import { DEFAULT_CA_CN, DEFAULT_CA_ORG } from "./constants";
import { atomicWriteFile } from "./fs-util";

export { extractSpkiBitStringPayload, readDerTlv, type DerTlv };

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
      if (line.startsWith("CN=")) issuerCn = unescapeX509Value(line.slice(3));
      else if (line.startsWith("O=")) issuerOrg = unescapeX509Value(line.slice(2));
    }
    return {
      issuerCn: issuerCn || DEFAULT_CA_CN,
      issuerOrg: issuerOrg || DEFAULT_CA_ORG,
    };
  } catch {
    return { issuerCn: DEFAULT_CA_CN, issuerOrg: DEFAULT_CA_ORG };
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
    derExt("2.5.29.19", true, opts.isCa ? derSeq(Buffer.from([0x01, 0x01, 0xff])) : derSeq()),
    derExt(
      "2.5.29.15",
      true,
      opts.isCa ? derBitString(Buffer.from([0x06]), 1) : derBitString(Buffer.from([0x80]), 7),
    ),
    derExt("2.5.29.14", false, derOctetString(subjectKeyId)),
    derExt("2.5.29.35", false, derSeq(derTag(0x80, opts.issuerKeyId))),
  ];

  if (!opts.isCa) {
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
  atomicWriteFile(bundlePath, `${parts.join("\n")}\n`, 0o644);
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

    atomicWriteFile(keyPath, keyPem, 0o600);
    atomicWriteFile(certPath, certPem, 0o644);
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
