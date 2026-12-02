# effect-pdf Specification

## 1. Goals & Design Principles

`effect-pdf` is an Effect-native PDF 1.7 library for parsing, creating, modifying, and filling PDF documents in TypeScript across browsers, edge runtimes, and Node.js.

1. **Zero untyped throws:** Every fallible operation returns an `Effect.Effect<A, E, R>` with a structured `Data.TaggedError` union.
2. **Pure core, explicit capabilities:** The root package (`effect-pdf`) has zero Node.js built-in imports. Filesystem, font loading, and external codecs are provided via Effect services (`Context.Tag` / `Layer`) or `effect-pdf/node`.
3. **Immutable & pipeable API:** Document operations use `Pipeable` and `Function.dual` so both data-first and data-last (`pipe(...)`) styles work seamlessly.
4. **Bounded by default:** Parsing and decompression enforce configurable resource limits (`PdfLimitError`) to guard against zip bombs, deeply nested objects, and oversized xref tables.
5. **Differential conformance:** Generated and round-tripped PDFs are verified against `pdf-lib` (dev-only oracle) and spec fixtures.

## 2. Module Layout

| Export | Responsibility |
| --- | --- |
| `effect-pdf` | Root namespace barrel (`Diagnostic`, `PdfObject`, `Document`, top-level `create` / `save`). |
| `effect-pdf/Diagnostic` | `Data.TaggedError` hierarchy for all PDF failures. |
| `effect-pdf/Object` | PDF 1.7 object AST, constructors, and guards. |
| `effect-pdf/Document` | `PdfDocument` model, `create`, `load` (M2), `save`, and `Pipeable` / `Function.dual` combinators. |
| `effect-pdf/node` | Node.js `fs/promises` helpers (`readPdfFile`, `writePdfFile`). |

Future milestones add `./Parser`, `./Writer`, `./Stream`, `./Font`, `./Image`, `./Form`, and `./Schema`.

## 3. Error Hierarchy (`Diagnostic`)

All errors extend `Data.TaggedError` so callers can recover selectively via `Effect.catchTag`:

- `PdfParseError` — lexical, syntax, xref, or structural parse failures (with optional `offset`, `objectNumber`, `generation`).
- `PdfEncryptedError` — encrypted PDFs requiring credentials or unsupported security handlers.
- `PdfCompressionError` — stream filter decode/encode failures (Flate, ASCII85, ASCIIHex, LZW, RunLength).
- `PdfFontError` — font lookup, embedding, subsetting, or glyph encoding failures.
- `PdfImageError` — PNG/JPEG decoding, alpha channel, or color space errors.
- `PdfFormError` — missing AcroForm, unknown field, invalid field value, or appearance stream errors.
- `PdfLimitError` — exceeded resource budgets (`maxBytes`, `maxObjects`, `maxDepth`, `maxDecompressedBytes`, `maxPages`).

## 4. PDF Object Model (`Object`)

All PDF primitives are represented as readonly tagged records:

- `PdfNull` (`{ _tag: "PdfNull" }`)
- `PdfBool` (`{ _tag: "PdfBool", value: boolean }`)
- `PdfNumber` (`{ _tag: "PdfNumber", value: number }`)
- `PdfName` (`{ _tag: "PdfName", value: string }`)
- `PdfString` (`{ _tag: "PdfString", value: string }`)
- `PdfHexString` (`{ _tag: "PdfHexString", bytes: Uint8Array }`)
- `PdfArray` (`{ _tag: "PdfArray", items: ReadonlyArray<PdfObject> }`)
- `PdfDict` (`{ _tag: "PdfDict", entries: ReadonlyMap<string, PdfObject> }`)
- `PdfStream` (`{ _tag: "PdfStream", dict: PdfDict, data: Uint8Array }`)
- `PdfRef` (`{ _tag: "PdfRef", objectNumber: number, generation: number }`)

## 5. Document, Combinators & Services

- **Pipeable & dual combinators:** `Document.save`, page manipulation (`addPage`, `removePage`, `copyPages`, `merge`), metadata setters, and drawing helpers follow `Function.dual` and `Pipeable.Pipeable`.
- **`FontProvider` service (M4):** A `Context.Tag` resolving standard 14 PDF fonts (built-in) and custom TrueType/OpenType fonts via pluggable `Layer`s (in-memory, filesystem, fetch).
- **AcroForms + `Effect.Schema` (M5):** Typed form reading, filling, flattening, and schema-derived validation (`Form.decode(schema)` / `Form.fill(schema, data)`).
- **Streaming & Adapters (M6):** `Stream.Stream<Uint8Array>` serialization/ingestion and Web `ReadableStream` / Node adapters alongside `effect-pdf/node`.

## 6. Resource Limits & Security

Every parser and stream filter accepts a `PdfLimits` configuration (or `PdfLimitsService` layer) with safe defaults:
- Maximum input byte size
- Maximum indirect object count and xref entries
- Maximum container nesting depth
- Maximum decompressed stream size and inflation ratio

Exceeding any budget fails cleanly with `PdfLimitError`.

## 7. Differential Conformance

Continuous tests validate `effect-pdf` outputs against `pdf-lib` (dev dependency only, never bundled or shipped):
- Every generated PDF must parse cleanly with `pdf-lib` and preserve page count, dimensions, metadata, and form fields.
- Parser round-trips compare object graphs and page geometry against `pdf-lib` on synthetic and real-world PDFs.
