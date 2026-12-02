import { Context, Effect, Layer } from "effect";
import * as Codec from "./Codec.js";
import { PdfCompressionError, PdfFontError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import type { PdfDocument } from "./Document.js";
import {
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
  type PdfObject,
  type PdfRef,
} from "./Object.js";
import {
  encodeWinAnsi,
  getStandardCharWidth,
  getStandardFontMetrics,
  isStandardFontName,
  type StandardFontName,
} from "./StandardFonts.js";

export interface PdfFont {
  readonly name: string;
  readonly baseFont: string;
  readonly ref: PdfRef;
  readonly resourceName: string;
  readonly isStandard: boolean;
  readonly encodeText: (text: string) => Uint8Array;
  readonly encodeTextHex: (text: string) => string;
  readonly widthOfTextAtSize: (text: string, size: number) => number;
  readonly heightAtSize: (
    size: number,
    options?: { readonly descender?: boolean | undefined },
  ) => number;
  readonly sizeAtHeight: (height: number) => number;
}

export interface EmbedFontOptions {
  readonly customName?: string | undefined;
  readonly subset?: boolean | undefined;
}

export interface TextMetrics {
  readonly width: number;
  readonly height: number;
}

export interface FontProviderService {
  readonly embedStandardFont: (
    doc: PdfDocument,
    fontName: StandardFontName,
  ) => Effect.Effect<readonly [PdfFont, PdfDocument], PdfFontError>;
  readonly embedFont: (
    doc: PdfDocument,
    fontBytes: Uint8Array,
    options?: EmbedFontOptions,
  ) => Effect.Effect<readonly [PdfFont, PdfDocument], PdfFontError | PdfCompressionError>;
}

const HEX_DIGITS = "0123456789ABCDEF";
const UTF8_ENCODER = new TextEncoder();

const bytesToHex = (bytes: Uint8Array): string => {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i] ?? 0;
    out += (HEX_DIGITS[b >> 4] ?? "0") + (HEX_DIGITS[b & 0x0f] ?? "0");
  }
  return out;
};

const toHex4 = (value: number): string =>
  (value & 0xffff).toString(16).toUpperCase().padStart(4, "0");

const encodeUnicodeToUtf16BeHex = (codePoint: number): string => {
  if (codePoint <= 0xffff) {
    return toHex4(codePoint);
  }
  const adjusted = codePoint - 0x10000;
  const high = 0xd800 + (adjusted >> 10);
  const low = 0xdc00 + (adjusted & 0x3ff);
  return toHex4(high) + toHex4(low);
};

const sanitizePostScriptName = (raw: string): string => {
  const cleaned = raw.replace(/[^A-Za-z0-9\-_]/g, "");
  return cleaned.length > 0 ? cleaned : "CustomFont";
};

