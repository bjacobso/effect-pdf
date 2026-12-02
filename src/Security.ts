import { Effect } from "effect";
import { getCrypto, type PdfCryptoService } from "./Crypto.js";
import { PdfEncryptedError } from "./Diagnostic.js";
import {
  type PdfDict,
  type PdfObject,
  pdfBool,
  pdfDict,
  pdfHexString,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
} from "./Object.js";

export interface PdfPermissions {
  readonly print: boolean;
  readonly modify: boolean;
  readonly copy: boolean;
  readonly annotate: boolean;
  readonly fillForms: boolean;
  readonly extractAccessibility: boolean;
  readonly assemble: boolean;
  readonly printHighRes: boolean;
}

export type EncryptionAlgorithm = "RC4-40" | "RC4-128" | "AES-128" | "AES-256";

export interface EncryptionOptions {
  readonly userPassword?: string | undefined;
  readonly ownerPassword?: string | undefined;
  readonly algorithm?: EncryptionAlgorithm | undefined;
  readonly permissions?: Partial<PdfPermissions> | undefined;
  readonly encryptMetadata?: boolean | undefined;
}

export interface SecurityContext {
  readonly algorithm: EncryptionAlgorithm;
  readonly version: number;
  readonly revision: number;
  readonly fileKey: Uint8Array;
  readonly encryptMetadata: boolean;
  readonly permissions: PdfPermissions;
  readonly encryptDict: PdfDict;
  readonly fileId: Uint8Array;
}

export const DEFAULT_PERMISSIONS: PdfPermissions = {
  print: true,
  modify: true,
  copy: true,
  annotate: true,
  fillForms: true,
  extractAccessibility: true,
  assemble: true,
  printHighRes: true,
};

// ISO 32000-1 §7.6.3.3 Algorithm 2: 32-byte standard password padding string
const PDF_PASSWORD_PADDING = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);

// ISO 32000-1 §7.6.2 Algorithm 1: AES-128 per-object key salt ("sAlT")
const AES_SALT = new Uint8Array([0x73, 0x41, 0x6c, 0x54]);

const ZERO_IV = new Uint8Array(16);
const EMPTY_BYTES = new Uint8Array(0);
const textEncoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Permissions bitflag encoding / decoding (ISO 32000-1 Table 22)
// ---------------------------------------------------------------------------

const resolvePermissions = (permissions?: Partial<PdfPermissions>): PdfPermissions => ({
  print: permissions?.print ?? DEFAULT_PERMISSIONS.print,
  modify: permissions?.modify ?? DEFAULT_PERMISSIONS.modify,
  copy: permissions?.copy ?? DEFAULT_PERMISSIONS.copy,
  annotate: permissions?.annotate ?? DEFAULT_PERMISSIONS.annotate,
  fillForms: permissions?.fillForms ?? DEFAULT_PERMISSIONS.fillForms,
  extractAccessibility:
    permissions?.extractAccessibility ?? DEFAULT_PERMISSIONS.extractAccessibility,
  assemble: permissions?.assemble ?? DEFAULT_PERMISSIONS.assemble,
  printHighRes: permissions?.printHighRes ?? DEFAULT_PERMISSIONS.printHighRes,
});

export const encodePermissions = (permissions?: Partial<PdfPermissions>): number => {
  const p = resolvePermissions(permissions);
  // Bits 7-8 (0xC0) and bits 13-32 (0xFFFFF000) are reserved and must be 1; bits 1-2 must be 0.
  let bits = 0xfffff0c0;
  if (p.print) bits |= 1 << 2;
  if (p.modify) bits |= 1 << 3;
  if (p.copy) bits |= 1 << 4;
  if (p.annotate) bits |= 1 << 5;
  if (p.fillForms) bits |= 1 << 8;
  if (p.extractAccessibility) bits |= 1 << 9;
  if (p.assemble) bits |= 1 << 10;
  if (p.printHighRes) bits |= 1 << 11;
  return bits | 0;
};

export const decodePermissions = (p: number): PdfPermissions => ({
  print: (p & (1 << 2)) !== 0,
  modify: (p & (1 << 3)) !== 0,
  copy: (p & (1 << 4)) !== 0,
  annotate: (p & (1 << 5)) !== 0,
  fillForms: (p & (1 << 8)) !== 0,
  extractAccessibility: (p & (1 << 9)) !== 0,
  assemble: (p & (1 << 10)) !== 0,
  printHighRes: (p & (1 << 11)) !== 0,
});

// ---------------------------------------------------------------------------
// Byte & string utilities
// ---------------------------------------------------------------------------

const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
};

const uint32LE = (value: number): Uint8Array =>
  new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);

