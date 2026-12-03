import { Context, Effect, Function as Fn, Layer, Option } from "effect";
import { Cipher, Digest, SecureRandom } from "effect/crypto";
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
const cipherLayer = Cipher.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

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

const effectDigest = (
  algorithm: Digest.Algorithm,
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.gen(function* () {
    const svc = yield* Digest.Digest;
    return yield* svc.digest(algorithm, data);
  }).pipe(
    Effect.provide(Digest.layerWebCrypto),
    Effect.catchDefect((cause) =>
      Effect.fail(cryptoError(`${algorithm.name} digest failed`, cause)),
    ),
  );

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
// Effect Cipher + WebCrypto AES-CBC & AES-ECB helpers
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

const effectAesCbcAlgorithm = (key: Uint8Array): Cipher.Algorithm | undefined =>
  key.byteLength === 16 ? Cipher.aes128Cbc : key.byteLength === 32 ? Cipher.aes256Cbc : undefined;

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

    const algorithm = effectAesCbcAlgorithm(key);
    if (algorithm !== undefined) {
      const full = yield* Effect.gen(function* () {
        const svc = yield* Cipher.Cipher;
        const cipherKey = yield* Cipher.key(algorithm, key);
        return yield* svc.encrypt(cipherKey, data, { iv });
      }).pipe(
        Effect.provide(cipherLayer),
        Effect.mapError((cause) => cryptoError("AES-CBC encryption failed", cause)),
        Effect.catchDefect((cause) => Effect.fail(cryptoError("AES-CBC encryption failed", cause))),
      );
      return padding ? full : full.slice(0, data.byteLength);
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

    const algorithm = effectAesCbcAlgorithm(key);
    if (padding && algorithm !== undefined) {
      return yield* Effect.gen(function* () {
        const svc = yield* Cipher.Cipher;
        const cipherKey = yield* Cipher.key(algorithm, key);
        return yield* svc.decrypt(cipherKey, data, { iv });
      }).pipe(
        Effect.provide(cipherLayer),
        Effect.mapError((cause) => cryptoError("AES-CBC decryption failed", cause)),
        Effect.catchDefect((cause) => Effect.fail(cryptoError("AES-CBC decryption failed", cause))),
      );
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
  return Effect.gen(function* () {
    const svc = yield* SecureRandom.SecureRandom;
    return yield* svc.randomBytes(length);
  }).pipe(
    Effect.provide(SecureRandom.layerWebCrypto),
    Effect.catchDefect((cause) => Effect.fail(cryptoError("Random byte generation failed", cause))),
  );
};

export const webCryptoService: PdfCryptoService = {
  sha256: (data) => effectDigest(Digest.sha256, data),
  sha384: (data) => effectDigest(Digest.sha384, data),
  sha512: (data) => effectDigest(Digest.sha512, data),
  md5: (data) => effectDigest(Digest.md5, data),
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
