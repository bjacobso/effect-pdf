import { Effect } from "effect";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import * as Codec from "../src/Codec.js";
import { PdfFontError } from "../src/Diagnostic.js";
import * as Document from "../src/Document.js";
import {
  embedFont,
  embedStandardFont,
  FontProvider,
  measureText,
  wrapText,
  type PdfFont,
} from "../src/Font.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  pdfDict,
  pdfNumber,
  pdfStream,
} from "../src/Object.js";
import {
  encodeWinAnsi,
  encodeWinAnsiStrict,
  getStandardFontMetrics,
  isStandardFontName,
  STANDARD_FONT_NAMES,
  type StandardFontName,
} from "../src/StandardFonts.js";

// ---------------------------------------------------------------------------
// Synthetic Minimal TrueType (.ttf) Binary Builder (100% deterministic)
// ---------------------------------------------------------------------------

interface SyntheticFontSpec {
  readonly fontName?: string;
  readonly unitsPerEm?: number;
  readonly ascent?: number;
  readonly descent?: number;
  readonly capHeight?: number;
  readonly glyphs: ReadonlyArray<{ readonly codePoint: number; readonly advanceWidth: number }>;
  readonly useFormat12?: boolean;
}

const pad4 = (len: number): number => (len + 3) & ~3;

const calcTableChecksum = (data: Uint8Array): number => {
  const padded = new Uint8Array(pad4(data.byteLength));
  padded.set(data);
  const view = new DataView(padded.buffer);
  let sum = 0;
  for (let i = 0; i < padded.byteLength; i += 4) {
    sum = (sum + view.getUint32(i, false)) >>> 0;
  }
  return sum;
};