const xorKeyWithByte = (key: Uint8Array, byteVal: number): Uint8Array => {
  const out = new Uint8Array(key.byteLength);
  for (let i = 0; i < key.byteLength; i++) {
    out[i] = key[i]! ^ byteVal;
  }
  return out;
};

const padPasswordV1ToV4 = (password: string): Uint8Array => {
  const out = new Uint8Array(32);
  const len = Math.min(password.length, 32);
  for (let i = 0; i < len; i++) {
    out[i] = password.charCodeAt(i) & 0xff;
  }
  if (len < 32) {
    out.set(PDF_PASSWORD_PADDING.subarray(0, 32 - len), len);
  }
  return out;
};

const encodePasswordV5 = (password: string): Uint8Array => {
  const utf8 = textEncoder.encode(password);
  return utf8.byteLength > 127 ? utf8.subarray(0, 127) : utf8;
};

const stringToPdfBytes = (value: string): Uint8Array => {
  let needsUtf16Be = false;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0xff) {
      needsUtf16Be = true;
      break;
    }
  }
  if (!needsUtf16Be) {
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      bytes[i] = value.charCodeAt(i);
    }
    return bytes;
  }
  const bytes = new Uint8Array(2 + value.length * 2);
  bytes[0] = 0xfe;
  bytes[1] = 0xff;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    bytes[2 + i * 2] = (code >> 8) & 0xff;
    bytes[2 + i * 2 + 1] = code & 0xff;
  }
  return bytes;
};

const bytesToLatin1 = (bytes: Uint8Array): string => {
  let out = "";
  const chunkSize = 8192;
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, bytes.byteLength);
    let part = "";
    for (let i = offset; i < end; i++) {
      part += String.fromCharCode(bytes[i]!);
    }
    out += part;
  }
  return out;
};

const latin1ToBytes = (value: string): Uint8Array => {
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    bytes[i] = value.charCodeAt(i) & 0xff;
  }
  return bytes;
};

const pdfBytesToString = (bytes: Uint8Array): string => {
  if (
    bytes.byteLength >= 2 &&
    bytes[0] === 0xfe &&
    bytes[1] === 0xff &&
    bytes.byteLength % 2 === 0
  ) {
    let out = "";
    for (let i = 2; i < bytes.byteLength; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  return bytesToLatin1(bytes);
};

const extractBytes = (obj: PdfObject | undefined): Uint8Array | undefined => {
  if (obj === undefined) {
    return undefined;
  }
  if (obj._tag === "PdfHexString") {
    return obj.bytes;
  }
  if (obj._tag === "PdfString") {
    return latin1ToBytes(obj.value);
  }
  return undefined;
};

const extractNumber = (obj: PdfObject | undefined): number | undefined =>
  obj !== undefined && obj._tag === "PdfNumber" ? obj.value : undefined;

const extractName = (obj: PdfObject | undefined): string | undefined =>
  obj !== undefined && obj._tag === "PdfName" ? obj.value : undefined;

const extractBool = (obj: PdfObject | undefined): boolean | undefined =>
  obj !== undefined && obj._tag === "PdfBool" ? obj.value : undefined;

// ---------------------------------------------------------------------------
// Standard Security Handler V=1..4 / R=2..4 (ISO 32000-1 §7.6.3)
// ---------------------------------------------------------------------------

const computeOwnerKeyV1ToV4 = (
  crypto: PdfCryptoService,
  ownerPassword: string,
  revision: number,
  keyLengthBytes: number,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    let hash = yield* crypto.md5(padPasswordV1ToV4(ownerPassword));
    if (revision >= 3) {
      for (let i = 0; i < 50; i++) {
        hash = yield* crypto.md5(hash);
      }
    }
    return hash.subarray(0, keyLengthBytes);
  });

const computeOValueV1ToV4 = (
  crypto: PdfCryptoService,
  userPassword: string,
  ownerPassword: string,
  revision: number,
  keyLengthBytes: number,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const rc4Key = yield* computeOwnerKeyV1ToV4(crypto, ownerPassword, revision, keyLengthBytes);
    let o = yield* crypto.rc4(rc4Key, padPasswordV1ToV4(userPassword));
    if (revision >= 3) {
      for (let i = 1; i <= 19; i++) {
        o = yield* crypto.rc4(xorKeyWithByte(rc4Key, i), o);
      }
    }
    return o;
  });

