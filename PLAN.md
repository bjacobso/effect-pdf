# effect-pdf Roadmap

## Milestones

- [x] **M0 — Repository Scaffold & Minimal PDF 1.7 Writer (`0.0.0-stage`)**
  - Modern ESM + TypeScript strict toolchain (`pnpm`, `tsc`, `vitest`, `oxlint`, `oxfmt`, `esbuild`, Changesets, GitHub Actions CI + OIDC Release).
  - `Diagnostic` `Data.TaggedError` hierarchy.
  - Core `Object` model (PDF 1.7 primitives, constructors, guards).
  - Minimal `Document` shell (`create`, `save` emitting valid PDF 1.7 with `Pipeable` / `Function.dual`).
  - `effect-pdf/node` file helpers (`readPdfFile`, `writePdfFile`).
  - Browser `esbuild` bundle test (zero Node built-ins) and `pdf-lib` oracle verification.

- [x] **M1 — Serializer, XRef & Stream Filters**
  - Full indirect object serializer (strings, hex strings, names with `#XX` escaping, dicts, arrays, streams, xref tables, trailer).
  - `FlateDecode` / `FlateEncode` using Web `CompressionStream` / `DecompressionStream` (browser + Node 22+ compatible, zero native deps) plus ASCIIHex / ASCII85 filters.
  - Incremental update writer and object stream (`ObjStm`) support.

- [x] **M2 — Binary Lexer, Parser & Document Loader**
  - Byte-level PDF 1.7 lexer and recursive-descent parser with `PdfLimits` enforcement.
  - Classic xref table and xref stream (`XRefStm`) resolution, linearized PDFs, and incremental updates.
  - `Document.load(bytes)` + differential conformance suite against `pdf-lib`.

- [x] **M3 — Pages, Content Streams & Vector Graphics**
  - Page tree traversal, `addPage`, `insertPage`, `removePage`, `copyPages`, `merge`, rotation, MediaBox/CropBox.
  - Typed content-stream builder (graphics state, paths, fills, strokes, transforms, RGB/CMYK/Gray colors).

- [x] **M4 — Fonts (`FontProvider`) & Images**
  - `FontProvider` Effect service with built-in Standard 14 fonts and custom TTF/OTF embedding + subsetting.
  - Text layout helpers (measurement, wrapping, encoding).
  - JPEG and PNG (with alpha `SMask`) image embedding.

- [ ] **M5 — AcroForms & `Effect.Schema` Integration**
  - Read, create, fill, and flatten text, checkbox, radio, dropdown, and listbox fields.
  - Schema-typed form extraction and validation (`Effect.Schema`).

- [ ] **M6 — Streaming, Encryption Detection & `1.0.0` Polish**
  - `Effect.Stream` byte serialization and Web `ReadableStream` adapters.
  - Encryption dictionary inspection (`PdfEncryptedError` with handler metadata).
  - Benchmarks, conformance matrix, and API stabilization.
