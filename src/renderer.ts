import { Context, Effect, Layer, type Scope } from "effect";
import { PdfRenderError } from "./Diagnostic.js";
import * as Document from "./Document.js";

export { PdfRenderError };

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

export type PdfRenderSource = Uint8Array | Document.PdfDocument;

export interface OpenDocumentOptions {
  readonly password?: string | undefined;
  readonly cMapUrl?: string | undefined;
  readonly cMapPacked?: boolean | undefined;
  readonly standardFontDataUrl?: string | undefined;
}

export interface PageViewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly rotation: number;
  readonly transform: readonly [number, number, number, number, number, number];
  readonly viewBox: readonly [number, number, number, number];
}

export interface ViewportOptions {
  readonly scale?: number | undefined;
  readonly rotation?: number | undefined;
}

export interface RenderCanvasContext2D {
  readonly canvas?: RenderCanvas | undefined;
}

export interface RenderCanvas {
  width: number;
  height: number;
  getContext(contextId: "2d"): RenderCanvasContext2D | null;
}

export interface RenderPageOptions extends ViewportOptions {
  readonly background?: string | undefined;
  readonly devicePixelRatio?: number | undefined;
  readonly intent?: "display" | "print" | "any" | undefined;
  readonly annotationMode?: number | undefined;
}

export interface TextItem {
  readonly str: string;
  readonly transform: ReadonlyArray<number>;
  readonly width: number;
  readonly height: number;
  readonly fontName: string;
  readonly hasEOL: boolean;
}

export interface RenderedDocument {
  readonly pageCount: number;
  readonly getViewport: (
    pageIndex: number,
    options?: ViewportOptions,
  ) => Effect.Effect<PageViewport, PdfRenderError>;
  readonly renderPage: (
    pageIndex: number,
    canvas: RenderCanvas,
    options?: RenderPageOptions,
  ) => Effect.Effect<PageViewport, PdfRenderError>;
  readonly getTextContent: (
    pageIndex: number,
  ) => Effect.Effect<ReadonlyArray<TextItem>, PdfRenderError>;
}

export interface PdfRendererService {
  readonly open: (
    source: PdfRenderSource,
    options?: OpenDocumentOptions,
  ) => Effect.Effect<RenderedDocument, PdfRenderError, Scope.Scope>;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class PdfRenderer extends Context.Service<PdfRenderer, PdfRendererService>()(
  "effect-pdf/PdfRenderer",
) {
  static readonly layer = (service: PdfRendererService): Layer.Layer<PdfRenderer> =>
    Layer.succeed(PdfRenderer, service);
}

// ---------------------------------------------------------------------------
// Structural pdfjs-dist Interface (supports v4, v5, v6 and custom/legacy builds)
// ---------------------------------------------------------------------------

export interface PdfJsViewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly rotation: number;
  readonly transform: ReadonlyArray<number>;
  readonly viewBox: ReadonlyArray<number>;
}

export interface PdfJsRenderTask {
  readonly promise: Promise<void>;
  readonly cancel: () => void;
}

export interface PdfJsTextContent {
  readonly items: ReadonlyArray<{
    readonly str?: string;
    readonly transform?: ReadonlyArray<number>;
    readonly width?: number;
    readonly height?: number;
    readonly fontName?: string;
    readonly hasEOL?: boolean;
  }>;
}

export interface PdfJsPageProxy {
  readonly getViewport: (params: {
    readonly scale: number;
    readonly rotation?: number;
  }) => PdfJsViewport;
  readonly render: (params: {
    readonly canvasContext: RenderCanvasContext2D;
    readonly viewport: PdfJsViewport;
    readonly canvas?: RenderCanvas;
    readonly transform?: ReadonlyArray<number>;
    readonly background?: string;
    readonly intent?: string;
    readonly annotationMode?: number;
  }) => PdfJsRenderTask;
  readonly getTextContent: () => Promise<PdfJsTextContent>;
  readonly cleanup?: () => boolean | void;
}

