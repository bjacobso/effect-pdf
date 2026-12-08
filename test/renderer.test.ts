import { Cause, Effect, Exit, Fiber, Option } from "effect";
import { describe, expect, it } from "vitest";
import { Color, Document, Draw, Font, Page } from "../src/index.js";
import * as Renderer from "../src/renderer.js";

const expectRenderError = async <A>(
  effect: Effect.Effect<A, Renderer.PdfRenderError>,
): Promise<Renderer.PdfRenderError> => {
  const exit = await Effect.runPromiseExit(effect);
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const err = Cause.findErrorOption(exit.cause);
    expect(Option.isSome(err)).toBe(true);
    if (Option.isSome(err)) {
      expect(err.value).toBeInstanceOf(Renderer.PdfRenderError);
      return err.value;
    }
  }
  throw new Error("Expected PdfRenderError");
};

const makeMockCanvas = (hasContext = true): Renderer.RenderCanvas => ({
  width: 0,
  height: 0,
  getContext: () => (hasContext ? {} : null),
});

describe("effect-pdf/renderer (mock pdfjs-dist)", () => {
  it("configures workerSrc, copies input bytes, renders with DPR, and destroys on scope exit", async () => {
    let destroyed = false;
    let cleanedUp = false;
    let receivedData: Uint8Array | undefined;
    let receivedTransform: ReadonlyArray<number> | undefined;

    const mockPdfJs: Renderer.PdfJsModule = {
      GlobalWorkerOptions: { workerSrc: "" },
      getDocument: (params) => {
        receivedData = params.data as Uint8Array;
        return {
          promise: Promise.resolve({
            numPages: 2,
            getPage: async (pageNumber) => {
              expect(pageNumber).toBe(1);
              return {
                getViewport: ({ scale, rotation }) => ({
                  width: 612 * scale,
                  height: 792 * scale,
                  scale,
                  rotation: rotation ?? 0,
                  transform: [scale, 0, 0, -scale, 0, 792 * scale],
                  viewBox: [0, 0, 612, 792],
                }),
                render: (renderParams) => {
                  receivedTransform = renderParams.transform;
                  return {
                    promise: Promise.resolve(),
                    cancel: () => {},
                  };
                },
                getTextContent: async () => ({
                  items: [
                    {
                      str: "Hello",
                      transform: [12, 0, 0, 12, 72, 700],
                      width: 30,
                      height: 12,
                      fontName: "g_d0_f1",
                      hasEOL: true,
                    },
                  ],
                }),
                cleanup: () => {
                  cleanedUp = true;
                },
              };
            },
            destroy: async () => {
              destroyed = true;
            },
          }),
          destroy: async () => {},
        };
      },
    };

    const layer = Renderer.makePdfJsLayer({
      pdfjs: mockPdfJs,
      workerSrc: "/assets/pdf.worker.min.mjs",
    });

    const sourceBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const canvas = makeMockCanvas();

    const viewport = await Effect.runPromise(
      Renderer.renderPage(sourceBytes, 0, canvas, { scale: 1.5, devicePixelRatio: 2 }).pipe(
        Effect.provide(layer),
      ),
    );

    expect(mockPdfJs.GlobalWorkerOptions?.workerSrc).toBe("/assets/pdf.worker.min.mjs");
    expect(receivedData).toBeDefined();
    expect(receivedData).not.toBe(sourceBytes);
    expect(Array.from(receivedData!)).toEqual([0x25, 0x50, 0x44, 0x46]);
    expect(viewport.width).toBe(918);
    expect(viewport.height).toBe(1188);
    expect(canvas.width).toBe(1836);
    expect(canvas.height).toBe(2376);
    expect(receivedTransform).toEqual([2, 0, 0, 2, 0, 0]);
    expect(cleanedUp).toBe(true);
    expect(destroyed).toBe(true);
  });

  it("cancels an in-flight renderTask when the Effect fiber is interrupted", async () => {
    let cancelled = false;
    let startedResolve: (() => void) | undefined;
    const renderStarted = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });

    const mockPdfJs: Renderer.PdfJsModule = {
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: ({ scale }) => ({
              width: 100 * scale,
              height: 100 * scale,
              scale,
              rotation: 0,
              transform: [1, 0, 0, 1, 0, 0],
              viewBox: [0, 0, 100, 100],
            }),
            render: () => {
              startedResolve?.();
              return {
                promise: new Promise<void>(() => {
                  // Intentionally never resolves unless cancelled
                }),
                cancel: () => {
                  cancelled = true;
                },
              };
            },
            getTextContent: async () => ({ items: [] }),
          }),
          destroy: async () => {},
        }),
        destroy: async () => {},
      }),
    };

    const layer = Renderer.makePdfJsLayer({ pdfjs: mockPdfJs });
    const canvas = makeMockCanvas();

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Renderer.renderPage(new Uint8Array([1, 2, 3]), 0, canvas),
        );
        yield* Effect.promise(() => renderStarted);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(layer)),
    );

    expect(cancelled).toBe(true);
  });

  it("returns typed PdfRenderError for out-of-bounds page, invalid scale, or missing 2d context", async () => {
    const mockPdfJs: Renderer.PdfJsModule = {
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getViewport: ({ scale }) => ({
              width: 100 * scale,
              height: 100 * scale,
              scale,
              rotation: 0,
              transform: [1, 0, 0, 1, 0, 0],
              viewBox: [0, 0, 100, 100],
            }),
            render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
            getTextContent: async () => ({ items: [] }),
          }),
          destroy: async () => {},
        }),
        destroy: async () => {},
      }),
    };

    const layer = Renderer.makePdfJsLayer({ pdfjs: mockPdfJs });
    const bytes = new Uint8Array([1, 2, 3]);

    const oob = await expectRenderError(
      Renderer.renderPage(bytes, 5, makeMockCanvas()).pipe(Effect.provide(layer)),
    );
    expect(oob.pageIndex).toBe(5);
    expect(oob.message).toContain("out of bounds");

    const badScale = await expectRenderError(
      Renderer.renderPage(bytes, 0, makeMockCanvas(), { scale: 0 }).pipe(Effect.provide(layer)),
    );
    expect(badScale.message).toContain("Invalid render scale");

    const noCtx = await expectRenderError(
      Renderer.renderPage(bytes, 0, makeMockCanvas(false)).pipe(Effect.provide(layer)),
    );
    expect(noCtx.message).toContain("Canvas 2D context is unavailable");
  });
});

