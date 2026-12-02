const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export const ASN1_TAG_BOOLEAN = 0x01;
export const ASN1_TAG_INTEGER = 0x02;
export const ASN1_TAG_BIT_STRING = 0x03;
export const ASN1_TAG_OCTET_STRING = 0x04;
export const ASN1_TAG_NULL = 0x05;
export const ASN1_TAG_OID = 0x06;
export const ASN1_TAG_UTF8_STRING = 0x0c;
export const ASN1_TAG_PRINTABLE_STRING = 0x13;
export const ASN1_TAG_TELETEX_STRING = 0x14;
export const ASN1_TAG_IA5_STRING = 0x16;
export const ASN1_TAG_UTC_TIME = 0x17;
export const ASN1_TAG_GENERALIZED_TIME = 0x18;
export const ASN1_TAG_BMP_STRING = 0x1e;
export const ASN1_TAG_SEQUENCE = 0x30;
export const ASN1_TAG_SET = 0x31;

export const asn1ContextPrimitiveTag = (tagNumber: number): number => 0x80 + tagNumber;
export const asn1ContextConstructedTag = (tagNumber: number): number => 0xa0 + tagNumber;

export const OID = {
  // Digest algorithms
  SHA256: "2.16.840.1.101.3.4.2.1",
  SHA384: "2.16.840.1.101.3.4.2.2",
  SHA512: "2.16.840.1.101.3.4.2.3",

  // Signature / key algorithms
  RSA_ENCRYPTION: "1.2.840.113549.1.1.1",
  SHA256_WITH_RSA: "1.2.840.113549.1.1.11",
  SHA384_WITH_RSA: "1.2.840.113549.1.1.12",
  SHA512_WITH_RSA: "1.2.840.113549.1.1.13",
  EC_PUBLIC_KEY: "1.2.840.10045.2.1",
  ECDSA_WITH_SHA256: "1.2.840.10045.4.3.2",
  ECDSA_WITH_SHA384: "1.2.840.10045.4.3.3",
  ECDSA_WITH_SHA512: "1.2.840.10045.4.3.4",

  // EC named curves
  PRIME256V1: "1.2.840.10045.3.1.7",
  SECP384R1: "1.3.132.0.34",
  SECP521R1: "1.3.132.0.35",

  // CMS / PKCS#7
  CMS_DATA: "1.2.840.113549.1.7.1",
  CMS_SIGNED_DATA: "1.2.840.113549.1.7.2",
  CONTENT_TYPE: "1.2.840.113549.1.9.3",
  MESSAGE_DIGEST: "1.2.840.113549.1.9.4",
  SIGNING_TIME: "1.2.840.113549.1.9.5",
  SIGNING_CERTIFICATE_V2: "1.2.840.113549.1.9.16.2.47",

  // X.500 Distinguished Name attributes
  COMMON_NAME: "2.5.4.3",
  COUNTRY_NAME: "2.5.4.6",
  LOCALITY_NAME: "2.5.4.7",
  STATE_NAME: "2.5.4.8",
  ORGANIZATION_NAME: "2.5.4.10",
  ORGANIZATIONAL_UNIT_NAME: "2.5.4.11",
} as const;

export interface DerNode {
  readonly tag: number;
  readonly constructed: boolean;
  readonly content: Uint8Array;
  readonly children?: ReadonlyArray<DerNode> | undefined;
  readonly raw?: Uint8Array | undefined;
}

export interface DecodedDerResult {
  readonly node: DerNode;
  readonly nextOffset: number;
}

export interface X509Certificate {
  readonly version: number;
  readonly serialNumber: Uint8Array;
  readonly signatureAlgorithmOid: string;
  readonly issuer: ReadonlyArray<readonly [string, string]>;
  readonly issuerDer: Uint8Array;
  readonly subject: ReadonlyArray<readonly [string, string]>;
  readonly subjectDer: Uint8Array;
  readonly commonName?: string | undefined;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly subjectPublicKeyInfoDer: Uint8Array;
  readonly tbsCertificateDer: Uint8Array;
}

