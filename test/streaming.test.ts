import * as path from "node:path";
import { Readable } from "node:stream";
import { Chunk, Deferred, Effect, Fiber, Option, Stream } from "effect";
import { PDFDocument } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import * as Document from "../src/Document.js";
import * as Limits from "../src/Limits.js";
import { pdfDict, pdfName, pdfNumber, pdfStream } from "../src/Object.js";
import {
  collectBytes,
  DEFAULT_CHUNK_SIZE,
  fromReadableStream,
  saveStream,
  toReadableStream,
  toReadableStreamEffect,
} from "../src/StreamAdapter.js";
import { fromNodeReadable, saveToNodeReadable, toNodeReadable } from "../src/node.js";

const makeSampleDoc = (pageCount = 3): Effect.Effect<Document.PdfDocument> =>
  Effect.gen(function* () {
    let doc = yield* Document.create({
      pages: [],
      metadata: {
        title: "Streaming PDF Test",
        author: "effect-pdf",
        subject: "Wave 3 Streaming",
      },
    });
    for (let i = 0; i < pageCount; i++) {
      doc = Document.addPage(doc, { width: 612, height: 792 });
    }
    return doc;
  });

const makeLargeDoc = (objectCount = 60, payloadBytes = 512): Effect.Effect<Document.PdfDocument> =>
  Effect.gen(function* () {
    let doc = yield* Document.create({
      metadata: { title: "Large Streaming Doc" },
    });
    for (let i = 0; i < objectCount; i++) {
      const payload = new Uint8Array(payloadBytes);
      payload.fill(65 + (i % 26));
      const [, nextDoc] = Document.allocateObject(
        doc,
        pdfStream(
          pdfDict([
            ["Type", pdfName("TestPayload")],
            ["Index", pdfNumber(i)],
          ]),
          payload,
        ),
      );
      doc = nextDoc;
    }
    return doc;
  });

describe("StreamAdapter.saveStream", () => {
  it("produces byte-exact valid PDF matching Document.save with default chunkSize", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(3));
    const expected = await Effect.runPromise(Document.save(doc));

    const chunks = await Effect.runPromise(
      Stream.runCollect(saveStream(doc)).pipe(Effect.map(Chunk.toReadonlyArray)),
    );
    expect(chunks.length).toBeGreaterThanOrEqual(1);
    for (const chunk of chunks) {
      expect(chunk.byteLength).toBeGreaterThan(0);
      expect(chunk.byteLength).toBeLessThanOrEqual(DEFAULT_CHUNK_SIZE);
    }

    const streamed = await Effect.runPromise(collectBytes(saveStream(doc)));
    expect(streamed).toEqual(expected);

    const loaded = await Effect.runPromise(Document.load(streamed));
    expect(loaded.pages.length).toBe(3);
    expect(loaded.metadata.title).toBe("Streaming PDF Test");

    const pdfLibDoc = await PDFDocument.load(streamed);
    expect(pdfLibDoc.getPageCount()).toBe(3);
    expect(pdfLibDoc.getTitle()).toBe("Streaming PDF Test");
    expect(pdfLibDoc.getAuthor()).toBe("effect-pdf");
  });

  it("emits bounded chunks with small chunkSize (64 bytes) and produces byte-exact PDF", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(4));
    const expected = await Effect.runPromise(Document.save(doc));

    const stream = doc.pipe(saveStream({ chunkSize: 64 }));
    const chunks = await Effect.runPromise(
      Stream.runCollect(stream).pipe(Effect.map(Chunk.toReadonlyArray)),
    );

    expect(chunks.length).toBeGreaterThan(5);
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      expect(chunk.byteLength).toBeGreaterThan(0);
      expect(chunk.byteLength).toBeLessThanOrEqual(64);
      if (i < chunks.length - 1) {
        expect(chunk.byteLength).toBe(64);
      }
    }

    const streamed = await Effect.runPromise(stream.pipe(collectBytes()));
    expect(streamed).toEqual(expected);

    const loaded = await Effect.runPromise(Document.load(streamed));
    expect(loaded.pages.length).toBe(4);

    const pdfLibDoc = await PDFDocument.load(streamed);
    expect(pdfLibDoc.getPageCount()).toBe(4);
  });

  it("supports useObjectStreams: true with small and default chunkSize", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(5));
    const expected = await Effect.runPromise(Document.save(doc, { useObjectStreams: true }));

    const smallChunks = await Effect.runPromise(
      Stream.runCollect(saveStream(doc, { useObjectStreams: true, chunkSize: 64 })).pipe(
        Effect.map(Chunk.toReadonlyArray),
      ),
    );
    expect(smallChunks.length).toBeGreaterThan(2);
    for (const chunk of smallChunks) {
      expect(chunk.byteLength).toBeGreaterThan(0);
      expect(chunk.byteLength).toBeLessThanOrEqual(64);
    }

    const streamed = await Effect.runPromise(
      collectBytes(saveStream(doc, { useObjectStreams: true, chunkSize: 64 })),
    );
    expect(streamed).toEqual(expected);

    const loaded = await Effect.runPromise(Document.load(streamed));
    expect(loaded.pages.length).toBe(5);
    expect(loaded.metadata.title).toBe("Streaming PDF Test");

    const pdfLibDoc = await PDFDocument.load(streamed);
    expect(pdfLibDoc.getPageCount()).toBe(5);
    expect(pdfLibDoc.getTitle()).toBe("Streaming PDF Test");
  });

  it("is re-runnable across multiple executions of the same Stream", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));
    const stream = saveStream(doc, { chunkSize: 128 });

    const first = await Effect.runPromise(collectBytes(stream));
    const second = await Effect.runPromise(collectBytes(stream));
    expect(first).toEqual(second);
  });
});