describe("effect-pdf/renderer (real pdfjs-dist)", () => {
  it("opens an effect-pdf PdfDocument directly and reads viewport and text content", async () => {
    const pdfjs =
      (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as Renderer.PdfJsModule;
    const layer = Renderer.makePdfJsLayer({ pdfjs });

    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        const d0 = yield* Document.create({ pages: [] });
        const d1 = Document.addPage(d0, Document.LETTER_PAGE);
        const [helvetica, d2] = yield* Font.embedStandardFont(d1, "Helvetica");
        const d3 = yield* Page.addPageResource(
          d2,
          0,
          "Font",
          helvetica.resourceName,
          helvetica.ref,
        );
        const stream = Draw.create()
          .pipe(Draw.beginText)
          .pipe(Draw.setFillColor(Color.rgb(0, 0, 0)))
          .pipe(Draw.setFont(helvetica.resourceName, 14))
          .pipe(Draw.moveText(72, 720))
          .pipe(Draw.showText("Effect PDF Renderer"))
          .pipe(Draw.endText);
        return yield* Draw.applyToPage(d3, 0, stream);
      }),
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const rendered = yield* Renderer.open(doc);
          const viewport = yield* rendered.getViewport(0, { scale: 2 });
          const textItems = yield* rendered.getTextContent(0);
          return {
            pageCount: rendered.pageCount,
            viewport,
            text: textItems.map((item) => item.str).join(""),
          };
        }),
      ).pipe(Effect.provide(layer)),
    );

    expect(result.pageCount).toBe(1);
    expect(result.viewport.width).toBe(1224);
    expect(result.viewport.height).toBe(1584);
    expect(result.text).toContain("Effect PDF Renderer");
  });
});