const computeSubsetTag = (bytes: Uint8Array): string => {
  // Deterministic FNV-1a 32-bit hash -> 6 uppercase ASCII letters A..Z
  let hash = 0x811c9dc5;
  const step = Math.max(1, Math.floor(bytes.byteLength / 256));
  for (let i = 0; i < bytes.byteLength; i += step) {
    hash ^= bytes[i] ?? 0;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= bytes.byteLength >>> 0;
  hash = Math.imul(hash, 0x01000193) >>> 0;

  let tag = "";
  let state = hash;
  for (let i = 0; i < 6; i++) {
    tag += String.fromCharCode(65 + (state % 26));
    state = Math.imul(state ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  }
  return tag;
};

// ---------------------------------------------------------------------------
// SFNT / TrueType / OpenType Binary Parser (Pure TypeScript, Browser-safe)
// ---------------------------------------------------------------------------

interface SfntTableEntry {
  readonly tag: string;
  readonly offset: number;
  readonly length: number;
}

interface CmapFormat12Group {
  readonly startCharCode: number;
  readonly endCharCode: number;
  readonly startGlyphId: number;
}

interface ParsedSfnt {
  readonly isCff: boolean;
  readonly postScriptName: string;
  readonly unitsPerEm: number;
  readonly bbox: readonly [number, number, number, number];
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  readonly italicAngle: number;
  readonly stemV: number;
  readonly isFixedPitch: boolean;
  readonly isBold: boolean;
  readonly isItalic: boolean;
  readonly numGlyphs: number;
  readonly advanceWidths: ReadonlyArray<number>;
  readonly unicodeToGlyph: ReadonlyMap<number, number>;
  readonly format12Groups: ReadonlyArray<CmapFormat12Group>;
  readonly glyphToUnicode: ReadonlyMap<number, number>;
  readonly cffData?: Uint8Array | undefined;
}

const SFNT_TRUETYPE_1 = 0x00010000;
const SFNT_TRUETYPE_TRUE = 0x74727565; // 'true'
const SFNT_OPENTYPE_OTTO = 0x4f54544f; // 'OTTO'

const readAsciiTag = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );

const failFont = (message: string, fontName?: string): Effect.Effect<never, PdfFontError> =>
  Effect.fail(new PdfFontError({ message, fontName }));

const parseNameTable = (
  view: DataView,
  bytes: Uint8Array,
  table: SfntTableEntry,
): string | undefined => {
  if (table.length < 6) {
    return undefined;
  }
  const base = table.offset;
  const count = view.getUint16(base + 2, false);
  const stringOffset = view.getUint16(base + 4, false);
  if (6 + count * 12 > table.length) {
    return undefined;
  }

  const readNameId = (targetNameId: number): string | undefined => {
    let macCandidate: string | undefined;
    for (let i = 0; i < count; i++) {
      const rec = base + 6 + i * 12;
      const platformId = view.getUint16(rec, false);
      const nameId = view.getUint16(rec + 6, false);
      if (nameId !== targetNameId) {
        continue;
      }
      const strLen = view.getUint16(rec + 8, false);
      const strOff = view.getUint16(rec + 10, false);
      const absStart = base + stringOffset + strOff;
      if (absStart + strLen > base + table.length || absStart + strLen > bytes.byteLength) {
        continue;
      }
      if (platformId === 3 || platformId === 0) {
        // UTF-16BE
        let decoded = "";
        for (let p = 0; p + 1 < strLen; p += 2) {
          decoded += String.fromCharCode(view.getUint16(absStart + p, false));
        }
        if (decoded.length > 0) {
          return decoded;
        }
      } else if (platformId === 1 && macCandidate === undefined) {
        let decoded = "";
        for (let p = 0; p < strLen; p++) {
          decoded += String.fromCharCode(bytes[absStart + p] ?? 0);
        }
        if (decoded.length > 0) {
          macCandidate = decoded;
        }
      }
    }
    return macCandidate;
  };

  return readNameId(6) ?? readNameId(4) ?? readNameId(1);
};

const parseCmapFormat4 = (
  view: DataView,
  subtableOffset: number,
  maxEnd: number,
  numGlyphs: number,
): {
  readonly unicodeToGlyph: Map<number, number>;
  readonly glyphToUnicode: Map<number, number>;
} | null => {
  if (subtableOffset + 14 > maxEnd) {
    return null;
  }
  const length = view.getUint16(subtableOffset + 2, false);
  const subEnd = Math.min(subtableOffset + length, maxEnd);
  const segCountX2 = view.getUint16(subtableOffset + 6, false);
  const segCount = segCountX2 >> 1;
  const endCodeOffset = subtableOffset + 14;
  const startCodeOffset = endCodeOffset + segCountX2 + 2;
  const idDeltaOffset = startCodeOffset + segCountX2;
  const idRangeOffsetOffset = idDeltaOffset + segCountX2;

  if (idRangeOffsetOffset + segCountX2 > subEnd) {
    return null;
  }

  const unicodeToGlyph = new Map<number, number>();
  const glyphToUnicode = new Map<number, number>();

  for (let seg = 0; seg < segCount; seg++) {
    const endCode = view.getUint16(endCodeOffset + seg * 2, false);
    const startCode = view.getUint16(startCodeOffset + seg * 2, false);
    const idDelta = view.getInt16(idDeltaOffset + seg * 2, false);
    const idRangeOffset = view.getUint16(idRangeOffsetOffset + seg * 2, false);

    if (startCode === 0xffff && endCode === 0xffff) {
      break;
    }
    if (startCode > endCode) {
      continue;
    }

    for (let cp = startCode; cp <= endCode; cp++) {
      let gid = 0;
      if (idRangeOffset === 0) {
        gid = (cp + idDelta) & 0xffff;
      } else {
        const rangePos = idRangeOffsetOffset + seg * 2;
        const glyphIdxOffset = rangePos + idRangeOffset + (cp - startCode) * 2;
        if (glyphIdxOffset + 2 <= subEnd) {
          const rawGid = view.getUint16(glyphIdxOffset, false);
          if (rawGid !== 0) {
            gid = (rawGid + idDelta) & 0xffff;
          }
        }
      }
      if (gid > 0 && gid < numGlyphs) {
        unicodeToGlyph.set(cp, gid);
        if (!glyphToUnicode.has(gid)) {
          glyphToUnicode.set(gid, cp);
        }
      }
    }
  }

  return { unicodeToGlyph, glyphToUnicode };
};

const parseCmapFormat12 = (
  view: DataView,
  subtableOffset: number,
  maxEnd: number,
  numGlyphs: number,
): {
  readonly unicodeToGlyph: Map<number, number>;
  readonly format12Groups: Array<CmapFormat12Group>;
  readonly glyphToUnicode: Map<number, number>;
} | null => {
  if (subtableOffset + 16 > maxEnd) {
    return null;
  }
  const numGroups = view.getUint32(subtableOffset + 12, false);
  const groupsStart = subtableOffset + 16;
  if (groupsStart + numGroups * 12 > maxEnd) {
    return null;
  }

  const unicodeToGlyph = new Map<number, number>();
  const glyphToUnicode = new Map<number, number>();
  const format12Groups: Array<CmapFormat12Group> = [];

  for (let i = 0; i < numGroups; i++) {
    const pos = groupsStart + i * 12;
    const startCharCode = view.getUint32(pos, false);
    const endCharCode = view.getUint32(pos + 4, false);
    const startGlyphId = view.getUint32(pos + 8, false);
    if (startCharCode > endCharCode) {
      continue;
    }
    format12Groups.push({ startCharCode, endCharCode, startGlyphId });

    // Cap direct map materialization per group to avoid DoS on malformed huge ranges
    const span = Math.min(endCharCode - startCharCode + 1, numGlyphs);
    for (let j = 0; j < span; j++) {
      const gid = startGlyphId + j;
      if (gid >= numGlyphs) {
        break;
      }
      const cp = startCharCode + j;
      if (gid > 0) {
        unicodeToGlyph.set(cp, gid);
        if (!glyphToUnicode.has(gid)) {
          glyphToUnicode.set(gid, cp);
        }
      }
    }
  }

  return { unicodeToGlyph, format12Groups, glyphToUnicode };
};

const parseSfntFont = (
  bytes: Uint8Array,
  customName?: string,
): Effect.Effect<ParsedSfnt, PdfFontError> =>
  Effect.gen(function* () {
    if (bytes.byteLength < 12) {
      return yield* failFont(
        `Invalid font data: expected at least 12 bytes for SFNT header, got ${bytes.byteLength}`,
        customName,
      );
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sfntVersion = view.getUint32(0, false);
    const isCff = sfntVersion === SFNT_OPENTYPE_OTTO;
    if (
      sfntVersion !== SFNT_TRUETYPE_1 &&
      sfntVersion !== SFNT_TRUETYPE_TRUE &&
      sfntVersion !== SFNT_OPENTYPE_OTTO
    ) {
      return yield* failFont(
        `Unsupported SFNT signature 0x${sfntVersion.toString(16).padStart(8, "0")}: expected TrueType or OpenType`,
        customName,
      );
    }

    const numTables = view.getUint16(4, false);
    if (numTables === 0 || 12 + numTables * 16 > bytes.byteLength) {
      return yield* failFont(
        `Invalid SFNT table directory: ${numTables} tables exceed buffer length ${bytes.byteLength}`,
        customName,
      );
    }

    const tables = new Map<string, SfntTableEntry>();
    for (let i = 0; i < numTables; i++) {
      const recOffset = 12 + i * 16;
      const tag = readAsciiTag(bytes, recOffset);
      const offset = view.getUint32(recOffset + 8, false);
      const length = view.getUint32(recOffset + 12, false);
      if (offset + length > bytes.byteLength) {
        return yield* failFont(
          `SFNT table '${tag}' (offset=${offset}, length=${length}) exceeds buffer length ${bytes.byteLength}`,
          customName,
        );
      }
      tables.set(tag, { tag, offset, length });
    }

    const requireTable = (
      tag: string,
      minLength: number,
    ): Effect.Effect<SfntTableEntry, PdfFontError> => {
      const entry = tables.get(tag);
      if (entry === undefined) {
        return failFont(`Font is missing required SFNT table '${tag}'`, customName);
      }
      if (entry.length < minLength) {
        return failFont(
          `SFNT table '${tag}' is truncated (${entry.length} bytes, expected at least ${minLength})`,
          customName,
        );
      }
      return Effect.succeed(entry);
    };

    const headTable = yield* requireTable("head", 54);
    const hheaTable = yield* requireTable("hhea", 36);
    const maxpTable = yield* requireTable("maxp", 6);
    const hmtxTable = yield* requireTable("hmtx", 4);
    const cmapTable = yield* requireTable("cmap", 4);

    // head
    const unitsPerEm = view.getUint16(headTable.offset + 18, false);
    if (unitsPerEm === 0) {
      return yield* failFont("Invalid SFNT 'head' table: unitsPerEm is 0", customName);
    }
    const xMin = view.getInt16(headTable.offset + 36, false);
    const yMin = view.getInt16(headTable.offset + 38, false);
    const xMax = view.getInt16(headTable.offset + 40, false);
    const yMax = view.getInt16(headTable.offset + 42, false);
    const macStyle = view.getUint16(headTable.offset + 44, false);
    const indexToLocFormat = view.getInt16(headTable.offset + 50, false);

    // hhea
    let ascent = view.getInt16(hheaTable.offset + 4, false);
    let descent = view.getInt16(hheaTable.offset + 6, false);
    const numberOfHMetrics = view.getUint16(hheaTable.offset + 34, false);

    // maxp
    const numGlyphs = view.getUint16(maxpTable.offset + 4, false);
    if (numGlyphs === 0) {
      return yield* failFont("Invalid SFNT 'maxp' table: numGlyphs is 0", customName);
    }
    if (numberOfHMetrics === 0 || numberOfHMetrics > numGlyphs) {
      return yield* failFont(
        `Invalid SFNT 'hhea' table: numberOfHMetrics (${numberOfHMetrics}) out of range 1..${numGlyphs}`,
        customName,
      );
    }

    // Validate loca/glyf if TrueType
    let cffData: Uint8Array | undefined;
    if (isCff) {
      const cffTable = yield* requireTable("CFF ", 4);
      cffData = bytes.subarray(cffTable.offset, cffTable.offset + cffTable.length);
    } else {
      const locaTable = tables.get("loca");
      const glyfTable = tables.get("glyf");
      if (locaTable !== undefined && glyfTable !== undefined) {
        const expectedLocaLen = indexToLocFormat === 0 ? (numGlyphs + 1) * 2 : (numGlyphs + 1) * 4;
        if (locaTable.length < expectedLocaLen) {
          return yield* failFont(
            `SFNT 'loca' table is truncated (${locaTable.length} bytes, expected at least ${expectedLocaLen})`,
            customName,
          );
        }
      }
    }

    // hmtx
    const minHmtxLen = numberOfHMetrics * 4;
    if (hmtxTable.length < minHmtxLen) {
      return yield* failFont(
        `SFNT 'hmtx' table is truncated (${hmtxTable.length} bytes, expected at least ${minHmtxLen})`,
        customName,
      );
    }
    const advanceWidths: Array<number> = Array.from({ length: numGlyphs }, () => 0);
    let lastAdvance = 0;
    for (let gid = 0; gid < numberOfHMetrics; gid++) {
      lastAdvance = view.getUint16(hmtxTable.offset + gid * 4, false);
      advanceWidths[gid] = lastAdvance;
    }
    for (let gid = numberOfHMetrics; gid < numGlyphs; gid++) {
      advanceWidths[gid] = lastAdvance;
    }

    // name
    const nameTable = tables.get("name");
    const parsedName = nameTable !== undefined ? parseNameTable(view, bytes, nameTable) : undefined;
    const postScriptName = sanitizePostScriptName(customName ?? parsedName ?? "CustomFont");

    // OS/2 (optional)
    let capHeight = Math.round(ascent * 0.7);
    let isBold = (macStyle & 0x01) !== 0;
    let isItalic = (macStyle & 0x02) !== 0;
    let stemV = isBold ? 120 : 80;

    const os2Table = tables.get("OS/2");
    if (os2Table !== undefined && os2Table.length >= 74) {
      const os2Version = view.getUint16(os2Table.offset, false);
      const weightClass = view.getUint16(os2Table.offset + 4, false);
      const fsSelection = view.getUint16(os2Table.offset + 62, false);
      const typoAscender = view.getInt16(os2Table.offset + 68, false);
      const typoDescender = view.getInt16(os2Table.offset + 70, false);

      if (typoAscender > 0) {
        ascent = typoAscender;
      }
      if (typoDescender < 0) {
        descent = typoDescender;
      }
      if (weightClass >= 600 || (fsSelection & 0x20) !== 0) {
        isBold = true;
      }
      if ((fsSelection & 0x01) !== 0) {
        isItalic = true;
      }
      stemV = Math.max(40, Math.round((weightClass / 400) * 80));

      if (os2Version >= 2 && os2Table.length >= 90) {
        const sCapHeight = view.getInt16(os2Table.offset + 88, false);
        if (sCapHeight > 0) {
          capHeight = sCapHeight;
        }
      }
    }

    // post (optional)
    let italicAngle = isItalic ? -12 : 0;
    let isFixedPitch = false;
    const postTable = tables.get("post");
    if (postTable !== undefined && postTable.length >= 16) {
      const rawAngle = view.getInt32(postTable.offset + 4, false);
      italicAngle = Math.round((rawAngle / 65536) * 100) / 100;
      isFixedPitch = view.getUint32(postTable.offset + 12, false) !== 0;
    }

    // cmap
    const cmapNumTables = view.getUint16(cmapTable.offset + 2, false);
    if (4 + cmapNumTables * 8 > cmapTable.length) {
      return yield* failFont("SFNT 'cmap' table encoding records are truncated", customName);
    }

    let format12Offset: number | undefined;
    let format4Offset: number | undefined;
    const cmapEnd = cmapTable.offset + cmapTable.length;

    for (let i = 0; i < cmapNumTables; i++) {
      const rec = cmapTable.offset + 4 + i * 8;
      const platformId = view.getUint16(rec, false);
      const encodingId = view.getUint16(rec + 2, false);
      const relOffset = view.getUint32(rec + 4, false);
      const absOffset = cmapTable.offset + relOffset;
      if (absOffset + 2 > cmapEnd) {
        continue;
      }
      const format = view.getUint16(absOffset, false);
      if (
        format === 12 &&
        ((platformId === 3 && encodingId === 10) || platformId === 0) &&
        format12Offset === undefined
      ) {
        format12Offset = absOffset;
      } else if (
        format === 4 &&
        ((platformId === 3 && encodingId === 1) || platformId === 0) &&
        format4Offset === undefined
      ) {
        format4Offset = absOffset;
      }
    }

    let unicodeToGlyph = new Map<number, number>();
    let glyphToUnicode = new Map<number, number>();
    let format12Groups: ReadonlyArray<CmapFormat12Group> = [];

    if (format12Offset !== undefined) {
      const parsed12 = parseCmapFormat12(view, format12Offset, cmapEnd, numGlyphs);
      if (parsed12 !== null) {
        unicodeToGlyph = parsed12.unicodeToGlyph;
        glyphToUnicode = parsed12.glyphToUnicode;
        format12Groups = parsed12.format12Groups;
      }
    }
    if (unicodeToGlyph.size === 0 && format4Offset !== undefined) {
      const parsed4 = parseCmapFormat4(view, format4Offset, cmapEnd, numGlyphs);
      if (parsed4 !== null) {
        unicodeToGlyph = parsed4.unicodeToGlyph;
        glyphToUnicode = parsed4.glyphToUnicode;
      }
    }

    if (unicodeToGlyph.size === 0 && format12Groups.length === 0) {
      return yield* failFont(
        "SFNT 'cmap' table does not contain a supported Unicode subtable (Format 4 or Format 12)",
        postScriptName,
      );
    }

    return {
      isCff,
      postScriptName,
      unitsPerEm,
      bbox: [xMin, yMin, xMax, yMax],
      ascent,
      descent,
      capHeight,
      italicAngle,
      stemV,
      isFixedPitch,
      isBold,
      isItalic,
      numGlyphs,
      advanceWidths,
      unicodeToGlyph,
      format12Groups,
      glyphToUnicode,
      cffData,
    };
  });

const lookupGlyphId = (sfnt: ParsedSfnt, codePoint: number): number => {
  const direct = sfnt.unicodeToGlyph.get(codePoint);
  if (direct !== undefined) {
    return direct;
  }
  // Binary search format 12 groups for any unmaterialized high ranges
  let lo = 0;
  let hi = sfnt.format12Groups.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const g = sfnt.format12Groups[mid]!;
    if (codePoint < g.startCharCode) {
      hi = mid - 1;
    } else if (codePoint > g.endCharCode) {
      lo = mid + 1;
    } else {
      const gid = g.startGlyphId + (codePoint - g.startCharCode);
      return gid < sfnt.numGlyphs ? gid : 0;
    }
  }
  return 0;
};

const buildWidthsArray = (sfnt: ParsedSfnt, subset: boolean): PdfObject => {
  const scale = 1000 / sfnt.unitsPerEm;
  const defaultWidth = Math.round((sfnt.advanceWidths[0] ?? 0) * scale);
  const gids: Array<number> = [];

  if (subset) {
    const used = new Set<number>([0]);
    for (const gid of sfnt.glyphToUnicode.keys()) {
      used.add(gid);
    }
    for (const gid of used) {
      gids.push(gid);
    }
    gids.sort((a, b) => a - b);
  } else {
    for (let gid = 0; gid < sfnt.numGlyphs; gid++) {
      gids.push(gid);
    }
  }

  const items: Array<PdfObject> = [];
  let i = 0;
  while (i < gids.length) {
    const startGid = gids[i]!;
    const startWidth = Math.round((sfnt.advanceWidths[startGid] ?? 0) * scale);
    if (startWidth === defaultWidth) {
      i++;
      continue;
    }
    const run: Array<PdfObject> = [pdfNumber(startWidth)];
    let prevGid = startGid;
    i++;
    while (i < gids.length) {
      const nextGid = gids[i]!;
      const nextWidth = Math.round((sfnt.advanceWidths[nextGid] ?? 0) * scale);
      if (nextGid !== prevGid + 1 || nextWidth === defaultWidth) {
        break;
      }
      run.push(pdfNumber(nextWidth));
      prevGid = nextGid;
      i++;
    }
    items.push(pdfNumber(startGid), pdfArray(run));
  }

  return pdfArray(items);
};

const buildToUnicodeCMap = (sfnt: ParsedSfnt): Uint8Array => {
  const entries = Array.from(sfnt.glyphToUnicode.entries()).sort((a, b) => a[0] - b[0]);
  const lines: Array<string> = [
    "/CIDInit /ProcSet findresource begin",
    "12 dict begin",
    "begincmap",
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
    "/CMapName /Adobe-Identity-UCS def",
    "/CMapType 2 def",
    "1 begincodespacerange",
    "<0000> <FFFF>",
    "endcodespacerange",
  ];

  // PDF spec limits each bfchar section to at most 100 entries
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    lines.push(`${chunk.length} beginbfchar`);
    for (const [gid, cp] of chunk) {
      lines.push(`<${toHex4(gid)}> <${encodeUnicodeToUtf16BeHex(cp)}>`);
    }
    lines.push("endbfchar");
  }

  lines.push("endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end");

  return UTF8_ENCODER.encode(lines.join("\n"));
};

