# effect-pdf

Effect-native PDF parsing, creation, manipulation, and AcroForm engine for TypeScript.

> **Status:** M0 scaffold (`0.0.0-stage`). Core toolchain, typed diagnostics, PDF object model, minimal PDF 1.7 document writer, and Node file helpers are in place. Full parser, content streams, fonts, images, and AcroForms are tracked in [PLAN.md](./PLAN.md).

## Architecture Overview

- **Pure, browser-safe core (`effect-pdf`):** Zero Node.js built-ins in the main entry point; all runtime I/O lives behind explicit Effect services or the `effect-pdf/node` entrypoint.
- **Typed error channels (`effect-pdf/Diagnostic`):** Every failure mode (`PdfParseError`, `PdfEncryptedError`, `PdfCompressionError`, `PdfFontError`, `PdfImageError`, `PdfFormError`, `PdfLimitError`) is a `Data.TaggedError`, composable with `Effect.catchTag`.
- **Immutable PDF object model (`effect-pdf/Object`):** Discriminated-union representation of all PDF 1.7 primitives (`PdfNull`, `PdfBool`, `PdfNumber`, `PdfName`, `PdfString`, `PdfHexString`, `PdfArray`, `PdfDict`, `PdfStream`, `PdfRef`) with constructors and type guards.
- **Pipeable document API (`effect-pdf/Document`):** `Pipeable` / `Function.dual` combinators for creating, inspecting, transforming, and serializing PDF documents as `Uint8Array` or streams.
- **Node helpers (`effect-pdf/node`):** `readPdfFile` and `writePdfFile` built on `node:fs/promises` wrapped in `Effect.tryPromise`.

See [SPEC.md](./SPEC.md) for the full design specification and [PLAN.md](./PLAN.md) for the M0–M6 roadmap.

## Quick Example

```ts
import { Effect } from "effect";
import { Document } from "effect-pdf";

const program = Effect.gen(function* () {
  const doc = yield* Document.create({
    title: "Hello Effect PDF",
    pages: [{ width: 612, height: 792 }],
  });
  return yield* Document.save(doc);
});

const bytes = await Effect.runPromise(program);
```

## Development

Requires Node.js `>= 22.12.0` and `pnpm@10.20.0`.

```bash
pnpm install
pnpm typecheck     # TypeScript strict typecheck
pnpm test          # Build + Vitest suite (including pdf-lib oracle checks)
pnpm lint          # oxlint (--deny-warnings)
pnpm format:check  # oxfmt check
pnpm format        # Auto-format with oxfmt
pnpm check         # Full verification pipeline (typecheck + test + lint + format:check)
```

## License

MIT © 2026 Ben Jacobson
