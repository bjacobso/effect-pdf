import { Effect } from "effect";
import {
  PdfCompressionError,
  PdfEncryptedError,
  PdfLimitError,
  PdfParseError,
} from "./Diagnostic.js";
import { isDelimiter, isWhitespace, Lexer } from "./Lexer.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfHexString,
  isPdfName,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  isPdfString,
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
} from "./Object.js";
import type { PdfDict, PdfObject, PdfRef, PdfStream } from "./Object.js";
import * as Security from "./Security.js";

export interface ParseLimits {
  readonly maxBytes?: number | undefined;
  readonly maxObjects?: number | undefined;
  readonly maxDepth?: number | undefined;
  readonly maxDecompressedBytes?: number | undefined;
  readonly maxPages?: number | undefined;
  readonly maxInflationRatio?: number | undefined;
}

export interface ResolvedParseLimits {
  readonly maxBytes: number;
  readonly maxObjects: number;
  readonly maxDepth: number;
  readonly maxDecompressedBytes: number;
  readonly maxPages: number;
  readonly maxInflationRatio: number;
}

export const DEFAULT_PARSE_LIMITS: ResolvedParseLimits = {
  maxBytes: 50 * 1024 * 1024, // 50 MiB
  maxObjects: 100_000,
  maxDepth: 64,
  maxDecompressedBytes: 100 * 1024 * 1024, // 100 MiB
  maxPages: 10_000,
  maxInflationRatio: 100,
};

export type StreamDecoder = (
  data: Uint8Array,
  filters: ReadonlyArray<string>,
  decodeParms?: ReadonlyArray<PdfDict | undefined>,
) => Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError>;

export interface ParseOptions {
  readonly limits?: ParseLimits | undefined;
  readonly decodeStream?: StreamDecoder | undefined;
  readonly password?: string | undefined;
  readonly ignoreEncryption?: boolean | undefined;
}

export type XrefEntry =
  | {
      readonly type: "free";
      readonly objectNumber: number;
      readonly nextFreeObject: number;
      readonly generation: number;
    }
  | {
      readonly type: "in-use";
      readonly objectNumber: number;
      readonly offset: number;
      readonly generation: number;
    }
  | {
      readonly type: "compressed";
      readonly objectNumber: number;
      readonly objectStreamNumber: number;
      readonly indexInStream: number;
    };

export interface ParsedPdf {
  readonly version: string;
  readonly objects: ReadonlyMap<number, PdfObject>;
  readonly generations: ReadonlyMap<number, number>;
  readonly trailer: PdfDict;
  readonly startXref: number;
  readonly xrefEntries: ReadonlyMap<number, XrefEntry>;
  readonly getObject: (ref: PdfRef) => PdfObject | undefined;
  readonly resolve: (obj: PdfObject | undefined) => PdfObject | undefined;
}

const resolveLimits = (limits?: ParseLimits): ResolvedParseLimits => ({
  maxBytes: limits?.maxBytes ?? DEFAULT_PARSE_LIMITS.maxBytes,
  maxObjects: limits?.maxObjects ?? DEFAULT_PARSE_LIMITS.maxObjects,
  maxDepth: limits?.maxDepth ?? DEFAULT_PARSE_LIMITS.maxDepth,
  maxDecompressedBytes: limits?.maxDecompressedBytes ?? DEFAULT_PARSE_LIMITS.maxDecompressedBytes,
  maxPages: limits?.maxPages ?? DEFAULT_PARSE_LIMITS.maxPages,
  maxInflationRatio: limits?.maxInflationRatio ?? DEFAULT_PARSE_LIMITS.maxInflationRatio,
});

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array => {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const paethPredictor = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
};

const getPositiveIntParam = (dict: PdfDict, key: string, fallback: number): number => {
  const val = dict.entries.get(key);
  if (val !== undefined && isPdfNumber(val) && Number.isInteger(val.value) && val.value > 0) {
    return val.value;
  }
  return fallback;
};