// ---------------------------------------------------------------------------
// Embedding Functions
// ---------------------------------------------------------------------------

export const embedStandardFont = (
  doc: PdfDocument,
  fontName: StandardFontName,
): Effect.Effect<readonly [PdfFont, PdfDocument], PdfFontError> =>
  Effect.suspend(() => {
    if (!isStandardFontName(fontName)) {
      return failFont(`Unknown standard PDF font: '${String(fontName)}'`, String(fontName));
    }

    const metrics = getStandardFontMetrics(fontName);
    const dictEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("Font")],
      ["Subtype", pdfName("Type1")],
      ["BaseFont", pdfName(fontName)],
    ];
    if (!metrics.isSymbolic) {
      dictEntries.push(["Encoding", pdfName("WinAnsiEncoding")]);
    }

    const [fontRef, nextDoc] = Document.allocateObject(doc, pdfDict(dictEntries));
    const resourceName = `F${fontRef.objectNumber}`;

    const encodeText = (text: string): Uint8Array => encodeWinAnsi(text);
    const encodeTextHex = (text: string): string => bytesToHex(encodeText(text));

    const widthOfTextAtSize = (text: string, size: number): number => {
      const encoded = encodeText(text);
      let total = 0;
      for (let i = 0; i < encoded.byteLength; i++) {
        total += getStandardCharWidth(fontName, encoded[i] ?? 0);
      }
      return (total * size) / 1000;
    };

    const heightAtSize = (
      size: number,
      options?: { readonly descender?: boolean | undefined },
    ): number => {
      const includeDescender = options?.descender ?? true;
      const units = includeDescender ? metrics.lineHeight : metrics.ascent;
      return (units * size) / 1000;
    };

    const sizeAtHeight = (height: number): number => (height * 1000) / metrics.lineHeight;

    const font: PdfFont = {
      name: fontName,
      baseFont: fontName,
      ref: fontRef,
      resourceName,
      isStandard: true,
      encodeText,
      encodeTextHex,
      widthOfTextAtSize,
      heightAtSize,
      sizeAtHeight,
    };

    return Effect.succeed([font, nextDoc] as const);
  });