const buildSyntheticTtf = (spec: SyntheticFontSpec): Uint8Array => {
  const fontName = spec.fontName ?? "SyntheticSans";
  const unitsPerEm = spec.unitsPerEm ?? 1000;
  const ascent = spec.ascent ?? 800;
  const descent = spec.descent ?? -200;
  const capHeight = spec.capHeight ?? 700;
  // GID 0 = .notdef, GID 1..N = spec.glyphs sorted by codePoint
  const sortedGlyphs = [...spec.glyphs].sort((a, b) => a.codePoint - b.codePoint);
  const numGlyphs = sortedGlyphs.length + 1;

  // 1. head (54 bytes)
  const head = new Uint8Array(54);
  const headView = new DataView(head.buffer);
  headView.setUint32(0, 0x00010000, false); // majorVersion=1, minorVersion=0
  headView.setUint32(4, 0x00010000, false); // fontRevision
  headView.setUint32(12, 0x5f0f3cf5, false); // magicNumber
  headView.setUint16(18, unitsPerEm, false);
  headView.setInt16(36, 0, false); // xMin
  headView.setInt16(38, descent, false); // yMin
  headView.setInt16(40, unitsPerEm, false); // xMax
  headView.setInt16(42, ascent, false); // yMax
  headView.setUint16(44, 0, false); // macStyle
  headView.setInt16(50, 0, false); // indexToLocFormat = 0 (short)

  // 2. hhea (36 bytes)
  const hhea = new Uint8Array(36);
  const hheaView = new DataView(hhea.buffer);
  hheaView.setUint32(0, 0x00010000, false);
  hheaView.setInt16(4, ascent, false);
  hheaView.setInt16(6, descent, false);
  hheaView.setInt16(8, 0, false); // lineGap
  hheaView.setUint16(34, numGlyphs, false); // numberOfHMetrics

  // 3. maxp (6 bytes, version 0.5 or 32 bytes version 1.0)
  const maxp = new Uint8Array(32);
  const maxpView = new DataView(maxp.buffer);
  maxpView.setUint32(0, 0x00010000, false);
  maxpView.setUint16(4, numGlyphs, false);

  // 4. hmtx (numGlyphs * 4 bytes)
  const hmtx = new Uint8Array(numGlyphs * 4);
  const hmtxView = new DataView(hmtx.buffer);
  hmtxView.setUint16(0, 500, false); // .notdef advanceWidth
  hmtxView.setInt16(2, 0, false);
  for (let i = 0; i < sortedGlyphs.length; i++) {
    hmtxView.setUint16((i + 1) * 4, sortedGlyphs[i]!.advanceWidth, false);
    hmtxView.setInt16((i + 1) * 4 + 2, 0, false);
  }

  // 5. OS/2 (96 bytes, version 2)
  const os2 = new Uint8Array(96);
  const os2View = new DataView(os2.buffer);
  os2View.setUint16(0, 2, false); // version 2
  os2View.setUint16(4, 400, false); // usWeightClass = Regular
  os2View.setUint16(62, 0x0040, false); // fsSelection = REGULAR
  os2View.setInt16(68, ascent, false); // sTypoAscender
  os2View.setInt16(70, descent, false); // sTypoDescender
  os2View.setInt16(88, capHeight, false); // sCapHeight

  // 6. post (32 bytes, version 3.0)
  const post = new Uint8Array(32);
  const postView = new DataView(post.buffer);
  postView.setUint32(0, 0x00030000, false);
  postView.setInt32(4, 0, false); // italicAngle = 0
  postView.setUint32(12, 0, false); // isFixedPitch = 0

  // 7. name (PostScript name ID 6 in UTF-16BE, Windows platform 3, encoding 1)
  const nameBytes = new Uint8Array(fontName.length * 2);
  const nameStrView = new DataView(nameBytes.buffer);
  for (let i = 0; i < fontName.length; i++) {
    nameStrView.setUint16(i * 2, fontName.charCodeAt(i), false);
  }
  const nameTable = new Uint8Array(6 + 12 + nameBytes.byteLength);
  const nameView = new DataView(nameTable.buffer);
  nameView.setUint16(0, 0, false); // format
  nameView.setUint16(2, 1, false); // count = 1
  nameView.setUint16(4, 18, false); // stringOffset
  nameView.setUint16(6, 3, false); // platformID = Windows
  nameView.setUint16(8, 1, false); // encodingID = Unicode BMP
  nameView.setUint16(10, 0x0409, false); // languageID = en-US
  nameView.setUint16(12, 6, false); // nameID = PostScript name
  nameView.setUint16(14, nameBytes.byteLength, false);
  nameView.setUint16(16, 0, false);
  nameTable.set(nameBytes, 18);

  // 8. cmap (Format 4 or Format 12)
  let cmap: Uint8Array;
  if (spec.useFormat12) {
    const groupsCount = sortedGlyphs.length;
    const subtableLen = 16 + groupsCount * 12;
    cmap = new Uint8Array(4 + 8 + subtableLen);
    const cmapView = new DataView(cmap.buffer);
    cmapView.setUint16(0, 0, false); // version
    cmapView.setUint16(2, 1, false); // numTables
    cmapView.setUint16(4, 3, false); // platformID = Windows
    cmapView.setUint16(6, 10, false); // encodingID = Unicode full repertoire
    cmapView.setUint32(8, 12, false); // offset
    // Format 12 subtable at offset 12
    cmapView.setUint16(12, 12, false); // format = 12
    cmapView.setUint16(14, 0, false); // reserved
    cmapView.setUint32(16, subtableLen, false);
    cmapView.setUint32(20, 0, false); // language
    cmapView.setUint32(24, groupsCount, false);
    for (let i = 0; i < groupsCount; i++) {
      const cp = sortedGlyphs[i]!.codePoint;
      const pos = 28 + i * 12;
      cmapView.setUint32(pos, cp, false);
      cmapView.setUint32(pos + 4, cp, false);
      cmapView.setUint32(pos + 8, i + 1, false);
    }
  } else {
    // Format 4: one segment per glyph + terminating 0xFFFF segment
    const segCount = sortedGlyphs.length + 1;
    const segCountX2 = segCount * 2;
    const subtableLen = 14 + segCount * 8 + 2;
    cmap = new Uint8Array(4 + 8 + subtableLen);
    const cmapView = new DataView(cmap.buffer);
    cmapView.setUint16(0, 0, false);
    cmapView.setUint16(2, 1, false);
    cmapView.setUint16(4, 3, false); // Windows
    cmapView.setUint16(6, 1, false); // Unicode BMP
    cmapView.setUint32(8, 12, false); // offset

    const sub = 12;
    cmapView.setUint16(sub, 4, false); // format 4
    cmapView.setUint16(sub + 2, subtableLen, false);
    cmapView.setUint16(sub + 4, 0, false);
    cmapView.setUint16(sub + 6, segCountX2, false);
    const endCodeOff = sub + 14;
    const startCodeOff = endCodeOff + segCountX2 + 2;
    const idDeltaOff = startCodeOff + segCountX2;
    const idRangeOffsetOff = idDeltaOff + segCountX2;

    for (let i = 0; i < sortedGlyphs.length; i++) {
      const cp = sortedGlyphs[i]!.codePoint;
      const gid = i + 1;
      const delta = (gid - cp) & 0xffff;
      cmapView.setUint16(endCodeOff + i * 2, cp, false);
      cmapView.setUint16(startCodeOff + i * 2, cp, false);
      cmapView.setInt16(idDeltaOff + i * 2, delta > 0x7fff ? delta - 0x10000 : delta, false);
      cmapView.setUint16(idRangeOffsetOff + i * 2, 0, false);
    }
    const last = sortedGlyphs.length;
    cmapView.setUint16(endCodeOff + last * 2, 0xffff, false);
    cmapView.setUint16(startCodeOff + last * 2, 0xffff, false);
    cmapView.setInt16(idDeltaOff + last * 2, 1, false);
    cmapView.setUint16(idRangeOffsetOff + last * 2, 0, false);
  }

  // 9. loca (short format: (numGlyphs + 1) * 2 bytes) + 10. glyf (empty outlines, 4 bytes)
  const loca = new Uint8Array((numGlyphs + 1) * 2);
  const glyf = new Uint8Array(4);

  const tableEntries: Array<readonly [string, Uint8Array]> = [
    ["OS/2", os2],
    ["cmap", cmap],
    ["glyf", glyf],
    ["head", head],
    ["hhea", hhea],
    ["hmtx", hmtx],
    ["loca", loca],
    ["maxp", maxp],
    ["name", nameTable],
    ["post", post],
  ];
  tableEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const headerSize = 12 + tableEntries.length * 16;
  let totalSize = headerSize;
  for (const [, data] of tableEntries) {
    totalSize += pad4(data.byteLength);
  }

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000, false); // TrueType
  view.setUint16(4, tableEntries.length, false);
  const entrySelector = Math.floor(Math.log2(tableEntries.length));
  const searchRange = (1 << entrySelector) * 16;
  view.setUint16(6, searchRange, false);
  view.setUint16(8, entrySelector, false);
  view.setUint16(10, tableEntries.length * 16 - searchRange, false);

  let offset = headerSize;
  for (let i = 0; i < tableEntries.length; i++) {
    const [tag, data] = tableEntries[i]!;
    const rec = 12 + i * 16;
    for (let c = 0; c < 4; c++) {
      out[rec + c] = tag.charCodeAt(c);
    }
    view.setUint32(rec + 4, calcTableChecksum(data), false);
    view.setUint32(rec + 8, offset, false);
    view.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offset);
    offset += pad4(data.byteLength);
  }

  return out;
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("StandardFonts", () => {
  it("lists all 14 standard PDF fonts and validates names", () => {
    expect(STANDARD_FONT_NAMES).toHaveLength(14);
    for (const name of STANDARD_FONT_NAMES) {
      expect(isStandardFontName(name)).toBe(true);
      const metrics = getStandardFontMetrics(name);
      expect(metrics.widths).toHaveLength(224);
      expect(metrics.ascent).toBeGreaterThan(0);
      expect(metrics.descent).toBeLessThan(0);
      expect(metrics.lineHeight).toBe(metrics.ascent - metrics.descent);
    }
    expect(isStandardFontName("Comic-Sans")).toBe(false);
  });

  it("encodes WinAnsi special characters, accented Latin-1, and fallbacks", () => {
    const encoded = encodeWinAnsi("A€—‘’“”éñü");
    expect(Array.from(encoded)).toEqual([
      0x41, // A
      0x80, // €
      0x97, // —
      0x91, // ‘
      0x92, // ’
      0x93, // “
      0x94, // ”
      0xe9, // é
      0xf1, // ñ
      0xfc, // ü
    ]);

    // Unmappable characters fall back to '?' (0x3F)
    const withFallback = encodeWinAnsi("Hi😀");
    expect(Array.from(withFallback)).toEqual([0x48, 0x69, 0x3f]);
  });

  it("fails with PdfFontError in strict WinAnsi encoding for unsupported chars", async () => {
    const ok = await Effect.runPromise(encodeWinAnsiStrict("Hello €100", "Helvetica"));
    expect(ok[6]).toBe(0x80);

    const err = await Effect.runPromise(
      Effect.flip(encodeWinAnsiStrict("Hello 世界", "Helvetica")),
    );
    expect(err).toBeInstanceOf(PdfFontError);
    expect(err._tag).toBe("PdfFontError");
    expect(err.fontName).toBe("Helvetica");
  });
});