const applyPredictor = (
  data: Uint8Array,
  parms: PdfDict | undefined,
): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.suspend(() => {
    if (parms === undefined) {
      return Effect.succeed(data);
    }
    const predictor = getPositiveIntParam(parms, "Predictor", 1);
    if (predictor === 1) {
      return Effect.succeed(data);
    }

    const columns = getPositiveIntParam(parms, "Columns", 1);
    const colors = getPositiveIntParam(parms, "Colors", 1);
    const bitsPerComponent = getPositiveIntParam(parms, "BitsPerComponent", 8);

    if (
      bitsPerComponent !== 1 &&
      bitsPerComponent !== 2 &&
      bitsPerComponent !== 4 &&
      bitsPerComponent !== 8 &&
      bitsPerComponent !== 16
    ) {
      return Effect.fail(
        new PdfCompressionError({
          message: `Unsupported BitsPerComponent (${bitsPerComponent}) in predictor`,
          filter: "FlateDecode",
        }),
      );
    }

    const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
    const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);

    // TIFF Predictor 2 (horizontal differencing)
    if (predictor === 2) {
      if (bitsPerComponent !== 8) {
        return Effect.fail(
          new PdfCompressionError({
            message: `Unsupported TIFF Predictor 2 with BitsPerComponent=${bitsPerComponent}`,
            filter: "FlateDecode",
          }),
        );
      }
      const out = new Uint8Array(data);
      const rowCount = Math.floor(out.byteLength / rowBytes);
      for (let row = 0; row < rowCount; row++) {
        const base = row * rowBytes;
        for (let i = bytesPerPixel; i < rowBytes; i++) {
          out[base + i] = (out[base + i]! + out[base + i - bytesPerPixel]!) & 0xff;
        }
      }
      return Effect.succeed(out);
    }

    // PNG Predictors (10..15)
    if (predictor >= 10 && predictor <= 15) {
      const encodedRowBytes = rowBytes + 1;
      if (encodedRowBytes <= 1) {
        return Effect.succeed(new Uint8Array(0));
      }
      const rowCount = Math.floor(data.byteLength / encodedRowBytes);
      const out = new Uint8Array(rowCount * rowBytes);
      let prevRowOffset = -1;

      for (let row = 0; row < rowCount; row++) {
        const inBase = row * encodedRowBytes;
        const outBase = row * rowBytes;
        const filterType = data[inBase]!;

        for (let i = 0; i < rowBytes; i++) {
          const raw = data[inBase + 1 + i]!;
          const left = i >= bytesPerPixel ? out[outBase + i - bytesPerPixel]! : 0;
          const up = prevRowOffset >= 0 ? out[prevRowOffset + i]! : 0;
          const upLeft =
            prevRowOffset >= 0 && i >= bytesPerPixel ? out[prevRowOffset + i - bytesPerPixel]! : 0;

          let decoded: number;
          switch (filterType) {
            case 0:
              decoded = raw;
              break;
            case 1:
              decoded = (raw + left) & 0xff;
              break;
            case 2:
              decoded = (raw + up) & 0xff;
              break;
            case 3:
              decoded = (raw + ((left + up) >> 1)) & 0xff;
              break;
            case 4:
              decoded = (raw + paethPredictor(left, up, upLeft)) & 0xff;
              break;
            default:
              return Effect.fail(
                new PdfCompressionError({
                  message: `Unknown PNG predictor filter type ${filterType}`,
                  filter: "FlateDecode",
                }),
              );
          }
          out[outBase + i] = decoded;
        }
        prevRowOffset = outBase;
      }
      return Effect.succeed(out);
    }

    return Effect.fail(
      new PdfCompressionError({
        message: `Unsupported predictor ${predictor}`,
        filter: "FlateDecode",
      }),
    );
  });

const inflateDeflate = (
  data: Uint8Array,
  limits: ResolvedParseLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> =>
  Effect.tryPromise({
    try: async () => {
      const ds = new DecompressionStream("deflate");
      const writer = ds.writable.getWriter();
      const reader = ds.readable.getReader();

      const writePromise = writer
        .write(new Uint8Array(data))
        .then(() => writer.close())
        .catch(() => {
          // Errors surface on the readable side or after cancellation
        });

      const chunks: Array<Uint8Array> = [];
      let totalBytes = 0;
      let limitError: PdfLimitError | undefined;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > limits.maxDecompressedBytes) {
            limitError = new PdfLimitError({
              message: `Decompressed stream (${totalBytes} bytes) exceeds maxDecompressedBytes (${limits.maxDecompressedBytes})`,
              limit: "maxDecompressedBytes",
              actual: totalBytes,
              max: limits.maxDecompressedBytes,
            });
            await reader.cancel();
            break;
          }
          if (data.byteLength > 0 && totalBytes > data.byteLength * limits.maxInflationRatio) {
            const actualRatio = totalBytes / data.byteLength;
            limitError = new PdfLimitError({
              message: `Decompressed stream inflation ratio (${actualRatio.toFixed(2)}x) exceeds maxInflationRatio (${limits.maxInflationRatio}x)`,
              limit: "maxInflationRatio",
              actual: actualRatio,
              max: limits.maxInflationRatio,
            });
            await reader.cancel();
            break;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
        await writePromise;
      }

      if (limitError !== undefined) {
        throw limitError;
      }

      return concatChunks(chunks, totalBytes);
    },
    catch: (cause) => {
      if (cause instanceof PdfLimitError) {
        return cause;
      }
      return new PdfCompressionError({
        message: "Failed to decompress FlateDecode stream",
        filter: "FlateDecode",
        cause,
      });
    },
  });

const makeDefaultStreamDecoder =
  (limits: ResolvedParseLimits): StreamDecoder =>
  (data, filters, decodeParms) =>
    Effect.gen(function* () {
      let current = data;
      for (let i = 0; i < filters.length; i++) {
        const filter = filters[i]!;
        const parms = decodeParms?.[i];
        if (filter === "FlateDecode" || filter === "Fl") {
          const inflated = yield* inflateDeflate(current, limits);
          current = yield* applyPredictor(inflated, parms);
        } else {
          return yield* Effect.fail(
            new PdfCompressionError({
              message: `Unsupported stream filter '${filter}'`,
              filter,
            }),
          );
        }
      }
      return current;
    });

const extractStreamFilters = (
  dict: PdfDict,
): {
  readonly filters: ReadonlyArray<string>;
  readonly decodeParms: ReadonlyArray<PdfDict | undefined>;
} => {
  const filterObj = dict.entries.get("Filter");
  const filters: Array<string> = [];
  if (filterObj !== undefined) {
    if (isPdfName(filterObj)) {
      filters.push(filterObj.value);
    } else if (isPdfArray(filterObj)) {
      for (const item of filterObj.items) {
        if (isPdfName(item)) {
          filters.push(item.value);
        }
      }
    }
  }

  const parmsObj = dict.entries.get("DecodeParms");
  const decodeParms: Array<PdfDict | undefined> = [];
  if (parmsObj !== undefined) {
    if (isPdfDict(parmsObj)) {
      decodeParms.push(parmsObj);
    } else if (isPdfArray(parmsObj)) {
      for (const item of parmsObj.items) {
        decodeParms.push(isPdfDict(item) ? item : undefined);
      }
    }
  }

  return { filters, decodeParms };
};

