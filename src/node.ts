import * as fs from "node:fs/promises";
import { Readable } from "node:stream";
import { Cause, Chunk, Data, Effect, Exit, Fiber, Option, Runtime, Scope, Stream } from "effect";
import { PdfParseError } from "./Diagnostic.js";
import type * as Document from "./Document.js";
import { saveStream, type SaveStreamOptions } from "./StreamAdapter.js";

const textEncoder = new TextEncoder();

export class PdfNodeFsError extends Data.TaggedError("PdfNodeFsError")<{
  readonly operation: "read" | "write";
  readonly path: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const readPdfFile = (path: string): Effect.Effect<Uint8Array, PdfNodeFsError> =>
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
  });

export const writePdfFile = (
  path: string,
  bytes: Uint8Array,
): Effect.Effect<void, PdfNodeFsError> =>
  Effect.tryPromise({
    try: () => fs.writeFile(path, bytes),
    catch: (cause) =>
      new PdfNodeFsError({
        operation: "write",
        path,
        message: `Failed to write PDF file at "${path}"`,
        cause,
      }),
  });

export interface NodeReadableOptions {
  readonly highWaterMark?: number | undefined;
}

export const toNodeReadable = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  options?: NodeReadableOptions,
): Readable => {
  const runtime = Runtime.defaultRuntime;
  let scope: Scope.CloseableScope | undefined = undefined;
  let pullEffect: Effect.Effect<Chunk.Chunk<Uint8Array>, Option.Option<E>> | undefined = undefined;
  let activeFiber: Fiber.RuntimeFiber<Chunk.Chunk<Uint8Array>, Option.Option<E>> | undefined =
    undefined;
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
        await Runtime.runPromise(runtime)(Effect.asVoid(Fiber.interrupt(fiber)));
      }
      if (currentScope !== undefined) {
        await Runtime.runPromise(runtime)(Scope.close(currentScope, Exit.void));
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
                pulling = false;
                readable.push(next);
                return;
              }
              continue;
            }

            const failure = Cause.failureOption(exit.cause);
            await cleanup();
            pulling = false;
            if (Option.isSome(failure)) {
              if (Option.isNone(failure.value)) {
                readable.push(null);
                return;
              }
              const err = failure.value.value;
              readable.destroy(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            if (Cause.isInterruptedOnly(exit.cause)) {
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
  Stream.unwrapScoped(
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
        Stream.repeatEffectOption(
          Effect.tryPromise({
            try: () => state.iterator.next(),
            catch: (cause) =>
              Option.some(
                new PdfParseError({
                  message: `Failed to read from Node Readable stream: ${cause instanceof Error ? cause.message : String(cause)}`,
                  cause,
                }),
              ),
          }).pipe(
            Effect.flatMap((result) => {
              if (result.done) {
                state.finished = true;
                return Effect.fail(Option.none());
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
                Option.some(
                  new PdfParseError({
                    message: "Unsupported chunk type from Node Readable stream",
                    cause: value,
                  }),
                ),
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
