import {
  Chunk,
  Cause,
  Effect,
  Exit,
  Fiber,
  Function as Fn,
  Option,
  Runtime,
  Scope,
  Stream,
} from "effect";
import * as Codec from "./Codec.js";
import {
  PdfCompressionError,
  PdfEncryptedError,
  PdfLimitError,
  PdfParseError,
} from "./Diagnostic.js";
import * as Document from "./Document.js";
import * as Limits from "./Limits.js";
import {
  type PdfDict,
  type PdfObject,
  type PdfRef,
  pdfArray,
  pdfDict,
  pdfHexString,
  pdfNumber,
} from "./Object.js";
import * as Writer from "./Writer.js";

const textEncoder = new TextEncoder();

export const DEFAULT_CHUNK_SIZE = 16 * 1024;

export interface SaveStreamOptions {
  readonly chunkSize?: number | undefined;
  readonly version?: string | undefined;
  readonly maxBytes?: number | undefined;
  readonly useObjectStreams?: boolean | undefined;
  readonly compress?: Writer.CompressFn | undefined;
  readonly id?: readonly [Uint8Array, Uint8Array] | undefined;
}

const isStream = (value: unknown): value is Stream.Stream<unknown, unknown, unknown> =>
  typeof value === "object" && value !== null && Stream.StreamTypeId in value;

const resolveChunkSize = (chunkSize: number | undefined): number => {
  if (chunkSize === undefined || !Number.isFinite(chunkSize)) {
    return DEFAULT_CHUNK_SIZE;
  }
  return Math.max(1, Math.floor(chunkSize));
};