export const parseObjectFromLexer = (
  lexer: Lexer,
  maxDepth: number = DEFAULT_PARSE_LIMITS.maxDepth,
  depth = 0,
): Effect.Effect<PdfObject, PdfParseError | PdfLimitError> =>
  Effect.gen(function* () {
    const token = yield* lexer.nextToken();
    switch (token._tag) {
      case "Null":
        return pdfNull();
      case "Boolean":
        return pdfBool(token.value);
      case "Name":
        return pdfName(token.value);
      case "LiteralString":
        return pdfString(token.value);
      case "HexString":
        return pdfHexString(token.bytes);
      case "Number": {
        // Check for indirect reference: N G R
        if (token.isInteger && token.value >= 0) {
          const saved = lexer.offset;
          const next1 = yield* lexer.nextToken();
          if (next1._tag === "Number" && next1.isInteger && next1.value >= 0) {
            const next2 = yield* lexer.nextToken();
            if (next2._tag === "Keyword" && next2.value === "R") {
              return pdfRef(token.value, next1.value);
            }
          }
          lexer.seek(saved);
        }
        return pdfNumber(token.value);
      }
      case "ArrayStart": {
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) {
          return yield* Effect.fail(
            new PdfLimitError({
              message: `PDF object nesting depth (${nextDepth}) exceeds maxDepth (${maxDepth})`,
              limit: "maxDepth",
              actual: nextDepth,
              max: maxDepth,
            }),
          );
        }
        const items: Array<PdfObject> = [];
        while (true) {
          const peek = yield* lexer.peekToken();
          if (peek._tag === "ArrayEnd") {
            yield* lexer.nextToken();
            return pdfArray(items);
          }
          if (peek._tag === "Eof") {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Unterminated PDF array",
                offset: token.offset,
              }),
            );
          }
          const item = yield* parseObjectFromLexer(lexer, maxDepth, nextDepth);
          items.push(item);
        }
      }
      case "DictStart": {
        const nextDepth = depth + 1;
        if (nextDepth > maxDepth) {
          return yield* Effect.fail(
            new PdfLimitError({
              message: `PDF object nesting depth (${nextDepth}) exceeds maxDepth (${maxDepth})`,
              limit: "maxDepth",
              actual: nextDepth,
              max: maxDepth,
            }),
          );
        }
        const entries: Array<readonly [string, PdfObject]> = [];
        while (true) {
          const peek = yield* lexer.peekToken();
          if (peek._tag === "DictEnd") {
            yield* lexer.nextToken();
            return pdfDict(entries);
          }
          if (peek._tag === "Eof") {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Unterminated PDF dictionary",
                offset: token.offset,
              }),
            );
          }
          const keyToken = yield* lexer.nextToken();
          if (keyToken._tag !== "Name") {
            return yield* Effect.fail(
              new PdfParseError({
                message: `Expected PDF Name as dictionary key, got ${keyToken._tag}`,
                offset: keyToken.offset,
              }),
            );
          }
          const val = yield* parseObjectFromLexer(lexer, maxDepth, nextDepth);
          entries.push([keyToken.value, val]);
        }
      }
      case "Eof":
        return yield* Effect.fail(
          new PdfParseError({
            message: "Unexpected end of input while parsing PDF object",
            offset: token.offset,
          }),
        );
      default:
        return yield* Effect.fail(
          new PdfParseError({
            message: `Unexpected token '${token._tag}' while parsing PDF object`,
            offset: token.offset,
          }),
        );
    }
  });

const parseHeaderVersion = (bytes: Uint8Array): Effect.Effect<string, PdfParseError> =>
  Effect.suspend(() => {
    const searchLimit = Math.min(bytes.byteLength, 1024);
    // Search for "%PDF-" (0x25 0x50 0x44 0x46 0x2d)
    for (let i = 0; i <= searchLimit - 5; i++) {
      if (
        bytes[i] === 0x25 &&
        bytes[i + 1] === 0x50 &&
        bytes[i + 2] === 0x44 &&
        bytes[i + 3] === 0x46 &&
        bytes[i + 4] === 0x2d
      ) {
        let end = i + 5;
        let version = "";
        while (end < bytes.byteLength) {
          const b = bytes[end]!;
          if (b === 0x0a || b === 0x0d || isWhitespace(b)) {
            break;
          }
          version += String.fromCharCode(b);
          end++;
          if (version.length > 16) break;
        }
        if (/^\d+\.\d+$/.test(version)) {
          return Effect.succeed(version);
        }
        return Effect.fail(
          new PdfParseError({
            message: `Invalid PDF header version '${version}'`,
            offset: i,
          }),
        );
      }
    }
    return Effect.fail(
      new PdfParseError({
        message: "Missing %PDF- header within first 1024 bytes",
        offset: 0,
      }),
    );
  });

// ASCII "startxref"
const STARTXREF_BYTES = [0x73, 0x74, 0x61, 0x72, 0x74, 0x78, 0x72, 0x65, 0x66] as const;

const isBoundaryByte = (bytes: Uint8Array, index: number): boolean => {
  if (index < 0 || index >= bytes.byteLength) return true;
  const b = bytes[index]!;
  return isWhitespace(b) || isDelimiter(b);
};

