# effect-pdf

Effect-native PDF parsing, creation, manipulation, AcroForm, and streaming engine for TypeScript.

- **Pure, browser-safe core (`effect-pdf`):** Zero Node.js built-ins or native bindings in any browser entrypoint. Works in browsers, Workers, Deno, Bun, and Node.js 22+.
- **Typed error channels (`effect-pdf/Diagnostic`):** Every failure mode (`PdfParseError`, `PdfEncryptedError`, `PdfCompressionError`, `PdfFontError`, `PdfImageError`, `PdfFormError`, `PdfLimitError`) is a `Data.TaggedError`, composable with `Effect.catchTag`.
- **Immutable & pipeable APIs:** `Function.dual` combinators across documents, pages, graphics, fonts, images, AcroForms, schemas, and streams.
- **Bounded by default (`effect-pdf/Limits`):** Configurable `PdfLimitsService` enforces byte, object, nesting depth, page count, decompressed size, and inflation ratio limits.

See [SPEC.md](./SPEC.md) for the architecture specification and [PLAN.md](./PLAN.md) for the M0–M6 roadmap.

## Installation

```bash
pnpm add effect-pdf effect
```

## Quickstart: Create, Draw, Embed Fonts & Images, and Load

```ts
import { Effect } from "effect";
import { Color, Document, Draw, Font, Image, Page } from "effect-pdf";

const program = Effect.gen(function* () {
  const doc0 = yield* Document.create({
    pages: [],
    metadata: { title: "Hello Effect PDF", author: "effect-pdf" },
  });

  const doc1 = Document.addPage(doc0, Document.LETTER_PAGE);
  const [helvetica, doc2] = yield* Font.embedStandardFont(doc1, "Helvetica");
  const doc3 = yield* Page.addPageResource(doc2, 0, "Font", helvetica.resourceName, helvetica.ref);

  const content = Draw.empty().pipe(
    Draw.drawRectangle({
      x: 48,
      y: 660,
      width: 516,
      height: 84,
      color: Color.rgb(0.95, 0.97, 1),
      borderColor: Color.rgb(0.1, 0.3, 0.6),
      borderWidth: 1.5,
    }),
    Draw.beginText,
    Draw.setFillColor(Color.Colors.Black),
    Draw.setFont(helvetica.resourceName, 20),
    Draw.moveText(64, 706),
    Draw.showText("Hello Effect PDF"),
    Draw.endText,
  );

  const doc4 = yield* Draw.applyToPage(doc3, 0, content);
  const bytes = yield* Document.save(doc4);

  // Reload and inspect
  const loaded = yield* Document.load(bytes);
  return { bytes, pageCount: loaded.pages.length };
});

const { bytes } = await Effect.runPromise(program);
```

To embed JPEG or PNG images (including alpha `SMask` transparency) or custom TrueType/OpenType fonts:

```ts
const [logo, docWithImage] = yield* Image.embedImage(doc, pngBytes);
const [customFont, docWithFont] = yield* Font.embedFont(docWithImage, ttfBytes);
```

## AcroForms & `Effect.Schema`

Create, inspect, fill, validate with `Effect.Schema`, and flatten AcroForm fields (text, checkbox, radio group, dropdown, option list, button):

```ts
import { Effect, Schema as S } from "effect";
import { Document, Form, Schema } from "effect-pdf";

const ApplicationSchema = S.Struct({
  applicantName: Schema.PdfTextField,
  age: Schema.PdfNumberField,
  accepted: Schema.PdfCheckbox,
});

const program = Effect.gen(function* () {
  const doc0 = yield* Document.create({ pages: [Document.LETTER_PAGE] });
  const doc1 = yield* Form.createTextField(doc0, {
    name: "applicantName",
    pageIndex: 0,
    x: 72,
    y: 700,
    width: 240,
    height: 24,
  });
  const doc2 = yield* Form.createTextField(doc1, {
    name: "age",
    pageIndex: 0,
    x: 72,
    y: 660,
    width: 80,
    height: 24,
  });
  const doc3 = yield* Form.createCheckBox(doc2, {
    name: "accepted",
    pageIndex: 0,
    x: 72,
    y: 620,
    width: 18,
    height: 18,
  });

  // Validated fill + typed decode (maps ParseError to PdfFormError)
  const filled = yield* Schema.fillForm(doc3, ApplicationSchema, {
    applicantName: "Ada Lovelace",
    age: 36,
    accepted: true,
  });
  const decoded = yield* Schema.decodeForm(filled, ApplicationSchema);

  // Optionally bake appearances into static page content
  const flattened = yield* Form.flatten(filled);
  return { decoded, bytes: yield* Document.save(flattened) };
});
```

## Pull-Driven Streaming

Serialize PDFs incrementally as an `Effect.Stream<Uint8Array, ...>` or convert directly to/from Web `ReadableStream`:

```ts
import { Effect } from "effect";
import { Document, StreamAdapter, saveStream } from "effect-pdf";

const program = Effect.gen(function* () {
  const doc = yield* Document.create({ pages: [Document.LETTER_PAGE] });
  const byteStream = saveStream(doc, { chunkSize: 16 * 1024 });

  // Adapt to a Web ReadableStream (e.g. for HTTP Response bodies)
  const webStream = StreamAdapter.toReadableStream(byteStream);

  // Or collect bounded bytes inside Effect
  const bytes = yield* StreamAdapter.collectBytes(byteStream, 10 * 1024 * 1024);
  return { webStream, bytes };
});
```

## Resource Limits (`PdfLimitsService`)

Protect parsers and codecs against untrusted or malformed inputs using `Limits.PdfLimitsService` or `Limits.withLimits`:

```ts
import { Effect } from "effect";
import { Document, Limits } from "effect-pdf";

const safeLoad = (bytes: Uint8Array) =>
  Document.load(bytes).pipe(
    Limits.withLimits({
      maxBytes: 10 * 1024 * 1024,
      maxObjects: 25_000,
      maxPages: 500,
      maxDecompressedBytes: 25 * 1024 * 1024,
      maxInflationRatio: 50,
    }),
    Effect.catchTag("PdfLimitError", (err) =>
      Effect.fail(new Error(`Rejected PDF (${err.limit}): ${err.message}`)),
    ),
  );
```

## Node.js File & Stream Helpers (`effect-pdf/node`)

All Node-specific APIs are isolated in `effect-pdf/node`:

```ts
import { Effect } from "effect";
import { Document } from "effect-pdf";
import { readPdfFile, writePdfFile, saveToNodeReadable } from "effect-pdf/node";

const program = Effect.gen(function* () {
  const input = yield* readPdfFile("./input.pdf");
  const doc = yield* Document.load(input);
  const output = yield* Document.save(doc);
  yield* writePdfFile("./output.pdf", output);

  // Or stream directly to a Node.js Readable
  const readable = saveToNodeReadable(doc, { chunkSize: 16 * 1024 });
  return readable;
});
```

## Sub-Path Exports

| Entrypoint | Runtime | Description |
| --- | --- | --- |
| `effect-pdf` | Universal | Re-exports all browser-safe namespaces plus `create`, `load`, `save`, `saveStream` |
| `effect-pdf/Document` | Universal | Document creation, loading, saving, page management, copy & merge |
| `effect-pdf/Page` | Universal | Page dimensions, rotation, MediaBox/CropBox, page resources |
| `effect-pdf/Draw` | Universal | Typed PDF content-stream builder (paths, shapes, text, transforms) |
| `effect-pdf/Color` | Universal | RGB, CMYK, and Grayscale color constructors & presets |
| `effect-pdf/Font` | Universal | Standard 14 & TrueType/OpenType font embedding, measurement, wrapping |
| `effect-pdf/StandardFonts` | Universal | Built-in Standard 14 font metrics and encodings |
| `effect-pdf/Image` | Universal | Pure-TS JPEG and PNG (with alpha `SMask`) image embedding |
| `effect-pdf/Form` | Universal | AcroForm reading, creation, filling, appearance streams, and flattening |
| `effect-pdf/Schema` | Universal | `Effect.Schema` AcroForm decoding, validated filling, and field schemas |
| `effect-pdf/StreamAdapter` | Universal | Pull-driven `saveStream`, Web `ReadableStream` adapters, `collectBytes` |
| `effect-pdf/Limits` | Universal | `PdfLimitsService`, `withLimits`, and resource bound guards |
| `effect-pdf/Diagnostic` | Universal | `Data.TaggedError` error hierarchy (`PdfParseError`, `PdfEncryptedError`, etc.) |
| `effect-pdf/Object` | Universal | Immutable PDF 1.7 primitive object model, constructors, and guards |
| `effect-pdf/Codec` | Universal | `FlateDecode`/`FlateEncode`, ASCIIHex, ASCII85, Predictor filters |
| `effect-pdf/Lexer` | Universal | Byte-level PDF 1.7 tokenizer |
| `effect-pdf/Parser` | Universal | Recursive-descent PDF 1.7 object, xref table, and xref stream parser |
| `effect-pdf/Writer` | Universal | Indirect object, xref table, object stream (`ObjStm`), and incremental writer |
| `effect-pdf/node` | Node.js | `readPdfFile`, `writePdfFile`, `toNodeReadable`, `fromNodeReadable`, `saveToNodeReadable` |

## Development

Requires Node.js `>= 22.12.0` and `pnpm@10.20.0`.

```bash
pnpm install
pnpm typecheck        # TypeScript strict typecheck
pnpm test             # Build + Vitest suite (including pdf-lib oracle & esbuild browser checks)
pnpm lint             # oxlint (--deny-warnings)
pnpm format:check     # oxfmt check
pnpm format           # Auto-format with oxfmt
pnpm check            # Full verification pipeline (typecheck + test + lint + format:check)
pnpm benchmark        # Run performance benchmark suite against dist/
pnpm benchmark:check  # Run benchmarks and fail if any budget is exceeded
```

## License

MIT © 2026 Ben Jacobson