describe("embedStandardFont & metrics", () => {
  it("embeds all 14 standard fonts with proper Type1 dictionaries", async () => {
    let doc = await Effect.runPromise(Document.create());
    const embedded: Array<PdfFont> = [];

    for (const name of STANDARD_FONT_NAMES) {
      const [font, nextDoc] = await Effect.runPromise(embedStandardFont(doc, name));
      doc = nextDoc;
      embedded.push(font);

      expect(font.name).toBe(name);
      expect(font.baseFont).toBe(name);
      expect(font.isStandard).toBe(true);
      expect(font.resourceName).toMatch(/^F\d+$/);

      const obj = Document.getObject(doc, font.ref);
      expect(obj).toBeDefined();
      expect(isPdfDict(obj!)).toBe(true);
      if (isPdfDict(obj!)) {
        const typeObj = obj.entries.get("Type");
        const subtypeObj = obj.entries.get("Subtype");
        const baseFontObj = obj.entries.get("BaseFont");
        const encodingObj = obj.entries.get("Encoding");

        expect(typeObj !== undefined && isPdfName(typeObj) && typeObj.value).toBe("Font");
        expect(subtypeObj !== undefined && isPdfName(subtypeObj) && subtypeObj.value).toBe("Type1");
        expect(baseFontObj !== undefined && isPdfName(baseFontObj) && baseFontObj.value).toBe(name);

        if (name === "Symbol" || name === "ZapfDingbats") {
          expect(encodingObj).toBeUndefined();
        } else {
          expect(encodingObj !== undefined && isPdfName(encodingObj) && encodingObj.value).toBe(
            "WinAnsiEncoding",
          );
        }
      }
    }

    // All resource names should be distinct
    expect(new Set(embedded.map((f) => f.resourceName)).size).toBe(14);
  });

  it("measures Helvetica proportional widths vs Courier monospace widths accurately", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [helvetica, doc1] = await Effect.runPromise(embedStandardFont(doc0, "Helvetica"));
    const [courier] = await Effect.runPromise(embedStandardFont(doc1, "Courier"));

    // Helvetica: 'W' (944) > 'i' (222)
    expect(helvetica.widthOfTextAtSize("W", 12)).toBeCloseTo((944 * 12) / 1000, 6);
    expect(helvetica.widthOfTextAtSize("i", 12)).toBeCloseTo((222 * 12) / 1000, 6);
    expect(helvetica.widthOfTextAtSize("W", 12)).toBeGreaterThan(
      helvetica.widthOfTextAtSize("i", 12),
    );
    // "Hello" in Helvetica: H(722) + e(556) + l(222) + l(222) + o(556) = 2278
    expect(helvetica.widthOfTextAtSize("Hello", 10)).toBeCloseTo(22.78, 5);

    // Courier: every character is 600 units
    expect(courier.widthOfTextAtSize("W", 12)).toBeCloseTo(7.2, 6);
    expect(courier.widthOfTextAtSize("i", 12)).toBeCloseTo(7.2, 6);
    expect(courier.widthOfTextAtSize("Hello", 10)).toBeCloseTo(30, 6);

    // Height and sizeAtHeight round-trip
    const hFull = helvetica.heightAtSize(12);
    const hNoDesc = helvetica.heightAtSize(12, { descender: false });
    expect(hFull).toBeCloseTo((925 * 12) / 1000, 6);
    expect(hNoDesc).toBeCloseTo((718 * 12) / 1000, 6);
    expect(hFull).toBeGreaterThan(hNoDesc);
    expect(helvetica.sizeAtHeight(hFull)).toBeCloseTo(12, 6);

    const metrics = measureText(helvetica, "Hello", 10);
    expect(metrics.width).toBeCloseTo(22.78, 5);
    expect(metrics.height).toBeCloseTo(9.25, 5);

    // Hex encoding
    expect(helvetica.encodeTextHex("AB")).toBe("4142");
  });

  it("rejects unknown standard font names with PdfFontError", async () => {
    const doc = await Effect.runPromise(Document.create());
    const err = await Effect.runPromise(
      Effect.flip(embedStandardFont(doc, "NotAStandardFont" as StandardFontName)),
    );
    expect(err).toBeInstanceOf(PdfFontError);
  });
});

