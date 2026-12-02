import { Context, Effect, Function as Fn, Layer, Option } from "effect";
import { PdfEncryptedError } from "./Diagnostic.js";

export interface PdfCryptoService {
  readonly sha256: (data: Uint8Array) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly sha384: (data: Uint8Array) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly sha512: (data: Uint8Array) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly md5: (data: Uint8Array) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly rc4: (key: Uint8Array, data: Uint8Array) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly aesCbcEncrypt: (
    key: Uint8Array,
    iv: Uint8Array,
    data: Uint8Array,
    padding?: boolean,
  ) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly aesCbcDecrypt: (
    key: Uint8Array,
    iv: Uint8Array,
    data: Uint8Array,
    padding?: boolean,
  ) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly aesEcbEncrypt: (
    key: Uint8Array,
    data: Uint8Array,
  ) => Effect.Effect<Uint8Array, PdfEncryptedError>;
  readonly randomBytes: (length: number) => Effect.Effect<Uint8Array, PdfEncryptedError>;
}

const ZERO_IV = new Uint8Array(16);
const FULL_PKCS7_BLOCK = new Uint8Array(16).fill(16);
const MAX_RANDOM_CHUNK = 65_536;

const cryptoError = (message: string, cause?: unknown): PdfEncryptedError =>
  new PdfEncryptedError({
    message:
      cause !== undefined
        ? `${message}: ${cause instanceof Error ? cause.message : String(cause)}`
        : message,
  });

const toBufferSource = (data: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
};

const getSubtleCrypto = (): Effect.Effect<SubtleCrypto, PdfEncryptedError> => {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    return Effect.fail(cryptoError("WebCrypto subtle API is not available in this runtime"));
  }
  return Effect.succeed(subtle);
};

const webDigest = (
  algorithm: "SHA-256" | "SHA-384" | "SHA-512",
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.flatMap(getSubtleCrypto(), (subtle) =>
    Effect.tryPromise({
      try: async () => new Uint8Array(await subtle.digest(algorithm, toBufferSource(data))),
      catch: (cause) => cryptoError(`${algorithm} digest failed`, cause),
    }),
  );

// ---------------------------------------------------------------------------
// Pure-TypeScript MD5 (RFC 1321) — zero dependencies, browser-safe
// ---------------------------------------------------------------------------

const MD5_SHIFTS = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

const leftRotate32 = (value: number, shift: number): number =>
  ((value << shift) | (value >>> (32 - shift))) >>> 0;

const md5Sync = (data: Uint8Array): Uint8Array => {
  const originalLen = data.byteLength;
  const paddedLen = ((originalLen + 8) >> 6) * 64 + 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[originalLen] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLenLow = (originalLen * 8) >>> 0;
  const bitLenHigh = Math.floor((originalLen * 8) / 0x100000000) >>> 0;
  view.setUint32(paddedLen - 8, bitLenLow, true);
  view.setUint32(paddedLen - 4, bitLenHigh, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const m = new Uint32Array(16);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let j = 0; j < 16; j++) {
      m[j] = view.getUint32(offset + j * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) & 15;
      }

      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + MD5_K[i]! + m[g]!) >>> 0;
      b = (b + leftRotate32(sum, MD5_SHIFTS[i]!)) >>> 0;
      a = temp;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
};

// ---------------------------------------------------------------------------
// Pure-TypeScript RC4 (ARC4 / RFC 6229) — zero dependencies, browser-safe
// ---------------------------------------------------------------------------

const rc4Sync = (key: Uint8Array, data: Uint8Array): Uint8Array => {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    s[i] = i;
  }

  const keyLen = key.byteLength;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % keyLen]!) & 0xff;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
  }

  const out = new Uint8Array(data.byteLength);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.byteLength; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]!) & 0xff;
    const tmp = s[i]!;
    s[i] = s[j]!;
    s[j] = tmp;
    out[k] = data[k]! ^ s[(s[i]! + s[j]!) & 0xff]!;
  }
  return out;
};

// ---------------------------------------------------------------------------
// WebCrypto AES-CBC & AES-ECB helpers
// ---------------------------------------------------------------------------

