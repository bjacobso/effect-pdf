---
"effect-pdf": minor
---

Add `effect-pdf/renderer` subpath export wrapping optional peer dependency `pdfjs-dist`:

- `PdfRenderer` Effect service with `RenderedDocument` (`pageCount`, `getViewport`, `renderPage`, `getTextContent`) and typed `PdfRenderError`.
- `makePdfJsLayer` and `PdfJsRendererLive` backed by `pdfjs-dist` (v4, v5, or v6), with `Scope`-managed document/page cleanup, `renderTask.cancel()` on fiber interruption, `devicePixelRatio` scaling, and `Uint8Array` buffer copying to prevent Web Worker detachment.
- Top-level `open` and `renderPage` helpers accepting either `Uint8Array` or `Document.PdfDocument`.
