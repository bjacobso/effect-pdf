---
"effect-pdf": minor
---

Initial `0.1.0` release of `effect-pdf` — an Effect-native, browser-safe PDF 1.7 engine for TypeScript.

### Highlights (M1–M6)

- **PDF 1.7 Core Engine (M1):** Lexer, parser (classic xref tables, xref streams, object streams, incremental updates), immutable `PdfObject` model, typed `Diagnostic` errors (`Data.TaggedError`), and serializer/writer.
- **Codecs & Resource Limits (M2):** Pure Web/TypeScript stream codecs (`FlateDecode`, `ASCIIHexDecode`, `ASCII85Decode`, `RunLengthDecode`, `LZWDecode`, TIFF/PNG predictors) with configurable `Limits` (`maxBytes`, `maxObjects`, `maxDecompressedBytes`, `maxInflationRatio`, `maxNestingDepth`) to guard against decompression bombs and malformed inputs.
- **Pages, Graphics, Fonts & Images (M3–M4):** Pipeable `Document` and `Page` APIs (create, add, insert, remove, copy, merge, embed, rotate, media/crop boxes), `Draw` content streams (transforms, vector shapes, SVG paths, `ExtGState` opacity), `Color` spaces (RGB, CMYK, Gray, hex), Standard 14 & TrueType/OpenType font embedding with text measurement/wrapping, and JPEG/PNG image embedding.
- **AcroForms & `Effect.Schema` (M5):** Typed AcroForm field inspection, filling, flattening, and `Effect.Schema`-validated form data mapping.
- **Pull-Driven Streaming & Node Helpers (M6):** Streaming PDF read/write pipelines backed by `Effect` `Stream` alongside optional `effect-pdf/node` filesystem helpers while keeping all core entrypoints 100% browser-safe.