const findStartXref = (bytes: Uint8Array): Effect.Effect<number, PdfParseError> =>
  Effect.gen(function* () {
    const keywordLen = STARTXREF_BYTES.length;
    const scanStart = Math.max(0, bytes.byteLength - 4096);
    let foundPos = -1;

    for (let i = bytes.byteLength - keywordLen; i >= scanStart; i--) {
      let matched = true;
      for (let j = 0; j < keywordLen; j++) {
        if (bytes[i + j] !== STARTXREF_BYTES[j]) {
          matched = false;
          break;
        }
      }
      if (matched && isBoundaryByte(bytes, i - 1) && isBoundaryByte(bytes, i + keywordLen)) {
        foundPos = i;
        break;
      }
    }

    if (foundPos < 0) {
      return yield* Effect.fail(
        new PdfParseError({
          message: "Missing startxref keyword near end of PDF",
          offset: Math.max(0, bytes.byteLength - 1),
        }),
      );
    }

    const lexer = new Lexer(bytes, foundPos + keywordLen);
    const offsetToken = yield* lexer.nextToken();
    if (
      offsetToken._tag !== "Number" ||
      !offsetToken.isInteger ||
      offsetToken.value < 0 ||
      offsetToken.value >= bytes.byteLength
    ) {
      return yield* Effect.fail(
        new PdfParseError({
          message: "Invalid startxref byte offset",
          offset: offsetToken.offset,
        }),
      );
    }

    return offsetToken.value;
  });

const readBigEndianUint = (data: Uint8Array, offset: number, width: number): number => {
  let value = 0;
  for (let i = 0; i < width; i++) {
    value = value * 256 + data[offset + i]!;
  }
  return value;
};

const mergeTrailerFallback = (newer: PdfDict, older: PdfDict): PdfDict => {
  const merged = new Map<string, PdfObject>(newer.entries);
  for (const [k, v] of older.entries) {
    if (!merged.has(k)) {
      merged.set(k, v);
    }
  }
  return { _tag: "PdfDict", entries: merged };
};

const extractTrailerFileId = (trailer: PdfDict): Uint8Array => {
  const idEntry = trailer.entries.get("ID");
  if (idEntry !== undefined && isPdfArray(idEntry) && idEntry.items.length > 0) {
    const first = idEntry.items[0];
    if (first !== undefined && isPdfHexString(first)) {
      return first.bytes;
    }
    if (first !== undefined && isPdfString(first)) {
      const bytes = new Uint8Array(first.value.length);
      for (let i = 0; i < first.value.length; i++) {
        bytes[i] = first.value.charCodeAt(i) & 0xff;
      }
      return bytes;
    }
  }
  return new Uint8Array(0);
};

export const parsePdf = (
  bytes: Uint8Array,
  options?: ParseOptions,
): Effect.Effect<
  ParsedPdf,
  PdfParseError | PdfEncryptedError | PdfCompressionError | PdfLimitError