describe("wrapText", () => {
  it("wraps paragraphs by word width, preserves explicit newlines, and splits long words", async () => {
    const doc = await Effect.runPromise(Document.create());
    const [courier] = await Effect.runPromise(embedStandardFont(doc, "Courier"));
    // At size 10, each Courier char is 6pt wide -> 60pt fits 10 chars.

    const wrapped = wrapText(courier, "hello world from effect pdf", 10, 60);
    expect(wrapped).toEqual(["hello", "world from", "effect pdf"]);
    for (const line of wrapped) {
      expect(courier.widthOfTextAtSize(line, 10)).toBeLessThanOrEqual(60);
    }

    // Explicit newlines & blank lines
    const withNewlines = wrapText(courier, "first\n\nsecond\r\nthird", 10, 100);
    expect(withNewlines).toEqual(["first", "", "second", "third"]);

    // Long word splitting
    const splitLong = wrapText(courier, "abcdefghijklmno", 10, 36); // 6 chars per line
    expect(splitLong).toEqual(["abcdef", "ghijkl", "mno"]);

    // Ultra-narrow width still makes progress (1 char per line)
    const ultraNarrow = wrapText(courier, "abc", 10, 1);
    expect(ultraNarrow).toEqual(["a", "b", "c"]);
  });
});