describe("backpressure and interruption", () => {
  it("emits chunks lazily on pull and stops early with Stream.take(2) on a large document", async () => {
    const largeDoc = await Effect.runPromise(makeLargeDoc(60, 512));
    let emittedChunks = 0;

    const taken = await Effect.runPromise(
      saveStream(largeDoc, { chunkSize: 64 }).pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            emittedChunks += 1;
          }),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.map(Chunk.toReadonlyArray),
      ),
    );

    expect(taken.length).toBe(2);
    expect(emittedChunks).toBe(2);
    expect(taken[0]!.byteLength).toBe(64);
    expect(taken[1]!.byteLength).toBe(64);
    const header = new TextDecoder().decode(taken[0]!.subarray(0, 8));
    expect(header).toBe("%PDF-1.7");
  });

  it("terminates cleanly on fiber interruption while streaming", async () => {
    const largeDoc = await Effect.runPromise(makeLargeDoc(40, 256));
    let finalized = false;

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const firstChunkSeen = yield* Deferred.make<void>();
        const fiber = yield* saveStream(largeDoc, { chunkSize: 64 }).pipe(
          Stream.mapEffect((chunk) =>
            Deferred.succeed(firstChunkSeen, undefined).pipe(
              Effect.zipRight(Effect.sleep("50 millis")),
              Effect.as(chunk),
            ),
          ),
          Stream.ensuring(
            Effect.sync(() => {
              finalized = true;
            }),
          ),
          Stream.runDrain,
          Effect.fork,
        );

        yield* Deferred.await(firstChunkSeen);
        return yield* Fiber.interrupt(fiber);
      }),
    );

    expect(exit._tag).toBe("Failure");
    expect(finalized).toBe(true);
  });
});

describe("maxBytes limit enforcement", () => {
  it("fails with PdfLimitError in saveStream classic mode when maxBytes is exceeded", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));

    const err = await Effect.runPromise(
      Effect.flip(collectBytes(saveStream(doc, { chunkSize: 64, maxBytes: 100 }))),
    );
    expect(err._tag).toBe("PdfLimitError");
    if (err._tag === "PdfLimitError") {
      expect(err.limit).toBe("maxBytes");
      expect(err.max).toBe(100);
      expect(err.actual).toBeGreaterThan(100);
    }
  });

  it("fails with PdfLimitError in saveStream object-stream mode when maxBytes is exceeded", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));

    const err = await Effect.runPromise(
      Effect.flip(
        collectBytes(saveStream(doc, { useObjectStreams: true, chunkSize: 64, maxBytes: 100 })),
      ),
    );
    expect(err._tag).toBe("PdfLimitError");
  });

  it("respects Limits.withLimits when maxBytes option is omitted", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));

    const err = await Effect.runPromise(
      collectBytes(saveStream(doc, { chunkSize: 64 })).pipe(
        Limits.withLimits({ maxBytes: 80 }),
        Effect.flip,
      ),
    );
    expect(err._tag).toBe("PdfLimitError");
  });

  it("enforces maxBytes in collectBytes and short-circuits upstream", async () => {
    let pulled = 0;
    const source = Stream.unfoldEffect(0, (i) =>
      Effect.sync(() => {
        pulled += 1;
        return Option.some([new Uint8Array(64).fill(i), i + 1] as const);
      }),
    );

    const err = await Effect.runPromise(Effect.flip(collectBytes(source, 150)));
    expect(err._tag).toBe("PdfLimitError");
    expect(pulled).toBe(3); // 64, 128, 192 (> 150) -> stops immediately
  });
});

