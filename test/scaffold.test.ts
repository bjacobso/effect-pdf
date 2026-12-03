import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { PDFDocument } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { create, Diagnostic, Document, PdfObject, save } from "../src/index.js";
import { readPdfFile, writePdfFile } from "../src/node.js";

describe("Diagnostic", () => {
  it("supports Effect.catchTag across all PDF tagged errors", async () => {
    const errors: ReadonlyArray<Diagnostic.PdfError> = [
      new Diagnostic.PdfParseError({ message: "bad token", offset: 12 }),
      new Diagnostic.PdfEncryptedError({ message: "encrypted", filter: "Standard", version: 4 }),
      new Diagnostic.PdfCompressionError({ message: "corrupt flate", filter: "FlateDecode" }),
      new Diagnostic.PdfFontError({ message: "missing font", fontName: "Helvetica" }),
      new Diagnostic.PdfImageError({ message: "invalid png", format: "png" }),
      new Diagnostic.PdfFormError({ message: "missing field", fieldName: "email" }),
      new Diagnostic.PdfLimitError({
        message: "too large",
        limit: "maxBytes",
        actual: 2048,
        max: 1024,
      }),
    ];

    const tags = await Effect.runPromise(
      Effect.forEach(errors, (err) =>
        Effect.fail(err).pipe(
          Effect.catchTag("PdfParseError", (e) => Effect.succeed(e._tag)),
          Effect.catchTag("PdfEncryptedError", (e) => Effect.succeed(e._tag)),
          Effect.catchTag("PdfCompressionError", (e) => Effect.succeed(e._tag)),
          Effect.catchTag("PdfFontError", (e) => Effect.succeed(e._tag)),
          Effect.catchTag("PdfImageError", (e) => Effect.succeed(e._tag)),
          Effect.catchTag("PdfFormError", (e) => Effect.succeed(e._tag)),
          Effect.catchTag("PdfLimitError", (e) => Effect.succeed(e._tag)),
        ),
      ),
    );

    expect(tags).toEqual([
      "PdfParseError",
      "PdfEncryptedError",
      "PdfCompressionError",
      "PdfFontError",
      "PdfImageError",
      "PdfFormError",
      "PdfLimitError",
    ]);
  });
});