export const embedFont = (
  doc: PdfDocument,
  fontBytes: Uint8Array,
  options?: EmbedFontOptions,
): Effect.Effect<readonly [PdfFont, PdfDocument], PdfFontError | PdfCompressionError> =>
  Effect.gen(function* () {
    const sfnt = yield* parseSfntFont(fontBytes, options?.customName);
    const subset = options?.subset ?? false;
    const baseFont = subset
      ? `${computeSubsetTag(fontBytes)}+${sfnt.postScriptName}`
      : sfnt.postScriptName;

    const scale = 1000 / sfnt.unitsPerEm;
    const scaleMetric = (v: number): number => Math.round(v * scale);

    // 1. Compress and allocate embedded font program stream (/FontFile2 or /FontFile3)
    const rawProgram = sfnt.isCff && sfnt.cffData !== undefined ? sfnt.cffData : fontBytes;
    const compressedProgram = yield* Codec.flateEncode(rawProgram);
    const fontFileEntries: Array<readonly [string, PdfObject]> = [
      ["Length", pdfNumber(compressedProgram.byteLength)],
      ["Filter", pdfName("FlateDecode")],
    ];
    if (sfnt.isCff) {
      fontFileEntries.push(["Subtype", pdfName("CIDFontType0C")]);
    } else {
      fontFileEntries.push(["Length1", pdfNumber(rawProgram.byteLength)]);
    }
    const [fontFileRef, doc1] = Document.allocateObject(
      doc,
      pdfStream(pdfDict(fontFileEntries), compressedProgram),
    );

    // 2. Allocate /FontDescriptor
    let flags = 32; // Nonsymbolic
    if (sfnt.isFixedPitch) {
      flags |= 1;
    }
    if (sfnt.isItalic) {
      flags |= 64;
    }
    const descriptorEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("FontDescriptor")],
      ["FontName", pdfName(baseFont)],
      ["Flags", pdfNumber(flags)],
      [
        "FontBBox",
        pdfArray([
          pdfNumber(scaleMetric(sfnt.bbox[0])),
          pdfNumber(scaleMetric(sfnt.bbox[1])),
          pdfNumber(scaleMetric(sfnt.bbox[2])),
          pdfNumber(scaleMetric(sfnt.bbox[3])),
        ]),
      ],
      ["ItalicAngle", pdfNumber(sfnt.italicAngle)],
      ["Ascent", pdfNumber(scaleMetric(sfnt.ascent))],
      ["Descent", pdfNumber(scaleMetric(sfnt.descent))],
      ["CapHeight", pdfNumber(scaleMetric(sfnt.capHeight))],
      ["StemV", pdfNumber(sfnt.stemV)],
      [sfnt.isCff ? "FontFile3" : "FontFile2", fontFileRef],
    ];
    const [descriptorRef, doc2] = Document.allocateObject(doc1, pdfDict(descriptorEntries));

    // 3. Allocate Descendant CIDFont
    const defaultWidth = scaleMetric(sfnt.advanceWidths[0] ?? sfnt.unitsPerEm);
    const cidSystemInfo = pdfDict([
      ["Registry", pdfString("Adobe")],
      ["Ordering", pdfString("Identity")],
      ["Supplement", pdfNumber(0)],
    ]);
    const cidFontEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("Font")],
      ["Subtype", pdfName(sfnt.isCff ? "CIDFontType0" : "CIDFontType2")],
      ["BaseFont", pdfName(baseFont)],
      ["CIDSystemInfo", cidSystemInfo],
      ["FontDescriptor", descriptorRef],
      ["DW", pdfNumber(defaultWidth)],
      ["W", buildWidthsArray(sfnt, subset)],
    ];
    if (!sfnt.isCff) {
      cidFontEntries.push(["CIDToGIDMap", pdfName("Identity")]);
    }
    const [cidFontRef, doc3] = Document.allocateObject(doc2, pdfDict(cidFontEntries));

    // 4. Allocate /ToUnicode CMap stream
    const toUnicodeRaw = buildToUnicodeCMap(sfnt);
    const toUnicodeCompressed = yield* Codec.flateEncode(toUnicodeRaw);
    const [toUnicodeRef, doc4] = Document.allocateObject(
      doc3,
      pdfStream(
        pdfDict([
          ["Length", pdfNumber(toUnicodeCompressed.byteLength)],
          ["Filter", pdfName("FlateDecode")],
        ]),
        toUnicodeCompressed,
      ),
    );

    // 5. Allocate Type0 composite font dictionary
    const type0Dict = pdfDict([
      ["Type", pdfName("Font")],
      ["Subtype", pdfName("Type0")],
      ["BaseFont", pdfName(baseFont)],
      ["Encoding", pdfName("Identity-H")],
      ["DescendantFonts", pdfArray([cidFontRef])],
      ["ToUnicode", toUnicodeRef],
    ]);
    const [fontRef, doc5] = Document.allocateObject(doc4, type0Dict);
    const resourceName = `F${fontRef.objectNumber}`;

    const encodeText = (text: string): Uint8Array => {
      const out: Array<number> = [];
      for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp === undefined) {
          continue;
        }
        const gid = lookupGlyphId(sfnt, cp);
        out.push((gid >> 8) & 0xff, gid & 0xff);
      }
      return Uint8Array.from(out);
    };

    const encodeTextHex = (text: string): string => bytesToHex(encodeText(text));

    const widthOfTextAtSize = (text: string, size: number): number => {
      let totalUnits = 0;
      for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp === undefined) {
          continue;
        }
        const gid = lookupGlyphId(sfnt, cp);
        totalUnits += sfnt.advanceWidths[gid] ?? 0;
      }
      return (totalUnits * size) / sfnt.unitsPerEm;
    };

    const lineHeightUnits = sfnt.ascent - sfnt.descent;

    const heightAtSize = (
      size: number,
      heightOptions?: { readonly descender?: boolean | undefined },
    ): number => {
      const includeDescender = heightOptions?.descender ?? true;
      const units = includeDescender ? lineHeightUnits : sfnt.ascent;
      return (units * size) / sfnt.unitsPerEm;
    };

    const sizeAtHeight = (height: number): number => (height * sfnt.unitsPerEm) / lineHeightUnits;

    const font: PdfFont = {
      name: sfnt.postScriptName,
      baseFont,
      ref: fontRef,
      resourceName,
      isStandard: false,
      encodeText,
      encodeTextHex,
      widthOfTextAtSize,
      heightAtSize,
      sizeAtHeight,
    };

    return [font, doc5] as const;
  });