export interface PdfJsDocumentProxy {
  readonly numPages: number;
  readonly getPage: (pageNumber: number) => Promise<PdfJsPageProxy>;
  readonly destroy?: () => Promise<void> | void;
}

export interface PdfJsLoadingTask {
  readonly promise: Promise<PdfJsDocumentProxy>;
  readonly destroy: () => Promise<void> | void;
}

export interface PdfJsModule {
  readonly GlobalWorkerOptions?: {
    workerSrc: string;
  };
  readonly getDocument: (params: Record<string, unknown>) => PdfJsLoadingTask;
}

export interface PdfJsLayerOptions {
  /** URL or path to the pdf.js worker script (sets `GlobalWorkerOptions.workerSrc`). */
  readonly workerSrc?: string | undefined;
  /** Optional pre-imported `pdfjs-dist` module (e.g. `pdfjs-dist/legacy/build/pdf.mjs` or a test double). */
  readonly pdfjs?: PdfJsModule | undefined;
  readonly cMapUrl?: string | undefined;
  readonly cMapPacked?: boolean | undefined;
  readonly standardFontDataUrl?: string | undefined;
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

const toRenderError = (message: string, cause?: unknown, pageIndex?: number): PdfRenderError =>
  new PdfRenderError({
    message,
    ...(pageIndex !== undefined ? { pageIndex } : {}),
    ...(cause !== undefined ? { cause } : {}),
  });

const normalizeViewport = (vp: PdfJsViewport): PageViewport => ({
  width: vp.width,
  height: vp.height,
  scale: vp.scale,
  rotation: vp.rotation,
  transform: [
    vp.transform[0] ?? 1,
    vp.transform[1] ?? 0,
    vp.transform[2] ?? 0,
    vp.transform[3] ?? 1,
    vp.transform[4] ?? 0,
    vp.transform[5] ?? 0,
  ],
  viewBox: [
    vp.viewBox[0] ?? 0,
    vp.viewBox[1] ?? 0,
    vp.viewBox[2] ?? vp.width,
    vp.viewBox[3] ?? vp.height,
  ],
});

const validatePageIndex = (
  pageIndex: number,
  pageCount: number,
): Effect.Effect<number, PdfRenderError> => {
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    return Effect.fail(
      toRenderError(
        `Page index ${pageIndex} out of bounds (document has ${pageCount} page${pageCount === 1 ? "" : "s"})`,
        undefined,
        pageIndex,
      ),
    );
  }
  return Effect.succeed(pageIndex + 1);
};

const loadPdfJs = (override?: PdfJsModule): Effect.Effect<PdfJsModule, PdfRenderError> => {
  if (override !== undefined) {
    return Effect.succeed(override);
  }
  return Effect.tryPromise({
    try: () => import("pdfjs-dist") as unknown as Promise<PdfJsModule>,
    catch: (cause) =>
      toRenderError(
        'Failed to load optional peer dependency "pdfjs-dist". Install it (`pnpm add pdfjs-dist`) or pass `{ pdfjs }` to `makePdfJsLayer`.',
        cause,
      ),
  });
};

const resolveBytes = (source: PdfRenderSource): Effect.Effect<Uint8Array, PdfRenderError> => {
  if (source instanceof Uint8Array) {
    // Copy so pdfjs-dist transferring the ArrayBuffer to a Web Worker cannot detach the caller's buffer.
    return Effect.succeed(new Uint8Array(source));
  }
  return Document.save(source).pipe(
    Effect.mapError((cause) =>
      toRenderError("Failed to serialize PdfDocument for rendering", cause),
    ),
  );
};

// ---------------------------------------------------------------------------
// pdfjs-dist Service & Layer
// ---------------------------------------------------------------------------