const computeFileKeyV1ToV4 = (
  crypto: PdfCryptoService,
  paddedUserPassword: Uint8Array,
  oValue: Uint8Array,
  pValue: number,
  fileId: Uint8Array,
  revision: number,
  keyLengthBytes: number,
  encryptMetadata: boolean,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const parts: Array<Uint8Array> = [paddedUserPassword, oValue, uint32LE(pValue), fileId];
    if (revision >= 4 && !encryptMetadata) {
      parts.push(new Uint8Array([0xff, 0xff, 0xff, 0xff]));
    }
    let hash = yield* crypto.md5(concatBytes(parts));
    if (revision >= 3) {
      for (let i = 0; i < 50; i++) {
        hash = yield* crypto.md5(hash.subarray(0, keyLengthBytes));
      }
    }
    return hash.subarray(0, keyLengthBytes);
  });

const computeUValueV1ToV4 = (
  crypto: PdfCryptoService,
  fileKey: Uint8Array,
  fileId: Uint8Array,
  revision: number,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    if (revision === 2) {
      return yield* crypto.rc4(fileKey, PDF_PASSWORD_PADDING);
    }
    const hash = yield* crypto.md5(concatBytes([PDF_PASSWORD_PADDING, fileId]));
    let uPrefix = yield* crypto.rc4(fileKey, hash);
    for (let i = 1; i <= 19; i++) {
      uPrefix = yield* crypto.rc4(xorKeyWithByte(fileKey, i), uPrefix);
    }
    const padding = yield* crypto.randomBytes(16);
    return concatBytes([uPrefix, padding]);
  });

const verifyUserPasswordV1ToV4 = (
  crypto: PdfCryptoService,
  paddedUserPassword: Uint8Array,
  oValue: Uint8Array,
  uValue: Uint8Array,
  pValue: number,
  fileId: Uint8Array,
  revision: number,
  keyLengthBytes: number,
  encryptMetadata: boolean,
): Effect.Effect<Uint8Array | undefined, PdfEncryptedError> =>
  Effect.gen(function* () {
    const fileKey = yield* computeFileKeyV1ToV4(
      crypto,
      paddedUserPassword,
      oValue,
      pValue,
      fileId,
      revision,
      keyLengthBytes,
      encryptMetadata,
    );

    if (revision === 2) {
      const expectedU = yield* crypto.rc4(fileKey, PDF_PASSWORD_PADDING);
      return bytesEqual(expectedU, uValue.subarray(0, 32)) ? fileKey : undefined;
    }

    const hash = yield* crypto.md5(concatBytes([PDF_PASSWORD_PADDING, fileId]));
    let expectedPrefix = yield* crypto.rc4(fileKey, hash);
    for (let i = 1; i <= 19; i++) {
      expectedPrefix = yield* crypto.rc4(xorKeyWithByte(fileKey, i), expectedPrefix);
    }
    return bytesEqual(expectedPrefix, uValue.subarray(0, 16)) ? fileKey : undefined;
  });

const verifyOwnerPasswordV1ToV4 = (
  crypto: PdfCryptoService,
  ownerPassword: string,
  oValue: Uint8Array,
  uValue: Uint8Array,
  pValue: number,
  fileId: Uint8Array,
  revision: number,
  keyLengthBytes: number,
  encryptMetadata: boolean,
): Effect.Effect<Uint8Array | undefined, PdfEncryptedError> =>
  Effect.gen(function* () {
    const rc4Key = yield* computeOwnerKeyV1ToV4(crypto, ownerPassword, revision, keyLengthBytes);
    let recoveredPaddedUser = oValue;
    if (revision === 2) {
      recoveredPaddedUser = yield* crypto.rc4(rc4Key, oValue);
    } else {
      for (let i = 19; i >= 0; i--) {
        recoveredPaddedUser = yield* crypto.rc4(xorKeyWithByte(rc4Key, i), recoveredPaddedUser);
      }
    }
    return yield* verifyUserPasswordV1ToV4(
      crypto,
      recoveredPaddedUser,
      oValue,
      uValue,
      pValue,
      fileId,
      revision,
      keyLengthBytes,
      encryptMetadata,
    );
  });

// ---------------------------------------------------------------------------
// Standard Security Handler V=5 / R=5 & R=6 (ISO 32000-2 §7.6.4)
// ---------------------------------------------------------------------------