const concatBytes = (chunks: ReadonlyArray<Uint8Array>, totalBytes?: number): Uint8Array => {
  let total = totalBytes ?? 0;
  if (totalBytes === undefined) {
    for (const chunk of chunks) {
      total += chunk.byteLength;
    }
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
};

interface ClassicXrefEntry {
  readonly objectNumber: number;
  readonly offset: number;
  readonly generation: number;
  readonly inUse: boolean;
}

interface XrefSubsection {
  readonly start: number;
  readonly entries: ReadonlyArray<ClassicXrefEntry>;
}

const groupSubsections = (
  entries: ReadonlyArray<ClassicXrefEntry>,
): ReadonlyArray<XrefSubsection> => {
  if (entries.length === 0) {
    return [];
  }
  const sorted = [...entries].sort((a, b) => a.objectNumber - b.objectNumber);
  const subsections: Array<XrefSubsection> = [];
  let currentStart = sorted[0]!.objectNumber;
  let currentEntries: Array<ClassicXrefEntry> = [sorted[0]!];

  for (let i = 1; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const prev = sorted[i - 1]!;
    if (entry.objectNumber === prev.objectNumber + 1) {
      currentEntries.push(entry);
    } else {
      subsections.push({ start: currentStart, entries: currentEntries });
      currentStart = entry.objectNumber;
      currentEntries = [entry];
    }
  }
  subsections.push({ start: currentStart, entries: currentEntries });
  return subsections;
};

const formatClassicXrefEntry = (entry: ClassicXrefEntry): string => {
  const offsetStr = String(entry.offset).padStart(10, "0");
  const genStr = String(entry.generation).padStart(5, "0");
  const flag = entry.inUse ? "n" : "f";
  return `${offsetStr} ${genStr} ${flag} \n`;
};

const buildTrailerDict = (params: {
  readonly size: number;
  readonly rootRef: PdfRef;
  readonly infoRef?: PdfRef | undefined;
  readonly id?: readonly [Uint8Array, Uint8Array] | undefined;
}): PdfDict => {
  const entries: Array<readonly [string, PdfObject]> = [
    ["Size", pdfNumber(params.size)],
    ["Root", params.rootRef],
  ];
  if (params.infoRef !== undefined) {
    entries.push(["Info", params.infoRef]);
  }
  if (params.id !== undefined) {
    entries.push(["ID", pdfArray([pdfHexString(params.id[0]), pdfHexString(params.id[1])])]);
  }
  return pdfDict(entries);
};

const collectIndirectObjects = (doc: Document.PdfDocument): Array<Writer.IndirectObject> => {
  const indirectObjects: Array<Writer.IndirectObject> = [];
  for (const [objectNumber, object] of doc.objects) {
    indirectObjects.push({
      objectNumber,
      generation: doc.generations.get(objectNumber) ?? 0,
      object,
    });
  }
  return indirectObjects;
};

const sliceBytesStream = (bytes: Uint8Array, chunkSize: number): Stream.Stream<Uint8Array> =>
  Stream.unfoldEffect(0, (offset) =>
    Effect.sync(() => {
      if (offset >= bytes.byteLength) {
        return Option.none<readonly [Uint8Array, number]>();
      }
      const nextOffset = Math.min(offset + chunkSize, bytes.byteLength);
      const chunk = bytes.slice(offset, nextOffset);
      return Option.some([chunk, nextOffset] as const);
    }),
  );

const saveClassicStream = (
  doc: Document.PdfDocument,
  options: SaveStreamOptions | undefined,
  limits: Limits.PdfLimits,
  chunkSize: number,
): Stream.Stream<Uint8Array, PdfLimitError> =>
  Stream.suspend(() => {
    const version = options?.version ?? doc.version;
    const sortedObjects = collectIndirectObjects(doc).sort(
      (a, b) => a.objectNumber - b.objectNumber,
    );

    let phase: "header" | "objects" | "trailer" | "done" = "header";
    let objectIndex = 0;
    let cursor = 0;
    let emittedBytes = 0;
    let maxObjectNumber = 0;
    const xrefEntries: Array<ClassicXrefEntry> = [
      { objectNumber: 0, offset: 0, generation: 65535, inUse: false },
    ];

    const queue: Array<Uint8Array> = [];
    let queueHeadOffset = 0;
    let queuedBytes = 0;

    const enqueue = (bytes: Uint8Array): void => {
      if (bytes.byteLength === 0) {
        return;
      }
      queue.push(bytes);
      queuedBytes += bytes.byteLength;
      cursor += bytes.byteLength;
    };

    const enqueueAscii = (text: string): void => {
      enqueue(textEncoder.encode(text));
    };

    const dequeueChunk = (size: number): Uint8Array => {
      const head = queue[0];
      if (head !== undefined && head.byteLength - queueHeadOffset >= size) {
        const out = head.slice(queueHeadOffset, queueHeadOffset + size);
        queueHeadOffset += size;
        if (queueHeadOffset >= head.byteLength) {
          queue.shift();
          queueHeadOffset = 0;
        }
        queuedBytes -= size;
        return out;
      }

      const out = new Uint8Array(size);
      let written = 0;
      while (written < size) {
        const current = queue[0]!;
        const available = current.byteLength - queueHeadOffset;
        const toCopy = Math.min(size - written, available);
        out.set(current.subarray(queueHeadOffset, queueHeadOffset + toCopy), written);
        written += toCopy;
        queueHeadOffset += toCopy;
        if (queueHeadOffset >= current.byteLength) {
          queue.shift();
          queueHeadOffset = 0;
        }
      }
      queuedBytes -= size;
      return out;
    };

    return Stream.unfoldEffect(undefined as undefined, () =>
      Effect.suspend(() => {
        while (queuedBytes < chunkSize && phase !== "done") {
          if (phase === "header") {
            enqueueAscii(`%PDF-${version}\n`);
            // Binary comment marker (ISO 32000-1 §7.5.2)
            enqueue(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
            phase = "objects";
          } else if (phase === "objects") {
            if (objectIndex < sortedObjects.length) {
              const item = sortedObjects[objectIndex]!;
              objectIndex += 1;
              const offset = cursor;
              enqueueAscii(`${item.objectNumber} ${item.generation} obj\n`);
              enqueue(Writer.serializeObject(item.object));
              enqueueAscii("\nendobj\n");
              xrefEntries.push({
                objectNumber: item.objectNumber,
                offset,
                generation: item.generation,
                inUse: true,
              });
              if (item.objectNumber > maxObjectNumber) {
                maxObjectNumber = item.objectNumber;
              }
            } else {
              phase = "trailer";
            }
          } else {
            const xrefOffset = cursor;
            const subsections = groupSubsections(xrefEntries);
            enqueueAscii("xref\n");
            for (const sub of subsections) {
              enqueueAscii(`${sub.start} ${sub.entries.length}\n`);
              for (const entry of sub.entries) {
                enqueueAscii(formatClassicXrefEntry(entry));
              }
            }

            const trailer = buildTrailerDict({
              size: maxObjectNumber + 1,
              rootRef: doc.catalogRef,
              infoRef: doc.infoRef,
              id: options?.id,
            });
            enqueueAscii("trailer\n");
            enqueue(Writer.serializeObject(trailer));
            enqueueAscii(`\nstartxref\n${xrefOffset}\n%%EOF\n`);
            phase = "done";
          }

          if (cursor > limits.maxBytes) {
            return Limits.checkMaxBytes(cursor, limits).pipe(
              Effect.as(Option.none<readonly [Uint8Array, undefined]>()),
            );
          }
        }

        if (queuedBytes === 0) {
          return Effect.succeed(Option.none<readonly [Uint8Array, undefined]>());
        }

        const takeSize = Math.min(chunkSize, queuedBytes);
        const nextTotal = emittedBytes + takeSize;
        if (nextTotal > limits.maxBytes) {
          return Limits.checkMaxBytes(nextTotal, limits).pipe(
            Effect.as(Option.none<readonly [Uint8Array, undefined]>()),
          );
        }

        const chunk = dequeueChunk(takeSize);
        emittedBytes = nextTotal;
        return Effect.succeed(Option.some([chunk, undefined] as const));
      }),
    );
  });

const saveObjectStreamMode = (
  doc: Document.PdfDocument,
  options: SaveStreamOptions | undefined,
  limits: Limits.PdfLimits,
  chunkSize: number,
): Stream.Stream<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const indirectObjects = collectIndirectObjects(doc);
      const bytes = yield* Writer.writePdf(indirectObjects, {
        version: options?.version ?? doc.version,
        rootRef: doc.catalogRef,
        infoRef: doc.infoRef,
        id: options?.id,
        useObjectStreams: true,
        compress: options?.compress ?? Codec.flateEncode,
      });
      yield* Limits.checkMaxBytes(bytes.byteLength, limits);
      return sliceBytesStream(bytes, chunkSize);
    }),
  );