const makePdfJsService = (pdfjs: PdfJsModule, defaults: PdfJsLayerOptions): PdfRendererService => ({
  open: (source, options) =>
    Effect.gen(function* () {
      const bytes = yield* resolveBytes(source);

      const params: Record<string, unknown> = { data: bytes };
      const password = options?.password;
      const cMapUrl = options?.cMapUrl ?? defaults.cMapUrl;
      const cMapPacked = options?.cMapPacked ?? defaults.cMapPacked;
      const standardFontDataUrl = options?.standardFontDataUrl ?? defaults.standardFontDataUrl;

      if (password !== undefined) params.password = password;
      if (cMapUrl !== undefined) params.cMapUrl = cMapUrl;
      if (cMapPacked !== undefined) params.cMapPacked = cMapPacked;
      if (standardFontDataUrl !== undefined) params.standardFontDataUrl = standardFontDataUrl;

      const pdfDoc = yield* Effect.acquireRelease(
        Effect.callback<PdfJsDocumentProxy, PdfRenderError>((resume) => {
          const loadingTask = pdfjs.getDocument(params);
          loadingTask.promise.then(
            (doc) => resume(Effect.succeed(doc)),
            (cause) =>
              resume(
                Effect.fail(
                  toRenderError(
                    cause instanceof Error ? cause.message : "Failed to open PDF with pdfjs-dist",
                    cause,
                  ),
                ),
              ),
          );
          return Effect.sync(() => {
            void Promise.resolve(loadingTask.destroy()).catch(() => {});
          });
        }),
        (doc) => Effect.promise(() => Promise.resolve(doc.destroy?.()).catch(() => {})),
      );

      const pageCount = pdfDoc.numPages;

      const withPage = <A>(
        pageIndex: number,
        use: (page: PdfJsPageProxy) => Effect.Effect<A, PdfRenderError>,
      ): Effect.Effect<A, PdfRenderError> =>
        Effect.scoped(
          Effect.gen(function* () {
            const pageNumber = yield* validatePageIndex(pageIndex, pageCount);
            const page = yield* Effect.acquireRelease(
              Effect.tryPromise({
                try: () => pdfDoc.getPage(pageNumber),
                catch: (cause) =>
                  toRenderError(`Failed to load page ${pageIndex}`, cause, pageIndex),
              }),
              (p) =>
                Effect.sync(() => {
                  try {
                    p.cleanup?.();
                  } catch {
                    // Best-effort page cleanup
                  }
                }),
            );
            return yield* use(page);
          }),
        );

      const renderedDoc: RenderedDocument = {
        pageCount,

        getViewport: (pageIndex, opts) =>
          withPage(pageIndex, (page) =>
            Effect.try({
              try: () => {
                const scale = opts?.scale ?? 1;
                const vp = page.getViewport({
                  scale,
                  ...(opts?.rotation !== undefined ? { rotation: opts.rotation } : {}),
                });
                return normalizeViewport(vp);
              },
              catch: (cause) =>
                toRenderError(`Failed to compute viewport for page ${pageIndex}`, cause, pageIndex),
            }),
          ),

        renderPage: (pageIndex, canvas, opts) =>
          withPage(pageIndex, (page) =>
            Effect.gen(function* () {
              const context = canvas.getContext("2d");
              if (context === null) {
                return yield* Effect.fail(
                  toRenderError("Canvas 2D context is unavailable", undefined, pageIndex),
                );
              }

              const scale = opts?.scale ?? 1;
              const dpr = opts?.devicePixelRatio ?? 1;
              if (!Number.isFinite(scale) || scale <= 0) {
                return yield* Effect.fail(
                  toRenderError(`Invalid render scale: ${scale}`, undefined, pageIndex),
                );
              }
              if (!Number.isFinite(dpr) || dpr <= 0) {
                return yield* Effect.fail(
                  toRenderError(`Invalid devicePixelRatio: ${dpr}`, undefined, pageIndex),
                );
              }

              const viewport = page.getViewport({
                scale,
                ...(opts?.rotation !== undefined ? { rotation: opts.rotation } : {}),
              });

              canvas.width = Math.max(1, Math.ceil(viewport.width * dpr));
              canvas.height = Math.max(1, Math.ceil(viewport.height * dpr));

              yield* Effect.callback<void, PdfRenderError>((resume) => {
                const renderTask = page.render({
                  canvasContext: context,
                  canvas,
                  viewport,
                  ...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}),
                  ...(opts?.background !== undefined ? { background: opts.background } : {}),
                  ...(opts?.intent !== undefined ? { intent: opts.intent } : {}),
                  ...(opts?.annotationMode !== undefined
                    ? { annotationMode: opts.annotationMode }
                    : {}),
                });

                renderTask.promise.then(
                  () => resume(Effect.void),
                  (cause) =>
                    resume(
                      Effect.fail(
                        toRenderError(
                          cause instanceof Error
                            ? cause.message
                            : `Failed to render page ${pageIndex}`,
                          cause,
                          pageIndex,
                        ),
                      ),
                    ),
                );

                return Effect.sync(() => {
                  try {
                    renderTask.cancel();
                  } catch {
                    // Ignore cancellation errors if task already settled
                  }
                });
              });

              return normalizeViewport(viewport);
            }),
          ),

        getTextContent: (pageIndex) =>
          withPage(pageIndex, (page) =>
            Effect.tryPromise({
              try: async () => {
                const content = await page.getTextContent();
                const items: Array<TextItem> = [];
                for (const item of content.items) {
                  if (typeof item.str === "string") {
                    items.push({
                      str: item.str,
                      transform: item.transform ?? [],
                      width: item.width ?? 0,
                      height: item.height ?? 0,
                      fontName: item.fontName ?? "",
                      hasEOL: item.hasEOL ?? false,
                    });
                  }
                }
                return items;
              },
              catch: (cause) =>
                toRenderError(
                  `Failed to extract text content for page ${pageIndex}`,
                  cause,
                  pageIndex,
                ),
            }),
          ),
      };

      return renderedDoc;
    }),
});

