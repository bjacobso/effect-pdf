import * as nodeCrypto from "node:crypto";
import * as fs from "node:fs/promises";
import { Readable } from "node:stream";
import { Cause, Data, Effect, Exit, Fiber, FileSystem, Layer, Option, Scope, Stream } from "effect";
import { PdfCrypto, type PdfCryptoService } from "./Crypto.js";
import { PdfEncryptedError, PdfParseError, PdfSignatureError } from "./Diagnostic.js";
import type * as Document from "./Document.js";
import type {
  PdfSignerService,
  SignatureAlgorithm,
  SignatureDigestAlgorithm,
} from "./Signature.js";
import { saveStream, type SaveStreamOptions } from "./StreamAdapter.js";

const textEncoder = new TextEncoder();

export class PdfNodeFsError extends Data.TaggedError("PdfNodeFsError")<{
  readonly operation: "read" | "write";
  readonly path: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const readPdfFile = (path: string): Effect.Effect<Uint8Array, PdfNodeFsError> =>
  Effect.serviceOption(FileSystem.FileSystem).pipe(
    Effect.flatMap(
      Option.match({
        onSome: (fsService) =>
          fsService.readFile(path).pipe(
            Effect.mapError(
              (cause) =>
                new PdfNodeFsError({
                  operation: "read",
                  path,
                  message: `Failed to read PDF file at "${path}"`,
                  cause,
                }),
            ),
          ),
        onNone: () =>
          Effect.tryPromise({
            try: async () => {
              const buffer = await fs.readFile(path);
              return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            },
            catch: (cause) =>
              new PdfNodeFsError({
                operation: "read",
                path,
                message: `Failed to read PDF file at "${path}"`,
                cause,
              }),
          }),
      }),
    ),
  );

export const writePdfFile = (
  path: string,
  bytes: Uint8Array,
): Effect.Effect<void, PdfNodeFsError> =>
  Effect.serviceOption(FileSystem.FileSystem).pipe(
    Effect.flatMap(
      Option.match({
        onSome: (fsService) =>
          fsService.writeFile(path, bytes).pipe(
            Effect.mapError(
              (cause) =>
                new PdfNodeFsError({
                  operation: "write",
                  path,
                  message: `Failed to write PDF file at "${path}"`,
                  cause,
                }),
            ),
          ),
        onNone: () =>
          Effect.tryPromise({
            try: () => fs.writeFile(path, bytes),
            catch: (cause) =>
              new PdfNodeFsError({
                operation: "write",
                path,
                message: `Failed to write PDF file at "${path}"`,
                cause,
              }),
          }),
      }),
    ),
  );

export interface NodeReadableOptions {
  readonly highWaterMark?: number | undefined;
}

export const toNodeReadable = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  options?: NodeReadableOptions,
): Readable => {
  let scope: Scope.Closeable | undefined = undefined;
  let pullEffect: Effect.Effect<ReadonlyArray<Uint8Array>, E | Cause.Done> | undefined = undefined;
  let activeFiber: Fiber.Fiber<ReadonlyArray<Uint8Array>, E | Cause.Done> | undefined = undefined;
  let buffered: Array<Uint8Array> = [];
  let bufferedIndex = 0;
  let pulling = false;
  let closed = false;
  let cleanupPromise: Promise<void> | undefined = undefined;

  const cleanup = (): Promise<void> => {
    if (cleanupPromise !== undefined) {
      return cleanupPromise;
    }
    closed = true;
    const fiber = activeFiber;
    activeFiber = undefined;
    const currentScope = scope;
    scope = undefined;
    pullEffect = undefined;
    buffered = [];
    bufferedIndex = 0;

    cleanupPromise = (async () => {
      if (fiber !== undefined) {
        await Effect.runPromise(Effect.asVoid(Fiber.interrupt(fiber)));
      }
      if (currentScope !== undefined) {
        await Effect.runPromise(Scope.close(currentScope, Exit.void));
      }
    })();

    return cleanupPromise;
  };

  const nextBuffered = (): Uint8Array | undefined => {
    while (bufferedIndex < buffered.length) {
      const next = buffered[bufferedIndex]!;
      bufferedIndex += 1;
      if (bufferedIndex >= buffered.length) {
        buffered = [];
        bufferedIndex = 0;
      }
      if (next.byteLength > 0) {
        return next;
      }
    }
    return undefined;
  };

  const readable = new Readable({
    ...(options?.highWaterMark !== undefined ? { highWaterMark: options.highWaterMark } : {}),
    read() {
      if (closed || pulling) {
        return;
      }

      const cached = nextBuffered();
      if (cached !== undefined) {
        readable.push(cached);
        return;
      }

      pulling = true;
      void (async () => {
        try {
          if (scope === undefined || pullEffect === undefined) {
            const createdScope = await Effect.runPromise(Scope.make());
            if (closed) {
              await Effect.runPromise(Scope.close(createdScope, Exit.void));
              return;
            }
            scope = createdScope;
            pullEffect = await Effect.runPromise(
              Stream.toPull(stream).pipe(Scope.provide(createdScope)),
            );
            if (closed) {
              await cleanup();
              return;
            }
          }

          for (;;) {
            if (closed || pullEffect === undefined) {
              return;
            }

            const fiber = Effect.runFork(pullEffect);
            activeFiber = fiber;
            const exit = await Effect.runPromise(Fiber.await(fiber));
            if (activeFiber === fiber) {
              activeFiber = undefined;
            }

            if (closed) {
              return;
            }

            if (Exit.isSuccess(exit)) {
              for (const item of exit.value) {
                if (item.byteLength > 0) {
                  buffered.push(item);
                }
              }
              const next = nextBuffered();
              if (next !== undefined) {
                pulling = false;
                readable.push(next);
                return;
              }
              continue;
            }

            const failure = Cause.findErrorOption(exit.cause);
            await cleanup();
            pulling = false;
            if (Option.isSome(failure)) {
              if (Cause.isDone(failure.value)) {
                readable.push(null);
                return;
              }
              const err = failure.value;
              readable.destroy(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            if (Cause.hasInterruptsOnly(exit.cause)) {
              return;
            }
            const squashed = Cause.squash(exit.cause);
            readable.destroy(squashed instanceof Error ? squashed : new Error(String(squashed)));
            return;
          }
        } catch (err) {
          await cleanup();
          pulling = false;
          readable.destroy(err instanceof Error ? err : new Error(String(err)));
        } finally {
          if (closed) {
            pulling = false;
          }
        }
      })();
    },
    destroy(error, callback) {
      void cleanup().then(
        () => callback(error),
        (cleanupErr) =>
          callback(
            error ?? (cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr))),
          ),
      );
    },
  });

  return readable;
};