export const saveStream: {
  (
    options?: SaveStreamOptions,
  ): (
    self: Document.PdfDocument,
  ) => Stream.Stream<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError>;
  (
    self: Document.PdfDocument,
    options?: SaveStreamOptions,
  ): Stream.Stream<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    self: Document.PdfDocument,
    options?: SaveStreamOptions,
  ): Stream.Stream<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError> =>
    Stream.unwrap(
      Effect.map(
        Limits.getLimits(
          options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : undefined,
        ),
        (limits) => {
          const chunkSize = resolveChunkSize(options?.chunkSize);
          return options?.useObjectStreams
            ? saveObjectStreamMode(self, options, limits, chunkSize)
            : saveClassicStream(self, options, limits, chunkSize);
        },
      ),
    ),
);

const toReadableStreamWithRuntime = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  runtime: Runtime.Runtime<R>,
): ReadableStream<Uint8Array> => {
  let scope: Scope.CloseableScope | undefined = undefined;
  let pullEffect: Effect.Effect<Chunk.Chunk<Uint8Array>, Option.Option<E>, R> | undefined =
    undefined;
  let activeFiber: Fiber.RuntimeFiber<Chunk.Chunk<Uint8Array>, Option.Option<E>> | undefined =
    undefined;
  let buffered: Array<Uint8Array> = [];
  let bufferedIndex = 0;
  let closed = false;

  const cleanup = async (): Promise<void> => {
    closed = true;
    const fiber = activeFiber;
    activeFiber = undefined;
    const currentScope = scope;
    scope = undefined;
    pullEffect = undefined;
    buffered = [];
    bufferedIndex = 0;

    if (fiber !== undefined) {
      await Runtime.runPromise(runtime)(Effect.asVoid(Fiber.interrupt(fiber)));
    }
    if (currentScope !== undefined) {
      await Runtime.runPromise(runtime)(Scope.close(currentScope, Exit.void));
    }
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

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (closed) {
          return;
        }

        const cached = nextBuffered();
        if (cached !== undefined) {
          controller.enqueue(cached);
          return;
        }

        try {
          if (scope === undefined || pullEffect === undefined) {
            const createdScope = await Runtime.runPromise(runtime)(Scope.make());
            if (closed) {
              await Runtime.runPromise(runtime)(Scope.close(createdScope, Exit.void));
              return;
            }
            scope = createdScope;
            pullEffect = await Runtime.runPromise(runtime)(
              Scope.extend(Stream.toPull(stream), createdScope),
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

            const fiber = Runtime.runFork(runtime)(pullEffect);
            activeFiber = fiber;
            const exit = await Runtime.runPromise(runtime)(Fiber.await(fiber));
            if (activeFiber === fiber) {
              activeFiber = undefined;
            }

            if (closed) {
              return;
            }

            if (Exit.isSuccess(exit)) {
              const items = Chunk.toReadonlyArray(exit.value);
              for (const item of items) {
                if (item.byteLength > 0) {
                  buffered.push(item);
                }
              }
              const next = nextBuffered();
              if (next !== undefined) {
                controller.enqueue(next);
                return;
              }
              continue;
            }

            const failure = Cause.failureOption(exit.cause);
            await cleanup();
            if (Option.isSome(failure)) {
              if (Option.isNone(failure.value)) {
                controller.close();
                return;
              }
              controller.error(failure.value.value);
              return;
            }
            if (Cause.isInterruptedOnly(exit.cause)) {
              return;
            }
            controller.error(Cause.squash(exit.cause));
            return;
          }
        } catch (err) {
          await cleanup();
          controller.error(err);
        }
      },
      async cancel() {
        await cleanup();
      },
    },
    { highWaterMark: 0 },
  );
};

