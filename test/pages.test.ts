import { Effect } from "effect";
import { PDFDocument, PDFName, PDFStream, StandardFonts, degrees, rgb } from "pdf-lib";
import { describe, expect, it } from "vitest";
import * as Document from "../src/Document.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfRef,
  pdfStream,
} from "../src/Object.js";
import * as Page from "../src/Page.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const createPdfLibSample = async (): Promise<Uint8Array> => {
  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  const p1 = pdfDoc.addPage([612, 792]);
  p1.drawText("Page One", { x: 50, y: 700, size: 24, font, color: rgb(0, 0, 0) });

  const p2 = pdfDoc.addPage([595, 842]);
  p2.setRotation(degrees(90));
  p2.drawText("Page Two", { x: 40, y: 760, size: 18, font, color: rgb(0.2, 0.2, 0.8) });

  const p3 = pdfDoc.addPage([400, 300]);
  p3.drawText("Page Three", { x: 20, y: 200, size: 14, font });

  return pdfDoc.save({ useObjectStreams: false });
};

/**
 * Builds a valid PDF with a 2-level /Pages tree where intermediate /Pages nodes
 * define inherited /MediaBox, /CropBox, /Rotate, and /Resources.
 */
const createNestedPagesDoc = (): Effect.Effect<Document.PdfDocument> =>
  Effect.gen(function* () {
    const base = yield* Document.create({ pages: [] });
    // Create a shared Helvetica font resource on an intermediate /Pages node
    const [fontRef, d1] = Document.allocateObject(
      base,
      pdfDict([
        ["Type", pdfName("Font")],
        ["Subtype", pdfName("Type1")],
        ["BaseFont", pdfName("Helvetica")],
      ]),
    );

    const rootPagesRef = pdfRef(2, 0);
    const [branchARef, d2] = Document.allocateObject(d1, pdfDict([["Type", pdfName("Pages")]]));
    const [branchBRef, d3] = Document.allocateObject(d2, pdfDict([["Type", pdfName("Pages")]]));

    // Page 0: inherits MediaBox, CropBox, Rotate, Resources from branchA
    const [p0Ref, d4] = Document.allocateObject(
      d3,
      pdfDict([
        ["Type", pdfName("Page")],
        ["Parent", branchARef],
      ]),
    );
    // Page 1: overrides Rotate to 180, inherits MediaBox, CropBox, Resources from branchA
    const [p1Ref, d5] = Document.allocateObject(
      d4,
      pdfDict([
        ["Type", pdfName("Page")],
        ["Parent", branchARef],
        ["Rotate", pdfNumber(180)],
      ]),
    );
    // Page 2: under branchB with its own MediaBox
    const [p2Ref, d6] = Document.allocateObject(
      d5,
      pdfDict([
        ["Type", pdfName("Page")],
        ["Parent", branchBRef],
        ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(300), pdfNumber(400)])],
      ]),
    );

    const d7 = Document.setObject(
      d6,
      branchARef,
      pdfDict([
        ["Type", pdfName("Pages")],
        ["Parent", rootPagesRef],
        ["Kids", pdfArray([p0Ref, p1Ref])],
        ["Count", pdfNumber(2)],
        ["MediaBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(500), pdfNumber(700)])],
        ["CropBox", pdfArray([pdfNumber(10), pdfNumber(20), pdfNumber(490), pdfNumber(680)])],
        ["Rotate", pdfNumber(90)],
        ["Resources", pdfDict([["Font", pdfDict([["F1", fontRef]])]])],
      ]),
    );

    const d8 = Document.setObject(
      d7,
      branchBRef,
      pdfDict([
        ["Type", pdfName("Pages")],
        ["Parent", rootPagesRef],
        ["Kids", pdfArray([p2Ref])],
        ["Count", pdfNumber(1)],
      ]),
    );

    const d9 = Document.setObject(
      d8,
      rootPagesRef,
      pdfDict([
        ["Type", pdfName("Pages")],
        ["Kids", pdfArray([branchARef, branchBRef])],
        ["Count", pdfNumber(3)],
      ]),
    );

    return Document.syncPages(d9);
  });

