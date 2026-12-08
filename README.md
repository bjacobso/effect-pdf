# effect-pdf

Effect-native PDF parsing, creation, manipulation, AcroForm, and streaming engine for TypeScript.

- **Pure, browser-safe core (`effect-pdf`):** Zero Node.js built-ins or native bindings in any browser entrypoint. Works in browsers, Workers, Deno, Bun, and Node.js 22+.
- **Typed error channels (`effect-pdf/Diagnostic`):** Every failure mode (`PdfParseError`, `PdfEncryptedError`, `PdfSignatureError`, `PdfCompressionError`, `PdfFontError`, `PdfImageError`, `PdfFormError`, `PdfLimitError`, `PdfRenderError`) is a `Data.TaggedError`, composable with `Effect.catchTag`.
- **Immutable & pipeable APIs:** `Function.dual` combinators across documents, pages, graphics, fonts, images, AcroForms, schemas, security, signatures, XFA, and streams.
- **Bounded by default (`effect-pdf/Limits`):** Configurable `PdfLimitsService` enforces byte, object, nesting depth, page count, decompressed size, and inflation ratio limits.

See [SPEC.md](./SPEC.md) for the architecture specification and [PLAN.md](./PLAN.md) for the M0–M7 roadmap.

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

  // Validated fill + typed decode (maps SchemaError to PdfFormError)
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

## Encryption & Decryption

Encrypt and decrypt PDFs with RC4-40, RC4-128, AES-128, or AES-256 (R5/R6). By default `effect-pdf` uses the browser-safe WebCrypto implementation (`Crypto.PdfCrypto`); in Node.js you can optionally provide `NodeCryptoLive` from `effect-pdf/node`:

```ts
import { Effect } from "effect";
import { Document } from "effect-pdf";
import { NodeCryptoLive } from "effect-pdf/node";

const program = Effect.gen(function* () {
  const doc = yield* Document.create({ pages: [Document.LETTER_PAGE] });

  // Encrypt on save (defaults to AES-256)
  const encryptedBytes = yield* Document.save(doc, {
    encryption: {
      userPassword: "secret",
      ownerPassword: "admin",
      algorithm: "AES-256",
      permissions: { print: true, copy: false, modify: false },
    },
  });

  // Decrypt on load with the user or owner password
  const decrypted = yield* Document.load(encryptedBytes, { password: "secret" });

  // Or inspect encrypted metadata / structure without decrypting
  const raw = yield* Document.load(encryptedBytes, { ignoreEncryption: true });

  return { decrypted, raw };
}).pipe(Effect.provide(NodeCryptoLive)); // optional; omit to use default WebCrypto
```

Owner-only encrypted PDFs (empty user password) are transparently decrypted on `Document.load(bytes)` without passing a password.

## Digital Signatures

Create signature fields, strip Adobe Reader usage-rights extensions (`Document.removeUsageRights`), sign PDFs incrementally with PAdES / PKCS#7 / CMS detached signatures (`adbe.pkcs7.detached` or `ETSI.CAdES.detached`), and verify embedded signatures:

```ts
import { Effect } from "effect";
import { Document, Form, Signature } from "effect-pdf";
import { makeNodePemSigner } from "effect-pdf/node";

const program = Effect.gen(function* () {
  const doc0 = yield* Document.create({ pages: [Document.LETTER_PAGE] });
  const doc1 = yield* Form.createSignatureField(doc0, {
    name: "Signature1",
    pageIndex: 0,
    x: 72,
    y: 120,
    width: 220,
    height: 50,
  });

  // Strip Adobe Reader usage-rights (/Perms /UR3) before modifying/signing if needed
  const clean = Document.removeUsageRights(doc1);
  const unsignedBytes = yield* Document.save(clean);

  // Use makeNodePemSigner in Node.js, or Signature.makeWebCryptoSigner in browsers/Workers
  const signer = makeNodePemSigner({
    privateKeyPem,
    certificateDer,
    digestAlgorithm: "SHA-256",
  });

  // Pass signer directly or provide Signature.PdfSigner.layer(signer)
  const signedBytes = yield* Signature.signPdf(unsignedBytes, {
    signer,
    fieldName: "Signature1",
    reason: "Approved",
    location: "San Francisco, CA",
    contactInfo: "security@example.com",
  });

  // Verify byte-range integrity and cryptographic signature validity
  const results = yield* Signature.verifySignatures(signedBytes);
  return { signedBytes, results };
});
```

For browsers, Workers, or custom KMS/HSM backends, construct a signer with `Signature.makeWebCryptoSigner({ privateKey, certificateDer })` or implement `Signature.PdfSignerService` and provide it via `Signature.PdfSigner.layer(service)`.

## XFA Forms

Detect XFA payloads, strip XFA while preserving AcroForm fields, and read or update `<xfa:data>` XML values:

```ts
import { Effect } from "effect";
import { Document, Xfa } from "effect-pdf";

const program = (pdfBytes: Uint8Array) =>
  Effect.gen(function* () {
    const doc = yield* Document.load(pdfBytes);

    if (Xfa.hasXfa(doc)) {
      const xfaOnly = Xfa.isXfaOnly(doc);
      const data = yield* Xfa.readXfaData(doc);
      const updated = yield* Xfa.fillXfaData(doc, {
        firstName: "Ada",
        lastName: "Lovelace",
      });

      // Or remove /XFA so standard AcroForm viewers render the AcroForm layer
      const stripped = Xfa.stripXfa(updated);
      return { xfaOnly, data, bytes: yield* Document.save(stripped) };
    }

    return { xfaOnly: false, data: {}, bytes: pdfBytes };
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

## Browser Page Rendering (`effect-pdf/renderer`)

Render PDF pages to `<canvas>`, compute page viewports, and extract text content in the browser by wrapping the optional peer dependency `pdfjs-dist` (`^4.0.0 || ^5.0.0 || ^6.0.0`):

```bash
pnpm add pdfjs-dist
```

Provide `makePdfJsLayer` once with your bundler's worker URL, then pass either raw `Uint8Array` bytes or an `effect-pdf` `PdfDocument` directly:

```ts
import { Effect } from "effect";
import * as Renderer from "effect-pdf/renderer";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";

// Provide once in your browser runtime / Layer
const PdfRendererLive = Renderer.makePdfJsLayer({
  workerSrc,
  // Optional if self-hosting CMaps or standard fonts:
  // cMapUrl: "/pdfjs/cmaps/",
  // cMapPacked: true,
});

// One-shot render of a single 0-based page to a <canvas>
const renderPreview = (
  source: Renderer.PdfRenderSource, // Uint8Array | Document.PdfDocument
  pageIndex: number,
  canvas: HTMLCanvasElement,
  scale = 1.5,
) =>
  Renderer.renderPage(source, pageIndex, canvas, {
    scale,
    devicePixelRatio: window.devicePixelRatio,
  }).pipe(Effect.provide(PdfRendererLive));
```

For multi-page viewers, use `Renderer.open` inside an `Effect.scoped` session so `PDFDocumentProxy.destroy()` runs automatically on close, and in-flight `renderTask.cancel()` fires automatically if a fiber is interrupted (e.g. rapid zoom or document switching):

```ts
const viewerSession = (source: Renderer.PdfRenderSource, canvas: HTMLCanvasElement) =>
  Effect.scoped(
    Effect.gen(function* () {
      const pdf = yield* Renderer.open(source);
      const viewport = yield* pdf.getViewport(0, { scale: 1.5 });
      yield* pdf.renderPage(0, canvas, {
        scale: 1.5,
        devicePixelRatio: window.devicePixelRatio,
      });
      const text = yield* pdf.getTextContent(0);
      return { pageCount: pdf.pageCount, viewport, text };
    }),
  ).pipe(Effect.provide(PdfRendererLive));
```

In tests or Node.js, swap in a mock via `Renderer.PdfRenderer.layer(service)` or pass `pdfjs-dist/legacy/build/pdf.mjs` via `Renderer.makePdfJsLayer({ pdfjs })`.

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
| `effect-pdf/Crypto` | Universal | Pluggable `PdfCrypto` service with browser-safe WebCrypto + pure-TS MD5/RC4/AES-ECB |
| `effect-pdf/Security` | Universal | PDF encryption/decryption (RC4-40, RC4-128, AES-128, AES-256 R5/R6) and permissions |
| `effect-pdf/Asn1` | Universal | Pure-TS ASN.1 DER encoder/decoder and OID/X.509 helpers |
| `effect-pdf/Signature` | Universal | PAdES / PKCS#7 / CMS `signPdf`, `verifySignatures`, `PdfSigner`, `makeWebCryptoSigner` |
| `effect-pdf/Xfa` | Universal | XFA detection (`hasXfa`, `isXfaOnly`), `stripXfa`, packet access, and `<xfa:data>` read/fill |
| `effect-pdf/Limits` | Universal | `PdfLimitsService`, `withLimits`, and resource bound guards |
| `effect-pdf/Diagnostic` | Universal | `Data.TaggedError` error hierarchy (`PdfParseError`, `PdfEncryptedError`, `PdfSignatureError`, etc.) |
| `effect-pdf/Object` | Universal | Immutable PDF 1.7 primitive object model, constructors, and guards |
| `effect-pdf/Codec` | Universal | `FlateDecode`/`FlateEncode`, ASCIIHex, ASCII85, Predictor filters |
| `effect-pdf/Lexer` | Universal | Byte-level PDF 1.7 tokenizer |
| `effect-pdf/Parser` | Universal | Recursive-descent PDF 1.7 object, xref table, and xref stream parser |
| `effect-pdf/Writer` | Universal | Indirect object, xref table, object stream (`ObjStm`), and incremental writer |
| `effect-pdf/node` | Node.js | File/stream helpers, `NodeCryptoLive`, and `makeNodePemSigner` |
| `effect-pdf/renderer` | Browser / Universal | Effect `PdfRenderer` service wrapping optional peer `pdfjs-dist` (`open`, `renderPage`, `makePdfJsLayer`) |

## Development

Requires Node.js `>= 22.12.0` and `pnpm@10.20.0`.

```bash
pnpm install
pnpm typecheck        # TypeScript strict typecheck
pnpm test             # Build + Vitest suite (including pdf-lib oracle & rolldown browser checks)
pnpm lint             # oxlint (--deny-warnings)
pnpm format:check     # oxfmt check
pnpm format           # Auto-format with oxfmt
pnpm check            # Full verification pipeline (typecheck + test + lint + format:check)
pnpm benchmark        # Run performance benchmark suite against dist/
pnpm benchmark:check  # Run benchmarks and fail if any budget is exceeded
```

## License

MIT © 2026 Ben Jacobson