export interface SelfSignedCertificateOptions {
  readonly commonName: string;
  readonly organization?: string | undefined;
  readonly country?: string | undefined;
  readonly keyPair: CryptoKeyPair;
  readonly serialNumber?: Uint8Array | bigint | number | undefined;
  readonly notBefore?: Date | undefined;
  readonly notAfter?: Date | undefined;
  readonly digestAlgorithm?: "SHA-256" | "SHA-384" | "SHA-512" | undefined;
}

const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
};

const compareBytesLex = (a: Uint8Array, b: Uint8Array): number => {
  const minLen = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < minLen; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) {
      return diff;
    }
  }
  return a.byteLength - b.byteLength;
};

export const encodeDerLength = (length: number): Uint8Array => {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error(`Invalid DER length: ${length}`);
  }
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: Array<number> = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
};

export const encodeDer = (node: DerNode): Uint8Array => {
  let content: Uint8Array;
  if (node.children !== undefined) {
    const encodedChildren = node.children.map((child) => encodeDer(child));
    if (node.tag === ASN1_TAG_SET) {
      encodedChildren.sort(compareBytesLex);
    }
    content = concatBytes(encodedChildren);
  } else {
    content = node.content;
  }

  const lengthBytes = encodeDerLength(content.byteLength);
  const out = new Uint8Array(1 + lengthBytes.byteLength + content.byteLength);
  out[0] = node.tag & 0xff;
  out.set(lengthBytes, 1);
  out.set(content, 1 + lengthBytes.byteLength);
  return out;
};

export const decodeDerAt = (bytes: Uint8Array, offset: number): DecodedDerResult => {
  if (offset < 0 || offset >= bytes.byteLength) {
    throw new Error(`DER offset ${offset} out of bounds (length ${bytes.byteLength})`);
  }

  const startOffset = offset;
  const tag = bytes[offset]!;
  let pos = offset + 1;

  if ((tag & 0x1f) === 0x1f) {
    // High-tag-number form: consume continuation bytes until MSB is 0
    let guard = 0;
    while (pos < bytes.byteLength) {
      const b = bytes[pos]!;
      pos += 1;
      guard += 1;
      if (guard > 8) {
        throw new Error(`DER high tag number too long at offset ${startOffset}`);
      }
      if ((b & 0x80) === 0) {
        break;
      }
    }
  }

  if (pos >= bytes.byteLength) {
    throw new Error(`Truncated DER length at offset ${pos}`);
  }

  const firstLenByte = bytes[pos]!;
  pos += 1;

  let length: number;
  if (firstLenByte < 0x80) {
    length = firstLenByte;
  } else {
    const numLenBytes = firstLenByte & 0x7f;
    if (numLenBytes === 0) {
      throw new Error(`Indefinite DER length not supported at offset ${pos - 1}`);
    }
    if (numLenBytes > 6 || pos + numLenBytes > bytes.byteLength) {
      throw new Error(`Invalid DER length octets at offset ${pos - 1}`);
    }
    length = 0;
    for (let i = 0; i < numLenBytes; i++) {
      length = length * 256 + bytes[pos]!;
      pos += 1;
    }
  }

  const endOffset = pos + length;
  if (endOffset > bytes.byteLength) {
    throw new Error(
      `Truncated DER value at offset ${startOffset}: expected ${length} bytes, only ${bytes.byteLength - pos} available`,
    );
  }

  const content = bytes.subarray(pos, endOffset);
  const raw = bytes.subarray(startOffset, endOffset);
  const constructed = (tag & 0x20) !== 0;

  if (!constructed) {
    return {
      node: { tag, constructed: false, content, raw },
      nextOffset: endOffset,
    };
  }

  const children: Array<DerNode> = [];
  let childOffset = pos;
  while (childOffset < endOffset) {
    const decoded = decodeDerAt(bytes, childOffset);
    children.push(decoded.node);
    childOffset = decoded.nextOffset;
  }

  if (childOffset !== endOffset) {
    throw new Error(`Constructed DER element at offset ${startOffset} overflowed bounds`);
  }

  return {
    node: { tag, constructed: true, content, children, raw },
    nextOffset: endOffset,
  };
};

