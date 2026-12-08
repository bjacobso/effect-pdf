import * as path from "node:path";
import { Effect } from "effect";
import { PDFDocument } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { PdfCompressionError } from "../src/Diagnostic.js";
import {
  pdfArray,
  pdfBool,
  pdfDict,
  pdfHexString,
  pdfName,
  pdfNull,
  pdfNumber,
  pdfRef,
  pdfStream,
  pdfString,
} from "../src/Object.js";
import {
  type IndirectObject,
  serializeObject,
  writeIncrementalUpdate,
  writePdf,
} from "../src/Writer.js";

const decoder = new TextDecoder("latin1");
const encoder = new TextEncoder();

const asLatin1 = (bytes: Uint8Array): string => decoder.decode(bytes);

const extractStartXref = (pdfBytes: Uint8Array): number => {
  const text = asLatin1(pdfBytes);
  const matches = [...text.matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
  const last = matches.at(-1);
  if (last === undefined || last[1] === undefined) {
    throw new Error("Could not find startxref in PDF");
  }
  return Number.parseInt(last[1], 10);
};

describe("serializeObject", () => {
  it("serializes PdfNull and PdfBool", () => {
    expect(asLatin1(serializeObject(pdfNull()))).toBe("null");
    expect(asLatin1(serializeObject(pdfBool(true)))).toBe("true");
    expect(asLatin1(serializeObject(pdfBool(false)))).toBe("false");
  });

  it("serializes PdfNumber cleanly without scientific notation", () => {
    expect(asLatin1(serializeObject(pdfNumber(0)))).toBe("0");
    expect(asLatin1(serializeObject(pdfNumber(-0)))).toBe("0");
    expect(asLatin1(serializeObject(pdfNumber(42)))).toBe("42");
    expect(asLatin1(serializeObject(pdfNumber(-3.14)))).toBe("-3.14");
    expect(asLatin1(serializeObject(pdfNumber(1e-7)))).toBe("0.0000001");
    expect(asLatin1(serializeObject(pdfNumber(-1.25e-8)))).toBe("-0.0000000125");
    expect(asLatin1(serializeObject(pdfNumber(1e21)))).toBe("1000000000000000000000");
    expect(asLatin1(serializeObject(pdfNumber(1.5e21)))).toBe("1500000000000000000000");
    expect(asLatin1(serializeObject(pdfNumber(Number.NaN)))).toBe("0");
    expect(asLatin1(serializeObject(pdfNumber(Number.POSITIVE_INFINITY)))).toBe("0");
  });

  it("serializes PdfName with PDF 1.7 #XX escaping", () => {
    expect(asLatin1(serializeObject(pdfName("Type")))).toBe("/Type");
    expect(asLatin1(serializeObject(pdfName("A#B")))).toBe("/A#23B");
    expect(asLatin1(serializeObject(pdfName("Name With Spaces")))).toBe("/Name#20With#20Spaces");
    expect(asLatin1(serializeObject(pdfName("a(b)c<d>[e]{f}/g%h")))).toBe(
      "/a#28b#29c#3Cd#3E#5Be#5D#7Bf#7D#2Fg#25h",
    );
    expect(asLatin1(serializeObject(pdfName("tab\tline\n")))).toBe("/tab#09line#0A");
    // UTF-8 bytes for "é" are 0xC3 0xA9 (> 0x7E)
    expect(asLatin1(serializeObject(pdfName("café")))).toBe("/caf#C3#A9");
  });

  it("serializes PdfString with backslash and octal escaping", () => {
    expect(asLatin1(serializeObject(pdfString("Hello World")))).toBe("(Hello World)");
    expect(asLatin1(serializeObject(pdfString("a\\b(c)d\ne\rf\tg")))).toBe(
      "(a\\\\b\\(c\\)d\\ne\\rf\\tg)",
    );
    expect(asLatin1(serializeObject(pdfString("\x00\x07\x7f")))).toBe("(\\000\\007\\177)");
    expect(asLatin1(serializeObject(pdfString("caf\u00e9")))).toBe("(caf\\351)");
    // Non-Latin-1 Unicode uses UTF-16BE with BOM
    const unicodeSerialized = asLatin1(serializeObject(pdfString("Hi \u4e16")));
    expect(unicodeSerialized.startsWith("(\\376\\377")).toBe(true);
  });

  it("serializes PdfHexString in uppercase hex", () => {
    expect(asLatin1(serializeObject(pdfHexString(new Uint8Array([]))))).toBe("<>");
    expect(
      asLatin1(serializeObject(pdfHexString(new Uint8Array([0x00, 0x0a, 0xde, 0xad, 0xff])))),
    ).toBe("<000ADEADFF>");
  });

  it("serializes PdfArray, PdfDict, and PdfRef", () => {
    expect(asLatin1(serializeObject(pdfArray([])))).toBe("[]");
    expect(asLatin1(serializeObject(pdfArray([pdfNumber(1), pdfName("Foo"), pdfRef(3, 2)])))).toBe(
      "[1 /Foo 3 2 R]",
    );
    expect(asLatin1(serializeObject(pdfDict()))).toBe("<<>>");
    expect(
      asLatin1(
        serializeObject(
          pdfDict([
            ["Type", pdfName("Page")],
            ["My Key", pdfBool(true)],
          ]),
        ),
      ),
    ).toBe("<< /Type /Page /My#20Key true >>");
  });

  it("serializes PdfStream with exact binary data preservation and automatic /Length", () => {
    const binary = new Uint8Array([0x00, 0x01, 0x0a, 0x0d, 0x7f, 0x80, 0xfe, 0xff]);
    const origDict = pdfDict([
      ["Filter", pdfName("FlateDecode")],
      ["Length", pdfNumber(999)],
    ]);
    const stream = pdfStream(origDict, binary);
    const bytes = serializeObject(stream);

    // Original dict must not be mutated
    expect(origDict.entries.get("Length")).toEqual(pdfNumber(999));

    const prefix = encoder.encode("<< /Filter /FlateDecode /Length 8 >>\nstream\n");
    const suffix = encoder.encode("\nendstream");

    expect(bytes.byteLength).toBe(prefix.byteLength + binary.byteLength + suffix.byteLength);
    expect(bytes.subarray(0, prefix.byteLength)).toEqual(prefix);
    expect(bytes.subarray(prefix.byteLength, prefix.byteLength + binary.byteLength)).toEqual(
      binary,
    );
    expect(bytes.subarray(prefix.byteLength + binary.byteLength)).toEqual(suffix);

    // Also adds /Length when absent
    const streamNoLength = pdfStream(pdfDict([["Type", pdfName("XObject")]]), binary);
    expect(
      asLatin1(serializeObject(streamNoLength)).startsWith(
        "<< /Type /XObject /Length 8 >>\nstream\n",
      ),
    ).toBe(true);
  });
});

describe("writePdf (classic mode)", () => {
  it("writes a valid PDF 1.7 with binary header, accurate 20-byte xref entries, /Info, /ID, and loads in pdf-lib", async () => {
    const contentBytes = encoder.encode("q 0 0 1 rg 72 720 100 20 re f Q");
    const objects: ReadonlyArray<IndirectObject> = [
      {
        objectNumber: 1,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Catalog")],
          ["Pages", pdfRef(2, 0)],
        ]),
      },
      {
        objectNumber: 2,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Pages")],
          ["Kids", pdfArray([pdfRef(3, 0)])],
          ["Count", pdfNumber(1)],
        ]),
      },
      {
        objectNumber: 3,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pdfRef(2, 0)],
          ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(612), pdfNumber(792)])],
          ["Contents", pdfRef(4, 0)],
        ]),
      },
      {
        objectNumber: 4,
        generation: 0,
        object: pdfStream(pdfDict(), contentBytes),
      },
      {
        objectNumber: 5,
        generation: 0,
        object: pdfDict([
          ["Title", pdfString("Writer Classic (Test)")],
          ["Author", pdfString("Effect PDF")],
        ]),
      },
    ];

    const id1 = new Uint8Array([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]);
    const id2 = new Uint8Array([0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10]);

    const pdfBytes = await Effect.runPromise(
      writePdf(objects, {
        rootRef: pdfRef(1, 0),
        infoRef: pdfRef(5, 0),
        id: [id1, id2],
      }),
    );

    // Check PDF 1.7 header + binary comment bytes
    expect(asLatin1(pdfBytes.subarray(0, 9))).toBe("%PDF-1.7\n");
    expect(pdfBytes.subarray(9, 15)).toEqual(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    // Verify xref offset and exact 20-byte xref entries
    const startXref = extractStartXref(pdfBytes);
    const xrefSection = asLatin1(pdfBytes.subarray(startXref));
    expect(xrefSection.startsWith("xref\n0 6\n0000000000 65535 f \n")).toBe(true);

    const lines = xrefSection.split("\n");
    // Entry lines: index 2..7 correspond to objects 0..5
    for (let i = 0; i < 6; i++) {
      const entryLine = `${lines[2 + i]!}\n`;
      expect(entryLine.length).toBe(20);
      if (i > 0) {
        const offset = Number.parseInt(entryLine.slice(0, 10), 10);
        expect(asLatin1(pdfBytes.subarray(offset, offset + 12)).startsWith(`${i} 0 obj\n`)).toBe(
          true,
        );
      }
    }

    expect(xrefSection).toContain("/ID [<0123456789ABCDEF> <FEDCBA9876543210>]");

    const parsed = await PDFDocument.load(pdfBytes);
    expect(parsed.getPageCount()).toBe(1);
    expect(parsed.getTitle()).toBe("Writer Classic (Test)");
    expect(parsed.getAuthor()).toBe("Effect PDF");
    expect(parsed.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });

  it("writes multi-subsection xref tables for non-contiguous object numbers and loads in pdf-lib", async () => {
    const objects: ReadonlyArray<IndirectObject> = [
      {
        objectNumber: 1,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Catalog")],
          ["Pages", pdfRef(5, 0)],
        ]),
      },
      {
        objectNumber: 5,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Pages")],
          ["Kids", pdfArray([pdfRef(10, 0), pdfRef(11, 0)])],
          ["Count", pdfNumber(2)],
        ]),
      },
      {
        objectNumber: 10,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pdfRef(5, 0)],
          ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(595), pdfNumber(842)])],
        ]),
      },
      {
        objectNumber: 11,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pdfRef(5, 0)],
          ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(400), pdfNumber(300)])],
        ]),
      },
    ];

    const pdfBytes = await Effect.runPromise(writePdf(objects, { rootRef: pdfRef(1, 0) }));
    const xrefSection = asLatin1(pdfBytes.subarray(extractStartXref(pdfBytes)));

    expect(xrefSection).toContain("xref\n0 2\n");
    expect(xrefSection).toContain("\n5 1\n");
    expect(xrefSection).toContain("\n10 2\n");
    expect(xrefSection).toContain("/Size 12");

    const parsed = await PDFDocument.load(pdfBytes);
    expect(parsed.getPageCount()).toBe(2);
    expect(parsed.getPage(0).getSize()).toEqual({ width: 595, height: 842 });
    expect(parsed.getPage(1).getSize()).toEqual({ width: 400, height: 300 });
  });
});