describe("Web ReadableStream adapters", () => {
  it("round-trips saveStream through toReadableStream and fromReadableStream", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(3));
    const expected = await Effect.runPromise(Document.save(doc));

    const webStream = toReadableStream(saveStream(doc, { chunkSize: 96 }));
    const effectStream = fromReadableStream(webStream);
    const bytes = await Effect.runPromise(collectBytes(effectStream));

    expect(bytes).toEqual(expected);
    expect(webStream.locked).toBe(false);

    const loaded = await Effect.runPromise(Document.load(bytes));
    expect(loaded.pages.length).toBe(3);
    const pdfLibDoc = await PDFDocument.load(bytes);
    expect(pdfLibDoc.getPageCount()).toBe(3);
  });

  it("supports toReadableStreamEffect with Effect runtime", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));
    const expected = await Effect.runPromise(Document.save(doc));

    const webStream = await Effect.runPromise(
      toReadableStreamEffect(saveStream(doc, { chunkSize: 128 })),
    );
    const bytes = await Effect.runPromise(collectBytes(fromReadableStream(webStream)));
    expect(bytes).toEqual(expected);
  });

  it("enforces true pull-driven backpressure and interrupts fiber on reader.cancel()", async () => {
    let pulled = 0;
    let finalized = false;

    const effectStream = Stream.unfoldEffect(0, (i) =>
      Effect.sync(() => {
        pulled += 1;
        return Option.some([new Uint8Array([i & 0xff]), i + 1] as const);
      }),
    ).pipe(
      Stream.ensuring(
        Effect.sync(() => {
          finalized = true;
        }),
      ),
    );

    const webStream = toReadableStream(effectStream);
    // Zero pulls before reader.read() is invoked (highWaterMark: 0)
    expect(pulled).toBe(0);

    const reader = webStream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(new Uint8Array([0]));
    expect(pulled).toBe(1);

    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(second.value).toEqual(new Uint8Array([1]));
    expect(pulled).toBe(2);

    await reader.cancel("consumer stopped");
    expect(finalized).toBe(true);
    expect(pulled).toBe(2);
  });

  it("cancels underlying Web ReadableStream and releases lock on early stop in fromReadableStream", async () => {
    let cancelled = false;
    let count = 0;

    const webStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        count += 1;
        controller.enqueue(new Uint8Array([count]));
      },
      cancel() {
        cancelled = true;
      },
    });

    const taken = await Effect.runPromise(
      fromReadableStream(webStream).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.map(Chunk.toReadonlyArray),
      ),
    );

    expect(taken.length).toBe(2);
    expect(cancelled).toBe(true);
    expect(webStream.locked).toBe(false);
  });

  it("propagates stream errors in toReadableStream and wraps source errors in fromReadableStream", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));
    const failingWeb = toReadableStream(saveStream(doc, { chunkSize: 64, maxBytes: 50 }));
    const reader = failingWeb.getReader();
    await expect(
      (async () => {
        for (;;) {
          const res = await reader.read();
          if (res.done) break;
        }
      })(),
    ).rejects.toMatchObject({ _tag: "PdfLimitError" });

    const brokenWeb = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("boom-web");
      },
    });
    const parseErr = await Effect.runPromise(
      Effect.flip(collectBytes(fromReadableStream(brokenWeb))),
    );
    expect(parseErr._tag).toBe("PdfParseError");
  });
});