export const decodeDer = (bytes: Uint8Array): DerNode => decodeDerAt(bytes, 0).node;

export const derBoolean = (value: boolean): DerNode => ({
  tag: ASN1_TAG_BOOLEAN,
  constructed: false,
  content: new Uint8Array([value ? 0xff : 0x00]),
});

const bigintToUnsignedBytes = (value: bigint): Uint8Array => {
  if (value === 0n) {
    return new Uint8Array([0]);
  }
  const bytes: Array<number> = [];
  let remaining = value;
  while (remaining > 0n) {
    bytes.unshift(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  return new Uint8Array(bytes);
};

export const derInteger = (value: number | bigint | Uint8Array): DerNode => {
  let bytes: Uint8Array;
  if (value instanceof Uint8Array) {
    let start = 0;
    while (start < value.byteLength - 1 && value[start] === 0) {
      start += 1;
    }
    const trimmed = value.byteLength === 0 ? new Uint8Array([0]) : value.subarray(start);
    if ((trimmed[0]! & 0x80) !== 0) {
      bytes = new Uint8Array(trimmed.byteLength + 1);
      bytes[0] = 0x00;
      bytes.set(trimmed, 1);
    } else {
      bytes = new Uint8Array(trimmed);
    }
  } else {
    const big = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
    if (big < 0n) {
      // Minimal two's complement representation for negative integers
      let bitLen = 8n;
      while (-(1n << (bitLen - 1n)) > big) {
        bitLen += 8n;
      }
      const twos = (1n << bitLen) + big;
      bytes = bigintToUnsignedBytes(twos);
    } else {
      const unsigned = bigintToUnsignedBytes(big);
      if ((unsigned[0]! & 0x80) !== 0) {
        bytes = new Uint8Array(unsigned.byteLength + 1);
        bytes[0] = 0x00;
        bytes.set(unsigned, 1);
      } else {
        bytes = unsigned;
      }
    }
  }

  return {
    tag: ASN1_TAG_INTEGER,
    constructed: false,
    content: bytes,
  };
};

export const decodeIntegerBytes = (node: DerNode): Uint8Array => {
  if (node.tag !== ASN1_TAG_INTEGER || node.content.byteLength === 0) {
    throw new Error(`Expected ASN.1 INTEGER, got tag 0x${node.tag.toString(16)}`);
  }
  if (node.content.byteLength > 1 && node.content[0] === 0x00) {
    return node.content.subarray(1);
  }
  return node.content;
};

export const decodeIntegerNumber = (node: DerNode): number => {
  if (node.tag !== ASN1_TAG_INTEGER || node.content.byteLength === 0) {
    throw new Error(`Expected ASN.1 INTEGER, got tag 0x${node.tag.toString(16)}`);
  }
  const negative = (node.content[0]! & 0x80) !== 0;
  let value = negative ? -1 : 0;
  for (const byte of node.content) {
    value = value * 256 + byte;
  }
  return value;
};

export const derBitString = (bytes: Uint8Array, unusedBits = 0): DerNode => {
  const content = new Uint8Array(bytes.byteLength + 1);
  content[0] = unusedBits & 0xff;
  content.set(bytes, 1);
  return {
    tag: ASN1_TAG_BIT_STRING,
    constructed: false,
    content,
  };
};

export const derOctetString = (bytes: Uint8Array): DerNode => ({
  tag: ASN1_TAG_OCTET_STRING,
  constructed: false,
  content: new Uint8Array(bytes),
});

export const derNull = (): DerNode => ({
  tag: ASN1_TAG_NULL,
  constructed: false,
  content: new Uint8Array(0),
});

const encodeBase128 = (value: number, out: Array<number>): void => {
  if (value < 0 || !Number.isInteger(value)) {
    throw new Error(`Invalid OID arc: ${value}`);
  }
  if (value === 0) {
    out.push(0);
    return;
  }
  const stack: Array<number> = [];
  let remaining = value;
  while (remaining > 0) {
    stack.push(remaining & 0x7f);
    remaining = Math.floor(remaining / 128);
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    out.push(i === 0 ? stack[i]! : stack[i]! | 0x80);
  }
};

export const encodeOid = (oid: string): Uint8Array => {
  const parts = oid.split(".").map((part) => {
    if (!/^\d+$/.test(part)) {
      throw new Error(`Invalid OID component "${part}" in "${oid}"`);
    }
    return Number.parseInt(part, 10);
  });
  if (parts.length < 2) {
    throw new Error(`OID must have at least two components: "${oid}"`);
  }
  const first = parts[0]!;
  const second = parts[1]!;
  if (first > 2 || (first < 2 && second >= 40)) {
    throw new Error(`Invalid OID root arcs: "${oid}"`);
  }
  const out: Array<number> = [];
  encodeBase128(first * 40 + second, out);
  for (let i = 2; i < parts.length; i++) {
    encodeBase128(parts[i]!, out);
  }
  return new Uint8Array(out);
};

export const decodeOid = (bytes: Uint8Array): string => {
  if (bytes.byteLength === 0) {
    throw new Error("Empty OID bytes");
  }
  const arcs: Array<number> = [];
  let value = 0;
  let inArc = false;

  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i]!;
    value = value * 128 + (b & 0x7f);
    inArc = true;
    if ((b & 0x80) === 0) {
      if (arcs.length === 0) {
        if (value < 40) {
          arcs.push(0, value);
        } else if (value < 80) {
          arcs.push(1, value - 40);
        } else {
          arcs.push(2, value - 80);
        }
      } else {
        arcs.push(value);
      }
      value = 0;
      inArc = false;
    }
  }

  if (inArc) {
    throw new Error("Truncated OID encoding");
  }

  return arcs.join(".");
};