describe("writePdf (useObjectStreams: true)", () => {
  it("packs non-stream generation-0 objects into /ObjStm with /XRef stream and loads cleanly in pdf-lib", async () => {
    const contentStreamData = encoder.encode("q 1 0 0 rg 50 50 100 100 re f Q");
    const objects: ReadonlyArray<IndirectObject> = [
      {
        objectNumber: 1,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Catalog")],
          ["Pages", pdfRef(2, 0)],
        ]),
      },
      {
        objectNumber: 2,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Pages")],
          ["Kids", pdfArray([pdfRef(3, 0), pdfRef(6, 0)])],
          ["Count", pdfNumber(2)],
        ]),
      },
      {
        objectNumber: 3,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pdfRef(2, 0)],
          ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(612), pdfNumber(792)])],
          ["Contents", pdfRef(4, 0)],
        ]),
      },
      {
        objectNumber: 4,
        generation: 0,
        object: pdfStream(pdfDict(), contentStreamData),
      },
      {
        objectNumber: 6,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pdfRef(2, 0)],
          ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(500), pdfNumber(700)])],
        ]),
      },
      {
        objectNumber: 7,
        generation: 0,
        object: pdfDict([
          ["Title", pdfString("ObjStm PDF")],
          ["Subject", pdfString("Compressed Object Streams")],
        ]),
      },
    ];

    const pdfBytes = await Effect.runPromise(
      writePdf(objects, {
        rootRef: pdfRef(1, 0),
        infoRef: pdfRef(7, 0),
        useObjectStreams: true,
      }),
    );

    const text = asLatin1(pdfBytes);
    expect(text).toContain("/Type /ObjStm");
    expect(text).toContain("/Type /XRef");
    expect(text).toContain("/Filter /FlateDecode");
    expect(text).not.toContain("\nxref\n");

    // Stream object 4 must remain a top-level indirect object
    expect(text).toContain("4 0 obj\n");

    const parsed = await PDFDocument.load(pdfBytes);
    expect(parsed.getPageCount()).toBe(2);
    expect(parsed.getTitle()).toBe("ObjStm PDF");
    expect(parsed.getSubject()).toBe("Compressed Object Streams");
    expect(parsed.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(parsed.getPage(1).getSize()).toEqual({ width: 500, height: 700 });
  });

  it("propagates PdfCompressionError when compression fails", async () => {
    const err = await Effect.runPromise(
      Effect.flip(
        writePdf(
          [
            {
              objectNumber: 1,
              generation: 0,
              object: pdfDict([["Type", pdfName("Catalog")]]),
            },
          ],
          {
            rootRef: pdfRef(1, 0),
            useObjectStreams: true,
            compress: () =>
              Effect.fail(
                new PdfCompressionError({
                  message: "simulated deflate failure",
                  filter: "FlateDecode",
                }),
              ),
          },
        ),
      ),
    );
    expect(err._tag).toBe("PdfCompressionError");
    expect(err.filter).toBe("FlateDecode");
  });
});

