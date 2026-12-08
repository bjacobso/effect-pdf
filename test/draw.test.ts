import * as path from "node:path";
import { Effect } from "effect";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import * as Color from "../src/Color.js";
import * as Document from "../src/Document.js";
import * as Draw from "../src/Draw.js";
import * as Font from "../src/Font.js";
import { isPdfArray, isPdfDict, isPdfNumber, isPdfStream, pdfRef } from "../src/Object.js";

describe("Color", () => {
  it("constructs RGB, CMYK, and Gray colors with [0, 1] clamping", () => {
    const cRgb = Color.rgb(1.5, -0.2, 0.5);
    expect(cRgb).toEqual({ _tag: "Rgb", r: 1, g: 0, b: 0.5 });
    expect(Color.isRgbColor(cRgb)).toBe(true);
    expect(Color.isPdfColor(cRgb)).toBe(true);

    const cCmyk = Color.cmyk(0.1, 0.2, 0.3, 2);
    expect(cCmyk).toEqual({ _tag: "Cmyk", c: 0.1, m: 0.2, y: 0.3, k: 1 });
    expect(Color.isCmykColor(cCmyk)).toBe(true);

    const cGray = Color.gray(Number.NaN);
    expect(cGray).toEqual({ _tag: "Gray", gray: 0 });
    expect(Color.isGrayColor(cGray)).toBe(true);
    expect(Color.isPdfColor({ _tag: "Other" })).toBe(false);
  });

  it("parses #RGB and #RRGGBB hex colors and fails on invalid strings", async () => {
    const red = await Effect.runPromise(Color.fromHex("#f00"));
    expect(red).toEqual({ _tag: "Rgb", r: 1, g: 0, b: 0 });

    const teal = await Effect.runPromise(Color.fromHex("  #008080 "));
    expect(teal.r).toBe(0);
    expect(teal.g).toBeCloseTo(128 / 255, 6);
    expect(teal.b).toBeCloseTo(128 / 255, 6);

    const white = await Effect.runPromise(Color.fromHex("FFFFFF"));
    expect(white).toEqual({ _tag: "Rgb", r: 1, g: 1, b: 1 });

    for (const bad of ["", "#12", "#1234", "#12345", "#1234567", "#gggggg", "red"]) {
      const err = await Effect.runPromise(Effect.flip(Color.fromHex(bad)));
      expect(err._tag).toBe("PdfParseError");
    }
  });

  it("formats fill and stroke PDF operators for all color spaces", () => {
    expect(Color.toFillOperator(Color.Colors.Red)).toBe("1 0 0 rg");
    expect(Color.toStrokeOperator(Color.Colors.Blue)).toBe("0 0 1 RG");
    expect(Color.toFillOperator(Color.cmyk(0, 0.5, 1, 0.25))).toBe("0 0.5 1 0.25 k");
    expect(Color.toStrokeOperator(Color.cmyk(0.1, 0.2, 0.3, 0.4))).toBe("0.1 0.2 0.3 0.4 K");
    expect(Color.toFillOperator(Color.gray(0.5))).toBe("0.5 g");
    expect(Color.toStrokeOperator(Color.gray(0.75))).toBe("0.75 G");
  });
});