export const derOid = (oid: string): DerNode => ({
  tag: ASN1_TAG_OID,
  constructed: false,
  content: encodeOid(oid),
});

export const derUtf8String = (value: string): DerNode => ({
  tag: ASN1_TAG_UTF8_STRING,
  constructed: false,
  content: textEncoder.encode(value),
});

export const derPrintableString = (value: string): DerNode => ({
  tag: ASN1_TAG_PRINTABLE_STRING,
  constructed: false,
  content: textEncoder.encode(value),
});

const pad2 = (n: number): string => String(n).padStart(2, "0");

export const derUtcTime = (date: Date): DerNode => {
  const yy = date.getUTCFullYear() % 100;
  const formatted =
    pad2(yy) +
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    "Z";
  return {
    tag: ASN1_TAG_UTC_TIME,
    constructed: false,
    content: textEncoder.encode(formatted),
  };
};

export const derGeneralizedTime = (date: Date): DerNode => {
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const formatted =
    yyyy +
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    "Z";
  return {
    tag: ASN1_TAG_GENERALIZED_TIME,
    constructed: false,
    content: textEncoder.encode(formatted),
  };
};

export const derTime = (date: Date): DerNode => {
  const year = date.getUTCFullYear();
  if (year >= 1950 && year <= 2049) {
    return derUtcTime(date);
  }
  return derGeneralizedTime(date);
};

export const decodeAsn1Time = (node: DerNode): Date => {
  const raw = textDecoder.decode(node.content);
  if (node.tag === ASN1_TAG_UTC_TIME) {
    const match = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(raw);
    if (match === null) {
      throw new Error(`Invalid UTCTime: "${raw}"`);
    }
    const yy = Number.parseInt(match[1]!, 10);
    const year = yy >= 50 ? 1900 + yy : 2000 + yy;
    return new Date(
      Date.UTC(
        year,
        Number.parseInt(match[2]!, 10) - 1,
        Number.parseInt(match[3]!, 10),
        Number.parseInt(match[4]!, 10),
        Number.parseInt(match[5]!, 10),
        Number.parseInt(match[6]!, 10),
      ),
    );
  }
  if (node.tag === ASN1_TAG_GENERALIZED_TIME) {
    const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z$/.exec(raw);
    if (match === null) {
      throw new Error(`Invalid GeneralizedTime: "${raw}"`);
    }
    return new Date(
      Date.UTC(
        Number.parseInt(match[1]!, 10),
        Number.parseInt(match[2]!, 10) - 1,
        Number.parseInt(match[3]!, 10),
        Number.parseInt(match[4]!, 10),
        Number.parseInt(match[5]!, 10),
        Number.parseInt(match[6]!, 10),
      ),
    );
  }
  throw new Error(`Expected UTCTime or GeneralizedTime, got tag 0x${node.tag.toString(16)}`);
};