> =>
  Effect.gen(function* () {
    const limits = resolveLimits(options?.limits);

    if (bytes.byteLength > limits.maxBytes) {
      return yield* Effect.fail(
        new PdfLimitError({
          message: `PDF size (${bytes.byteLength} bytes) exceeds maxBytes limit (${limits.maxBytes})`,
          limit: "maxBytes",
          actual: bytes.byteLength,
          max: limits.maxBytes,
        }),
      );
    }

    const version = yield* parseHeaderVersion(bytes);
    const startXref = yield* findStartXref(bytes);

    const decodeStream: StreamDecoder = options?.decodeStream ?? makeDefaultStreamDecoder(limits);

    const xrefEntries = new Map<number, XrefEntry>();
    let liveObjectCount = 0;

    const addXrefEntry = (entry: XrefEntry): Effect.Effect<void, PdfLimitError> =>
      Effect.suspend(() => {
        if (xrefEntries.has(entry.objectNumber)) {
          return Effect.void;
        }
        xrefEntries.set(entry.objectNumber, entry);
        if (entry.type !== "free") {
          liveObjectCount++;
          if (liveObjectCount > limits.maxObjects) {
            return Effect.fail(
              new PdfLimitError({
                message: `PDF object count (${liveObjectCount}) exceeds maxObjects limit (${limits.maxObjects})`,
                limit: "maxObjects",
                actual: liveObjectCount,
                max: limits.maxObjects,
              }),
            );
          }
        }
        return Effect.void;
      });

    const parsedObjects = new Map<number, PdfObject>();
    const parsedGenerations = new Map<number, number>();
    const resolvingLengthRefs = new Set<number>();

    const parseIndirectObjectAt = (
      offset: number,
      expectedObjNum?: number,
    ): Effect.Effect<
      { readonly objectNumber: number; readonly generation: number; readonly object: PdfObject },
      PdfParseError | PdfLimitError
    > =>
      Effect.gen(function* () {
        if (offset < 0 || offset >= bytes.byteLength) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Indirect object offset ${offset} is out of bounds`,
              offset,
              objectNumber: expectedObjNum,
            }),
          );
        }

        const lexer = new Lexer(bytes, offset);
        const objNumTok = yield* lexer.nextToken();
        if (objNumTok._tag !== "Number" || !objNumTok.isInteger || objNumTok.value < 0) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Expected object number at start of indirect object",
              offset: objNumTok.offset,
              objectNumber: expectedObjNum,
            }),
          );
        }
        const genTok = yield* lexer.nextToken();
        if (genTok._tag !== "Number" || !genTok.isInteger || genTok.value < 0) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Expected generation number in indirect object header",
              offset: genTok.offset,
              objectNumber: objNumTok.value,
            }),
          );
        }
        const objKw = yield* lexer.nextToken();
        if (objKw._tag !== "Keyword" || objKw.value !== "obj") {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Expected 'obj' keyword in indirect object header",
              offset: objKw.offset,
              objectNumber: objNumTok.value,
              generation: genTok.value,
            }),
          );
        }

        let value: PdfObject = yield* parseObjectFromLexer(lexer, limits.maxDepth, 0);

        const nextTok = yield* lexer.peekToken();
        if (isPdfDict(value) && nextTok._tag === "Keyword" && nextTok.value === "stream") {
          const streamKw = yield* lexer.nextToken();
          let dataStart = streamKw.endOffset;
          // ISO 32000-1 §7.3.8.1: stream keyword followed by CRLF or LF
          if (
            dataStart + 1 < bytes.byteLength &&
            bytes[dataStart] === 0x0d &&
            bytes[dataStart + 1] === 0x0a
          ) {
            dataStart += 2;
          } else if (dataStart < bytes.byteLength && bytes[dataStart] === 0x0a) {
            dataStart += 1;
          } else if (dataStart < bytes.byteLength && bytes[dataStart] === 0x0d) {
            dataStart += 1;
          } else {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Expected EOL after 'stream' keyword",
                offset: dataStart,
                objectNumber: objNumTok.value,
                generation: genTok.value,
              }),
            );
          }

          const lengthEntry = value.entries.get("Length");
          let streamLength: number;
          if (lengthEntry === undefined) {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Stream dictionary is missing required /Length entry",
                offset: streamKw.offset,
                objectNumber: objNumTok.value,
                generation: genTok.value,
              }),
            );
          }
          if (
            isPdfNumber(lengthEntry) &&
            Number.isInteger(lengthEntry.value) &&
            lengthEntry.value >= 0
          ) {
            streamLength = lengthEntry.value;
          } else if (isPdfRef(lengthEntry)) {
            streamLength = yield* resolveIndirectLength(lengthEntry, streamKw.offset);
          } else {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Stream /Length must be a non-negative integer or indirect reference",
                offset: streamKw.offset,
                objectNumber: objNumTok.value,
                generation: genTok.value,
              }),
            );
          }

          if (dataStart + streamLength > bytes.byteLength) {
            return yield* Effect.fail(
              new PdfParseError({
                message: `Stream /Length (${streamLength}) exceeds end of file`,
                offset: dataStart,
                objectNumber: objNumTok.value,
                generation: genTok.value,
              }),
            );
          }

          const streamData = bytes.subarray(dataStart, dataStart + streamLength);
          lexer.seek(dataStart + streamLength);
          const endStreamTok = yield* lexer.nextToken();
          if (endStreamTok._tag !== "Keyword" || endStreamTok.value !== "endstream") {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Expected 'endstream' keyword after stream data",
                offset: endStreamTok.offset,
                objectNumber: objNumTok.value,
                generation: genTok.value,
              }),
            );
          }
          value = pdfStream(value, streamData);
        }

        const endObjTok = yield* lexer.nextToken();
        if (endObjTok._tag !== "Keyword" || endObjTok.value !== "endobj") {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Expected 'endobj' keyword at end of indirect object",
              offset: endObjTok.offset,
              objectNumber: objNumTok.value,
              generation: genTok.value,
            }),
          );
        }

        return {
          objectNumber: objNumTok.value,
          generation: genTok.value,
          object: value,
        };
      });

    const resolveIndirectLength = (
      ref: PdfRef,
      fallbackOffset: number,
    ): Effect.Effect<number, PdfParseError | PdfLimitError> =>
      Effect.gen(function* () {
        const cached = parsedObjects.get(ref.objectNumber);
        if (cached !== undefined) {
          if (isPdfNumber(cached) && Number.isInteger(cached.value) && cached.value >= 0) {
            return cached.value;
          }
          return yield* Effect.fail(
            new PdfParseError({
              message: `Indirect /Length ${ref.objectNumber} ${ref.generation} R did not resolve to a non-negative integer`,
              offset: fallbackOffset,
              objectNumber: ref.objectNumber,
              generation: ref.generation,
            }),
          );
        }

        if (resolvingLengthRefs.has(ref.objectNumber)) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Circular indirect /Length reference to object ${ref.objectNumber}`,
              offset: fallbackOffset,
              objectNumber: ref.objectNumber,
            }),
          );
        }

        const entry = xrefEntries.get(ref.objectNumber);
        if (entry === undefined || entry.type !== "in-use") {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Could not locate indirect /Length object ${ref.objectNumber} ${ref.generation} R`,
              offset: fallbackOffset,
              objectNumber: ref.objectNumber,
              generation: ref.generation,
            }),
          );
        }

        resolvingLengthRefs.add(ref.objectNumber);
        const resolved = yield* parseIndirectObjectAt(entry.offset, ref.objectNumber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              resolvingLengthRefs.delete(ref.objectNumber);
            }),
          ),
        );
        parsedObjects.set(resolved.objectNumber, resolved.object);
        parsedGenerations.set(resolved.objectNumber, resolved.generation);

        if (
          !isPdfNumber(resolved.object) ||
          !Number.isInteger(resolved.object.value) ||
          resolved.object.value < 0
        ) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Indirect /Length ${ref.objectNumber} ${ref.generation} R is not a non-negative integer`,
              offset: entry.offset,
              objectNumber: ref.objectNumber,
              generation: ref.generation,
            }),
          );
        }

        return resolved.object.value;
      });

    const decodePdfStream = (
      stream: PdfStream,
    ): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> => {
      const { filters, decodeParms } = extractStreamFilters(stream.dict);
      if (filters.length === 0) {
        return Effect.succeed(stream.data);
      }
      return decodeStream(stream.data, filters, decodeParms);
    };

    const parseXrefStreamAt = (
      offset: number,
    ): Effect.Effect<PdfDict, PdfParseError | PdfCompressionError | PdfLimitError> =>
      Effect.gen(function* () {
        const indirect = yield* parseIndirectObjectAt(offset);
        if (!isPdfStream(indirect.object)) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Cross-reference stream object must be a PdfStream",
              offset,
              objectNumber: indirect.objectNumber,
            }),
          );
        }
        const stream = indirect.object;
        const typeEntry = stream.dict.entries.get("Type");
        if (typeEntry === undefined || !isPdfName(typeEntry) || typeEntry.value !== "XRef") {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Cross-reference stream missing /Type /XRef",
              offset,
              objectNumber: indirect.objectNumber,
            }),
          );
        }

        const sizeEntry = stream.dict.entries.get("Size");
        if (
          sizeEntry === undefined ||
          !isPdfNumber(sizeEntry) ||
          !Number.isInteger(sizeEntry.value) ||
          sizeEntry.value < 0
        ) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Cross-reference stream missing valid /Size",
              offset,
              objectNumber: indirect.objectNumber,
            }),
          );
        }

        const wEntry = stream.dict.entries.get("W");
        if (wEntry === undefined || !isPdfArray(wEntry) || wEntry.items.length !== 3) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Cross-reference stream missing valid /W array of 3 integers",
              offset,
              objectNumber: indirect.objectNumber,
            }),
          );
        }
        const widths: Array<number> = [];
        for (const item of wEntry.items) {
          if (
            !isPdfNumber(item) ||
            !Number.isInteger(item.value) ||
            item.value < 0 ||
            item.value > 8
          ) {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Invalid field width in cross-reference stream /W",
                offset,
                objectNumber: indirect.objectNumber,
              }),
            );
          }
          widths.push(item.value);
        }
        const w1 = widths[0]!;
        const w2 = widths[1]!;
        const w3 = widths[2]!;
        const entryWidth = w1 + w2 + w3;
        if (entryWidth === 0) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Cross-reference stream /W sum must be positive",
              offset,
              objectNumber: indirect.objectNumber,
            }),
          );
        }

        const indexPairs: Array<readonly [number, number]> = [];
        const indexEntry = stream.dict.entries.get("Index");
        if (indexEntry === undefined) {
          indexPairs.push([0, sizeEntry.value]);
        } else {
          if (!isPdfArray(indexEntry) || indexEntry.items.length % 2 !== 0) {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Cross-reference stream /Index must be an array of integer pairs",
                offset,
                objectNumber: indirect.objectNumber,
              }),
            );
          }
          for (let i = 0; i < indexEntry.items.length; i += 2) {
            const firstObj = indexEntry.items[i]!;
            const countObj = indexEntry.items[i + 1]!;
            if (
              !isPdfNumber(firstObj) ||
              !Number.isInteger(firstObj.value) ||
              firstObj.value < 0 ||
              !isPdfNumber(countObj) ||
              !Number.isInteger(countObj.value) ||
              countObj.value < 0
            ) {
              return yield* Effect.fail(
                new PdfParseError({
                  message: "Invalid subsection pair in cross-reference stream /Index",
                  offset,
                  objectNumber: indirect.objectNumber,
                }),
              );
            }
            indexPairs.push([firstObj.value, countObj.value]);
          }
        }

        const decoded = yield* decodePdfStream(stream);
        let cursor = 0;

        for (const [firstObjNum, count] of indexPairs) {
          if (cursor + count * entryWidth > decoded.byteLength) {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Cross-reference stream data truncated for /Index subsection",
                offset,
                objectNumber: indirect.objectNumber,
              }),
            );
          }
          for (let i = 0; i < count; i++) {
            const type = w1 === 0 ? 1 : readBigEndianUint(decoded, cursor, w1);
            const field2 = w2 === 0 ? 0 : readBigEndianUint(decoded, cursor + w1, w2);
            const field3 = w3 === 0 ? 0 : readBigEndianUint(decoded, cursor + w1 + w2, w3);
            cursor += entryWidth;

            const objNum = firstObjNum + i;
            if (type === 0) {
              yield* addXrefEntry({
                type: "free",
                objectNumber: objNum,
                nextFreeObject: field2,
                generation: field3,
              });
            } else if (type === 1) {
              yield* addXrefEntry({
                type: "in-use",
                objectNumber: objNum,
                offset: field2,
                generation: field3,
              });
            } else if (type === 2) {
              yield* addXrefEntry({
                type: "compressed",
                objectNumber: objNum,
                objectStreamNumber: field2,
                indexInStream: field3,
              });
            }
            // Per ISO 32000-1 §7.5.8.3, unrecognized entry types are treated as null/ignored
          }
        }

        return stream.dict;
      });

    const parseClassicXrefAt = (
      offset: number,
    ): Effect.Effect<PdfDict, PdfParseError | PdfLimitError> =>
      Effect.gen(function* () {
        const lexer = new Lexer(bytes, offset);
        const xrefKw = yield* lexer.nextToken();
        if (xrefKw._tag !== "Keyword" || xrefKw.value !== "xref") {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Expected 'xref' keyword",
              offset: xrefKw.offset,
            }),
          );
        }

        while (true) {
          const peek = yield* lexer.peekToken();
          if (peek._tag === "Keyword" && peek.value === "trailer") {
            yield* lexer.nextToken();
            break;
          }
          const firstTok = yield* lexer.nextToken();
          if (firstTok._tag !== "Number" || !firstTok.isInteger || firstTok.value < 0) {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Expected subsection starting object number in xref table",
                offset: firstTok.offset,
              }),
            );
          }
          const countTok = yield* lexer.nextToken();
          if (countTok._tag !== "Number" || !countTok.isInteger || countTok.value < 0) {
            return yield* Effect.fail(
              new PdfParseError({
                message: "Expected subsection entry count in xref table",
                offset: countTok.offset,
              }),
            );
          }
          const firstObjNum = firstTok.value;
          const count = countTok.value;

          for (let i = 0; i < count; i++) {
            const offTok = yield* lexer.nextToken();
            const genTok = yield* lexer.nextToken();
            const flagTok = yield* lexer.nextToken();

            if (
              offTok._tag !== "Number" ||
              !offTok.isInteger ||
              offTok.value < 0 ||
              genTok._tag !== "Number" ||
              !genTok.isInteger ||
              genTok.value < 0 ||
              flagTok._tag !== "Keyword" ||
              (flagTok.value !== "n" && flagTok.value !== "f")
            ) {
              return yield* Effect.fail(
                new PdfParseError({
                  message: "Malformed xref table entry",
                  offset: offTok.offset,
                }),
              );
            }

            const objNum = firstObjNum + i;
            if (flagTok.value === "n") {
              yield* addXrefEntry({
                type: "in-use",
                objectNumber: objNum,
                offset: offTok.value,
                generation: genTok.value,
              });
            } else {
              yield* addXrefEntry({
                type: "free",
                objectNumber: objNum,
                nextFreeObject: offTok.value,
                generation: genTok.value,
              });
            }
          }
        }

        const trailerObj = yield* parseObjectFromLexer(lexer, limits.maxDepth, 0);
        if (!isPdfDict(trailerObj)) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Expected dictionary after 'trailer' keyword",
              offset: lexer.offset,
            }),
          );
        }
        return trailerObj;
      });

    // Follow xref chain (/Prev and hybrid /XRefStm), newest first
    const visitedXrefOffsets = new Set<number>();
    let currentXrefOffset: number | undefined = startXref;
    let combinedTrailer: PdfDict | undefined;

    while (currentXrefOffset !== undefined) {
      if (visitedXrefOffsets.has(currentXrefOffset)) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Cycle detected in xref /Prev chain at offset ${currentXrefOffset}`,
            offset: currentXrefOffset,
          }),
        );
      }
      if (currentXrefOffset < 0 || currentXrefOffset >= bytes.byteLength) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Xref offset ${currentXrefOffset} is out of bounds`,
            offset: currentXrefOffset,
          }),
        );
      }
      visitedXrefOffsets.add(currentXrefOffset);

      const probeLexer = new Lexer(bytes, currentXrefOffset);
      const firstToken = yield* probeLexer.peekToken();

      let sectionTrailer: PdfDict;
      if (firstToken._tag === "Keyword" && firstToken.value === "xref") {
        sectionTrailer = yield* parseClassicXrefAt(currentXrefOffset);

        // Hybrid-reference PDF: /XRefStm in classic trailer
        const xrefStmEntry = sectionTrailer.entries.get("XRefStm");
        if (
          xrefStmEntry !== undefined &&
          isPdfNumber(xrefStmEntry) &&
          Number.isInteger(xrefStmEntry.value) &&
          xrefStmEntry.value >= 0 &&
          !visitedXrefOffsets.has(xrefStmEntry.value)
        ) {
          visitedXrefOffsets.add(xrefStmEntry.value);
          yield* parseXrefStreamAt(xrefStmEntry.value);
        }
      } else if (firstToken._tag === "Number" && firstToken.isInteger && firstToken.value >= 0) {
        sectionTrailer = yield* parseXrefStreamAt(currentXrefOffset);
      } else {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Expected 'xref' table or cross-reference stream at offset ${currentXrefOffset}`,
            offset: firstToken.offset,
          }),
        );
      }

      combinedTrailer =
        combinedTrailer === undefined
          ? sectionTrailer
          : mergeTrailerFallback(combinedTrailer, sectionTrailer);

      const prevEntry = sectionTrailer.entries.get("Prev");
      if (prevEntry !== undefined) {
        if (!isPdfNumber(prevEntry) || !Number.isInteger(prevEntry.value) || prevEntry.value < 0) {
          return yield* Effect.fail(
            new PdfParseError({
              message: "Invalid /Prev offset in trailer dictionary",
              offset: currentXrefOffset,
            }),
          );
        }
        currentXrefOffset = prevEntry.value;
      } else {
        currentXrefOffset = undefined;
      }
    }

    if (combinedTrailer === undefined) {
      return yield* Effect.fail(
        new PdfParseError({
          message: "Failed to parse PDF trailer dictionary",
          offset: startXref,
        }),
      );
    }

    // Encryption handling before resolving general objects/streams
    const encryptEntry = combinedTrailer.entries.get("Encrypt");
    let securityCtx: Security.SecurityContext | undefined;
    let encryptObjNum: number | undefined;

    if (encryptEntry !== undefined && options?.ignoreEncryption !== true) {
      let encryptDict: PdfDict | undefined;
      if (isPdfDict(encryptEntry)) {
        encryptDict = encryptEntry;
      } else if (isPdfRef(encryptEntry)) {
        encryptObjNum = encryptEntry.objectNumber;
        const encXref = xrefEntries.get(encryptEntry.objectNumber);
        if (encXref !== undefined && encXref.type === "in-use") {
          const encObj = yield* parseIndirectObjectAt(
            encXref.offset,
            encryptEntry.objectNumber,
          ).pipe(Effect.option);
          if (encObj._tag === "Some" && isPdfDict(encObj.value.object)) {
            encryptDict = encObj.value.object;
            parsedObjects.set(encObj.value.objectNumber, encObj.value.object);
            parsedGenerations.set(encObj.value.objectNumber, encObj.value.generation);
          }
        }
      }

      if (encryptDict === undefined) {
        return yield* Effect.fail(
          new PdfEncryptedError({
            message: "Encrypted PDF has an unresolvable /Encrypt dictionary",
          }),
        );
      }

      const fileId = extractTrailerFileId(combinedTrailer);
      securityCtx = yield* Security.authenticateEncryptDict(
        encryptDict,
        fileId,
        options?.password ?? "",
      );
    }

    // Parse all in-use indirect objects
    const compressedByStream = new Map<
      number,
      Array<{ readonly objectNumber: number; readonly indexInStream: number }>
    >();

    for (const entry of xrefEntries.values()) {
      if (entry.type === "in-use") {
        if (!parsedObjects.has(entry.objectNumber)) {
          const parsed = yield* parseIndirectObjectAt(entry.offset, entry.objectNumber);
          parsedObjects.set(entry.objectNumber, parsed.object);
          parsedGenerations.set(entry.objectNumber, parsed.generation);
        }
      } else if (entry.type === "compressed") {
        const list = compressedByStream.get(entry.objectStreamNumber) ?? [];
        list.push({
          objectNumber: entry.objectNumber,
          indexInStream: entry.indexInStream,
        });
        compressedByStream.set(entry.objectStreamNumber, list);
      }
    }

    // Decrypt all non-/Encrypt indirect objects before unpacking ObjStm streams
    if (securityCtx !== undefined) {
      for (const [objNum, obj] of parsedObjects) {
        if (encryptObjNum !== undefined && objNum === encryptObjNum) {
          continue;
        }
        const gen = parsedGenerations.get(objNum) ?? 0;
        const decrypted = yield* Security.decryptPdfObject(securityCtx, objNum, gen, obj);
        parsedObjects.set(objNum, decrypted);
      }
    }

    // Unpack compressed objects from /Type /ObjStm streams
    for (const [objStmNum, targets] of compressedByStream) {
      const stmObj = parsedObjects.get(objStmNum);
      if (stmObj === undefined || !isPdfStream(stmObj)) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Object stream ${objStmNum} not found or is not a stream`,
            objectNumber: objStmNum,
          }),
        );
      }

      const typeEntry = stmObj.dict.entries.get("Type");
      if (typeEntry !== undefined && (!isPdfName(typeEntry) || typeEntry.value !== "ObjStm")) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Object ${objStmNum} referenced as ObjStm does not have /Type /ObjStm`,
            objectNumber: objStmNum,
          }),
        );
      }

      const nEntry = stmObj.dict.entries.get("N");
      const firstEntry = stmObj.dict.entries.get("First");
      if (
        nEntry === undefined ||
        !isPdfNumber(nEntry) ||
        !Number.isInteger(nEntry.value) ||
        nEntry.value < 0 ||
        firstEntry === undefined ||
        !isPdfNumber(firstEntry) ||
        !Number.isInteger(firstEntry.value) ||
        firstEntry.value < 0
      ) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Object stream ${objStmNum} missing valid /N or /First`,
            objectNumber: objStmNum,
          }),
        );
      }

      const decoded = yield* decodePdfStream(stmObj);
      if (firstEntry.value > decoded.byteLength) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Object stream ${objStmNum} /First (${firstEntry.value}) exceeds decoded stream length (${decoded.byteLength})`,
            objectNumber: objStmNum,
          }),
        );
      }

      const headerLexer = new Lexer(decoded, 0);
      const headerPairs: Array<{ readonly objNum: number; readonly relOffset: number }> = [];
      for (let i = 0; i < nEntry.value; i++) {
        const numTok = yield* headerLexer.nextToken();
        const offTok = yield* headerLexer.nextToken();
        if (
          numTok._tag !== "Number" ||
          !numTok.isInteger ||
          numTok.value < 0 ||
          offTok._tag !== "Number" ||
          !offTok.isInteger ||
          offTok.value < 0
        ) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Malformed header entry ${i} in object stream ${objStmNum}`,
              objectNumber: objStmNum,
            }),
          );
        }
        headerPairs.push({ objNum: numTok.value, relOffset: offTok.value });
      }

      const objLexer = new Lexer(decoded, 0);
      for (const target of targets) {
        const pair = headerPairs[target.indexInStream];
        if (pair === undefined) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Object index ${target.indexInStream} out of range in object stream ${objStmNum}`,
              objectNumber: target.objectNumber,
            }),
          );
        }
        const absOffset = firstEntry.value + pair.relOffset;
        if (absOffset >= decoded.byteLength) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Object offset ${absOffset} out of range in object stream ${objStmNum}`,
              objectNumber: target.objectNumber,
            }),
          );
        }
        objLexer.seek(absOffset);
        const obj = yield* parseObjectFromLexer(objLexer, limits.maxDepth, 0);
        parsedObjects.set(target.objectNumber, obj);
        parsedGenerations.set(target.objectNumber, 0);
      }
    }

    const getObject = (ref: PdfRef): PdfObject | undefined => {
      const gen = parsedGenerations.get(ref.objectNumber);
      if (gen !== undefined && gen !== ref.generation) {
        return undefined;
      }
      return parsedObjects.get(ref.objectNumber);
    };

    const resolve = (obj: PdfObject | undefined): PdfObject | undefined => {
      let current = obj;
      const seen = new Set<number>();
      while (current !== undefined && isPdfRef(current)) {
        if (seen.has(current.objectNumber)) {
          return undefined;
        }
        seen.add(current.objectNumber);
        current = getObject(current);
      }
      return current;
    };

    return {
      version,
      objects: parsedObjects,
      generations: parsedGenerations,
      trailer: combinedTrailer,
      startXref,
      xrefEntries,
      getObject,
      resolve,
    };
  });