const hashR5 = (
  crypto: PdfCryptoService,
  passwordBytes: Uint8Array,
  salt8: Uint8Array,
  uBytes: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  crypto.sha256(concatBytes([passwordBytes, salt8, uBytes]));

// ISO 32000-2 §7.6.4.3.3 Algorithm 2.A (iterative KDF for R=6)
const hashR6Algorithm2A = (
  crypto: PdfCryptoService,
  passwordBytes: Uint8Array,
  salt8: Uint8Array,
  uBytes: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    let k = yield* crypto.sha256(concatBytes([passwordBytes, salt8, uBytes]));

    let round = 0;
    for (;;) {
      const unitLen = passwordBytes.byteLength + k.byteLength + uBytes.byteLength;
      const k1 = new Uint8Array(unitLen * 64);
      const unit = concatBytes([passwordBytes, k, uBytes]);
      for (let i = 0; i < 64; i++) {
        k1.set(unit, i * unitLen);
      }

      const e = yield* crypto.aesCbcEncrypt(k.subarray(0, 16), k.subarray(16, 32), k1, false);

      // Big-endian 128-bit integer E[0..15] mod 3 === (sum of bytes E[0..15]) mod 3
      // because 256 ≡ 1 (mod 3).
      let byteSum = 0;
      for (let i = 0; i < 16; i++) {
        byteSum += e[i]!;
      }
      const rem = byteSum % 3;
      if (rem === 0) {
        k = yield* crypto.sha256(e);
      } else if (rem === 1) {
        k = yield* crypto.sha384(e);
      } else {
        k = yield* crypto.sha512(e);
      }

      round += 1;
      if (round >= 64 && e[e.byteLength - 1]! <= round - 32) {
        break;
      }
    }

    return k.subarray(0, 32);
  });

const computePermsR6 = (
  crypto: PdfCryptoService,
  fileKey: Uint8Array,
  pValue: number,
  encryptMetadata: boolean,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const block = new Uint8Array(16);
    block.set(uint32LE(pValue), 0);
    block[4] = 0xff;
    block[5] = 0xff;
    block[6] = 0xff;
    block[7] = 0xff;
    block[8] = encryptMetadata ? 0x54 : 0x46; // 'T' or 'F'
    block[9] = 0x61; // 'a'
    block[10] = 0x64; // 'd'
    block[11] = 0x62; // 'b'
    const rand = yield* crypto.randomBytes(4);
    block.set(rand, 12);
    return yield* crypto.aesEcbEncrypt(fileKey, block);
  });

const verifyPermsR6 = (
  crypto: PdfCryptoService,
  fileKey: Uint8Array,
  permsEncrypted: Uint8Array,
  expectedP: number,
  expectedEncryptMetadata: boolean,
  version: number,
  revision: number,
): Effect.Effect<void, PdfEncryptedError> =>
  Effect.gen(function* () {
    if (permsEncrypted.byteLength !== 16) {
      return yield* Effect.fail(
        new PdfEncryptedError({
          message: `Invalid /Perms length: expected 16 bytes, got ${permsEncrypted.byteLength}`,
          filter: "Standard",
          version,
          revision,
        }),
      );
    }
    const decrypted = yield* crypto.aesCbcDecrypt(fileKey, ZERO_IV, permsEncrypted, false);
    if (decrypted[9] !== 0x61 || decrypted[10] !== 0x64 || decrypted[11] !== 0x62) {
      return yield* Effect.fail(
        new PdfEncryptedError({
          message: "Failed to verify /Perms integrity tag",
          filter: "Standard",
          version,
          revision,
        }),
      );
    }
    const expectedPBytes = uint32LE(expectedP);
    if (!bytesEqual(decrypted.subarray(0, 4), expectedPBytes)) {
      return yield* Effect.fail(
        new PdfEncryptedError({
          message: "Permissions mismatch between /P and /Perms",
          filter: "Standard",
          version,
          revision,
        }),
      );
    }
    const expectedMetaByte = expectedEncryptMetadata ? 0x54 : 0x46;
    if (decrypted[8] !== expectedMetaByte) {
      return yield* Effect.fail(
        new PdfEncryptedError({
          message: "EncryptMetadata mismatch between /Encrypt dictionary and /Perms",
          filter: "Standard",
          version,
          revision,
        }),
      );
    }
  });

// ---------------------------------------------------------------------------
// Public API: createSecurityContext
// ---------------------------------------------------------------------------