export const decodeAsn1String = (node: DerNode): string => {
  if (node.tag === ASN1_TAG_BMP_STRING) {
    let out = "";
    for (let i = 0; i + 1 < node.content.byteLength; i += 2) {
      out += String.fromCharCode((node.content[i]! << 8) | node.content[i + 1]!);
    }
    return out;
  }
  return textDecoder.decode(node.content);
};

export const derSequence = (children: ReadonlyArray<DerNode>): DerNode => ({
  tag: ASN1_TAG_SEQUENCE,
  constructed: true,
  content: new Uint8Array(0),
  children,
});

export const derSet = (children: ReadonlyArray<DerNode>): DerNode => {
  const withEncoded = children.map((child) => ({
    child,
    encoded: encodeDer(child),
  }));
  withEncoded.sort((a, b) => compareBytesLex(a.encoded, b.encoded));
  return {
    tag: ASN1_TAG_SET,
    constructed: true,
    content: new Uint8Array(0),
    children: withEncoded.map((item) => item.child),
  };
};

export const derContext = (
  tagNumber: number,
  value: Uint8Array | ReadonlyArray<DerNode>,
  constructed?: boolean,
): DerNode => {
  if (value instanceof Uint8Array) {
    const isConstructed = constructed === true;
    return {
      tag: isConstructed
        ? asn1ContextConstructedTag(tagNumber)
        : asn1ContextPrimitiveTag(tagNumber),
      constructed: isConstructed,
      content: new Uint8Array(value),
    };
  }
  return {
    tag: asn1ContextConstructedTag(tagNumber),
    constructed: true,
    content: new Uint8Array(0),
    children: value,
  };
};

export const ecdsaRawToDer = (raw: Uint8Array): Uint8Array => {
  if (raw.byteLength === 0 || raw.byteLength % 2 !== 0) {
    throw new Error(`Invalid raw ECDSA signature length: ${raw.byteLength}`);
  }
  const half = raw.byteLength / 2;
  const r = raw.subarray(0, half);
  const s = raw.subarray(half);
  return encodeDer(derSequence([derInteger(r), derInteger(s)]));
};

export const ecdsaDerToRaw = (der: Uint8Array, componentLength: number): Uint8Array => {
  const seq = decodeDer(der);
  if (seq.tag !== ASN1_TAG_SEQUENCE || seq.children === undefined || seq.children.length !== 2) {
    throw new Error("Invalid DER ECDSA signature: expected SEQUENCE of 2 INTEGERs");
  }
  const rBytes = decodeIntegerBytes(seq.children[0]!);
  const sBytes = decodeIntegerBytes(seq.children[1]!);
  if (rBytes.byteLength > componentLength || sBytes.byteLength > componentLength) {
    throw new Error(
      `ECDSA signature component exceeds ${componentLength} bytes (r=${rBytes.byteLength}, s=${sBytes.byteLength})`,
    );
  }
  const out = new Uint8Array(componentLength * 2);
  out.set(rBytes, componentLength - rBytes.byteLength);
  out.set(sBytes, componentLength * 2 - sBytes.byteLength);
  return out;
};