describe("FontProvider Effect service", () => {
  it("resolves via FontProvider.Default and supports custom Layer overrides", async () => {
    const program = Effect.gen(function* () {
      const provider = yield* FontProvider;
      const doc0 = yield* Document.create();
      const [stdFont, doc1] = yield* provider.embedStandardFont(doc0, "Times-Roman");
      const ttf = buildSyntheticTtf({
        fontName: "LayerTestFont",
        glyphs: [
          { codePoint: 65, advanceWidth: 700 },
          { codePoint: 66, advanceWidth: 650 },
        ],
      });
      const [customFont, doc2] = yield* provider.embedFont(doc1, ttf);
      return { stdFont, customFont, doc2 };
    });

    const result = await Effect.runPromise(program.pipe(Effect.provide(FontProvider.Default)));
    expect(result.stdFont.name).toBe("Times-Roman");
    expect(result.customFont.name).toBe("LayerTestFont");
    expect(result.customFont.isStandard).toBe(false);

    // Custom layer override
    let called = false;
    const customLayer = FontProvider.layer({
      embedStandardFont: (doc, name) => {
        called = true;
        return embedStandardFont(doc, name);
      },
      embedFont,
    });
    await Effect.runPromise(program.pipe(Effect.provide(customLayer)));
    expect(called).toBe(true);
  });
});