export const createSecurityContext = (
  options: EncryptionOptions,
  fileId: Uint8Array,
): Effect.Effect<SecurityContext, PdfEncryptedError> =>
  Effect.gen(function* () {
    const crypto = yield* getCrypto;
    const algorithm: EncryptionAlgorithm = options.algorithm ?? "AES-256";
    const userPassword = options.userPassword ?? "";
    const ownerPassword = options.ownerPassword ?? userPassword;
    const encryptMetadata = options.encryptMetadata ?? true;
    const permissions = resolvePermissions(options.permissions);
    const pValue = encodePermissions(permissions);
    const fileIdCopy = new Uint8Array(fileId);

    if (algorithm === "AES-256") {
      const version = 5;
      const revision = 6;
      const fileKey = yield* crypto.randomBytes(32);

      const userPwdBytes = encodePasswordV5(userPassword);
      const ownerPwdBytes = encodePasswordV5(ownerPassword);

      const uValidationSalt = yield* crypto.randomBytes(8);
      const uKeySalt = yield* crypto.randomBytes(8);
      const uHash = yield* hashR6Algorithm2A(crypto, userPwdBytes, uValidationSalt, EMPTY_BYTES);
      const uValue = concatBytes([uHash, uValidationSalt, uKeySalt]);

      const ueKey = yield* hashR6Algorithm2A(crypto, userPwdBytes, uKeySalt, EMPTY_BYTES);
      const ueValue = yield* crypto.aesCbcEncrypt(ueKey, ZERO_IV, fileKey, false);

      const oValidationSalt = yield* crypto.randomBytes(8);
      const oKeySalt = yield* crypto.randomBytes(8);
      const oHash = yield* hashR6Algorithm2A(crypto, ownerPwdBytes, oValidationSalt, uValue);
      const oValue = concatBytes([oHash, oValidationSalt, oKeySalt]);

      const oeKey = yield* hashR6Algorithm2A(crypto, ownerPwdBytes, oKeySalt, uValue);
      const oeValue = yield* crypto.aesCbcEncrypt(oeKey, ZERO_IV, fileKey, false);

      const permsValue = yield* computePermsR6(crypto, fileKey, pValue, encryptMetadata);

      const stdCf = pdfDict([
        ["AuthEvent", pdfName("DocOpen")],
        ["CFM", pdfName("AESV3")],
        ["Length", pdfNumber(32)],
      ]);

      const encryptDict = pdfDict([
        ["Filter", pdfName("Standard")],
        ["V", pdfNumber(version)],
        ["R", pdfNumber(revision)],
        ["Length", pdfNumber(256)],
        ["P", pdfNumber(pValue)],
        ["EncryptMetadata", pdfBool(encryptMetadata)],
        ["U", pdfHexString(uValue)],
        ["UE", pdfHexString(ueValue)],
        ["O", pdfHexString(oValue)],
        ["OE", pdfHexString(oeValue)],
        ["Perms", pdfHexString(permsValue)],
        ["CF", pdfDict([["StdCF", stdCf]])],
        ["StmF", pdfName("StdCF")],
        ["StrF", pdfName("StdCF")],
      ]);

      return {
        algorithm,
        version,
        revision,
        fileKey,
        encryptMetadata,
        permissions,
        encryptDict,
        fileId: fileIdCopy,
      };
    }

    // V=1/R=2 (RC4-40), V=2/R=3 (RC4-128), V=4/R=4 (AES-128)
    const version = algorithm === "RC4-40" ? 1 : algorithm === "RC4-128" ? 2 : 4;
    const revision = algorithm === "RC4-40" ? 2 : algorithm === "RC4-128" ? 3 : 4;
    const keyLengthBits = algorithm === "RC4-40" ? 40 : 128;
    const keyLengthBytes = keyLengthBits / 8;

    const oValue = yield* computeOValueV1ToV4(
      crypto,
      userPassword,
      ownerPassword,
      revision,
      keyLengthBytes,
    );
    const fileKey = yield* computeFileKeyV1ToV4(
      crypto,
      padPasswordV1ToV4(userPassword),
      oValue,
      pValue,
      fileIdCopy,
      revision,
      keyLengthBytes,
      encryptMetadata,
    );
    const uValue = yield* computeUValueV1ToV4(crypto, fileKey, fileIdCopy, revision);

    const dictEntries: Array<readonly [string, PdfObject]> = [
      ["Filter", pdfName("Standard")],
      ["V", pdfNumber(version)],
      ["R", pdfNumber(revision)],
      ["Length", pdfNumber(keyLengthBits)],
      ["P", pdfNumber(pValue)],
      ["O", pdfHexString(oValue)],
      ["U", pdfHexString(uValue)],
    ];

    if (algorithm === "AES-128") {
      const stdCf = pdfDict([
        ["AuthEvent", pdfName("DocOpen")],
        ["CFM", pdfName("AESV2")],
        ["Length", pdfNumber(16)],
      ]);
      dictEntries.push(
        ["EncryptMetadata", pdfBool(encryptMetadata)],
        ["CF", pdfDict([["StdCF", stdCf]])],
        ["StmF", pdfName("StdCF")],
        ["StrF", pdfName("StdCF")],
      );
    }

    return {
      algorithm,
      version,
      revision,
      fileKey,
      encryptMetadata: algorithm === "AES-128" ? encryptMetadata : true,
      permissions,
      encryptDict: pdfDict(dictEntries),
      fileId: fileIdCopy,
    };
  });