export const toReadableStream = <E>(
  stream: Stream.Stream<Uint8Array, E>,
): ReadableStream<Uint8Array> => toReadableStreamWithRuntime(stream, Runtime.defaultRuntime);

export const toReadableStreamEffect = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
): Effect.Effect<ReadableStream<Uint8Array>, never, R> =>
  Effect.map(Effect.runtime<R>(), (runtime) => toReadableStreamWithRuntime(stream, runtime));

export const fromReadableStream = (
  readable: ReadableStream<Uint8Array>,
): Stream.Stream<Uint8Array, PdfParseError> =>
  Stream.unwrapScoped(
    Effect.acquireRelease(
      Effect.try({
        try: () => readable.getReader(),
        catch: (cause) =>
          new PdfParseError({
            message: `Failed to acquire ReadableStream reader: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }),
      (reader) =>
        Effect.promise(async () => {
          try {
            await reader.cancel();
          } catch {
            // Stream may already be closed or errored.
          } finally {
            try {
              reader.releaseLock();
            } catch {
              // Lock may already be released.
            }
          }
        }),
    ).pipe(
      Effect.map((reader) =>
        Stream.repeatEffectOption(
          Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) =>
              Option.some(
                new PdfParseError({
                  message: `Failed to read from ReadableStream: ${cause instanceof Error ? cause.message : String(cause)}`,
                  cause,
                }),
              ),
          }).pipe(
            Effect.flatMap((result) =>
              result.done
                ? Effect.fail(Option.none())
                : Effect.succeed(
                    result.value instanceof Uint8Array
                      ? new Uint8Array(
                          result.value.buffer,
                          result.value.byteOffset,
                          result.value.byteLength,
                        )
                      : new Uint8Array(result.value),
                  ),
            ),
          ),
        ),
      ),
    ),
  );

const collectBytesImpl = <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
  maxBytes?: number,
): Effect.Effect<Uint8Array, E | PdfLimitError, R> =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let totalBytes = 0;

    return Stream.runForEach(stream, (chunk) => {
      totalBytes += chunk.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        return Limits.checkMaxBytes(totalBytes, maxBytes);
      }
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
      }
      return Effect.void;
    }).pipe(Effect.map(() => concatBytes(chunks, totalBytes)));
  });

export const collectBytes: {
  (
    maxBytes?: number,
  ): <E, R>(
    self: Stream.Stream<Uint8Array, E, R>,
  ) => Effect.Effect<Uint8Array, E | PdfLimitError, R>;
  <E, R>(
    self: Stream.Stream<Uint8Array, E, R>,
    maxBytes?: number,
  ): Effect.Effect<Uint8Array, E | PdfLimitError, R>;
} = Fn.dual((args) => isStream(args[0]), collectBytesImpl);