describe("Draw primitives and transforms", () => {
  it("builds immutable pipeable streams with graphics state and transforms", () => {
    const base = Draw.empty();
    expect(Draw.isContentStream(base)).toBe(true);
    expect(Draw.toString(base)).toBe("");

    const stream = Draw.create().pipe(
      Draw.withState((s) =>
        s.pipe(
          Draw.translate(10, 20),
          Draw.scale(2, 3),
          Draw.rotateDegrees(90),
          Draw.skew(0, Math.PI / 4),
          Draw.concatMatrix(1, 0, 0, 1, 5, 6),
        ),
      ),
    );

    // Original empty stream remains untouched
    expect(Draw.toString(base)).toBe("");

    const lines = Draw.toString(stream).split("\n");
    expect(lines).toEqual([
      "q",
      "1 0 0 1 10 20 cm",
      "2 0 0 3 0 0 cm",
      "0 1 -1 0 0 0 cm",
      "1 0 1 1 0 0 cm",
      "1 0 0 1 5 6 cm",
      "Q",
    ]);

    const bytes = Draw.toBytes(stream);
    expect(new TextDecoder().decode(bytes)).toBe(Draw.toString(stream));
  });

  it("emits line styling, colors, and path primitives", () => {
    const stream = Draw.empty()
      .pipe(
        Draw.setLineWidth(2.5),
        Draw.setLineCap(Draw.LineCap.Round),
        Draw.setLineJoin(Draw.LineJoin.Bevel),
        Draw.setMiterLimit(10),
        Draw.setDashPattern([4, 2], 1),
        Draw.setFillColor(Color.Colors.Black),
        Draw.setStrokeColor(Color.gray(0.5)),
        Draw.moveTo(0, 0),
        Draw.lineTo(100, 0),
        Draw.curveTo(100, 50, 50, 100, 0, 100),
        Draw.curveToV(10, 20, 30, 40),
        Draw.curveToY(50, 60, 70, 80),
        Draw.closePath,
        Draw.rect(10, 20, 30, 40),
        Draw.fill,
        Draw.fillEvenOdd,
        Draw.stroke,
        Draw.closeAndStroke,
        Draw.fillAndStroke,
        Draw.clip,
      )
      .pipe(Draw.endPath);

    expect(Draw.toString(stream).split("\n")).toEqual([
      "2.5 w",
      "1 J",
      "2 j",
      "10 M",
      "[4 2] 1 d",
      "0 0 0 rg",
      "0.5 G",
      "0 0 m",
      "100 0 l",
      "100 50 50 100 0 100 c",
      "10 20 30 40 v",
      "50 60 70 80 y",
      "h",
      "10 20 30 40 re",
      "f",
      "f*",
      "S",
      "s",
      "B",
      "W n",
      "n",
    ]);
  });

  it("tracks and deduplicates ExtGState opacity entries", () => {
    const stream = Draw.empty().pipe(
      Draw.setOpacity(0.5),
      Draw.setOpacity(0.5, 0.5),
      Draw.setFillOpacity(0.25),
      Draw.setStrokeOpacity(0.75),
      Draw.setOpacity(0.2, 0.8),
    );

    expect(Draw.getExtGStates(stream)).toEqual([
      { name: "GS1", ca: 0.5, CA: 0.5 },
      { name: "GS2", ca: 0.25 },
      { name: "GS3", CA: 0.75 },
      { name: "GS4", ca: 0.2, CA: 0.8 },
    ]);

    expect(Draw.toString(stream).split("\n")).toEqual([
      "/GS1 gs",
      "/GS1 gs",
      "/GS2 gs",
      "/GS3 gs",
      "/GS4 gs",
    ]);
  });

  it("emits text and XObject/image helpers", () => {
    const stream = Draw.empty().pipe(
      Draw.beginText,
      Draw.setFont("/F1", 14),
      Draw.setTextMatrix(1, 0, 0, 1, 72, 700),
      Draw.moveText(0, -18),
      Draw.showText("Hello (PDF)"),
      Draw.showText("(Already Encoded)"),
      Draw.showText("<00480069>"),
      Draw.endText,
      Draw.drawXObject("Im1"),
      Draw.drawImage("/Im2", {
        x: 50,
        y: 100,
        width: 200,
        height: 150,
        opacity: 0.8,
      }),
      Draw.drawImage("Im3", {
        x: 10,
        y: 20,
        width: 40,
        height: 30,
        rotate: Math.PI / 2,
      }),
    );

    expect(Draw.toString(stream).split("\n")).toEqual([
      "BT",
      "/F1 14 Tf",
      "1 0 0 1 72 700 Tm",
      "0 -18 Td",
      "(Hello \\(PDF\\)) Tj",
      "(Already Encoded) Tj",
      "<00480069> Tj",
      "ET",
      "/Im1 Do",
      "q",
      "/GS1 gs",
      "200 0 0 150 50 100 cm",
      "/Im2 Do",
      "Q",
      "q",
      "1 0 0 1 10 20 cm",
      "0 1 -1 0 0 0 cm",
      "40 0 0 30 0 0 cm",
      "/Im3 Do",
      "Q",
    ]);
  });
});