describe("Node Readable adapters", () => {
  it("round-trips saveToNodeReadable through fromNodeReadable to a valid PDF", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(3));
    const expected = await Effect.runPromise(Document.save(doc));

    const nodeStream = saveToNodeReadable(doc, { chunkSize: 96 });
    const bytes = await Effect.runPromise(collectBytes(fromNodeReadable(nodeStream)));

    expect(bytes).toEqual(expected);
    const loaded = await Effect.runPromise(Document.load(bytes));
    expect(loaded.pages.length).toBe(3);
    const pdfLibDoc = await PDFDocument.load(bytes);
    expect(pdfLibDoc.getPageCount()).toBe(3);
  });

  it("supports toNodeReadable backpressure and interrupts fiber on destroy()", async () => {
    let pulled = 0;
    let finalized = false;

    const effectStream = Stream.unfoldEffect(0, (i) =>
      Effect.sync(() => {
        pulled += 1;
        return Option.some([new Uint8Array(64).fill(i & 0xff), i + 1] as const);
      }),
    ).pipe(
      Stream.ensuring(
        Effect.sync(() => {
          finalized = true;
        }),
      ),
    );

    const nodeStream = toNodeReadable(effectStream, { highWaterMark: 64 });
    expect(pulled).toBe(0);

    const firstChunk = await new Promise<Uint8Array>((resolve, reject) => {
      nodeStream.once("error", reject);
      nodeStream.once("readable", () => {
        const chunk = nodeStream.read(64) as Buffer | Uint8Array | null;
        if (chunk === null) {
          reject(new Error("Expected chunk"));
          return;
        }
        resolve(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      });
    });

    expect(firstChunk.byteLength).toBe(64);
    expect(pulled).toBeLessThanOrEqual(3);

    await new Promise<void>((resolve) => {
      nodeStream.once("close", () => resolve());
      nodeStream.destroy();
    });

    expect(finalized).toBe(true);
    const pulledAfterDestroy = pulled;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulled).toBe(pulledAfterDestroy);
  });

  it("destroys underlying Node Readable on early termination in fromNodeReadable", async () => {
    let destroyed = false;
    let index = 0;
    const nodeStream = new Readable({
      read() {
        index += 1;
        this.push(new Uint8Array([index]));
      },
      destroy(err, cb) {
        destroyed = true;
        cb(err);
      },
    });

    const taken = await Effect.runPromise(
      fromNodeReadable(nodeStream).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.map(Chunk.toReadonlyArray),
      ),
    );

    expect(taken.length).toBe(2);
    expect(destroyed).toBe(true);
  });

  it("propagates stream errors in toNodeReadable and wraps Node errors in fromNodeReadable", async () => {
    const doc = await Effect.runPromise(makeSampleDoc(2));
    const failingNode = saveToNodeReadable(doc, { chunkSize: 64, maxBytes: 50 });

    const emittedError = await new Promise<unknown>((resolve) => {
      failingNode.on("error", (err) => resolve(err));
      failingNode.resume();
    });
    expect(emittedError).toMatchObject({ _tag: "PdfLimitError" });

    const brokenNode = new Readable({
      read() {
        this.destroy(new Error("boom-node"));
      },
    });
    const parseErr = await Effect.runPromise(
      Effect.flip(collectBytes(fromNodeReadable(brokenNode))),
    );
    expect(parseErr._tag).toBe("PdfParseError");
  });
});

describe("StreamAdapter browser bundle check", () => {
  it("bundles src/StreamAdapter.ts for the browser with zero Node built-ins", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: path.resolve("src/StreamAdapter.ts"),
      platform: "browser",
      external: ["effect"],
      onwarn: (warning) => {
        warnings.push(warning.message);
      },
    });
    try {
      const { output } = await bundle.generate({ format: "esm" });
      expect(warnings).toEqual([]);
      const chunks = output.filter((item) => item.type === "chunk");
      expect(chunks).toHaveLength(1);

      const chunk = chunks[0]!;
      expect(chunk.moduleIds.some((input) => input.startsWith("node:"))).toBe(false);
      expect(chunk.imports.some((imp) => imp.startsWith("node:"))).toBe(false);
      expect(chunk.code).not.toMatch(/node:(fs|path|os|crypto|stream|zlib|buffer)/);
      expect(chunk.code).not.toMatch(/\bBuffer\./);
    } finally {
      await bundle.close();
    }
  });
});