describe("embedFont (custom TrueType SFNT)", () => {
  const sampleTtf = buildSyntheticTtf({
    fontName: "EffectSans",
    unitsPerEm: 1000,
    ascent: 800,
    descent: -200,
    capHeight: 700,
    glyphs: [
      { codePoint: 0x20, advanceWidth: 300 }, // space -> GID 1
      { codePoint: 0x41, advanceWidth: 700 }, // 'A' -> GID 2
      { codePoint: 0x42, advanceWidth: 650 }, // 'B' -> GID 3
      { codePoint: 0x48, advanceWidth: 750 }, // 'H' -> GID 4
      { codePoint: 0x69, advanceWidth: 250 }, // 'i' -> GID 5
    ],
  });

  it("parses TTF and emits Type0, CIDFontType2, FontDescriptor, FontFile2, and ToUnicode", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [font, doc1] = await Effect.runPromise(embedFont(doc0, sampleTtf));

    expect(font.name).toBe("EffectSans");
    expect(font.baseFont).toBe("EffectSans");
    expect(font.isStandard).toBe(false);

    // 2-byte big-endian GIDs: 'A'=2, 'B'=3, ' '=1, 'H'=4, 'i'=5
    expect(Array.from(font.encodeText("AB Hi"))).toEqual([
      0x00, 0x02, 0x00, 0x03, 0x00, 0x01, 0x00, 0x04, 0x00, 0x05,
    ]);
    expect(font.encodeTextHex("AB")).toBe("00020003");

    // Width & height metrics
    expect(font.widthOfTextAtSize("AB", 10)).toBeCloseTo((700 + 650) / 100, 6);
    expect(font.heightAtSize(12)).toBeCloseTo(12, 6); // (800 - (-200)) / 1000 * 12
    expect(font.heightAtSize(12, { descender: false })).toBeCloseTo(9.6, 6);
    expect(font.sizeAtHeight(12)).toBeCloseTo(12, 6);

    // Verify PDF object graph
    const type0 = Document.getObject(doc1, font.ref);
    expect(type0 !== undefined && isPdfDict(type0)).toBe(true);
    if (!type0 || !isPdfDict(type0)) return;

    const subtype = type0.entries.get("Subtype");
    const encoding = type0.entries.get("Encoding");
    const descendants = type0.entries.get("DescendantFonts");
    const toUnicodeRef = type0.entries.get("ToUnicode");

    expect(subtype !== undefined && isPdfName(subtype) && subtype.value).toBe("Type0");
    expect(encoding !== undefined && isPdfName(encoding) && encoding.value).toBe("Identity-H");
    expect(descendants !== undefined && isPdfArray(descendants) && descendants.items.length).toBe(
      1,
    );
    expect(toUnicodeRef !== undefined && isPdfRef(toUnicodeRef)).toBe(true);

    // Descendant CIDFontType2
    const cidRef = descendants && isPdfArray(descendants) ? descendants.items[0] : undefined;
    expect(cidRef !== undefined && isPdfRef(cidRef)).toBe(true);
    const cidObj = Document.resolve(doc1, cidRef);
    expect(cidObj !== undefined && isPdfDict(cidObj)).toBe(true);
    if (!cidObj || !isPdfDict(cidObj)) return;

    const cidSubtype = cidObj.entries.get("Subtype");
    const cidToGid = cidObj.entries.get("CIDToGIDMap");
    const wArray = cidObj.entries.get("W");
    const descriptorRef = cidObj.entries.get("FontDescriptor");

    expect(cidSubtype !== undefined && isPdfName(cidSubtype) && cidSubtype.value).toBe(
      "CIDFontType2",
    );
    expect(cidToGid !== undefined && isPdfName(cidToGid) && cidToGid.value).toBe("Identity");
    expect(wArray !== undefined && isPdfArray(wArray) && wArray.items.length).toBeGreaterThan(0);

    // FontDescriptor & FontFile2
    const descriptorObj = Document.resolve(doc1, descriptorRef);
    expect(descriptorObj !== undefined && isPdfDict(descriptorObj)).toBe(true);
    if (!descriptorObj || !isPdfDict(descriptorObj)) return;

    const ascentObj = descriptorObj.entries.get("Ascent");
    const descentObj = descriptorObj.entries.get("Descent");
    const capHeightObj = descriptorObj.entries.get("CapHeight");
    const fontFile2Ref = descriptorObj.entries.get("FontFile2");

    expect(ascentObj !== undefined && isPdfNumber(ascentObj) && ascentObj.value).toBe(800);
    expect(descentObj !== undefined && isPdfNumber(descentObj) && descentObj.value).toBe(-200);
    expect(capHeightObj !== undefined && isPdfNumber(capHeightObj) && capHeightObj.value).toBe(700);

    const fontFile2Obj = Document.resolve(doc1, fontFile2Ref);
    expect(fontFile2Obj !== undefined && isPdfStream(fontFile2Obj)).toBe(true);
    if (fontFile2Obj && isPdfStream(fontFile2Obj)) {
      const decompressed = await Effect.runPromise(Codec.flateDecode(fontFile2Obj.data));
      expect(decompressed).toEqual(sampleTtf);
    }

    // ToUnicode CMap
    const toUnicodeObj = Document.resolve(doc1, toUnicodeRef);
    expect(toUnicodeObj !== undefined && isPdfStream(toUnicodeObj)).toBe(true);
    if (toUnicodeObj && isPdfStream(toUnicodeObj)) {
      const cmapBytes = await Effect.runPromise(Codec.flateDecode(toUnicodeObj.data));
      const cmapText = new TextDecoder().decode(cmapBytes);
      expect(cmapText).toContain("beginbfchar");
      expect(cmapText).toContain("<0002> <0041>"); // GID 2 -> 'A'
      expect(cmapText).toContain("<0005> <0069>"); // GID 5 -> 'i'
      expect(cmapText).toContain("endbfchar");
    }
  });

  it("supports subsetting prefix and Format 12 cmap subtables (non-BMP codepoints)", async () => {
    const format12Ttf = buildSyntheticTtf({
      fontName: "UnicodeFull",
      useFormat12: true,
      glyphs: [
        { codePoint: 0x41, advanceWidth: 600 }, // GID 1
        { codePoint: 0x1f600, advanceWidth: 1000 }, // 😀 -> GID 2
      ],
    });

    const doc0 = await Effect.runPromise(Document.create());
    const [font, doc1] = await Effect.runPromise(
      embedFont(doc0, format12Ttf, { subset: true, customName: "EmojiSans" }),
    );

    expect(font.name).toBe("EmojiSans");
    expect(font.baseFont).toMatch(/^[A-Z]{6}\+EmojiSans$/);
    expect(font.encodeTextHex("A😀")).toBe("00010002");
    expect(font.widthOfTextAtSize("A😀", 10)).toBeCloseTo(16, 6);

    // Check ToUnicode includes UTF-16BE surrogate pair D83DDE00 for U+1F600
    const type0 = Document.getObject(doc1, font.ref);
    expect(type0 !== undefined && isPdfDict(type0)).toBe(true);
    if (type0 && isPdfDict(type0)) {
      const toUnicode = Document.resolve(doc1, type0.entries.get("ToUnicode"));
      expect(toUnicode !== undefined && isPdfStream(toUnicode)).toBe(true);
      if (toUnicode && isPdfStream(toUnicode)) {
        const cmapText = new TextDecoder().decode(
          await Effect.runPromise(Codec.flateDecode(toUnicode.data)),
        );
        expect(cmapText).toContain("<0002> <D83DDE00>");
      }
    }
  });

  it("fails with PdfFontError on invalid or truncated font bytes", async () => {
    const doc = await Effect.runPromise(Document.create());

    // Too short
    const errEmpty = await Effect.runPromise(Effect.flip(embedFont(doc, new Uint8Array(0))));
    expect(errEmpty).toBeInstanceOf(PdfFontError);

    // Bad SFNT signature
    const badSig = new Uint8Array(32);
    badSig.set([0xde, 0xad, 0xbe, 0xef]);
    const errSig = await Effect.runPromise(Effect.flip(embedFont(doc, badSig)));
    expect(errSig).toBeInstanceOf(PdfFontError);

    // Truncated valid TTF
    const truncated = sampleTtf.subarray(0, 64);
    const errTrunc = await Effect.runPromise(Effect.flip(embedFont(doc, truncated)));
    expect(errTrunc).toBeInstanceOf(PdfFontError);
  });

  it("saves a PDF with Standard + Custom TTF fonts that loads cleanly in pdf-lib", async () => {
    const doc0 = await Effect.runPromise(Document.create());
    const [helvetica, doc1] = await Effect.runPromise(embedStandardFont(doc0, "Helvetica"));
    const [custom, doc2] = await Effect.runPromise(
      embedFont(doc1, sampleTtf, { subset: true, customName: "EffectSans" }),
    );

    // Attach both fonts to page 1's /Resources and draw text with both
    const contentText = [
      "BT",
      `/${helvetica.resourceName} 14 Tf`,
      "72 720 Td",
      `<${helvetica.encodeTextHex("Hello Standard")}> Tj`,
      `/${custom.resourceName} 14 Tf`,
      "0 -24 Td",
      `<${custom.encodeTextHex("Hi AB")}> Tj`,
      "ET",
    ].join("\n");
    const contentBytes = new TextEncoder().encode(contentText);
    const [contentRef, doc3] = Document.allocateObject(
      doc2,
      pdfStream(pdfDict([["Length", pdfNumber(contentBytes.byteLength)]]), contentBytes),
    );

    // Find page 1 object (object 4 in default create() with info dict)
    const catalog = Document.getCatalog(doc3);
    expect(catalog).toBeDefined();
    const pagesObj = Document.resolve(doc3, catalog!.entries.get("Pages"));
    expect(pagesObj !== undefined && isPdfDict(pagesObj)).toBe(true);
    const kidsObj = Document.resolve(
      doc3,
      (pagesObj as Extract<typeof pagesObj, { _tag: "PdfDict" }>).entries.get("Kids"),
    );
    expect(kidsObj !== undefined && isPdfArray(kidsObj)).toBe(true);
    const page1Ref = (kidsObj as Extract<typeof kidsObj, { _tag: "PdfArray" }>).items[0]!;
    expect(isPdfRef(page1Ref)).toBe(true);
    const page1Obj = Document.resolve(doc3, page1Ref);
    expect(page1Obj !== undefined && isPdfDict(page1Obj)).toBe(true);

    const updatedPageEntries = new Map(
      (page1Obj as Extract<typeof page1Obj, { _tag: "PdfDict" }>).entries,
    );
    updatedPageEntries.set(
      "Resources",
      pdfDict([
        [
          "Font",
          pdfDict([
            [helvetica.resourceName, helvetica.ref],
            [custom.resourceName, custom.ref],
          ]),
        ],
      ]),
    );
    updatedPageEntries.set("Contents", contentRef);
    const doc4 = Document.setObject(
      doc3,
      page1Ref as Extract<typeof page1Ref, { _tag: "PdfRef" }>,
      pdfDict(updatedPageEntries),
    );

    const pdfBytes = await Effect.runPromise(Document.save(doc4));

    // Verify with pdf-lib oracle
    const loadedByPdfLib = await PDFDocument.load(pdfBytes);
    expect(loadedByPdfLib.getPageCount()).toBe(1);

    // Verify round-trip with our own Document.load
    const reloaded = await Effect.runPromise(Document.load(pdfBytes));
    expect(reloaded.pages).toHaveLength(1);
    const reloadedType0 = Document.getObject(reloaded, custom.ref);
    expect(reloadedType0 !== undefined && isPdfDict(reloadedType0)).toBe(true);
    if (reloadedType0 && isPdfDict(reloadedType0)) {
      const bf = reloadedType0.entries.get("BaseFont");
      expect(bf !== undefined && isPdfName(bf) && bf.value).toBe(custom.baseFont);
    }
  });
});