describe("writeIncrementalUpdate", () => {
  it("appends updated/new objects, free entries, and /Prev trailer, loading cleanly in pdf-lib", async () => {
    const baseObjects: ReadonlyArray<IndirectObject> = [
      {
        objectNumber: 1,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Catalog")],
          ["Pages", pdfRef(2, 0)],
        ]),
      },
      {
        objectNumber: 2,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Pages")],
          ["Kids", pdfArray([pdfRef(3, 0)])],
          ["Count", pdfNumber(1)],
        ]),
      },
      {
        objectNumber: 3,
        generation: 0,
        object: pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pdfRef(2, 0)],
          ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(612), pdfNumber(792)])],
        ]),
      },
      {
        objectNumber: 4,
        generation: 0,
        object: pdfDict([["Title", pdfString("Original Title")]]),
      },
      {
        objectNumber: 5,
        generation: 0,
        object: pdfDict([["Obsolete", pdfBool(true)]]),
      },
    ];

    const basePdf = await Effect.runPromise(
      writePdf(baseObjects, {
        rootRef: pdfRef(1, 0),
        infoRef: pdfRef(4, 0),
      }),
    );
    const prevStartXref = extractStartXref(basePdf);

    // Incrementally update Pages (2), Info (4), add new Page (6), and delete object (5)
    const updatedPdf = await Effect.runPromise(
      writeIncrementalUpdate(
        basePdf,
        prevStartXref,
        [
          {
            objectNumber: 2,
            generation: 0,
            object: pdfDict([
              ["Type", pdfName("Pages")],
              ["Kids", pdfArray([pdfRef(3, 0), pdfRef(6, 0)])],
              ["Count", pdfNumber(2)],
            ]),
          },
          {
            objectNumber: 4,
            generation: 0,
            object: pdfDict([["Title", pdfString("Updated Title")]]),
          },
          {
            objectNumber: 6,
            generation: 0,
            object: pdfDict([
              ["Type", pdfName("Page")],
              ["Parent", pdfRef(2, 0)],
              ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(300), pdfNumber(400)])],
            ]),
          },
        ],
        {
          rootRef: pdfRef(1, 0),
          infoRef: pdfRef(4, 0),
          size: 7,
          deletedObjectNumbers: [5],
        },
      ),
    );

    // Original base PDF bytes must remain intact as exact prefix
    expect(updatedPdf.subarray(0, basePdf.byteLength)).toEqual(basePdf);

    const appendedText = asLatin1(updatedPdf.subarray(basePdf.byteLength));
    expect(appendedText).toContain(`/Prev ${prevStartXref}`);
    expect(appendedText).toContain("0000000000 65535 f \n");

    const parsed = await PDFDocument.load(updatedPdf);
    expect(parsed.getPageCount()).toBe(2);
    expect(parsed.getTitle()).toBe("Updated Title");
    expect(parsed.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
    expect(parsed.getPage(1).getSize()).toEqual({ width: 300, height: 400 });
  });
});

describe("Writer browser bundle", () => {
  it("bundles src/Writer.ts for browser with zero Node built-ins or Buffer", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: path.resolve("src/Writer.ts"),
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
      expect(chunk.code).not.toMatch(/\bBuffer\b/);
    } finally {
      await bundle.close();
    }
  });
});