describe("Draw high-level shapes and SVG paths", () => {
  it("draws rectangles, lines, circles, and ellipses with styles", () => {
    const stream = Draw.empty().pipe(
      Draw.drawRectangle({
        x: 50,
        y: 60,
        width: 120,
        height: 80,
        color: Color.Colors.Blue,
        borderColor: Color.Colors.Black,
        borderWidth: 2,
        opacity: 0.6,
        borderOpacity: 0.9,
        rotate: Math.PI / 2,
      }),
      Draw.drawLine({
        start: { x: 10, y: 20 },
        end: { x: 200, y: 250 },
        color: Color.Colors.Red,
        thickness: 3,
        dashArray: [6, 3],
        lineCap: Draw.LineCap.Round,
      }),
      Draw.drawCircle({
        x: 300,
        y: 400,
        radius: 50,
        color: Color.Colors.Green,
      }),
      Draw.drawEllipse({
        x: 150,
        y: 200,
        xRadius: 80,
        yRadius: 40,
        borderColor: Color.Colors.Purple,
        borderWidth: 1.5,
      }),
    );

    const output = Draw.toString(stream);
    expect(output).toContain("0 0 120 80 re");
    expect(output).toContain("B");
    expect(output).toContain("10 20 m");
    expect(output).toContain("200 250 l");
    expect(output).toContain("[6 3] 0 d");
    // Circle has 4 cubic Bezier segments starting at (cx + r, cy) = (350, 400)
    expect(output).toContain("350 400 m");
    // Ellipse stroke-only ends with S
    expect(output).toContain("230 200 m");
    expect(Draw.getExtGStates(stream)).toEqual([{ name: "GS1", ca: 0.6, CA: 0.9 }]);
  });

  it("parses and converts SVG paths (absolute, relative, cubic, smooth, quadratic, flipY)", () => {
    const absStream = Draw.drawSvgPath(
      Draw.empty(),
      "M 0 0 L 10 0 H 20 V 10 C 20 20 10 30 0 30 S -10 20 0 10 Q 10 5 0 0 Z",
      { color: Color.Colors.Red, x: 100, y: 500, scale: 2, flipY: true },
    );

    const lines = Draw.toString(absStream).split("\n");
    expect(lines).toContain("1 0 0 1 100 500 cm");
    expect(lines).toContain("2 0 0 -2 0 0 cm");
    expect(lines).toContain("0 0 m");
    expect(lines).toContain("10 0 l");
    expect(lines).toContain("20 0 l");
    expect(lines).toContain("20 10 l");
    expect(lines).toContain("20 20 10 30 0 30 c");
    // Smooth cubic reflects (10, 30) across (0, 30) -> (-10, 30)
    expect(lines).toContain("-10 30 -10 20 0 10 c");
    // Quadratic Q 10 5 0 0 from (0, 10):
    // cp1 = (0 + 20/3, 10 + 2/3*(5-10)) = (6.666667, 6.666667)
    // cp2 = (0 + 20/3, 0 + 2/3*(5-0)) = (6.666667, 3.333333)
    expect(lines).toContain("6.666667 6.666667 6.666667 3.333333 0 0 c");
    expect(lines).toContain("h");
    expect(lines).toContain("f");

    // Relative commands + implicit lineto after m + smooth quadratic t
    const relStream = Draw.drawSvgPath(
      Draw.empty(),
      "m 10 20 5 5 h 10 v -5 l -5 -5 c 0 10 10 10 10 0 s 10 -10 10 0 q 5 10 10 0 t 10 0 z",
      { borderColor: Color.Colors.Black, borderWidth: 1, fillRule: "evenodd" },
    );
    const relLines = Draw.toString(relStream).split("\n");
    expect(relLines).toContain("10 20 m");
    expect(relLines).toContain("15 25 l");
    expect(relLines).toContain("25 25 l");
    expect(relLines).toContain("25 20 l");
    expect(relLines).toContain("20 15 l");
    expect(relLines).toContain("20 25 30 25 30 15 c");
    expect(relLines).toContain("30 5 40 5 40 15 c");
    expect(relLines).toContain("h");
    expect(relLines).toContain("S");
  });
});