// ---------------------------------------------------------------------------
// Public API: authenticateEncryptDict
// ---------------------------------------------------------------------------

const detectV4Algorithm = (encryptDict: PdfDict): EncryptionAlgorithm => {
  const cfObj = encryptDict.entries.get("CF");
  const stmFName = extractName(encryptDict.entries.get("StmF")) ?? "StdCF";
  if (cfObj !== undefined && cfObj._tag === "PdfDict") {
    const filterObj = cfObj.entries.get(stmFName);
    if (filterObj !== undefined && filterObj._tag === "PdfDict") {
      const cfm = extractName(filterObj.entries.get("CFM"));
      if (cfm === "V2") {
        return "RC4-128";
      }
      if (cfm === "AESV2") {
        return "AES-128";
      }
    }
  }
  return "AES-128";
};

export const authenticateEncryptDict = (
  encryptDict: PdfDict,
  fileId: Uint8Array,
  password = "",
): Effect.Effect<SecurityContext, PdfEncryptedError> =>
  Effect.gen(function* () {
    const crypto = yield* getCrypto;
    const filter = extractName(encryptDict.entries.get("Filter"));
    const version = extractNumber(encryptDict.entries.get("V"));
    const revision = extractNumber(encryptDict.entries.get("R"));
    const pValue = extractNumber(encryptDict.entries.get("P"));

    if (filter !== "Standard") {
      return yield* Effect.fail(
        new PdfEncryptedError({
          message: `Unsupported PDF encryption filter: ${filter ?? "missing"}`,
          filter,
          version,
          revision,
        }),
      );
    }

    if (version === undefined || revision === undefined || pValue === undefined) {
      return yield* Effect.fail(
        new PdfEncryptedError({
          message: "Invalid /Encrypt dictionary: missing /V, /R, or /P",
          filter,
          version,
          revision,
        }),
      );
    }

    const encryptMetadata = extractBool(encryptDict.entries.get("EncryptMetadata")) ?? true;
    const permissions = decodePermissions(pValue);
    const fileIdCopy = new Uint8Array(fileId);

    // V=5 / R=5 or R=6 (AES-256)
    if (version === 5 && (revision === 5 || revision === 6)) {
      const uValue = extractBytes(encryptDict.entries.get("U"));
      const ueValue = extractBytes(encryptDict.entries.get("UE"));
      const oValue = extractBytes(encryptDict.entries.get("O"));
      const oeValue = extractBytes(encryptDict.entries.get("OE"));
      const permsValue = extractBytes(encryptDict.entries.get("Perms"));

      if (
        uValue === undefined ||
        uValue.byteLength < 48 ||
        ueValue === undefined ||
        ueValue.byteLength !== 32 ||
        oValue === undefined ||
        oValue.byteLength < 48 ||
        oeValue === undefined ||
        oeValue.byteLength !== 32
      ) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: "Invalid V=5 /Encrypt dictionary: missing or malformed /U, /UE, /O, or /OE",
            filter,
            version,
            revision,
          }),
        );
      }

      const hashFn = revision === 5 ? hashR5 : hashR6Algorithm2A;
      const pwdBytes = encodePasswordV5(password);
      const u48 = uValue.subarray(0, 48);

      let fileKey: Uint8Array | undefined;

      // Try user password
      const uValidationSalt = u48.subarray(32, 40);
      const uKeySalt = u48.subarray(40, 48);
      const computedU = yield* hashFn(crypto, pwdBytes, uValidationSalt, EMPTY_BYTES);
      if (bytesEqual(computedU, u48.subarray(0, 32))) {
        const ueKey = yield* hashFn(crypto, pwdBytes, uKeySalt, EMPTY_BYTES);
        fileKey = yield* crypto.aesCbcDecrypt(ueKey, ZERO_IV, ueValue, false);
      }

      // Try owner password
      if (fileKey === undefined) {
        const o48 = oValue.subarray(0, 48);
        const oValidationSalt = o48.subarray(32, 40);
        const oKeySalt = o48.subarray(40, 48);
        const computedO = yield* hashFn(crypto, pwdBytes, oValidationSalt, u48);
        if (bytesEqual(computedO, o48.subarray(0, 32))) {
          const oeKey = yield* hashFn(crypto, pwdBytes, oKeySalt, u48);
          fileKey = yield* crypto.aesCbcDecrypt(oeKey, ZERO_IV, oeValue, false);
        }
      }

      if (fileKey === undefined) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: "Invalid PDF password",
            filter,
            version,
            revision,
          }),
        );
      }

      if (revision === 6 || permsValue !== undefined) {
        if (permsValue === undefined) {
          return yield* Effect.fail(
            new PdfEncryptedError({
              message: "Invalid R=6 /Encrypt dictionary: missing /Perms",
              filter,
              version,
              revision,
            }),
          );
        }
        yield* verifyPermsR6(
          crypto,
          fileKey,
          permsValue,
          pValue,
          encryptMetadata,
          version,
          revision,
        );
      }

      return {
        algorithm: "AES-256",
        version,
        revision,
        fileKey,
        encryptMetadata,
        permissions,
        encryptDict,
        fileId: fileIdCopy,
      };
    }

    // V=1/R=2, V=2/R=3, V=4/R=4
    if (
      (version === 1 && revision === 2) ||
      (version === 2 && revision === 3) ||
      (version === 4 && revision === 4)
    ) {
      const oValue = extractBytes(encryptDict.entries.get("O"));
      const uValue = extractBytes(encryptDict.entries.get("U"));
      if (
        oValue === undefined ||
        oValue.byteLength < 32 ||
        uValue === undefined ||
        uValue.byteLength < 32
      ) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: "Invalid /Encrypt dictionary: missing or malformed /O or /U",
            filter,
            version,
            revision,
          }),
        );
      }

      const defaultLengthBits = version === 1 ? 40 : 128;
      const lengthBits = extractNumber(encryptDict.entries.get("Length")) ?? defaultLengthBits;
      const keyLengthBytes = Math.floor(lengthBits / 8);
      if (keyLengthBytes < 5 || keyLengthBytes > 16) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: `Invalid /Length value in /Encrypt dictionary: ${lengthBits}`,
            filter,
            version,
            revision,
          }),
        );
      }

      const o32 = oValue.subarray(0, 32);
      const u32 = uValue.subarray(0, 32);

      // Try user password first
      let fileKey = yield* verifyUserPasswordV1ToV4(
        crypto,
        padPasswordV1ToV4(password),
        o32,
        u32,
        pValue,
        fileIdCopy,
        revision,
        keyLengthBytes,
        encryptMetadata,
      );

      // Try owner password
      if (fileKey === undefined) {
        fileKey = yield* verifyOwnerPasswordV1ToV4(
          crypto,
          password,
          o32,
          u32,
          pValue,
          fileIdCopy,
          revision,
          keyLengthBytes,
          encryptMetadata,
        );
      }

      if (fileKey === undefined) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: "Invalid PDF password",
            filter,
            version,
            revision,
          }),
        );
      }

      const algorithm: EncryptionAlgorithm =
        version === 1 ? "RC4-40" : version === 2 ? "RC4-128" : detectV4Algorithm(encryptDict);

      return {
        algorithm,
        version,
        revision,
        fileKey,
        encryptMetadata,
        permissions,
        encryptDict,
        fileId: fileIdCopy,
      };
    }

    return yield* Effect.fail(
      new PdfEncryptedError({
        message: `Unsupported PDF encryption version/revision: V=${version}, R=${revision}`,
        filter,
        version,
        revision,
      }),
    );
  });