export const fromNodeReadable = (readable: Readable): Stream.Stream<Uint8Array, PdfParseError> =>
  Stream.unwrap(
    Effect.acquireRelease(
      Effect.sync(() => ({
        iterator: readable[Symbol.asyncIterator](),
        finished: false,
      })),
      (state) =>
        Effect.promise(async () => {
          if (!state.finished) {
            if (!readable.destroyed) {
              readable.destroy();
            }
            try {
              await state.iterator.return?.();
            } catch {
              // Iterator may already be closed or errored.
            }
          }
        }),
    ).pipe(
      Effect.map((state) =>
        Stream.fromEffectRepeat(
          Effect.tryPromise({
            try: () => state.iterator.next(),
            catch: (cause) =>
              new PdfParseError({
                message: `Failed to read from Node Readable stream: ${cause instanceof Error ? cause.message : String(cause)}`,
                cause,
              }),
          }).pipe(
            Effect.flatMap((result): Effect.Effect<Uint8Array, PdfParseError | Cause.Done> => {
              if (result.done) {
                state.finished = true;
                return Effect.fail(Cause.Done());
              }
              const value: unknown = result.value;
              if (value instanceof Uint8Array) {
                return Effect.succeed(
                  new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
                );
              }
              if (typeof value === "string") {
                return Effect.succeed(textEncoder.encode(value));
              }
              return Effect.fail(
                new PdfParseError({
                  message: "Unsupported chunk type from Node Readable stream",
                  cause: value,
                }),
              );
            }),
          ),
        ),
      ),
    ),
  );

export const saveToNodeReadable = (
  doc: Document.PdfDocument,
  options?: SaveStreamOptions,
): Readable =>
  toNodeReadable(
    saveStream(doc, options),
    options?.chunkSize !== undefined ? { highWaterMark: options.chunkSize } : undefined,
  );

// ---------------------------------------------------------------------------
// NodeCryptoLive (node:crypto backed PdfCrypto layer with pure-TS RC4)
// ---------------------------------------------------------------------------

const nodeCryptoError = (message: string, cause?: unknown): PdfEncryptedError =>
  new PdfEncryptedError({
    message:
      cause !== undefined
        ? `${message}: ${cause instanceof Error ? cause.message : String(cause)}`
        : message,
  });

const toUint8Array = (buf: Buffer): Uint8Array =>
  new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

