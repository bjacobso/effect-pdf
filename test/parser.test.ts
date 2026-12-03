import * as path from "node:path";
import { Effect } from "effect";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { create, save } from "../src/Document.js";
import { Lexer, tokenize } from "../src/Lexer.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  isPdfString,
} from "../src/Object.js";
import { parseObjectFromLexer, parsePdf } from "../src/Parser.js";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

const deflateBytes = async (input: Uint8Array): Promise<Uint8Array> => {
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const writePromise = writer.write(new Uint8Array(input)).then(() => writer.close());
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  await writePromise;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
};

const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
};

const buildClassicPdf = (
  objects: ReadonlyArray<{ readonly num: number; readonly gen?: number; readonly body: string }>,
  trailerExtra: string,
): Uint8Array => {
  const chunks: Array<Uint8Array> = [];
  let cursor = 0;
  const push = (s: string): void => {
    const b = enc(s);
    chunks.push(b);
    cursor += b.byteLength;
  };

  push("%PDF-1.7\n%\xE2\xE3\xCF\xD3\n");
  const offsets = new Map<number, { offset: number; gen: number }>();
  let maxNum = 0;
  for (const obj of objects) {
    const gen = obj.gen ?? 0;
    offsets.set(obj.num, { offset: cursor, gen });
    if (obj.num > maxNum) maxNum = obj.num;
    push(`${obj.num} ${gen} obj\n${obj.body}\nendobj\n`);
  }

  const size = maxNum + 1;
  const xrefOffset = cursor;
  push(`xref\n0 ${size}\n`);
  push("0000000000 65535 f \n");
  for (let i = 1; i < size; i++) {
    const entry = offsets.get(i);
    if (entry !== undefined) {
      push(`${String(entry.offset).padStart(10, "0")} ${String(entry.gen).padStart(5, "0")} n \n`);
    } else {
      push("0000000000 00000 f \n");
    }
  }
  push(`trailer\n<< /Size ${size} ${trailerExtra} >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return concatBytes(chunks);
};

describe("Lexer", () => {
  it("handles all whitespace bytes, comments, delimiters, numbers, booleans, null, and keywords", async () => {
    const input = new Uint8Array([
      0x00,
      0x09,
      0x0a,
      0x0c,
      0x0d,
      0x20,
      ...enc("% comment line\n<< /Key [42 +17 -98 34.5 -3.62 4. -.002 true false null] >>\r"),
      ...enc("1 0 obj endobj stream endstream R xref trailer startxref n f % trailing comment"),
    ]);

    const tokens = await Effect.runPromise(tokenize(input));
    const tags = tokens.map((t) => t._tag);
    expect(tags).toEqual([
      "DictStart",
      "Name",
      "ArrayStart",
      "Number",
      "Number",
      "Number",
      "Number",
      "Number",
      "Number",
      "Number",
      "Boolean",
      "Boolean",
      "Null",
      "ArrayEnd",
      "DictEnd",
      "Number",
      "Number",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
      "Keyword",
    ]);

    const nums = tokens
      .filter((t) => t._tag === "Number")
      .slice(0, 7)
      .map((t) => ({ value: t.value, isInteger: t.isInteger }));
    expect(nums).toEqual([
      { value: 42, isInteger: true },
      { value: 17, isInteger: true },
      { value: -98, isInteger: true },
      { value: 34.5, isInteger: false },
      { value: -3.62, isInteger: false },
      { value: 4, isInteger: false },
      { value: -0.002, isInteger: false },
    ]);
  });

  it("unescapes #XX hex sequences in PDF names and rejects invalid escapes", async () => {
    const tokens = await Effect.runPromise(
      tokenize(enc("/Lime#20Green /paired#28#29parens /Caf#C3#A9 /")),
    );
    expect(tokens.map((t) => (t._tag === "Name" ? t.value : null))).toEqual([
      "Lime Green",
      "paired()parens",
      "Café",
      "",
    ]);

    const badEscape = await Effect.runPromise(Effect.flip(tokenize(enc("/Bad#2Z"))));
    expect(badEscape._tag).toBe("PdfParseError");
    expect(badEscape.offset).toBe(4);

    const nullEscape = await Effect.runPromise(Effect.flip(tokenize(enc("/Null#00Name"))));
    expect(nullEscape._tag).toBe("PdfParseError");
    expect(nullEscape.offset).toBe(5);
  });

  it("parses literal strings with nested parens, escapes, continuations, octal escapes, and EOL normalization", async () => {
    const tokens = await Effect.runPromise(
      tokenize(
        enc(
          "(hello (nested (deep)) world) " +
            "(\\\\ \\( \\) \\n\\r\\t\\b\\f) " +
            "(line1\\\nline2\\\r\nline3\\\rline4) " +
            "(\\101\\53\\0053\\7) " +
            "(a\r\nb\rc) " +
            "(\\z)",
        ),
      ),
    );

    expect(tokens.length).toBe(6);
    const values = tokens.map((t) => (t._tag === "LiteralString" ? t.value : null));
    expect(values[0]).toBe("hello (nested (deep)) world");
    expect(values[1]).toBe("\\ ( ) \n\r\t\b\f");
    expect(values[2]).toBe("line1line2line3line4");
    expect(values[3]).toBe("A+\x053\x07");
    expect(values[4]).toBe("a\nb\nc");
    expect(values[5]).toBe("z");

    const unterminated = await Effect.runPromise(
      Effect.flip(tokenize(enc("(unterminated (nested)"))),
    );
    expect(unterminated._tag).toBe("PdfParseError");
    expect(unterminated.offset).toBe(0);
  });

  it("parses hex strings with whitespace tolerance and odd trailing nibble padding", async () => {
    const tokens = await Effect.runPromise(tokenize(enc("<48 65\n6C\t6C 6F> <ABC> <>")));
    expect(tokens.length).toBe(3);
    expect(tokens[0]?._tag === "HexString" ? Array.from(tokens[0].bytes) : null).toEqual([
      0x48, 0x65, 0x6c, 0x6c, 0x6f,
    ]);
    expect(tokens[1]?._tag === "HexString" ? Array.from(tokens[1].bytes) : null).toEqual([
      0xab, 0xc0,
    ]);
    expect(tokens[2]?._tag === "HexString" ? Array.from(tokens[2].bytes) : null).toEqual([]);

    const badHex = await Effect.runPromise(Effect.flip(tokenize(enc("<4G>"))));
    expect(badHex._tag).toBe("PdfParseError");
    expect(badHex.offset).toBe(2);

    const unterminatedHex = await Effect.runPromise(Effect.flip(tokenize(enc("<4865"))));
    expect(unterminatedHex._tag).toBe("PdfParseError");
    expect(unterminatedHex.offset).toBe(0);
  });
});

describe("Parser", () => {
  it("parses a classic PDF generated by effect-pdf Document.save", async () => {
    const bytes = await Effect.runPromise(
      create({
        pages: [
          { width: 612, height: 792 },
          { width: 595, height: 842 },
        ],
        metadata: { title: "Parser Test", author: "Wave 1" },
      }).pipe(Effect.flatMap(save())),
    );

    const parsed = await Effect.runPromise(parsePdf(bytes));
    expect(parsed.version).toBe("1.7");
    expect(parsed.startXref).toBeGreaterThan(0);

    const root = parsed.resolve(parsed.trailer.entries.get("Root"));
    expect(root !== undefined && isPdfDict(root)).toBe(true);
    if (root !== undefined && isPdfDict(root)) {
      const type = root.entries.get("Type");
      expect(type !== undefined && isPdfName(type) && type.value === "Catalog").toBe(true);

      const pages = parsed.resolve(root.entries.get("Pages"));
      expect(pages !== undefined && isPdfDict(pages)).toBe(true);
      if (pages !== undefined && isPdfDict(pages)) {
        const count = pages.entries.get("Count");
        expect(count !== undefined && isPdfNumber(count) && count.value === 2).toBe(true);
      }
    }

    const info = parsed.resolve(parsed.trailer.entries.get("Info"));
    expect(info !== undefined && isPdfDict(info)).toBe(true);
    if (info !== undefined && isPdfDict(info)) {
      const title = info.entries.get("Title");
      expect(title !== undefined && isPdfString(title) && title.value === "Parser Test").toBe(true);
    }
  });

  it("parses pdf-lib PDFs with useObjectStreams: false", async () => {
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle("Classic pdf-lib");
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const page = pdfDoc.addPage([500, 700]);
    page.drawText("Hello classic PDF", { x: 50, y: 650, size: 18, font });
    const bytes = await pdfDoc.save({ useObjectStreams: false });

    const parsed = await Effect.runPromise(parsePdf(bytes));
    expect(parsed.version).toBe("1.7");

    const root = parsed.resolve(parsed.trailer.entries.get("Root"));
    expect(root !== undefined && isPdfDict(root)).toBe(true);
    if (root !== undefined && isPdfDict(root)) {
      const pages = parsed.resolve(root.entries.get("Pages"));
      expect(pages !== undefined && isPdfDict(pages)).toBe(true);
      if (pages !== undefined && isPdfDict(pages)) {
        const kids = pages.entries.get("Kids");
        expect(kids !== undefined && isPdfArray(kids) && kids.items.length === 1).toBe(true);
        if (kids !== undefined && isPdfArray(kids)) {
          const firstPage = parsed.resolve(kids.items[0]);
          expect(firstPage !== undefined && isPdfDict(firstPage)).toBe(true);
          if (firstPage !== undefined && isPdfDict(firstPage)) {
            const mediaBox = firstPage.entries.get("MediaBox");
            expect(mediaBox !== undefined && isPdfArray(mediaBox)).toBe(true);
            if (mediaBox !== undefined && isPdfArray(mediaBox)) {
              const vals = mediaBox.items.map((x) => (isPdfNumber(x) ? x.value : -1));
              expect(vals).toEqual([0, 0, 500, 700]);
            }
          }
        }
      }
    }
  });

  it("parses pdf-lib PDFs with useObjectStreams: true (XRef stream + ObjStm + Flate/Predictor)", async () => {
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle("Compressed pdf-lib");
    pdfDoc.setAuthor("Effect PDF");
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const p1 = pdfDoc.addPage([612, 792]);
    p1.drawText("Page 1 compressed", { x: 50, y: 700, size: 16, font });
    const p2 = pdfDoc.addPage([400, 600]);
    p2.drawText("Page 2 compressed", { x: 50, y: 550, size: 16, font });
    const bytes = await pdfDoc.save({ useObjectStreams: true });

    const parsed = await Effect.runPromise(parsePdf(bytes));
    expect(parsed.version).toBe("1.7");

    // Verify compressed entries exist in xrefEntries
    const compressedCount = Array.from(parsed.xrefEntries.values()).filter(
      (e) => e.type === "compressed",
    ).length;
    expect(compressedCount).toBeGreaterThan(0);

    const root = parsed.resolve(parsed.trailer.entries.get("Root"));
    expect(root !== undefined && isPdfDict(root)).toBe(true);
    if (root !== undefined && isPdfDict(root)) {
      const pages = parsed.resolve(root.entries.get("Pages"));
      expect(pages !== undefined && isPdfDict(pages)).toBe(true);
      if (pages !== undefined && isPdfDict(pages)) {
        const count = pages.entries.get("Count");
        expect(count !== undefined && isPdfNumber(count) && count.value === 2).toBe(true);
      }
    }
  });

  it("resolves streams with indirect /Length references", async () => {
    const payload = "BT /F1 12 Tf (Hi) Tj ET";
    const bytes = buildClassicPdf(
      [
        { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { num: 2, body: "<< /Type /Pages /Kids [] /Count 0 >>" },
        { num: 3, body: `<< /Length 4 0 R >>\r\nstream\r\n${payload}\r\nendstream` },
        { num: 4, body: String(payload.length) },
      ],
      "/Root 1 0 R",
    );

    const parsed = await Effect.runPromise(parsePdf(bytes));
    const stm = parsed.objects.get(3);
    expect(stm !== undefined && isPdfStream(stm)).toBe(true);
    if (stm !== undefined && isPdfStream(stm)) {
      expect(new TextDecoder().decode(stm.data)).toBe(payload);
      const lenRef = stm.dict.entries.get("Length");
      expect(lenRef !== undefined && isPdfRef(lenRef) && lenRef.objectNumber === 4).toBe(true);
    }
  });

  it("follows /Prev chains for incremental updates with newer objects overriding older ones", async () => {
    const basePdf = buildClassicPdf(
      [
        { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { num: 2, body: "<< /Type /Pages /Kids [] /Count 0 >>" },
        { num: 3, body: "<< /Title (Original Title) /Author (Alice) >>" },
      ],
      "/Root 1 0 R /Info 3 0 R",
    );

    const baseParsed = await Effect.runPromise(parsePdf(basePdf));
    const prevXref = baseParsed.startXref;

    // Append incremental update overriding object 3
    const updatedObj3Offset = basePdf.byteLength;
    const updatedObj3 = "3 0 obj\n<< /Title (Updated Title) /Author (Alice) >>\nendobj\n";
    const newXrefOffset = updatedObj3Offset + enc(updatedObj3).byteLength;
    const updateChunk =
      updatedObj3 +
      `xref\n3 1\n${String(updatedObj3Offset).padStart(10, "0")} 00000 n \n` +
      `trailer\n<< /Size 4 /Root 1 0 R /Info 3 0 R /Prev ${prevXref} >>\n` +
      `startxref\n${newXrefOffset}\n%%EOF\n`;

    const incrementalPdf = concatBytes([basePdf, enc(updateChunk)]);
    const parsed = await Effect.runPromise(parsePdf(incrementalPdf));

    const info = parsed.resolve(parsed.trailer.entries.get("Info"));
    expect(info !== undefined && isPdfDict(info)).toBe(true);
    if (info !== undefined && isPdfDict(info)) {
      const title = info.entries.get("Title");
      expect(title !== undefined && isPdfString(title) && title.value === "Updated Title").toBe(
        true,
      );
    }
    // Older unchanged objects still resolved
    expect(parsed.objects.has(1)).toBe(true);
    expect(parsed.objects.has(2)).toBe(true);
  });

  it("supports hybrid-reference /XRefStm in classic trailer", async () => {
    // Build a PDF where object 4 is only indexed in an /XRefStm stream
    const chunks: Array<Uint8Array> = [];
    let cursor = 0;
    const pushBytes = (b: Uint8Array): void => {
      chunks.push(b);
      cursor += b.byteLength;
    };
    const pushStr = (s: string): void => pushBytes(enc(s));

    pushStr("%PDF-1.5\n");
    const off1 = cursor;
    pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Extra 4 0 R >>\nendobj\n");
    const off2 = cursor;
    pushStr("2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n");
    const off4 = cursor;
    pushStr("4 0 obj\n<< /Hybrid true >>\nendobj\n");

    // XRef stream at object 3 indexing object 4
    const xrefStmOffset = cursor;
    // W = [1 2 1], Index = [4 1]: type=1, offset=off4 (2 bytes big-endian), gen=0
    const rawXrefEntry = new Uint8Array([1, (off4 >> 8) & 0xff, off4 & 0xff, 0]);
    const compressedXref = await deflateBytes(rawXrefEntry);
    pushStr(
      `3 0 obj\n<< /Type /XRef /Size 5 /W [1 2 1] /Index [4 1] /Filter /FlateDecode /Length ${compressedXref.byteLength} >>\nstream\n`,
    );
    pushBytes(compressedXref);
    pushStr("\nendstream\nendobj\n");

    const classicXrefOffset = cursor;
    pushStr("xref\n0 3\n");
    pushStr("0000000000 65535 f \n");
    pushStr(`${String(off1).padStart(10, "0")} 00000 n \n`);
    pushStr(`${String(off2).padStart(10, "0")} 00000 n \n`);
    pushStr(
      `trailer\n<< /Size 5 /Root 1 0 R /XRefStm ${xrefStmOffset} >>\nstartxref\n${classicXrefOffset}\n%%EOF\n`,
    );

    const parsed = await Effect.runPromise(parsePdf(concatBytes(chunks)));
    const obj4 = parsed.objects.get(4);
    expect(obj4 !== undefined && isPdfDict(obj4)).toBe(true);
    if (obj4 !== undefined && isPdfDict(obj4)) {
      const hybrid = obj4.entries.get("Hybrid");
      expect(hybrid?._tag === "PdfBool" && hybrid.value === true).toBe(true);
    }
  });

  it("detects encrypted PDFs and fails with PdfEncryptedError including filter, V, and R", async () => {
    const encryptedPdf = buildClassicPdf(
      [
        { num: 1, body: "<< /Type /Catalog /Pages 2 0 R >>" },
        { num: 2, body: "<< /Type /Pages /Kids [] /Count 0 >>" },
        { num: 3, body: "<< /Filter /Standard /V 4 /R 4 /Length 128 >>" },
      ],
      "/Root 1 0 R /Encrypt 3 0 R",
    );

    const err = await Effect.runPromise(Effect.flip(parsePdf(encryptedPdf)));
    expect(err._tag).toBe("PdfEncryptedError");
    if (err._tag === "PdfEncryptedError") {
      expect(err.filter).toBe("Standard");
      expect(err.version).toBe(4);
      expect(err.revision).toBe(4);
    }
  });

  it("fails with PdfParseError on malformed PDFs", async () => {
    const missingHeader = await Effect.runPromise(Effect.flip(parsePdf(enc("not a pdf"))));
    expect(missingHeader._tag).toBe("PdfParseError");

    const missingStartXref = await Effect.runPromise(
      Effect.flip(parsePdf(enc("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n"))),
    );
    expect(missingStartXref._tag).toBe("PdfParseError");

    // Cycle in /Prev
    const cycleChunks = "%PDF-1.7\n";
    const xrefOff = cycleChunks.length;
    const cyclePdf = enc(
      cycleChunks +
        `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Prev ${xrefOff} >>\nstartxref\n${xrefOff}\n%%EOF\n`,
    );
    const cycleErr = await Effect.runPromise(Effect.flip(parsePdf(cyclePdf)));
    expect(cycleErr._tag).toBe("PdfParseError");
  });

  it("enforces maxBytes, maxDepth, maxObjects, maxDecompressedBytes, and maxInflationRatio limits", async () => {
    const validPdf = await Effect.runPromise(create().pipe(Effect.flatMap(save())));

    // maxBytes
    const maxBytesErr = await Effect.runPromise(
      Effect.flip(parsePdf(validPdf, { limits: { maxBytes: 16 } })),
    );
    expect(maxBytesErr._tag).toBe("PdfLimitError");
    if (maxBytesErr._tag === "PdfLimitError") {
      expect(maxBytesErr.limit).toBe("maxBytes");
    }

    // maxObjects
    const maxObjectsErr = await Effect.runPromise(
      Effect.flip(parsePdf(validPdf, { limits: { maxObjects: 2 } })),
    );
    expect(maxObjectsErr._tag).toBe("PdfLimitError");
    if (maxObjectsErr._tag === "PdfLimitError") {
      expect(maxObjectsErr.limit).toBe("maxObjects");
    }

    // maxDepth
    const deepArray = "[[[[[1]]]]]";
    const depthErr = await Effect.runPromise(
      Effect.flip(parseObjectFromLexer(new Lexer(enc(deepArray)), 3)),
    );
    expect(depthErr._tag).toBe("PdfLimitError");
    if (depthErr._tag === "PdfLimitError") {
      expect(depthErr.limit).toBe("maxDepth");
    }

    // maxDecompressedBytes & maxInflationRatio on a compressed PDF
    const pdfDoc = await PDFDocument.create();
    pdfDoc.addPage([612, 792]);
    const compressedPdf = await pdfDoc.save({ useObjectStreams: true });

    const maxDecompErr = await Effect.runPromise(
      Effect.flip(parsePdf(compressedPdf, { limits: { maxDecompressedBytes: 1 } })),
    );
    expect(maxDecompErr._tag).toBe("PdfLimitError");
    if (maxDecompErr._tag === "PdfLimitError") {
      expect(maxDecompErr.limit).toBe("maxDecompressedBytes");
    }

    const maxRatioErr = await Effect.runPromise(
      Effect.flip(parsePdf(compressedPdf, { limits: { maxInflationRatio: 0.1 } })),
    );
    expect(maxRatioErr._tag).toBe("PdfLimitError");
    if (maxRatioErr._tag === "PdfLimitError") {
      expect(maxRatioErr.limit).toBe("maxInflationRatio");
    }
  });

  it("bundles src/Lexer.ts and src/Parser.ts for the browser with zero Node built-ins", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: [path.resolve("src/Lexer.ts"), path.resolve("src/Parser.ts")],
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
      expect(chunks.filter((chunk) => chunk.isEntry)).toHaveLength(2);
      for (const chunk of chunks) {
        expect(chunk.moduleIds.some((input) => input.startsWith("node:"))).toBe(false);
        expect(chunk.imports.some((imp) => imp.startsWith("node:"))).toBe(false);
        expect(chunk.code).not.toMatch(/node:(fs|path|os|crypto|stream|zlib|buffer)/);
        expect(chunk.code).not.toMatch(/\bBuffer\./);
      }
    } finally {
      await bundle.close();
    }
  });
});