// ---------------------------------------------------------------------------
// Public API: encryptBytes & decryptBytes
// ---------------------------------------------------------------------------

const deriveObjectKeyV1ToV4 = (
  crypto: PdfCryptoService,
  ctx: SecurityContext,
  objNum: number,
  gen: number,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const objAndGen = new Uint8Array([
      objNum & 0xff,
      (objNum >>> 8) & 0xff,
      (objNum >>> 16) & 0xff,
      gen & 0xff,
      (gen >>> 8) & 0xff,
    ]);
    const input =
      ctx.algorithm === "AES-128"
        ? concatBytes([ctx.fileKey, objAndGen, AES_SALT])
        : concatBytes([ctx.fileKey, objAndGen]);
    const digest = yield* crypto.md5(input);
    const keyLen = Math.min(ctx.fileKey.byteLength + 5, 16);
    return digest.subarray(0, keyLen);
  });

export const encryptBytes = (
  ctx: SecurityContext,
  objNum: number,
  gen: number,
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const crypto = yield* getCrypto;
    if (ctx.algorithm === "AES-256") {
      const iv = yield* crypto.randomBytes(16);
      const ciphertext = yield* crypto.aesCbcEncrypt(ctx.fileKey, iv, data, true);
      return concatBytes([iv, ciphertext]);
    }
    const objKey = yield* deriveObjectKeyV1ToV4(crypto, ctx, objNum, gen);
    if (ctx.algorithm === "AES-128") {
      const iv = yield* crypto.randomBytes(16);
      const ciphertext = yield* crypto.aesCbcEncrypt(objKey, iv, data, true);
      return concatBytes([iv, ciphertext]);
    }
    return yield* crypto.rc4(objKey, data);
  });