const nodeHash = (
  algorithm: "sha256" | "sha384" | "sha512" | "md5",
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> =>
  Effect.try({
    try: () => toUint8Array(nodeCrypto.createHash(algorithm).update(data).digest()),
    catch: (cause) => nodeCryptoError(`Node ${algorithm} digest failed`, cause),
  });

// Pure-TS RC4 fallback since OpenSSL 3 drops RC4 by default
const nodeRc4Sync = (key: Uint8Array, data: Uint8Array): Uint8Array => {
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

const aesAlgorithmName = (
  keyLength: number,
  mode: "cbc" | "ecb",
):
  | "aes-128-cbc"
  | "aes-192-cbc"
  | "aes-256-cbc"
  | "aes-128-ecb"
  | "aes-192-ecb"
  | "aes-256-ecb"
  | undefined => {
  if (keyLength === 16) return mode === "cbc" ? "aes-128-cbc" : "aes-128-ecb";
  if (keyLength === 24) return mode === "cbc" ? "aes-192-cbc" : "aes-192-ecb";
  if (keyLength === 32) return mode === "cbc" ? "aes-256-cbc" : "aes-256-ecb";
  return undefined;
};

const nodeAesCbcEncrypt = (
  key: Uint8Array,
  iv: Uint8Array,
  data: Uint8Array,
  padding = true,
): Effect.Effect<Uint8Array, PdfEncryptedError> => {
  const alg = aesAlgorithmName(key.byteLength, "cbc");
  if (alg === undefined) {
    return Effect.fail(
      nodeCryptoError(
        `Invalid AES key length: expected 16, 24, or 32 bytes, got ${key.byteLength}`,
      ),
    );
  }
  if (iv.byteLength !== 16) {
    return Effect.fail(
      nodeCryptoError(`Invalid AES IV length: expected 16 bytes, got ${iv.byteLength}`),
    );
  }
  if (!padding) {
    if (data.byteLength % 16 !== 0) {
      return Effect.fail(
        nodeCryptoError(
          `Unpadded AES-CBC input length must be a multiple of 16, got ${data.byteLength}`,
        ),
      );
    }
    if (data.byteLength === 0) {
      return Effect.succeed(new Uint8Array(0));
    }
  }
  return Effect.try({
    try: () => {
      const cipher = nodeCrypto.createCipheriv(alg, key, iv);
      cipher.setAutoPadding(padding);
      return toUint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
    },
    catch: (cause) => nodeCryptoError("Node AES-CBC encryption failed", cause),
  });
};

const nodeAesCbcDecrypt = (
  key: Uint8Array,
  iv: Uint8Array,
  data: Uint8Array,
  padding = true,
): Effect.Effect<Uint8Array, PdfEncryptedError> => {
  const alg = aesAlgorithmName(key.byteLength, "cbc");
  if (alg === undefined) {
    return Effect.fail(
      nodeCryptoError(
        `Invalid AES key length: expected 16, 24, or 32 bytes, got ${key.byteLength}`,
      ),
    );
  }
  if (iv.byteLength !== 16) {
    return Effect.fail(
      nodeCryptoError(`Invalid AES IV length: expected 16 bytes, got ${iv.byteLength}`),
    );
  }
  if (data.byteLength % 16 !== 0) {
    return Effect.fail(
      nodeCryptoError(`AES-CBC ciphertext length must be a multiple of 16, got ${data.byteLength}`),
    );
  }
  if (data.byteLength === 0) {
    if (padding) {
      return Effect.fail(nodeCryptoError("Padded AES-CBC ciphertext cannot be empty"));
    }
    return Effect.succeed(new Uint8Array(0));
  }
  return Effect.try({
    try: () => {
      const decipher = nodeCrypto.createDecipheriv(alg, key, iv);
      decipher.setAutoPadding(padding);
      return toUint8Array(Buffer.concat([decipher.update(data), decipher.final()]));
    },
    catch: (cause) => nodeCryptoError("Node AES-CBC decryption failed", cause),
  });
};

const nodeAesEcbEncrypt = (
  key: Uint8Array,
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfEncryptedError> => {
  const alg = aesAlgorithmName(key.byteLength, "ecb");
  if (alg === undefined) {
    return Effect.fail(
      nodeCryptoError(
        `Invalid AES key length: expected 16, 24, or 32 bytes, got ${key.byteLength}`,
      ),
    );
  }
  if (data.byteLength % 16 !== 0) {
    return Effect.fail(
      nodeCryptoError(`AES-ECB input length must be a multiple of 16, got ${data.byteLength}`),
    );
  }
  if (data.byteLength === 0) {
    return Effect.succeed(new Uint8Array(0));
  }
  return Effect.try({
    try: () => {
      const cipher = nodeCrypto.createCipheriv(alg, key, null);
      cipher.setAutoPadding(false);
      return toUint8Array(Buffer.concat([cipher.update(data), cipher.final()]));
    },
    catch: (cause) => nodeCryptoError("Node AES-ECB encryption failed", cause),
  });
};

const nodeRandomBytes = (length: number): Effect.Effect<Uint8Array, PdfEncryptedError> => {
  if (!Number.isInteger(length) || length < 0) {
    return Effect.fail(nodeCryptoError(`Invalid randomBytes length: ${length}`));
  }
  if (length === 0) {
    return Effect.succeed(new Uint8Array(0));
  }
  return Effect.try({
    try: () => toUint8Array(nodeCrypto.randomBytes(length)),
    catch: (cause) => nodeCryptoError("Node randomBytes failed", cause),
  });
};

export const nodeCryptoService: PdfCryptoService = {
  sha256: (data) => nodeHash("sha256", data),
  sha384: (data) => nodeHash("sha384", data),
  sha512: (data) => nodeHash("sha512", data),
  md5: (data) => nodeHash("md5", data),
  rc4: (key, data) =>
    key.byteLength === 0
      ? Effect.fail(nodeCryptoError("RC4 key must not be empty"))
      : Effect.sync(() => nodeRc4Sync(key, data)),
  aesCbcEncrypt: nodeAesCbcEncrypt,
  aesCbcDecrypt: nodeAesCbcDecrypt,
  aesEcbEncrypt: nodeAesEcbEncrypt,
  randomBytes: nodeRandomBytes,
};

export const NodeCryptoLive: Layer.Layer<PdfCrypto> = Layer.succeed(PdfCrypto, nodeCryptoService);

// ---------------------------------------------------------------------------
// Node PEM Signer (node:crypto backed PdfSignerService)
// ---------------------------------------------------------------------------

export interface NodePemSignerOptions {
  readonly privateKeyPem: string | Uint8Array;
  readonly certificateDer: Uint8Array;
  readonly certificateChain?: ReadonlyArray<Uint8Array> | undefined;
  readonly passphrase?: string | undefined;
  readonly digestAlgorithm?: SignatureDigestAlgorithm | undefined;
  readonly signatureAlgorithm?: SignatureAlgorithm | undefined;
}

const toNodeDigestName = (algorithm: SignatureDigestAlgorithm): "SHA256" | "SHA384" | "SHA512" => {
  switch (algorithm) {
    case "SHA-256":
      return "SHA256";
    case "SHA-384":
      return "SHA384";
    case "SHA-512":
      return "SHA512";
  }
};

export const makeNodePemSigner = (options: NodePemSignerOptions): PdfSignerService => {
  const digestAlgorithm: SignatureDigestAlgorithm = options.digestAlgorithm ?? "SHA-256";
  const nodeDigest = toNodeDigestName(digestAlgorithm);

  let keyObject: nodeCrypto.KeyObject | undefined;
  let keyLoadError: unknown;

  try {
    const keyInput =
      typeof options.privateKeyPem === "string"
        ? options.privateKeyPem
        : Buffer.from(
            options.privateKeyPem.buffer,
            options.privateKeyPem.byteOffset,
            options.privateKeyPem.byteLength,
          );
    keyObject = nodeCrypto.createPrivateKey({
      key: keyInput,
      format: "pem",
      ...(options.passphrase !== undefined ? { passphrase: options.passphrase } : {}),
    });
  } catch (err) {
    keyLoadError = err;
  }

  const detectedSignatureAlgorithm: SignatureAlgorithm =
    keyObject?.asymmetricKeyType === "ec" ? "ECDSA" : "RSASSA-PKCS1-v1_5";
  const signatureAlgorithm: SignatureAlgorithm =
    options.signatureAlgorithm ?? detectedSignatureAlgorithm;

  return {
    certificateDer: new Uint8Array(options.certificateDer),
    ...(options.certificateChain !== undefined
      ? { certificateChain: options.certificateChain.map((cert) => new Uint8Array(cert)) }
      : {}),
    digestAlgorithm,
    signatureAlgorithm,
    sign: (payload) => {
      if (keyObject === undefined) {
        return Effect.fail(
          new PdfSignatureError({
            message: `Failed to load PEM private key: ${keyLoadError instanceof Error ? keyLoadError.message : String(keyLoadError)}`,
            cause: keyLoadError,
          }),
        );
      }
      const key = keyObject;
      return Effect.try({
        try: () => {
          const signer = nodeCrypto.createSign(nodeDigest);
          signer.update(payload);
          signer.end();
          return toUint8Array(signer.sign(key));
        },
        catch: (cause) =>
          new PdfSignatureError({
            message: `Node PEM signing failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      });
    },
  };
};
