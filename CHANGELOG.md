# effect-pdf

## 0.2.0

### Minor Changes

- 691dc3e: Add `effect-pdf/renderer` subpath export wrapping optional peer dependency `pdfjs-dist`:

  - `PdfRenderer` Effect service with `RenderedDocument` (`pageCount`, `getViewport`, `renderPage`, `getTextContent`) and typed `PdfRenderError`.
  - `makePdfJsLayer` and `PdfJsRendererLive` backed by `pdfjs-dist` (v4, v5, or v6), with `Scope`-managed document/page cleanup, `renderTask.cancel()` on fiber interruption, `devicePixelRatio` scaling, and `Uint8Array` buffer copying to prevent Web Worker detachment.
  - Top-level `open` and `renderPage` helpers accepting either `Uint8Array` or `Document.PdfDocument`.

### Patch Changes

- 5eb7a20: Use `effect/crypto` (`Digest` incl. MD5, `Cipher`, `SecureRandom`) in `PdfCrypto` and honor Effect's `FileSystem` service in `readPdfFile`/`writePdfFile` when provided.

## 0.1.0

### Minor Changes

- a8a03c6: Upgrade `effect` peer dependency to `^4.2.0` and migrate all services, schemas, streams, and error handling to Effect v4 idioms (`Context.Service`, `Schema` v4 with `Schema.FiniteFromString` / `Schema.decodeTo` / `Schema.SchemaError`, `Effect.result` / `Result`, `Cause.Done` / `Cause.findErrorOption`, `Stream.unfold` / `Stream.fromEffectRepeat`, and `Scope.Closeable`).
- 85f1950: Initial `0.1.0` release of `effect-pdf` — an Effect-native, browser-safe PDF 1.7 engine for TypeScript.

  ### Highlights (M1–M6)
  - **PDF 1.7 Core Engine (M1):** Lexer, parser (classic xref tables, xref streams, object streams, incremental updates), immutable `PdfObject` model, typed `Diagnostic` errors (`Data.TaggedError`), and serializer/writer.
  - **Codecs & Resource Limits (M2):** Pure Web/TypeScript stream codecs (`FlateDecode`, `ASCIIHexDecode`, `ASCII85Decode`, `RunLengthDecode`, `LZWDecode`, TIFF/PNG predictors) with configurable `Limits` (`maxBytes`, `maxObjects`, `maxDecompressedBytes`, `maxInflationRatio`, `maxNestingDepth`) to guard against decompression bombs and malformed inputs.
  - **Pages, Graphics, Fonts & Images (M3–M4):** Pipeable `Document` and `Page` APIs (create, add, insert, remove, copy, merge, embed, rotate, media/crop boxes), `Draw` content streams (transforms, vector shapes, SVG paths, `ExtGState` opacity), `Color` spaces (RGB, CMYK, Gray, hex), Standard 14 & TrueType/OpenType font embedding with text measurement/wrapping, and JPEG/PNG image embedding.
  - **AcroForms & `Effect.Schema` (M5):** Typed AcroForm field inspection, filling, flattening, and `Effect.Schema`-validated form data mapping.
  - **Pull-Driven Streaming & Node Helpers (M6):** Streaming PDF read/write pipelines backed by `Effect` `Stream` alongside optional `effect-pdf/node` filesystem helpers while keeping all core entrypoints 100% browser-safe.

- a2fee3c: Release `0.2.0` of `effect-pdf` — adding pluggable Effect crypto services, PDF encryption/decryption, PAdES/PKCS#7/CMS digital signatures, XFA inspection/stripping/data XML APIs, and expanded AcroForm widget/appearance support.

  ### Highlights
  - **Pluggable Effect Crypto Services (`effect-pdf/Crypto` & `effect-pdf/node`):** Introduced `PdfCrypto` with browser-safe `WebCrypto` (WebCrypto API + pure-TS fallbacks) and `NodeCryptoLive` (`node:crypto`), alongside `PdfSigner`, `PdfSignatureVerifier`, and `Clock`-aware signing timestamps.
  - **PDF Encryption & Decryption (`effect-pdf/Security`):** Full encryption and decryption support for RC4-40, RC4-128, AES-128, and AES-256 (R5/R6), `ignoreEncryption` loading mode, and automatic transparent decryption of owner-only encrypted documents.
  - **PAdES / PKCS#7 / CMS Digital Signatures (`effect-pdf/Asn1` & `effect-pdf/Signature`):** Added `signPdf`, `verifySignatures`, `SignatureField` inspection, and `removeUsageRights` backed by pure-TS ASN.1 DER encoding/decoding.
  - **XFA Forms (`effect-pdf/Xfa`):** Added XFA detection, `stripXfa` to remove XFA payloads while preserving AcroForm fields, and `<xfa:data>` XML read/write helpers.
  - **AcroForm & `Effect.Schema` Enhancements (`effect-pdf/Form` & `effect-pdf/Schema`):** Added full widget metadata, read-only/removal/multi-widget/appearance APIs, and automatic `/AP /N` appearance stream wiring in `Schema.fillForm`.