describe("PageSizes and traversal", () => {
  it("exposes standard PageSizes constants", () => {
    expect(Page.PageSizes.Letter).toEqual([612, 792]);
    expect(Page.PageSizes.A4).toEqual([595.28, 841.89]);
    expect(Page.PageSizes.Legal).toEqual([612, 1008]);
    expect(Page.PageSizes.A3).toEqual([841.89, 1190.55]);
    expect(Page.PageSizes.A5).toEqual([419.53, 595.28]);
    expect(Page.PageSizes.Tabloid).toEqual([792, 1224]);
  });

  it("traverses flat and nested page trees with inherited properties", async () => {
    const doc = await Effect.runPromise(createNestedPagesDoc());

    expect(Page.getPageCount(doc)).toBe(3);
    expect(Page.getPageRefs(doc)).toHaveLength(3);

    const pages = Page.getPages(doc);
    expect(pages).toHaveLength(3);

    // Page 0 inherits MediaBox, CropBox, Rotate=90
    expect(pages[0]!.width).toBe(500);
    expect(pages[0]!.height).toBe(700);
    expect(pages[0]!.mediaBox).toEqual({ x: 0, y: 0, width: 500, height: 700 });
    expect(pages[0]!.cropBox).toEqual({ x: 10, y: 20, width: 480, height: 660 });
    expect(pages[0]!.rotation).toBe(90);

    // Page 1 overrides Rotate=180
    expect(pages[1]!.rotation).toBe(180);
    expect(pages[1]!.mediaBox).toEqual({ x: 0, y: 0, width: 500, height: 700 });

    // Page 2 has own MediaBox, no CropBox, Rotate=0
    expect(pages[2]!.mediaBox).toEqual({ x: 0, y: 0, width: 300, height: 400 });
    expect(pages[2]!.cropBox).toBeUndefined();
    expect(pages[2]!.rotation).toBe(0);

    // getPage by index and out-of-bounds error
    const p1 = await Effect.runPromise(Page.getPage(doc, 1));
    expect(p1.index).toBe(1);
    expect(p1.rotation).toBe(180);

    const err = await Effect.runPromise(Effect.flip(Page.getPage(doc, 5)));
    expect(err._tag).toBe("PdfParseError");

    // Verify pdf-lib loads the nested page tree cleanly
    const bytes = await Effect.runPromise(Document.save(doc));
    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(3);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 500, height: 700 });
    expect(loaded.getPage(0).getRotation().angle).toBe(90);
    expect(loaded.getPage(1).getRotation().angle).toBe(180);
    expect(loaded.getPage(2).getSize()).toEqual({ width: 300, height: 400 });
  });
});