describe("Draw.applyToPage and pdf-lib verification", () => {
  it("applies a multi-shape stream with opacity to a PDF page and verifies with pdf-lib", async () => {
    const stream = Draw.empty().pipe(
      Draw.drawRectangle({
        x: 50,
        y: 650,
        width: 200,
        height: 100,
        color: Color.rgb(0.2, 0.4, 0.8),
        borderColor: Color.Colors.Black,
        borderWidth: 2,
        opacity: 0.75,
      }),
      Draw.drawCircle({
        x: 350,
        y: 700,
        radius: 45,
        color: Color.cmyk(0, 0.8, 0.9, 0),
        opacity: 0.5,
      }),
      Draw.drawEllipse({
        x: 480,
        y: 700,
        xRadius: 60,
        yRadius: 30,
        borderColor: Color.Colors.Navy,
        borderWidth: 3,
      }),
      Draw.drawLine({
        start: { x: 50, y: 600 },
        end: { x: 550, y: 600 },
        color: Color.gray(0.3),
        thickness: 1.5,
        dashArray: [8, 4],
      }),
      Draw.drawSvgPath("M 0 0 L 40 80 L 80 0 Z", {
        x: 100,
        y: 450,
        color: Color.Colors.Orange,
        borderColor: Color.Colors.Black,
        borderWidth: 1,
      }),
    );

    const bytes = await Effect.runPromise(
      Document.create({ metadata: { title: "Graphics Test" } }).pipe(
        Effect.flatMap(Draw.applyToPage(0, stream)),
        Effect.flatMap(Document.save()),
      ),
    );

    const pdfLibDoc = await PDFDocument.load(bytes);
    expect(pdfLibDoc.getPageCount()).toBe(1);
    expect(pdfLibDoc.getTitle()).toBe("Graphics Test");

    const page = pdfLibDoc.getPage(0);
    const resources = page.node.Resources();
    expect(resources).toBeDefined();
    const extGState = resources?.lookup(PDFName.of("ExtGState"), PDFDict);
    expect(extGState).toBeDefined();
    expect(extGState?.get(PDFName.of("GS1"))).toBeDefined();
    expect(extGState?.get(PDFName.of("GS2"))).toBeDefined();

    // Round-trip through effect-pdf Document.load
    const reloaded = await Effect.runPromise(Document.load(bytes));
    expect(reloaded.pages).toHaveLength(1);
  });

  it("appends multiple streams to the same page and remaps colliding ExtGState names", async () => {
    const stream1 = Draw.empty().pipe(
      Draw.drawRectangle({
        x: 10,
        y: 10,
        width: 50,
        height: 50,
        color: Color.Colors.Red,
        opacity: 0.4,
      }),
    );
    const stream2 = Draw.empty().pipe(
      Draw.drawRectangle({
        x: 70,
        y: 10,
        width: 50,
        height: 50,
        color: Color.Colors.Blue,
        opacity: 0.8,
      }),
    );

    const doc = await Effect.runPromise(
      Document.create().pipe(
        Effect.flatMap(Draw.applyToPage(0, stream1)),
        Effect.flatMap(Draw.applyToPage(0, stream2)),
      ),
    );

    // Inspect page dictionary directly
    const catalog = Document.getCatalog(doc)!;
    const pagesDict = Document.resolve(doc, catalog.entries.get("Pages"));
    expect(pagesDict !== undefined && isPdfDict(pagesDict)).toBe(true);
    const kids =
      pagesDict !== undefined && isPdfDict(pagesDict)
        ? Document.resolve(doc, pagesDict.entries.get("Kids"))
        : undefined;
    expect(kids !== undefined && isPdfArray(kids)).toBe(true);
    const pageDict =
      kids !== undefined && isPdfArray(kids) ? Document.resolve(doc, kids.items[0]) : undefined;
    expect(pageDict !== undefined && isPdfDict(pageDict)).toBe(true);

    if (pageDict !== undefined && isPdfDict(pageDict)) {
      const contents = Document.resolve(doc, pageDict.entries.get("Contents"));
      expect(contents !== undefined && isPdfArray(contents)).toBe(true);
      if (contents !== undefined && isPdfArray(contents)) {
        expect(contents.items).toHaveLength(2);
        const s2 = Document.resolve(doc, contents.items[1]);
        expect(s2 !== undefined && isPdfStream(s2)).toBe(true);
        if (s2 !== undefined && isPdfStream(s2)) {
          const text2 = new TextDecoder().decode(s2.data);
          expect(text2).toContain("/GS2 gs");
          expect(text2).not.toContain("/GS1 gs");
        }
      }

      const resources = Document.resolve(doc, pageDict.entries.get("Resources"));
      expect(resources !== undefined && isPdfDict(resources)).toBe(true);
      if (resources !== undefined && isPdfDict(resources)) {
        const ext = Document.resolve(doc, resources.entries.get("ExtGState"));
        expect(ext !== undefined && isPdfDict(ext)).toBe(true);
        if (ext !== undefined && isPdfDict(ext)) {
          const gs1 = Document.resolve(doc, ext.entries.get("GS1"));
          const gs2 = Document.resolve(doc, ext.entries.get("GS2"));
          expect(gs1 !== undefined && isPdfDict(gs1)).toBe(true);
          expect(gs2 !== undefined && isPdfDict(gs2)).toBe(true);
          if (gs1 !== undefined && isPdfDict(gs1) && gs2 !== undefined && isPdfDict(gs2)) {
            const ca1 = gs1.entries.get("ca");
            const ca2 = gs2.entries.get("ca");
            expect(ca1 !== undefined && isPdfNumber(ca1) && ca1.value).toBe(0.4);
            expect(ca2 !== undefined && isPdfNumber(ca2) && ca2.value).toBe(0.8);
          }
        }
      }
    }

    const bytes = await Effect.runPromise(Document.save(doc));
    const parsed = await PDFDocument.load(bytes);
    expect(parsed.getPageCount()).toBe(1);
  });

  it("fails with PdfParseError when pageIndex is invalid or out of bounds", async () => {
    const doc = await Effect.runPromise(Document.create());
    const errNeg = await Effect.runPromise(Effect.flip(Draw.applyToPage(doc, -1, Draw.empty())));
    expect(errNeg._tag).toBe("PdfParseError");

    const errOob = await Effect.runPromise(Effect.flip(Draw.applyToPage(doc, 5, Draw.empty())));
    expect(errOob._tag).toBe("PdfParseError");
  });
});