export const decryptBytes = (
  ctx: SecurityContext,
  objNum: number,
  gen: number,
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const crypto = yield* getCrypto;
    if (ctx.algorithm === "AES-256" || ctx.algorithm === "AES-128") {
      if (data.byteLength === 0) {
        return new Uint8Array(0);
      }
      if (data.byteLength < 32 || (data.byteLength - 16) % 16 !== 0) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: `Invalid AES encrypted payload length: ${data.byteLength}`,
            filter: "Standard",
            version: ctx.version,
            revision: ctx.revision,
          }),
        );
      }
      const iv = data.subarray(0, 16);
      const ciphertext = data.subarray(16);
      const key =
        ctx.algorithm === "AES-256"
          ? ctx.fileKey
          : yield* deriveObjectKeyV1ToV4(crypto, ctx, objNum, gen);
      return yield* crypto.aesCbcDecrypt(key, iv, ciphertext, true);
    }
    const objKey = yield* deriveObjectKeyV1ToV4(crypto, ctx, objNum, gen);
    return yield* crypto.rc4(objKey, data);
  });

// ---------------------------------------------------------------------------
// Public API: encryptPdfObject & decryptPdfObject
// ---------------------------------------------------------------------------

const transformPdfObject = (
  ctx: SecurityContext,
  objNum: number,
  gen: number,
  obj: PdfObject,
  mode: "encrypt" | "decrypt",
): Effect.Effect<PdfObject, PdfEncryptedError> =>
  Effect.gen(function* () {
    switch (obj._tag) {
      case "PdfString": {
        if (mode === "encrypt") {
          const encrypted = yield* encryptBytes(ctx, objNum, gen, stringToPdfBytes(obj.value));
          return pdfString(bytesToLatin1(encrypted));
        }
        const decrypted = yield* decryptBytes(ctx, objNum, gen, latin1ToBytes(obj.value));
        return pdfString(pdfBytesToString(decrypted));
      }
      case "PdfHexString": {
        const transformed =
          mode === "encrypt"
            ? yield* encryptBytes(ctx, objNum, gen, obj.bytes)
            : yield* decryptBytes(ctx, objNum, gen, obj.bytes);
        return pdfHexString(transformed);
      }
      case "PdfArray": {
        const items: Array<PdfObject> = [];
        for (const item of obj.items) {
          items.push(yield* transformPdfObject(ctx, objNum, gen, item, mode));
        }
        return { _tag: "PdfArray", items };
      }
      case "PdfDict": {
        if (obj === ctx.encryptDict) {
          return obj;
        }
        const entries = new Map<string, PdfObject>();
        for (const [key, val] of obj.entries) {
          if (key === "Encrypt") {
            entries.set(key, val);
          } else {
            entries.set(key, yield* transformPdfObject(ctx, objNum, gen, val, mode));
          }
        }
        return { _tag: "PdfDict", entries };
      }
      case "PdfStream": {
        const streamType = extractName(obj.dict.entries.get("Type"));
        // ISO 32000-1 §7.5.8.2: XRef streams shall not be encrypted.
        if (streamType === "XRef") {
          return obj;
        }
        // Respect /EncryptMetadata false for /Metadata streams.
        if (streamType === "Metadata" && !ctx.encryptMetadata) {
          return obj;
        }

        const transformedDictObj = yield* transformPdfObject(ctx, objNum, gen, obj.dict, mode);
        const transformedData =
          mode === "encrypt"
            ? yield* encryptBytes(ctx, objNum, gen, obj.data)
            : yield* decryptBytes(ctx, objNum, gen, obj.data);

        const newEntries = new Map<string, PdfObject>((transformedDictObj as PdfDict).entries);
        if (newEntries.has("Length")) {
          newEntries.set("Length", pdfNumber(transformedData.byteLength));
        }
        return pdfStream({ _tag: "PdfDict", entries: newEntries }, transformedData);
      }
      case "PdfNull":
      case "PdfBool":
      case "PdfNumber":
      case "PdfName":
      case "PdfRef":
        return obj;
    }
  });

export const encryptPdfObject = (
  ctx: SecurityContext,
  objNum: number,
  gen: number,
  obj: PdfObject,
): Effect.Effect<PdfObject, PdfEncryptedError> =>
  transformPdfObject(ctx, objNum, gen, obj, "encrypt");

export const decryptPdfObject = (
  ctx: SecurityContext,
  objNum: number,
  gen: number,
  obj: PdfObject,
): Effect.Effect<PdfObject, PdfEncryptedError> =>
  transformPdfObject(ctx, objNum, gen, obj, "decrypt");