describe("addPage, insertPage, removePage", () => {
  it("adds, inserts, and removes pages immutably and validates in pdf-lib", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const d0 = yield* Document.create({ pages: [] });
        const d1 = yield* Page.addPage(d0, Page.PageSizes.Letter);
        const d2 = yield* Page.addPage(d1, Page.PageSizes.A4);
        // Insert A5 at index 1 (between Letter and A4)
        const d3 = yield* Page.insertPage(d2, 1, Page.PageSizes.A5);
        // Insert Legal at index 0 (beginning)
        const d4 = yield* Page.insertPage(d3, 0, Page.PageSizes.Legal);
        // Insert Tabloid at end (index 4)
        const d5 = yield* Page.insertPage(d4, 4, Page.PageSizes.Tabloid);

        expect(Page.getPageCount(d0)).toBe(0);
        expect(Page.getPageCount(d5)).toBe(5);
        expect(d5.pages).toHaveLength(5);

        // Remove middle page (index 2 = A5)
        const d6 = yield* Page.removePage(d5, 2);
        expect(Page.getPageCount(d6)).toBe(4);
        expect(d6.pages).toHaveLength(4);

        return yield* Document.save(d6);
      }),
    );

    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(4);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 612, height: 1008 }); // Legal
    expect(loaded.getPage(1).getSize()).toEqual({ width: 612, height: 792 }); // Letter
    expect(loaded.getPage(2).getSize()).toEqual({ width: 595.28, height: 841.89 }); // A4
    expect(loaded.getPage(3).getSize()).toEqual({ width: 792, height: 1224 }); // Tabloid
  });

  it("handles addPage, insertPage, and removePage on multi-level page trees", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* createNestedPagesDoc();
        // Insert at index 1 (inside branchA, between page 0 and page 1)
        const withInserted = yield* Page.insertPage(doc, 1, [200, 250]);
        expect(Page.getPageCount(withInserted)).toBe(4);
        const insertedPage = yield* Page.getPage(withInserted, 1);
        expect(insertedPage.width).toBe(200);
        expect(insertedPage.height).toBe(250);
        // Newly inserted blank page should not inherit branchA's 90-degree rotation
        expect(insertedPage.rotation).toBe(0);

        // Append a page at end
        const withAppended = yield* Page.addPage(withInserted, Page.PageSizes.A5);
        expect(Page.getPageCount(withAppended)).toBe(5);

        // Remove page 3 (the sole page in branchB -> prunes empty branchB!)
        const withRemoved = yield* Page.removePage(withAppended, 3);
        expect(Page.getPageCount(withRemoved)).toBe(4);

        return yield* Document.save(withRemoved);
      }),
    );

    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(4);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 500, height: 700 });
    expect(loaded.getPage(1).getSize()).toEqual({ width: 200, height: 250 });
    expect(loaded.getPage(1).getRotation().angle).toBe(0);
    expect(loaded.getPage(2).getSize()).toEqual({ width: 500, height: 700 });
    expect(loaded.getPage(3).getSize()).toEqual({ width: 419.53, height: 595.28 });
  });

  it("fails with PdfParseError on invalid insert/remove indices or dimensions", async () => {
    const doc = await Effect.runPromise(Document.create());

    const badInsert = await Effect.runPromise(Effect.flip(Page.insertPage(doc, 5)));
    expect(badInsert._tag).toBe("PdfParseError");

    const badRemove = await Effect.runPromise(Effect.flip(Page.removePage(doc, -1)));
    expect(badRemove._tag).toBe("PdfParseError");

    const badSize = await Effect.runPromise(Effect.flip(Page.addPage(doc, [-100, 200])));
    expect(badSize._tag).toBe("PdfParseError");
  });
});

describe("rotation, MediaBox, and CropBox", () => {
  it("gets and sets rotation with normalization and validation", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Document.create({
          pages: [
            { width: 612, height: 792 },
            { width: 612, height: 792 },
            { width: 612, height: 792 },
          ],
        });

        expect(yield* Page.getRotation(doc, 0)).toBe(0);

        const d1 = yield* Page.setRotation(doc, 0, 90);
        const d2 = yield* Page.setRotation(d1, 1, -90);
        const d3 = yield* Page.setRotation(d2, 2, 450);

        expect(yield* Page.getRotation(d3, 0)).toBe(90);
        expect(yield* Page.getRotation(d3, 1)).toBe(270);
        expect(yield* Page.getRotation(d3, 2)).toBe(90);

        const invalidErr = yield* Effect.flip(Page.setRotation(d3, 0, 45));
        expect(invalidErr._tag).toBe("PdfParseError");

        return yield* Document.save(d3);
      }),
    );

    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPage(0).getRotation().angle).toBe(90);
    expect(loaded.getPage(1).getRotation().angle).toBe(270);
    expect(loaded.getPage(2).getRotation().angle).toBe(90);
  });

  it("gets and sets MediaBox and CropBox and validates in pdf-lib", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Document.create();
        expect(yield* Page.getMediaBox(doc, 0)).toEqual({ x: 0, y: 0, width: 612, height: 792 });
        expect(yield* Page.getCropBox(doc, 0)).toBeUndefined();

        const d1 = yield* Page.setMediaBox(doc, 0, { x: 10, y: 20, width: 500, height: 600 });
        const d2 = yield* Page.setCropBox(d1, 0, { x: 30, y: 40, width: 400, height: 500 });

        expect(yield* Page.getMediaBox(d2, 0)).toEqual({ x: 10, y: 20, width: 500, height: 600 });
        expect(yield* Page.getCropBox(d2, 0)).toEqual({ x: 30, y: 40, width: 400, height: 500 });
        expect(d2.pages[0]).toEqual({ width: 500, height: 600 });

        const badBox = yield* Effect.flip(
          Page.setCropBox(d2, 0, { x: 0, y: 0, width: 0, height: 100 }),
        );
        expect(badBox._tag).toBe("PdfParseError");

        return yield* Document.save(d2);
      }),
    );

    const loaded = await PDFDocument.load(bytes);
    const page = loaded.getPage(0);
    expect(page.getMediaBox()).toEqual({ x: 10, y: 20, width: 500, height: 600 });
    expect(page.getCropBox()).toEqual({ x: 30, y: 40, width: 400, height: 500 });
  });
});