describe("Draw.drawText", () => {
  it("draws basic single-line text in both data-last and data-first forms wrapped in q/Q", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [helvetica] = await Effect.runPromise(Font.embedStandardFont(doc0, "Helvetica"));

    const pipeStream = Draw.empty().pipe(
      Draw.drawText("Hello PDF", {
        x: 72,
        y: 720,
        font: helvetica,
        size: 14,
      }),
    );

    const directStream = Draw.drawText(Draw.empty(), "Hello PDF", {
      x: 72,
      y: 720,
      font: helvetica,
      size: 14,
    });

    const expected = [
      "q",
      "BT",
      `/${helvetica.resourceName} 14 Tf`,
      "72 720 Td",
      `<${helvetica.encodeTextHex("Hello PDF")}> Tj`,
      "ET",
      "Q",
    ];

    expect(Draw.toString(pipeStream).split("\n")).toEqual(expected);
    expect(Draw.toString(directStream).split("\n")).toEqual(expected);
    expect(Draw.getExtGStates(pipeStream)).toEqual([]);
  });

  it("applies color and opacity inside withState and registers ExtGState without leaking", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [helvetica] = await Effect.runPromise(Font.embedStandardFont(doc0, "Helvetica"));

    const stream = Draw.empty().pipe(
      Draw.drawText("Styled", {
        x: 50,
        y: 600,
        font: helvetica,
        size: 18,
        color: Color.rgb(0.2, 0.4, 0.6),
        opacity: 0.75,
      }),
      Draw.rect(10, 20, 30, 40),
    );

    expect(Draw.getExtGStates(stream)).toEqual([{ name: "GS1", ca: 0.75 }]);
    expect(Draw.toString(stream).split("\n")).toEqual([
      "q",
      "0.2 0.4 0.6 rg",
      "/GS1 gs",
      "BT",
      `/${helvetica.resourceName} 18 Tf`,
      "50 600 Td",
      `<${helvetica.encodeTextHex("Styled")}> Tj`,
      "ET",
      "Q",
      "10 20 30 40 re",
    ]);
  });

  it("rotates text in degrees around (x, y) inside graphics state", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [helvetica] = await Effect.runPromise(Font.embedStandardFont(doc0, "Helvetica"));

    const stream = Draw.empty().pipe(
      Draw.drawText("Rotated", {
        x: 100,
        y: 250,
        font: helvetica,
        size: 12,
        rotate: 90,
      }),
    );

    expect(Draw.toString(stream).split("\n")).toEqual([
      "q",
      "1 0 0 1 100 250 cm",
      "0 1 -1 0 0 0 cm",
      "BT",
      `/${helvetica.resourceName} 12 Tf`,
      `<${helvetica.encodeTextHex("Rotated")}> Tj`,
      "ET",
      "Q",
    ]);
  });

  it("wraps multi-line text using maxWidth with default (size * 1.2) and custom lineHeight", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [helvetica] = await Effect.runPromise(Font.embedStandardFont(doc0, "Helvetica"));

    const text = "The quick brown fox jumps over the lazy dog";
    const expectedLines = Font.wrapText(helvetica, text, 12, 80);
    expect(expectedLines.length).toBeGreaterThan(2);

    const defaultLhStream = Draw.empty().pipe(
      Draw.drawText(text, {
        x: 40,
        y: 700,
        font: helvetica,
        size: 12,
        maxWidth: 80,
      }),
    );

    const defaultOps = Draw.toString(defaultLhStream).split("\n");
    expect(defaultOps[0]).toBe("q");
    expect(defaultOps[1]).toBe("BT");
    expect(defaultOps[2]).toBe(`/${helvetica.resourceName} 12 Tf`);
    expect(defaultOps[3]).toBe("40 700 Td");
    expect(defaultOps[4]).toBe(`<${helvetica.encodeTextHex(expectedLines[0]!)}> Tj`);
    expect(defaultOps[5]).toBe("0 -14.4 Td");
    expect(defaultOps[6]).toBe(`<${helvetica.encodeTextHex(expectedLines[1]!)}> Tj`);
    expect(defaultOps[defaultOps.length - 2]).toBe("ET");
    expect(defaultOps[defaultOps.length - 1]).toBe("Q");

    const customLhStream = Draw.empty().pipe(
      Draw.drawText(text, {
        x: 40,
        y: 700,
        font: helvetica,
        size: 12,
        maxWidth: 80,
        lineHeight: 20,
      }),
    );

    const customOps = Draw.toString(customLhStream).split("\n");
    expect(customOps).toContain("0 -20 Td");
    expect(customOps).not.toContain("0 -14.4 Td");
  });

  it("encodes embedded CID fonts via font.encodeTextHex", () => {
    const embeddedFont: Font.PdfFont = {
      name: "CustomSans",
      baseFont: "ABCDEF+CustomSans",
      ref: pdfRef(99, 0),
      resourceName: "F99",
      isStandard: false,
      encodeText: (value) => {
        const bytes = new Uint8Array(value.length * 2);
        for (let i = 0; i < value.length; i++) {
          const gid = i + 1;
          bytes[i * 2] = (gid >> 8) & 0xff;
          bytes[i * 2 + 1] = gid & 0xff;
        }
        return bytes;
      },
      encodeTextHex: (value) => {
        let hex = "";
        for (let i = 0; i < value.length; i++) {
          hex += (i + 1).toString(16).toUpperCase().padStart(4, "0");
        }
        return hex;
      },
      widthOfTextAtSize: (value, size) => value.length * size * 0.6,
      heightAtSize: (size) => size,
      sizeAtHeight: (height) => height,
    };

    const stream = Draw.empty().pipe(
      Draw.drawText("Hi", {
        x: 20,
        y: 30,
        font: embeddedFont,
        size: 16,
      }),
    );

    expect(Draw.toString(stream).split("\n")).toEqual([
      "q",
      "BT",
      "/F99 16 Tf",
      "20 30 Td",
      "<00010002> Tj",
      "ET",
      "Q",
    ]);
  });

  it("round-trips Draw.drawText end-to-end through applyToPage, Document.save, Document.load, and pdf-lib", async () => {
    const [bytes, helveticaName] = await Effect.runPromise(
      Effect.gen(function* () {
        const doc0 = yield* Document.create({ metadata: { title: "DrawText Round-Trip" } });
        const [helvetica, doc1] = yield* Font.embedStandardFont(doc0, "Helvetica");
        const stream = Draw.empty().pipe(
          Draw.drawText("Hello from Draw.drawText!", {
            x: 72,
            y: 720,
            font: helvetica,
            size: 16,
            color: Color.Colors.Navy,
            opacity: 0.9,
          }),
          Draw.drawText("Wrapped paragraph text that spans multiple lines cleanly.", {
            x: 72,
            y: 680,
            font: helvetica,
            size: 12,
            maxWidth: 150,
            lineHeight: 16,
            rotate: 15,
          }),
        );
        const doc2 = yield* Draw.applyToPage(doc1, 0, stream);
        const saved = yield* Document.save(doc2);
        return [saved, helvetica.resourceName] as const;
      }),
    );

    // Verify with effect-pdf Document.load
    const reloaded = await Effect.runPromise(Document.load(bytes));
    expect(reloaded.pages).toHaveLength(1);
    expect(reloaded.metadata.title).toBe("DrawText Round-Trip");

    // Verify with pdf-lib oracle that both /Font and /ExtGState resources are registered
    const oracleDoc = await PDFDocument.load(bytes);
    expect(oracleDoc.getPageCount()).toBe(1);
    const resources = oracleDoc.getPage(0).node.Resources();
    expect(resources).toBeDefined();
    const fontDict = resources?.lookup(PDFName.of("Font"), PDFDict);
    expect(fontDict?.get(PDFName.of(helveticaName))).toBeDefined();
    const extGStateDict = resources?.lookup(PDFName.of("ExtGState"), PDFDict);
    expect(extGStateDict?.get(PDFName.of("GS1"))).toBeDefined();
  });
});

describe("browser safety for Color and Draw", () => {
  it("bundles src/Color.ts and src/Draw.ts for browser with zero Node built-ins", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: [path.resolve("src/Color.ts"), path.resolve("src/Draw.ts")],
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