const validateAesKeyAndIv = (
  key: Uint8Array,
  iv: Uint8Array,
): Effect.Effect<void, PdfEncryptedError> => {
  if (key.byteLength !== 16 && key.byteLength !== 24 && key.byteLength !== 32) {
    return Effect.fail(
      cryptoError(`Invalid AES key length: expected 16, 24, or 32 bytes, got ${key.byteLength}`),
    );
  }
  if (iv.byteLength !== 16) {
    return Effect.fail(
      cryptoError(`Invalid AES IV length: expected 16 bytes, got ${iv.byteLength}`),
    );
  }
  return Effect.void;
};

const webAesCbcEncrypt = (
  key: Uint8Array,
  iv: Uint8Array,
  data: Uint8Array,
  padding = true,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    yield* validateAesKeyAndIv(key, iv);
    if (!padding) {
      if (data.byteLength % 16 !== 0) {
        return yield* Effect.fail(
          cryptoError(
            `Unpadded AES-CBC input length must be a multiple of 16, got ${data.byteLength}`,
          ),
        );
      }
      if (data.byteLength === 0) {
        return new Uint8Array(0);
      }
    }

    const subtle = yield* getSubtleCrypto();
    return yield* Effect.tryPromise({
      try: async () => {
        const cryptoKey = await subtle.importKey(
          "raw",
          toBufferSource(key),
          { name: "AES-CBC" },
          false,
          ["encrypt"],
        );
        const encrypted = await subtle.encrypt(
          { name: "AES-CBC", iv: toBufferSource(iv) },
          cryptoKey,
          toBufferSource(data),
        );
        const full = new Uint8Array(encrypted);
        return padding ? full : full.slice(0, data.byteLength);
      },
      catch: (cause) => cryptoError("AES-CBC encryption failed", cause),
    });
  });

const webAesCbcDecrypt = (
  key: Uint8Array,
  iv: Uint8Array,
  data: Uint8Array,
  padding = true,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    yield* validateAesKeyAndIv(key, iv);
    if (data.byteLength % 16 !== 0) {
      return yield* Effect.fail(
        cryptoError(`AES-CBC ciphertext length must be a multiple of 16, got ${data.byteLength}`),
      );
    }
    if (data.byteLength === 0) {
      if (padding) {
        return yield* Effect.fail(cryptoError("Padded AES-CBC ciphertext cannot be empty"));
      }
      return new Uint8Array(0);
    }

    const subtle = yield* getSubtleCrypto();
    return yield* Effect.tryPromise({
      try: async () => {
        if (padding) {
          const cryptoKey = await subtle.importKey(
            "raw",
            toBufferSource(key),
            { name: "AES-CBC" },
            false,
            ["decrypt"],
          );
          const decrypted = await subtle.decrypt(
            { name: "AES-CBC", iv: toBufferSource(iv) },
            cryptoKey,
            toBufferSource(data),
          );
          return new Uint8Array(decrypted);
        }

        // Unpadded AES-CBC decrypt via WebCrypto:
        // Append a synthetic final block C_n = AES_enc(K, P_pad XOR C_{n-1})
        // where P_pad is 16 bytes of 0x10. WebCrypto decrypts C_n to P_pad and strips it.
        const cryptoKey = await subtle.importKey(
          "raw",
          toBufferSource(key),
          { name: "AES-CBC" },
          false,
          ["encrypt", "decrypt"],
        );
        const lastBlock = data.subarray(data.byteLength - 16);
        const padBlockEncrypted = new Uint8Array(
          await subtle.encrypt(
            { name: "AES-CBC", iv: toBufferSource(lastBlock) },
            cryptoKey,
            toBufferSource(FULL_PKCS7_BLOCK),
          ),
        );
        const extended = new Uint8Array(data.byteLength + 16);
        extended.set(data, 0);
        extended.set(padBlockEncrypted.subarray(0, 16), data.byteLength);

        const decrypted = await subtle.decrypt(
          { name: "AES-CBC", iv: toBufferSource(iv) },
          cryptoKey,
          extended,
        );
        return new Uint8Array(decrypted);
      },
      catch: (cause) => cryptoError("AES-CBC decryption failed", cause),
    });
  });