const parseDistinguishedName = (nameNode: DerNode): ReadonlyArray<readonly [string, string]> => {
  if (nameNode.tag !== ASN1_TAG_SEQUENCE || nameNode.children === undefined) {
    throw new Error("Invalid X.509 Name: expected SEQUENCE");
  }
  const attrs: Array<readonly [string, string]> = [];
  for (const rdn of nameNode.children) {
    if (rdn.tag !== ASN1_TAG_SET || rdn.children === undefined) {
      continue;
    }
    for (const atv of rdn.children) {
      if (atv.tag !== ASN1_TAG_SEQUENCE || atv.children === undefined || atv.children.length < 2) {
        continue;
      }
      const oidNode = atv.children[0]!;
      const valueNode = atv.children[1]!;
      if (oidNode.tag === ASN1_TAG_OID) {
        attrs.push([decodeOid(oidNode.content), decodeAsn1String(valueNode)]);
      }
    }
  }
  return attrs;
};

export const parseX509Certificate = (der: Uint8Array): X509Certificate => {
  const certSeq = decodeDer(der);
  if (
    certSeq.tag !== ASN1_TAG_SEQUENCE ||
    certSeq.children === undefined ||
    certSeq.children.length < 3
  ) {
    throw new Error("Invalid X.509 certificate: expected top-level SEQUENCE of 3 elements");
  }

  const tbs = certSeq.children[0]!;
  const sigAlgSeq = certSeq.children[1]!;
  if (tbs.tag !== ASN1_TAG_SEQUENCE || tbs.children === undefined) {
    throw new Error("Invalid X.509 TBSCertificate: expected SEQUENCE");
  }
  if (
    sigAlgSeq.tag !== ASN1_TAG_SEQUENCE ||
    sigAlgSeq.children === undefined ||
    sigAlgSeq.children.length === 0 ||
    sigAlgSeq.children[0]!.tag !== ASN1_TAG_OID
  ) {
    throw new Error("Invalid X.509 signatureAlgorithm");
  }

  const signatureAlgorithmOid = decodeOid(sigAlgSeq.children[0]!.content);

  let idx = 0;
  let version = 1;
  const firstChild = tbs.children[0];
  if (
    firstChild !== undefined &&
    firstChild.tag === asn1ContextConstructedTag(0) &&
    firstChild.children !== undefined &&
    firstChild.children.length > 0
  ) {
    version = decodeIntegerNumber(firstChild.children[0]!) + 1;
    idx = 1;
  }

  const serialNode = tbs.children[idx];
  const issuerNode = tbs.children[idx + 2];
  const validityNode = tbs.children[idx + 3];
  const subjectNode = tbs.children[idx + 4];
  const spkiNode = tbs.children[idx + 5];

  if (
    serialNode === undefined ||
    issuerNode === undefined ||
    validityNode === undefined ||
    subjectNode === undefined ||
    spkiNode === undefined
  ) {
    throw new Error("Truncated X.509 TBSCertificate fields");
  }

  if (
    validityNode.tag !== ASN1_TAG_SEQUENCE ||
    validityNode.children === undefined ||
    validityNode.children.length < 2
  ) {
    throw new Error("Invalid X.509 Validity sequence");
  }

  const serialNumber = new Uint8Array(decodeIntegerBytes(serialNode));
  const issuer = parseDistinguishedName(issuerNode);
  const subject = parseDistinguishedName(subjectNode);
  const notBefore = decodeAsn1Time(validityNode.children[0]!);
  const notAfter = decodeAsn1Time(validityNode.children[1]!);

  const cnEntry = subject.find(([oid]) => oid === OID.COMMON_NAME);

  return {
    version,
    serialNumber,
    signatureAlgorithmOid,
    issuer,
    issuerDer: new Uint8Array(issuerNode.raw ?? encodeDer(issuerNode)),
    subject,
    subjectDer: new Uint8Array(subjectNode.raw ?? encodeDer(subjectNode)),
    commonName: cnEntry?.[1],
    notBefore,
    notAfter,
    subjectPublicKeyInfoDer: new Uint8Array(spkiNode.raw ?? encodeDer(spkiNode)),
    tbsCertificateDer: new Uint8Array(tbs.raw ?? encodeDer(tbs)),
  };
};