/**
 * Build a `PdfRenderer` layer backed by `pdfjs-dist`.
 * Configures `GlobalWorkerOptions.workerSrc` when `workerSrc` is provided.
 */
export const makePdfJsLayer = (
  options: PdfJsLayerOptions = {},
): Layer.Layer<PdfRenderer, PdfRenderError> =>
  Layer.effect(
    PdfRenderer,
    Effect.gen(function* () {
      const pdfjs = yield* loadPdfJs(options.pdfjs);
      if (options.workerSrc !== undefined && pdfjs.GlobalWorkerOptions !== undefined) {
        pdfjs.GlobalWorkerOptions.workerSrc = options.workerSrc;
      }
      return makePdfJsService(pdfjs, options);
    }),
  );

/** Default `PdfRenderer` layer that dynamically imports optional peer `pdfjs-dist`. */
export const PdfJsRendererLive: Layer.Layer<PdfRenderer, PdfRenderError> = makePdfJsLayer();

// ---------------------------------------------------------------------------
// Top-level Convenience API
// ---------------------------------------------------------------------------

/** Open a `Uint8Array` or `PdfDocument` in the active `PdfRenderer` within a `Scope`. */
export const open = (
  source: PdfRenderSource,
  options?: OpenDocumentOptions,
): Effect.Effect<RenderedDocument, PdfRenderError, PdfRenderer | Scope.Scope> =>
  Effect.gen(function* () {
    const renderer = yield* PdfRenderer;
    return yield* renderer.open(source, options);
  });

/** One-shot scoped helper to open a PDF, render a single 0-based page to `canvas`, and clean up. */
export const renderPage = (
  source: PdfRenderSource,
  pageIndex: number,
  canvas: RenderCanvas,
  options?: RenderPageOptions & OpenDocumentOptions,
): Effect.Effect<PageViewport, PdfRenderError, PdfRenderer> =>
  Effect.scoped(
    Effect.gen(function* () {
      const doc = yield* open(source, options);
      return yield* doc.renderPage(pageIndex, canvas, options);
    }),
  );