const webAesEcbEncrypt = (
  key: Uint8Array,
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    if (key.byteLength !== 16 && key.byteLength !== 24 && key.byteLength !== 32) {
      return yield* Effect.fail(
        cryptoError(`Invalid AES key length: expected 16, 24, or 32 bytes, got ${key.byteLength}`),
      );
    }
    if (data.byteLength % 16 !== 0) {
      return yield* Effect.fail(
        cryptoError(`AES-ECB input length must be a multiple of 16, got ${data.byteLength}`),
      );
    }
    if (data.byteLength === 0) {
      return new Uint8Array(0);
    }
    if (data.byteLength === 16) {
      return yield* webAesCbcEncrypt(key, ZERO_IV, data, false);
    }

    const out = new Uint8Array(data.byteLength);
    for (let offset = 0; offset < data.byteLength; offset += 16) {
      const block = yield* webAesCbcEncrypt(
        key,
        ZERO_IV,
        data.subarray(offset, offset + 16),
        false,
      );
      out.set(block, offset);
    }
    return out;
  });

const webRandomBytes = (length: number): Effect.Effect<Uint8Array, PdfEncryptedError> => {
  if (!Number.isInteger(length) || length < 0) {
    return Effect.fail(cryptoError(`Invalid randomBytes length: ${length}`));
  }
  if (length === 0) {
    return Effect.succeed(new Uint8Array(0));
  }
  const cryptoObj = globalThis.crypto;
  if (cryptoObj === undefined || typeof cryptoObj.getRandomValues !== "function") {
    return Effect.fail(cryptoError("WebCrypto getRandomValues is not available in this runtime"));
  }
  return Effect.try({
    try: () => {
      const out = new Uint8Array(length);
      for (let offset = 0; offset < length; offset += MAX_RANDOM_CHUNK) {
        const chunkLen = Math.min(MAX_RANDOM_CHUNK, length - offset);
        cryptoObj.getRandomValues(out.subarray(offset, offset + chunkLen));
      }
      return out;
    },
    catch: (cause) => cryptoError("Random byte generation failed", cause),
  });
};

export const webCryptoService: PdfCryptoService = {
  sha256: (data) => webDigest("SHA-256", data),
  sha384: (data) => webDigest("SHA-384", data),
  sha512: (data) => webDigest("SHA-512", data),
  md5: (data) => Effect.sync(() => md5Sync(data)),
  rc4: (key, data) =>
    key.byteLength === 0
      ? Effect.fail(cryptoError("RC4 key must not be empty"))
      : Effect.sync(() => rc4Sync(key, data)),
  aesCbcEncrypt: webAesCbcEncrypt,
  aesCbcDecrypt: webAesCbcDecrypt,
  aesEcbEncrypt: webAesEcbEncrypt,
  randomBytes: webRandomBytes,
};

export class PdfCrypto extends Context.Service<PdfCrypto, PdfCryptoService>()(
  "effect-pdf/PdfCrypto",
) {
  static readonly WebCrypto: Layer.Layer<PdfCrypto> = Layer.succeed(PdfCrypto, webCryptoService);

  static readonly Default: Layer.Layer<PdfCrypto> = PdfCrypto.WebCrypto;

  static readonly layer = (overrides: Partial<PdfCryptoService>): Layer.Layer<PdfCrypto> =>
    Layer.succeed(PdfCrypto, {
      ...webCryptoService,
      ...overrides,
    });
}

export const getCrypto: Effect.Effect<PdfCryptoService> = Effect.serviceOption(PdfCrypto).pipe(
  Effect.map((option) => Option.getOrElse(option, () => webCryptoService)),
);

export const withCrypto: {
  (
    overrides: Partial<PdfCryptoService>,
  ): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, PdfCrypto>>;
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: Partial<PdfCryptoService>,
  ): Effect.Effect<A, E, Exclude<R, PdfCrypto>>;
} = Fn.dual(
  2,
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: Partial<PdfCryptoService>,
  ): Effect.Effect<A, E, Exclude<R, PdfCrypto>> =>
    Effect.flatMap(getCrypto, (base) =>
      Effect.provideService(self, PdfCrypto, {
        ...base,
        ...overrides,
      }),
    ),
);