// ---------------------------------------------------------------------------
// Text Measurement & Wrapping
// ---------------------------------------------------------------------------

export const measureText = (font: PdfFont, text: string, size: number): TextMetrics => ({
  width: font.widthOfTextAtSize(text, size),
  height: font.heightAtSize(size),
});

const splitLongWord = (
  font: PdfFont,
  word: string,
  size: number,
  maxWidth: number,
): ReadonlyArray<string> => {
  const chars = Array.from(word);
  const chunks: Array<string> = [];
  let current = "";
  for (const ch of chars) {
    const candidate = current + ch;
    if (current.length > 0 && font.widthOfTextAtSize(candidate, size) > maxWidth) {
      chunks.push(current);
      current = ch;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
};

export const wrapText = (
  font: PdfFont,
  text: string,
  size: number,
  maxWidth: number,
): ReadonlyArray<string> => {
  const paragraphs = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (maxWidth <= 0) {
    return paragraphs;
  }

  const lines: Array<string> = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      lines.push("");
      continue;
    }

    const words = paragraph.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) {
      lines.push("");
      continue;
    }

    let currentLine = "";

    for (const word of words) {
      const wordWidth = font.widthOfTextAtSize(word, size);

      if (currentLine.length === 0) {
        if (wordWidth <= maxWidth) {
          currentLine = word;
        } else {
          const chunks = splitLongWord(font, word, size, maxWidth);
          for (let i = 0; i < chunks.length - 1; i++) {
            lines.push(chunks[i]!);
          }
          currentLine = chunks[chunks.length - 1] ?? "";
        }
        continue;
      }

      const candidate = `${currentLine} ${word}`;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        currentLine = candidate;
      } else {
        lines.push(currentLine);
        if (wordWidth <= maxWidth) {
          currentLine = word;
        } else {
          const chunks = splitLongWord(font, word, size, maxWidth);
          for (let i = 0; i < chunks.length - 1; i++) {
            lines.push(chunks[i]!);
          }
          currentLine = chunks[chunks.length - 1] ?? "";
        }
      }
    }

    if (currentLine.length > 0) {
      lines.push(currentLine);
    }
  }

  return lines;
};

// ---------------------------------------------------------------------------
// FontProvider Effect Service
// ---------------------------------------------------------------------------

export const defaultFontProvider: FontProviderService = {
  embedStandardFont,
  embedFont,
};

export class FontProvider extends Context.Service<FontProvider, FontProviderService>()(
  "effect-pdf/FontProvider",
) {
  static readonly Default: Layer.Layer<FontProvider> = Layer.succeed(
    FontProvider,
    defaultFontProvider,
  );

  static readonly layer = (service: FontProviderService): Layer.Layer<FontProvider> =>
    Layer.succeed(FontProvider, service);
}