describe("PdfObject", () => {
  it("constructs and guards all PDF 1.7 primitive object types", () => {
    const nullObj = PdfObject.pdfNull();
    const boolObj = PdfObject.pdfBool(true);
    const numObj = PdfObject.pdfNumber(42.5);
    const nameObj = PdfObject.pdfName("/Type");
    const strObj = PdfObject.pdfString("hello");
    const hexObj = PdfObject.pdfHexString(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    const arrObj = PdfObject.pdfArray([nullObj, boolObj, numObj]);
    const dictObj = PdfObject.pdfDict({ "/Type": PdfObject.pdfName("Catalog"), Count: numObj });
    const streamObj = PdfObject.pdfStream(dictObj, new Uint8Array([1, 2, 3]));
    const refObj = PdfObject.pdfRef(1, 0);

    expect(PdfObject.isPdfNull(nullObj)).toBe(true);
    expect(PdfObject.isPdfBool(boolObj)).toBe(true);
    expect(PdfObject.isPdfNumber(numObj)).toBe(true);
    expect(PdfObject.isPdfName(nameObj)).toBe(true);
    expect(nameObj.value).toBe("Type");
    expect(PdfObject.isPdfString(strObj)).toBe(true);
    expect(PdfObject.isPdfHexString(hexObj)).toBe(true);
    expect(PdfObject.isPdfArray(arrObj)).toBe(true);
    expect(PdfObject.isPdfDict(dictObj)).toBe(true);
    expect(dictObj.entries.get("Type")).toEqual(PdfObject.pdfName("Catalog"));
    expect(PdfObject.isPdfStream(streamObj)).toBe(true);
    expect(PdfObject.isPdfRef(refObj)).toBe(true);
    expect(PdfObject.isPdfObject(refObj)).toBe(true);
    expect(PdfObject.isPdfObject({ _tag: "NotAPdfObject" })).toBe(false);
  });
});

describe("Document", () => {
  it("creates and saves a valid 1-page PDF 1.7 parseable by pdf-lib", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* create({
          metadata: {
            title: "Effect PDF (M0)",
            author: "Ben Jacobson",
          },
        });
        return yield* save(doc);
      }),
    );

    const header = new TextDecoder().decode(bytes.subarray(0, 8));
    expect(header).toBe("%PDF-1.7");

    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toBe("Effect PDF (M0)");
    expect(parsed.getAuthor()).toBe("Ben Jacobson");
    const page = parsed.getPage(0);
    expect(page.getSize()).toEqual({ width: 612, height: 792 });
  });

  it("supports pipeable combinators and multi-page documents", async () => {
    const bytes = await Effect.runPromise(
      Document.create({ pages: [] }).pipe(
        Effect.map((doc) =>
          doc.pipe(
            Document.addPage({ width: 595, height: 842 }),
            Document.addPage({ width: 400, height: 300 }),
            Document.setMetadata({ title: "Pipeable PDF", subject: "Scaffold" }),
          ),
        ),
        Effect.flatMap(Document.save()),
      ),
    );

    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(2);
    expect(parsed.getTitle()).toBe("Pipeable PDF");
    expect(parsed.getSubject()).toBe("Scaffold");
    expect(parsed.getPage(0).getSize()).toEqual({ width: 595, height: 842 });
    expect(parsed.getPage(1).getSize()).toEqual({ width: 400, height: 300 });
  });

  it("supports 0-page documents parseable by pdf-lib", async () => {
    const bytes = await Effect.runPromise(
      Document.create({ pages: [] }).pipe(Effect.flatMap(Document.save())),
    );
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(0);
  });

  it("fails with PdfLimitError when maxBytes is exceeded", async () => {
    const errorTag = await Effect.runPromise(
      Document.create().pipe(
        Effect.flatMap(Document.save({ maxBytes: 16 })),
        Effect.flip,
        Effect.map((e) => e._tag),
      ),
    );
    expect(errorTag).toBe("PdfLimitError");
  });
});

describe("node helpers", () => {
  it("writes and reads PDF bytes and fails with PdfNodeFsError on missing files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "effect-pdf-"));
    const targetPath = path.join(tmpDir, "sample.pdf");
    try {
      const bytes = await Effect.runPromise(
        Document.create().pipe(Effect.flatMap(Document.save())),
      );
      await Effect.runPromise(writePdfFile(targetPath, bytes));
      const readBack = await Effect.runPromise(readPdfFile(targetPath));
      expect(readBack).toEqual(bytes);

      const err = await Effect.runPromise(
        Effect.flip(readPdfFile(path.join(tmpDir, "missing.pdf"))),
      );
      expect(err._tag).toBe("PdfNodeFsError");
      expect(err.operation).toBe("read");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("browser bundle", () => {
  it("bundles src/index.ts for the browser with zero Node built-ins", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: path.resolve("src/index.ts"),
      platform: "browser",
      external: [/^effect(\/.*)?$/],
      onwarn: (warning) => {
        warnings.push(warning.message);
      },
    });
    try {
      const { output } = await bundle.generate({ format: "esm" });
      expect(warnings).toEqual([]);
      const chunks = output.filter((item) => item.type === "chunk");
      expect(chunks).toHaveLength(1);

      const chunk = chunks[0]!;
      expect(chunk.moduleIds.some((input) => input.startsWith("node:"))).toBe(false);
      expect(chunk.imports.some((imp) => imp.startsWith("node:"))).toBe(false);
      expect(chunk.code).not.toMatch(/node:(fs|path|os|crypto|stream|zlib|buffer)/);
      expect(chunk.code).not.toMatch(/\bBuffer\./);
    } finally {
      await bundle.close();
    }
  });
});