const buildDistinguishedName = (options: {
  readonly commonName: string;
  readonly organization?: string | undefined;
  readonly country?: string | undefined;
}): DerNode => {
  const rdns: Array<DerNode> = [];
  if (options.country !== undefined) {
    rdns.push(
      derSet([derSequence([derOid(OID.COUNTRY_NAME), derPrintableString(options.country)])]),
    );
  }
  if (options.organization !== undefined) {
    rdns.push(
      derSet([derSequence([derOid(OID.ORGANIZATION_NAME), derUtf8String(options.organization)])]),
    );
  }
  rdns.push(derSet([derSequence([derOid(OID.COMMON_NAME), derUtf8String(options.commonName)])]));
  return derSequence(rdns);
};

const getCertSignatureAlgNode = (
  keyAlgorithmName: string,
  digestAlgorithm: "SHA-256" | "SHA-384" | "SHA-512",
): { readonly node: DerNode; readonly isEcdsa: boolean } => {
  if (keyAlgorithmName === "ECDSA") {
    const oid =
      digestAlgorithm === "SHA-384"
        ? OID.ECDSA_WITH_SHA384
        : digestAlgorithm === "SHA-512"
          ? OID.ECDSA_WITH_SHA512
          : OID.ECDSA_WITH_SHA256;
    return { node: derSequence([derOid(oid)]), isEcdsa: true };
  }
  if (keyAlgorithmName === "RSASSA-PKCS1-v1_5") {
    const oid =
      digestAlgorithm === "SHA-384"
        ? OID.SHA384_WITH_RSA
        : digestAlgorithm === "SHA-512"
          ? OID.SHA512_WITH_RSA
          : OID.SHA256_WITH_RSA;
    return { node: derSequence([derOid(oid), derNull()]), isEcdsa: false };
  }
  throw new Error(`Unsupported key algorithm for self-signed certificate: ${keyAlgorithmName}`);
};

export const createSelfSignedCertificate = async (
  options: SelfSignedCertificateOptions,
): Promise<Uint8Array> => {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    throw new Error("Web Crypto API (crypto.subtle) is not available");
  }

  const digestAlgorithm = options.digestAlgorithm ?? "SHA-256";
  const keyAlgName = options.keyPair.privateKey.algorithm.name;
  const { node: sigAlgNode, isEcdsa } = getCertSignatureAlgNode(keyAlgName, digestAlgorithm);

  const spkiBuffer = await subtle.exportKey("spki", options.keyPair.publicKey);
  const spkiNode = decodeDer(new Uint8Array(spkiBuffer));

  const now = options.notBefore ?? new Date();
  const notAfter = options.notAfter ?? new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  let serial: Uint8Array | bigint | number;
  if (options.serialNumber !== undefined) {
    serial = options.serialNumber;
  } else {
    const randomBytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(randomBytes);
    randomBytes[0] = randomBytes[0]! & 0x7f; // ensure positive
    if (randomBytes[0] === 0) {
      randomBytes[0] = 1;
    }
    serial = randomBytes;
  }

  const nameNode = buildDistinguishedName({
    commonName: options.commonName,
    organization: options.organization,
    country: options.country,
  });

  const tbsCertificate = derSequence([
    derContext(0, [derInteger(2)]), // v3
    derInteger(serial),
    sigAlgNode,
    nameNode, // issuer
    derSequence([derTime(now), derTime(notAfter)]),
    nameNode, // subject
    spkiNode,
  ]);

  const tbsDer = encodeDer(tbsCertificate);

  const rawSigBuffer = isEcdsa
    ? await subtle.sign(
        { name: "ECDSA", hash: { name: digestAlgorithm } },
        options.keyPair.privateKey,
        tbsDer as BufferSource,
      )
    : await subtle.sign(
        { name: "RSASSA-PKCS1-v1_5" },
        options.keyPair.privateKey,
        tbsDer as BufferSource,
      );

  const rawSig = new Uint8Array(rawSigBuffer);
  const signatureBytes = isEcdsa ? ecdsaRawToDer(rawSig) : rawSig;

  const cert = derSequence([tbsCertificate, sigAlgNode, derBitString(signatureBytes, 0)]);
  return encodeDer(cert);
};