describe("copyPages and merge", () => {
  it("deep-clones pages (including fonts, contents, and duplicates) from a pdf-lib PDF", async () => {
    const sampleBytes = await createPdfLibSample();

    const savedBytes = await Effect.runPromise(
      Effect.gen(function* () {
        const sourceDoc = yield* Document.load(sampleBytes);
        const targetDoc = yield* Document.create({ pages: [{ width: 300, height: 300 }] });

        // Copy pages [2, 0, 1, 1] (reordered + duplicated!)
        const [copiedRefs, withCopied] = yield* Page.copyPages(targetDoc, sourceDoc, [2, 0, 1, 1]);
        expect(copiedRefs).toHaveLength(4);
        // Duplicated page index 1 should have two distinct page refs
        expect(copiedRefs[2]!.objectNumber).not.toBe(copiedRefs[3]!.objectNumber);

        const finalDoc = yield* Page.appendCopiedPages(withCopied, copiedRefs);
        expect(Page.getPageCount(finalDoc)).toBe(5);

        return yield* Document.save(finalDoc);
      }),
    );

    const loaded = await PDFDocument.load(savedBytes);
    expect(loaded.getPageCount()).toBe(5);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 300, height: 300 });
    expect(loaded.getPage(1).getSize()).toEqual({ width: 400, height: 300 });
    expect(loaded.getPage(2).getSize()).toEqual({ width: 612, height: 792 });
    expect(loaded.getPage(3).getSize()).toEqual({ width: 595, height: 842 });
    expect(loaded.getPage(3).getRotation().angle).toBe(90);
    expect(loaded.getPage(4).getSize()).toEqual({ width: 595, height: 842 });
    expect(loaded.getPage(4).getRotation().angle).toBe(90);
  });

  it("materializes inherited properties and handles cyclic object graphs safely in copyPages", async () => {
    const savedBytes = await Effect.runPromise(
      Effect.gen(function* () {
        const nested = yield* createNestedPagesDoc();
        const p0Ref = Page.getPageRefs(nested)[0]!;

        // Attach a cyclic annotation referencing the page via /P and a self-cycle
        const [annotRef, d1] = Document.allocateObject(nested, pdfDict());
        const d2 = Document.setObject(
          d1,
          annotRef,
          pdfDict([
            ["Type", pdfName("Annot")],
            ["Subtype", pdfName("Link")],
            ["P", p0Ref],
            ["SelfCycle", annotRef],
          ]),
        );
        const p0Obj = Document.resolve(d2, p0Ref);
        const p0Entries = new Map(p0Obj !== undefined && isPdfDict(p0Obj) ? p0Obj.entries : []);
        p0Entries.set("Annots", pdfArray([annotRef]));
        const sourceWithCycle = Document.setObject(d2, p0Ref, pdfDict(p0Entries));

        const target = yield* Document.create({ pages: [] });
        const [refs, withCopied] = yield* Page.copyPages(target, sourceWithCycle, [0]);
        const finalDoc = yield* Page.appendCopiedPages(withCopied, refs);

        // Verify inherited MediaBox, CropBox, Rotate, and Resources were materialized
        const copiedPage = yield* Page.getPage(finalDoc, 0);
        expect(copiedPage.mediaBox).toEqual({ x: 0, y: 0, width: 500, height: 700 });
        expect(copiedPage.cropBox).toEqual({ x: 10, y: 20, width: 480, height: 660 });
        expect(copiedPage.rotation).toBe(90);

        const copiedDict = Document.resolve(finalDoc, copiedPage.ref);
        expect(copiedDict !== undefined && isPdfDict(copiedDict)).toBe(true);
        if (copiedDict !== undefined && isPdfDict(copiedDict)) {
          const res = Document.resolve(finalDoc, copiedDict.entries.get("Resources"));
          expect(res !== undefined && isPdfDict(res) && res.entries.has("Font")).toBe(true);
        }

        return yield* Document.save(finalDoc);
      }),
    );

    const loaded = await PDFDocument.load(savedBytes);
    expect(loaded.getPageCount()).toBe(1);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 500, height: 700 });
    expect(loaded.getPage(0).getCropBox()).toEqual({ x: 10, y: 20, width: 480, height: 660 });
    expect(loaded.getPage(0).getRotation().angle).toBe(90);
  });

  it("merges multiple documents into one PDF parseable by pdf-lib", async () => {
    const sampleBytes = await createPdfLibSample();

    const savedBytes = await Effect.runPromise(
      Effect.gen(function* () {
        // Merging 0 docs produces a valid 0-page document
        const emptyMerged = yield* Page.merge([]);
        expect(Page.getPageCount(emptyMerged)).toBe(0);

        const d1 = yield* Document.create({ pages: [{ width: 200, height: 300 }] });
        const d2 = yield* Document.load(sampleBytes);
        const d3 = yield* createNestedPagesDoc();

        const merged = yield* Page.merge([d1, d2, d3]);
        expect(Page.getPageCount(merged)).toBe(1 + 3 + 3);
        expect(merged.pages).toHaveLength(7);

        return yield* Document.save(merged);
      }),
    );

    const loaded = await PDFDocument.load(savedBytes);
    expect(loaded.getPageCount()).toBe(7);
    expect(loaded.getPage(0).getSize()).toEqual({ width: 200, height: 300 });
    expect(loaded.getPage(1).getSize()).toEqual({ width: 612, height: 792 });
    expect(loaded.getPage(2).getSize()).toEqual({ width: 595, height: 842 });
    expect(loaded.getPage(2).getRotation().angle).toBe(90);
    expect(loaded.getPage(3).getSize()).toEqual({ width: 400, height: 300 });
    expect(loaded.getPage(4).getSize()).toEqual({ width: 500, height: 700 });
    expect(loaded.getPage(4).getRotation().angle).toBe(90);
    expect(loaded.getPage(5).getRotation().angle).toBe(180);
    expect(loaded.getPage(6).getSize()).toEqual({ width: 300, height: 400 });
  });
});

describe("embedPdf (Form XObject) and content/resource helpers", () => {
  it("embeds a Flate-compressed pdf-lib page as a Form XObject and draws it on a target page", async () => {
    const sampleBytes = await createPdfLibSample();

    const savedBytes = await Effect.runPromise(
      Effect.gen(function* () {
        const sourceDoc = yield* Document.load(sampleBytes);
        const targetDoc = yield* Document.create({ pages: [{ width: 612, height: 792 }] });

        const [embedded, d1] = yield* Page.embedPdf(targetDoc, sourceDoc, 0);
        expect(embedded.width).toBe(612);
        expect(embedded.height).toBe(792);

        // Inspect Form XObject structure
        const xobj = Document.getObject(d1, embedded.ref);
        expect(xobj !== undefined && isPdfStream(xobj)).toBe(true);
        if (xobj !== undefined && isPdfStream(xobj)) {
          const typeObj = xobj.dict.entries.get("Type");
          const subtypeObj = xobj.dict.entries.get("Subtype");
          expect(typeObj !== undefined && isPdfName(typeObj) && typeObj.value).toBe("XObject");
          expect(subtypeObj !== undefined && isPdfName(subtypeObj) && subtypeObj.value).toBe(
            "Form",
          );
          expect(xobj.dict.entries.has("BBox")).toBe(true);
          expect(xobj.dict.entries.has("Resources")).toBe(true);
          // Decoded content stream should contain PDF operators from pdf-lib's drawText
          const contentText = decoder.decode(xobj.data);
          expect(contentText).toContain("BT");
          expect(contentText).toContain("ET");
        }

        // Attach XObject to page 0 and draw it scaled to half size
        const d2 = yield* Page.addPageResource(d1, 0, "XObject", "EmbeddedP0", embedded.ref);
        const d3 = yield* Page.appendPageContent(
          d2,
          0,
          encoder.encode("q 0.5 0 0 0.5 50 50 cm /EmbeddedP0 Do Q\n"),
        );

        return yield* Document.save(d3);
      }),
    );

    // Verify pdf-lib loads the document cleanly and sees the Form XObject on page 0
    const loaded = await PDFDocument.load(savedBytes);
    expect(loaded.getPageCount()).toBe(1);
    const page0 = loaded.getPage(0);
    const resources = page0.node.Resources();
    expect(resources).toBeDefined();
    const xobjects = resources?.lookup(PDFName.of("XObject"));
    expect(xobjects).toBeDefined();
    const formObj =
      xobjects !== undefined && "lookup" in xobjects
        ? (xobjects as { lookup: (name: PDFName) => unknown }).lookup(PDFName.of("EmbeddedP0"))
        : undefined;
    expect(formObj).toBeInstanceOf(PDFStream);
  });

  it("concatenates multiple /Contents streams and uses /CropBox for /BBox in embedPdf", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const src0 = yield* Document.create({ pages: [{ width: 400, height: 300 }] });
        const src1 = yield* Page.setCropBox(src0, 0, { x: 10, y: 20, width: 200, height: 150 });
        const src2 = yield* Page.appendPageContent(src1, 0, encoder.encode("q 1 0 0 rg"));
        const src3 = yield* Page.appendPageContent(src2, 0, encoder.encode("0 0 50 50 re f Q"));

        const target = yield* Document.create();
        const [embedded, withForm] = yield* Page.embedPdf(target, src3, 0);
        return { embedded, withForm };
      }),
    );

    expect(result.embedded.width).toBe(200);
    expect(result.embedded.height).toBe(150);

    const form = Document.getObject(result.withForm, result.embedded.ref);
    expect(form !== undefined && isPdfStream(form)).toBe(true);
    if (form !== undefined && isPdfStream(form)) {
      expect(decoder.decode(form.data)).toBe("q 1 0 0 rg\n0 0 50 50 re f Q");
      const bbox = form.dict.entries.get("BBox");
      expect(bbox !== undefined && isPdfArray(bbox)).toBe(true);
      if (bbox !== undefined && isPdfArray(bbox)) {
        const nums = bbox.items.map((item) => (isPdfNumber(item) ? item.value : -1));
        expect(nums).toEqual([10, 20, 210, 170]);
      }
    }
  });

  it("supports appendPageContent and addPageResource by index or PdfRef without clobbering resources", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const doc0 = yield* createNestedPagesDoc();
        const p0Ref = Page.getPageRefs(doc0)[0]!;

        const [gsRef, doc1] = Document.allocateObject(
          doc0,
          pdfDict([
            ["Type", pdfName("ExtGState")],
            ["ca", pdfNumber(0.5)],
          ]),
        );
        const [xobjRef, doc2] = Document.allocateObject(
          doc1,
          pdfStream(
            pdfDict([
              ["Type", pdfName("XObject")],
              ["Subtype", pdfName("Form")],
              ["BBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(10), pdfNumber(10)])],
            ]),
            new Uint8Array(0),
          ),
        );

        // Add ExtGState by PdfRef and XObject by index — inherited Font /F1 must remain!
        const doc3 = yield* Page.addPageResource(doc2, p0Ref, "ExtGState", "GS1", gsRef);
        const doc4 = yield* Page.addPageResource(doc3, 0, "XObject", "/Fm1", xobjRef);

        // Append content twice (first creates ref, second promotes to array)
        const doc5 = yield* Page.appendPageContent(doc4, p0Ref, encoder.encode("q /GS1 gs "));
        const doc6 = yield* Page.appendPageContent(doc5, 0, encoder.encode("/Fm1 Do Q\n"));

        const p0Obj = Document.resolve(doc6, p0Ref);
        expect(p0Obj !== undefined && isPdfDict(p0Obj)).toBe(true);
        if (p0Obj !== undefined && isPdfDict(p0Obj)) {
          const contents = p0Obj.entries.get("Contents");
          expect(contents !== undefined && isPdfArray(contents) && contents.items.length).toBe(2);

          const res = Document.resolve(doc6, p0Obj.entries.get("Resources"));
          expect(res !== undefined && isPdfDict(res)).toBe(true);
          if (res !== undefined && isPdfDict(res)) {
            const fonts = Document.resolve(doc6, res.entries.get("Font"));
            const gs = Document.resolve(doc6, res.entries.get("ExtGState"));
            const xobjs = Document.resolve(doc6, res.entries.get("XObject"));
            expect(fonts !== undefined && isPdfDict(fonts) && fonts.entries.has("F1")).toBe(true);
            expect(gs !== undefined && isPdfDict(gs) && isPdfRef(gs.entries.get("GS1")!)).toBe(
              true,
            );
            expect(
              xobjs !== undefined && isPdfDict(xobjs) && isPdfRef(xobjs.entries.get("Fm1")!),
            ).toBe(true);
          }
        }

        return yield* Document.save(doc6);
      }),
    );

    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(3);
  });

  it("supports pipeable data-last dual combinators across Page APIs", async () => {
    const sampleBytes = await createPdfLibSample();

    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        const src = yield* Document.load(sampleBytes);
        const doc = yield* Document.create({ pages: [] }).pipe(
          Effect.flatMap(Page.addPage(Page.PageSizes.Letter)),
          Effect.flatMap(Page.insertPage(0, Page.PageSizes.A4)),
          Effect.flatMap(Page.setRotation(0, 270)),
          Effect.flatMap(Page.setCropBox(0, { x: 10, y: 10, width: 500, height: 700 })),
          Effect.flatMap(Page.appendPageContent(0, encoder.encode("q Q\n"))),
        );

        const [embedded, withForm] = yield* doc.pipe(Page.embedPdf(src, 2));
        const withRes = yield* withForm.pipe(
          Page.addPageResource(0, "XObject", "Fm0", embedded.ref),
        );
        const [copiedRefs, withCopied] = yield* withRes.pipe(Page.copyPages(src, [0]));
        const finalDoc = yield* withCopied.pipe(Page.appendCopiedPages(copiedRefs));

        expect(yield* finalDoc.pipe(Page.getRotation(0))).toBe(270);
        expect(yield* finalDoc.pipe(Page.getPage(0))).toMatchObject({
          width: 595.28,
          height: 841.89,
          rotation: 270,
        });

        return yield* Document.save(finalDoc);
      }),
    );

    const loaded = await PDFDocument.load(bytes);
    expect(loaded.getPageCount()).toBe(3);
    expect(loaded.getPage(0).getRotation().angle).toBe(270);
  });
});
