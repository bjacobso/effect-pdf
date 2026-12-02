import { Effect } from "effect";
import { getCrypto } from "./Crypto.js";
import { PdfCompressionError, PdfEncryptedError } from "./Diagnostic.js";
import {
  type PdfDict,
  type PdfObject,
  type PdfRef,
  type PdfStream,
  pdfArray,
  pdfDict,
  pdfHexString,
  pdfName,
  pdfNumber,
  pdfRef,
  pdfStream,
} from "./Object.js";
import * as Security from "./Security.js";

const textEncoder = new TextEncoder();

const HEX_CHARS = "0123456789ABCDEF";

const DELIMITER_BYTES = new Set<number>([
  0x28, // (
  0x29, // )
  0x3c, // <
  0x3e, // >
  0x5b, // [
  0x5d, // ]
  0x7b, // {
  0x7d, // }
  0x2f, // /
  0x25, // %
]);

export interface IndirectObject {
  readonly objectNumber: number;
  readonly generation: number;
  readonly object: PdfObject;
}

export type CompressFn = (data: Uint8Array) => Effect.Effect<Uint8Array, PdfCompressionError>;

export interface WritePdfOptions {
  readonly version?: string | undefined;
  readonly rootRef: PdfRef;
  readonly infoRef?: PdfRef | undefined;
  readonly id?: readonly [Uint8Array, Uint8Array] | undefined;
  readonly useObjectStreams?: boolean | undefined;
  readonly compress?: CompressFn | undefined;
  readonly encryption?: Security.EncryptionOptions | undefined;
}

export interface IncrementalUpdateOptions {
  readonly rootRef: PdfRef;
  readonly size: number;
  readonly infoRef?: PdfRef | undefined;
  readonly id?: readonly [Uint8Array, Uint8Array] | undefined;
  readonly deletedObjectNumbers?: ReadonlyArray<number> | undefined;
}

const concatBytes = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
};

const formatPdfNumber = (value: number): string => {
  if (!Number.isFinite(value) || value === 0) {
    return "0";
  }

  const raw = String(value);
  const expIndex = raw.search(/[eE]/);
  if (expIndex === -1) {
    return raw;
  }

  const negative = raw.startsWith("-");
  const mantissa = raw.slice(negative ? 1 : 0, expIndex);
  const exponent = Number.parseInt(raw.slice(expIndex + 1), 10);
  const dotIndex = mantissa.indexOf(".");
  const digits =
    dotIndex === -1 ? mantissa : mantissa.slice(0, dotIndex) + mantissa.slice(dotIndex + 1);
  const decimalPos = (dotIndex === -1 ? mantissa.length : dotIndex) + exponent;

  let formatted: string;
  if (decimalPos <= 0) {
    formatted = `0.${"0".repeat(-decimalPos)}${digits}`;
  } else if (decimalPos >= digits.length) {
    formatted = `${digits}${"0".repeat(decimalPos - digits.length)}`;
  } else {
    formatted = `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }

  if (formatted.includes(".")) {
    formatted = formatted.replace(/\.?0+$/, "");
  }

  return negative ? `-${formatted}` : formatted;
};

const formatPdfName = (value: string): string => {
  const bytes = textEncoder.encode(value);
  let out = "/";
  for (const b of bytes) {
    if (b < 0x21 || b > 0x7e || b === 0x23 || DELIMITER_BYTES.has(b)) {
      out += `#${HEX_CHARS[(b >> 4) & 0x0f]}${HEX_CHARS[b & 0x0f]}`;
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
};

const stringToPdfBytes = (value: string): Uint8Array => {
  let needsUtf16Be = false;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0xff) {
      needsUtf16Be = true;
      break;
    }
  }

  if (!needsUtf16Be) {
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      bytes[i] = value.charCodeAt(i);
    }
    return bytes;
  }

  // UTF-16BE with BOM (ISO 32000-1 §7.9.2.2)
  const bytes = new Uint8Array(2 + value.length * 2);
  bytes[0] = 0xfe;
  bytes[1] = 0xff;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    bytes[2 + i * 2] = (code >> 8) & 0xff;
    bytes[2 + i * 2 + 1] = code & 0xff;
  }
  return bytes;
};

const formatPdfString = (value: string): string => {
  const bytes = stringToPdfBytes(value);
  let out = "(";
  for (const b of bytes) {
    switch (b) {
      case 0x5c: // \
        out += "\\\\";
        break;
      case 0x28: // (
        out += "\\(";
        break;
      case 0x29: // )
        out += "\\)";
        break;
      case 0x0a: // \n
        out += "\\n";
        break;
      case 0x0d: // \r
        out += "\\r";
        break;
      case 0x09: // \t
        out += "\\t";
        break;
      default:
        if (b < 0x20 || b >= 0x7f) {
          out += `\\${b.toString(8).padStart(3, "0")}`;
        } else {
          out += String.fromCharCode(b);
        }
        break;
    }
  }
  out += ")";
  return out;
};

const formatPdfHexString = (bytes: Uint8Array): string => {
  let out = "<";
  for (const b of bytes) {
    out += HEX_CHARS[(b >> 4) & 0x0f]! + HEX_CHARS[b & 0x0f]!;
  }
  out += ">";
  return out;
};

const writeDictChunks = (
  dict: PdfDict,
  chunks: Array<Uint8Array>,
  lengthOverride?: number,
): void => {
  chunks.push(textEncoder.encode("<<"));
  let wroteLength = false;
  let hasEntries = false;

  for (const [key, val] of dict.entries) {
    hasEntries = true;
    chunks.push(textEncoder.encode(` ${formatPdfName(key)} `));
    if (lengthOverride !== undefined && key === "Length") {
      wroteLength = true;
      chunks.push(textEncoder.encode(String(lengthOverride)));
    } else {
      writeObjectChunks(val, chunks);
    }
  }

  if (lengthOverride !== undefined && !wroteLength) {
    hasEntries = true;
    chunks.push(textEncoder.encode(` /Length ${lengthOverride}`));
  }

  chunks.push(textEncoder.encode(hasEntries ? " >>" : ">>"));
};

const writeStreamChunks = (stream: PdfStream, chunks: Array<Uint8Array>): void => {
  writeDictChunks(stream.dict, chunks, stream.data.byteLength);
  chunks.push(textEncoder.encode("\nstream\n"));
  chunks.push(stream.data);
  chunks.push(textEncoder.encode("\nendstream"));
};

const writeObjectChunks = (obj: PdfObject, chunks: Array<Uint8Array>): void => {
  switch (obj._tag) {
    case "PdfNull":
      chunks.push(textEncoder.encode("null"));
      break;
    case "PdfBool":
      chunks.push(textEncoder.encode(obj.value ? "true" : "false"));
      break;
    case "PdfNumber":
      chunks.push(textEncoder.encode(formatPdfNumber(obj.value)));
      break;
    case "PdfName":
      chunks.push(textEncoder.encode(formatPdfName(obj.value)));
      break;
    case "PdfString":
      chunks.push(textEncoder.encode(formatPdfString(obj.value)));
      break;
    case "PdfHexString":
      chunks.push(textEncoder.encode(formatPdfHexString(obj.bytes)));
      break;
    case "PdfArray": {
      if (obj.items.length === 0) {
        chunks.push(textEncoder.encode("[]"));
        break;
      }
      chunks.push(textEncoder.encode("["));
      for (let i = 0; i < obj.items.length; i++) {
        if (i > 0) {
          chunks.push(textEncoder.encode(" "));
        }
        writeObjectChunks(obj.items[i]!, chunks);
      }
      chunks.push(textEncoder.encode("]"));
      break;
    }
    case "PdfDict":
      writeDictChunks(obj, chunks);
      break;
    case "PdfStream":
      writeStreamChunks(obj, chunks);
      break;
    case "PdfRef":
      chunks.push(textEncoder.encode(`${obj.objectNumber} ${obj.generation} R`));
      break;
  }
};

export const serializeObject = (obj: PdfObject): Uint8Array => {
  const chunks: Array<Uint8Array> = [];
  writeObjectChunks(obj, chunks);
  return concatBytes(chunks);
};

const deflateCompress: CompressFn = (data) =>
  Effect.tryPromise({
    try: async () => {
      const stream = new CompressionStream("deflate");
      const writer = stream.writable.getWriter();
      const writePromise = writer.write(new Uint8Array(data)).then(() => writer.close());
      const reader = stream.readable.getReader();
      const chunks: Array<Uint8Array> = [];
      for (;;) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        chunks.push(result.value);
      }
      await writePromise;
      return concatBytes(chunks);
    },
    catch: (cause) =>
      new PdfCompressionError({
        message: `FlateDecode compression failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        filter: "FlateDecode",
        cause,
      }),
  });

interface ClassicXrefEntry {
  readonly objectNumber: number;
  readonly offset: number;
  readonly generation: number;
  readonly inUse: boolean;
}

interface XrefSubsection<T extends { readonly objectNumber: number }> {
  readonly start: number;
  readonly entries: ReadonlyArray<T>;
}

const groupSubsections = <T extends { readonly objectNumber: number }>(
  entries: ReadonlyArray<T>,
): ReadonlyArray<XrefSubsection<T>> => {
  if (entries.length === 0) {
    return [];
  }
  const sorted = [...entries].sort((a, b) => a.objectNumber - b.objectNumber);
  const subsections: Array<XrefSubsection<T>> = [];
  let currentStart = sorted[0]!.objectNumber;
  let currentEntries: Array<T> = [sorted[0]!];

  for (let i = 1; i < sorted.length; i++) {
    const entry = sorted[i]!;
    const prev = sorted[i - 1]!;
    if (entry.objectNumber === prev.objectNumber + 1) {
      currentEntries.push(entry);
    } else {
      subsections.push({ start: currentStart, entries: currentEntries });
      currentStart = entry.objectNumber;
      currentEntries = [entry];
    }
  }
  subsections.push({ start: currentStart, entries: currentEntries });
  return subsections;
};

const formatClassicXrefEntry = (entry: ClassicXrefEntry): string => {
  const offsetStr = String(entry.offset).padStart(10, "0");
  const genStr = String(entry.generation).padStart(5, "0");
  const flag = entry.inUse ? "n" : "f";
  return `${offsetStr} ${genStr} ${flag} \n`;
};

const buildTrailerDict = (params: {
  readonly size: number;
  readonly rootRef: PdfRef;
  readonly infoRef?: PdfRef | undefined;
  readonly encryptRef?: PdfRef | undefined;
  readonly id?: readonly [Uint8Array, Uint8Array] | undefined;
  readonly prev?: number | undefined;
}): PdfDict => {
  const entries: Array<readonly [string, PdfObject]> = [
    ["Size", pdfNumber(params.size)],
    ["Root", params.rootRef],
  ];
  if (params.infoRef !== undefined) {
    entries.push(["Info", params.infoRef]);
  }
  if (params.encryptRef !== undefined) {
    entries.push(["Encrypt", params.encryptRef]);
  }
  if (params.id !== undefined) {
    entries.push(["ID", pdfArray([pdfHexString(params.id[0]), pdfHexString(params.id[1])])]);
  }
  if (params.prev !== undefined) {
    entries.push(["Prev", pdfNumber(params.prev)]);
  }
  return pdfDict(entries);
};

const makeHeaderChunks = (version: string): ReadonlyArray<Uint8Array> => [
  textEncoder.encode(`%PDF-${version}\n`),
  // Binary comment marker (ISO 32000-1 §7.5.2)
  new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]),
];

const writeClassicPdf = (
  objects: ReadonlyArray<IndirectObject>,
  options: WritePdfOptions,
  encryptRef?: PdfRef,
): Uint8Array => {
  const chunks: Array<Uint8Array> = [];
  let cursor = 0;

  const pushBytes = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    cursor += bytes.byteLength;
  };

  const pushAscii = (text: string): void => {
    pushBytes(textEncoder.encode(text));
  };

  for (const chunk of makeHeaderChunks(options.version ?? "1.7")) {
    pushBytes(chunk);
  }

  const sortedObjects = [...objects].sort((a, b) => a.objectNumber - b.objectNumber);
  const xrefEntries: Array<ClassicXrefEntry> = [
    { objectNumber: 0, offset: 0, generation: 65535, inUse: false },
  ];

  let maxObjectNumber = 0;
  for (const item of sortedObjects) {
    const offset = cursor;
    pushAscii(`${item.objectNumber} ${item.generation} obj\n`);
    pushBytes(serializeObject(item.object));
    pushAscii("\nendobj\n");

    xrefEntries.push({
      objectNumber: item.objectNumber,
      offset,
      generation: item.generation,
      inUse: true,
    });
    if (item.objectNumber > maxObjectNumber) {
      maxObjectNumber = item.objectNumber;
    }
  }

  const xrefOffset = cursor;
  const subsections = groupSubsections(xrefEntries);
  pushAscii("xref\n");
  for (const sub of subsections) {
    pushAscii(`${sub.start} ${sub.entries.length}\n`);
    for (const entry of sub.entries) {
      pushAscii(formatClassicXrefEntry(entry));
    }
  }

  const size = maxObjectNumber + 1;
  const trailer = buildTrailerDict({
    size,
    rootRef: options.rootRef,
    infoRef: options.infoRef,
    encryptRef,
    id: options.id,
  });

  pushAscii("trailer\n");
  pushBytes(serializeObject(trailer));
  pushAscii(`\nstartxref\n${xrefOffset}\n%%EOF\n`);

  return concatBytes(chunks);
};

interface XrefStreamEntry {
  readonly objectNumber: number;
  readonly type: 0 | 1 | 2;
  readonly field2: number;
  readonly field3: number;
}

const bytesNeededForUint = (value: number): number => {
  if (value <= 0xff) {
    return 1;
  }
  if (value <= 0xffff) {
    return 2;
  }
  if (value <= 0xffffff) {
    return 3;
  }
  if (value <= 0xffffffff) {
    return 4;
  }
  let bytes = 4;
  let remaining = Math.floor(value / 0x100000000);
  while (remaining > 0) {
    bytes += 1;
    remaining = Math.floor(remaining / 256);
  }
  return bytes;
};

const writeBigEndianUint = (
  target: Uint8Array,
  offset: number,
  width: number,
  value: number,
): void => {
  let remaining = value;
  for (let i = width - 1; i >= 0; i--) {
    target[offset + i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
};

const MAX_OBJECTS_PER_OBJSTM = 100;

const writeObjectStreamPdf = (
  objects: ReadonlyArray<IndirectObject>,
  options: WritePdfOptions,
): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.gen(function* () {
    const compress = options.compress ?? deflateCompress;
    const chunks: Array<Uint8Array> = [];
    let cursor = 0;

    const pushBytes = (bytes: Uint8Array): void => {
      chunks.push(bytes);
      cursor += bytes.byteLength;
    };

    const pushAscii = (text: string): void => {
      pushBytes(textEncoder.encode(text));
    };

    for (const chunk of makeHeaderChunks(options.version ?? "1.7")) {
      pushBytes(chunk);
    }

    const sortedObjects = [...objects].sort((a, b) => a.objectNumber - b.objectNumber);
    let maxObjectNumber = 0;
    for (const item of sortedObjects) {
      if (item.objectNumber > maxObjectNumber) {
        maxObjectNumber = item.objectNumber;
      }
    }

    const regularObjects: Array<IndirectObject> = [];
    const compressibleObjects: Array<IndirectObject> = [];

    for (const item of sortedObjects) {
      // ISO 32000-1 §7.5.7: streams and generation != 0 cannot be stored in object streams.
      if (item.object._tag === "PdfStream" || item.generation !== 0) {
        regularObjects.push(item);
      } else {
        compressibleObjects.push(item);
      }
    }

    const xrefEntries: Array<XrefStreamEntry> = [
      { objectNumber: 0, type: 0, field2: 0, field3: 65535 },
    ];

    for (const item of regularObjects) {
      const offset = cursor;
      pushAscii(`${item.objectNumber} ${item.generation} obj\n`);
      pushBytes(serializeObject(item.object));
      pushAscii("\nendobj\n");
      xrefEntries.push({
        objectNumber: item.objectNumber,
        type: 1,
        field2: offset,
        field3: item.generation,
      });
    }

    let nextObjNum = maxObjectNumber + 1;

    for (let start = 0; start < compressibleObjects.length; start += MAX_OBJECTS_PER_OBJSTM) {
      const batch = compressibleObjects.slice(start, start + MAX_OBJECTS_PER_OBJSTM);
      const objStmNum = nextObjNum;
      nextObjNum += 1;

      const bodyParts: Array<Uint8Array> = [];
      const headerParts: Array<string> = [];
      let relativeOffset = 0;

      for (let i = 0; i < batch.length; i++) {
        const item = batch[i]!;
        const serialized = serializeObject(item.object);
        headerParts.push(`${item.objectNumber} ${relativeOffset}`);
        bodyParts.push(serialized);
        bodyParts.push(textEncoder.encode("\n"));
        relativeOffset += serialized.byteLength + 1;

        xrefEntries.push({
          objectNumber: item.objectNumber,
          type: 2,
          field2: objStmNum,
          field3: i,
        });
      }

      const headerBytes = textEncoder.encode(`${headerParts.join(" ")}\n`);
      const rawObjStmData = concatBytes([headerBytes, ...bodyParts]);
      const compressedObjStmData = yield* compress(rawObjStmData);

      const objStmStream = pdfStream(
        pdfDict([
          ["Type", pdfName("ObjStm")],
          ["N", pdfNumber(batch.length)],
          ["First", pdfNumber(headerBytes.byteLength)],
          ["Filter", pdfName("FlateDecode")],
          ["Length", pdfNumber(compressedObjStmData.byteLength)],
        ]),
        compressedObjStmData,
      );

      const objStmOffset = cursor;
      pushAscii(`${objStmNum} 0 obj\n`);
      pushBytes(serializeObject(objStmStream));
      pushAscii("\nendobj\n");

      xrefEntries.push({
        objectNumber: objStmNum,
        type: 1,
        field2: objStmOffset,
        field3: 0,
      });
    }

    const xrefObjNum = nextObjNum;
    const size = xrefObjNum + 1;
    const xrefOffset = cursor;

    xrefEntries.push({
      objectNumber: xrefObjNum,
      type: 1,
      field2: xrefOffset,
      field3: 0,
    });

    const subsections = groupSubsections(xrefEntries);

    let maxField2 = 0;
    let maxField3 = 0;
    for (const sub of subsections) {
      for (const entry of sub.entries) {
        if (entry.field2 > maxField2) {
          maxField2 = entry.field2;
        }
        if (entry.field3 > maxField3) {
          maxField3 = entry.field3;
        }
      }
    }

    const w1 = 1;
    const w2 = bytesNeededForUint(maxField2);
    const w3 = bytesNeededForUint(maxField3);
    const entryWidth = w1 + w2 + w3;

    let totalEntries = 0;
    const indexItems: Array<PdfObject> = [];
    for (const sub of subsections) {
      totalEntries += sub.entries.length;
      indexItems.push(pdfNumber(sub.start), pdfNumber(sub.entries.length));
    }

    const rawXrefData = new Uint8Array(totalEntries * entryWidth);
    let writePos = 0;
    for (const sub of subsections) {
      for (const entry of sub.entries) {
        writeBigEndianUint(rawXrefData, writePos, w1, entry.type);
        writeBigEndianUint(rawXrefData, writePos + w1, w2, entry.field2);
        writeBigEndianUint(rawXrefData, writePos + w1 + w2, w3, entry.field3);
        writePos += entryWidth;
      }
    }

    const compressedXrefData = yield* compress(rawXrefData);

    const xrefDictEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("XRef")],
      ["Size", pdfNumber(size)],
      ["W", pdfArray([pdfNumber(w1), pdfNumber(w2), pdfNumber(w3)])],
      ["Index", pdfArray(indexItems)],
      ["Root", options.rootRef],
    ];
    if (options.infoRef !== undefined) {
      xrefDictEntries.push(["Info", options.infoRef]);
    }
    if (options.id !== undefined) {
      xrefDictEntries.push([
        "ID",
        pdfArray([pdfHexString(options.id[0]), pdfHexString(options.id[1])]),
      ]);
    }
    xrefDictEntries.push(
      ["Filter", pdfName("FlateDecode")],
      ["Length", pdfNumber(compressedXrefData.byteLength)],
    );

    const xrefStream = pdfStream(pdfDict(xrefDictEntries), compressedXrefData);

    pushAscii(`${xrefObjNum} 0 obj\n`);
    pushBytes(serializeObject(xrefStream));
    pushAscii(`\nendobj\nstartxref\n${xrefOffset}\n%%EOF\n`);

    return concatBytes(chunks);
  });

export const writePdf = (
  objects: ReadonlyArray<IndirectObject>,
  options: WritePdfOptions,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfEncryptedError> => {
  if (options.encryption !== undefined) {
    const encryptionOptions = options.encryption;
    return Effect.gen(function* () {
      const crypto = yield* getCrypto;
      const resolvedId: readonly [Uint8Array, Uint8Array] =
        options.id ?? (yield* crypto.randomBytes(16).pipe(Effect.map((id) => [id, id] as const)));
      const secCtx = yield* Security.createSecurityContext(encryptionOptions, resolvedId[0]);

      let maxObjectNumber = Math.max(
        options.rootRef.objectNumber,
        options.infoRef?.objectNumber ?? 0,
      );
      for (const item of objects) {
        if (item.objectNumber > maxObjectNumber) {
          maxObjectNumber = item.objectNumber;
        }
      }
      const encryptObjNum = maxObjectNumber + 1;
      const encryptRef = pdfRef(encryptObjNum, 0);

      const encryptedObjects: Array<IndirectObject> = [];
      for (const item of objects) {
        const encryptedObj = yield* Security.encryptPdfObject(
          secCtx,
          item.objectNumber,
          item.generation,
          item.object,
        );
        encryptedObjects.push({
          objectNumber: item.objectNumber,
          generation: item.generation,
          object: encryptedObj,
        });
      }
      encryptedObjects.push({
        objectNumber: encryptObjNum,
        generation: 0,
        object: secCtx.encryptDict,
      });

      return writeClassicPdf(
        encryptedObjects,
        {
          ...options,
          id: resolvedId,
        },
        encryptRef,
      );
    });
  }
  return options.useObjectStreams
    ? writeObjectStreamPdf(objects, options)
    : Effect.sync(() => writeClassicPdf(objects, options));
};

export const writeIncrementalUpdate = (
  basePdf: Uint8Array,
  prevStartXref: number,
  updatedObjects: ReadonlyArray<IndirectObject>,
  options: IncrementalUpdateOptions,
): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.sync(() => {
    const chunks: Array<Uint8Array> = [];
    let cursor = 0;

    const pushBytes = (bytes: Uint8Array): void => {
      chunks.push(bytes);
      cursor += bytes.byteLength;
    };

    const pushAscii = (text: string): void => {
      pushBytes(textEncoder.encode(text));
    };

    pushBytes(basePdf);
    if (basePdf.byteLength > 0 && basePdf[basePdf.byteLength - 1] !== 0x0a) {
      pushAscii("\n");
    }

    const sortedObjects = [...updatedObjects].sort((a, b) => a.objectNumber - b.objectNumber);
    const updatedNumbers = new Set<number>();
    const xrefEntries: Array<ClassicXrefEntry> = [];
    let maxObjectNumber = 0;

    for (const item of sortedObjects) {
      const offset = cursor;
      pushAscii(`${item.objectNumber} ${item.generation} obj\n`);
      pushBytes(serializeObject(item.object));
      pushAscii("\nendobj\n");

      updatedNumbers.add(item.objectNumber);
      xrefEntries.push({
        objectNumber: item.objectNumber,
        offset,
        generation: item.generation,
        inUse: true,
      });
      if (item.objectNumber > maxObjectNumber) {
        maxObjectNumber = item.objectNumber;
      }
    }

    if (options.deletedObjectNumbers !== undefined) {
      const seenDeleted = new Set<number>();
      for (const objNum of options.deletedObjectNumbers) {
        if (objNum <= 0 || updatedNumbers.has(objNum) || seenDeleted.has(objNum)) {
          continue;
        }
        seenDeleted.add(objNum);
        xrefEntries.push({
          objectNumber: objNum,
          offset: 0,
          generation: 65535,
          inUse: false,
        });
        if (objNum > maxObjectNumber) {
          maxObjectNumber = objNum;
        }
      }
    }

    const xrefOffset = cursor;
    const subsections = groupSubsections(xrefEntries);
    pushAscii("xref\n");
    if (subsections.length === 0) {
      pushAscii("0 0\n");
    } else {
      for (const sub of subsections) {
        pushAscii(`${sub.start} ${sub.entries.length}\n`);
        for (const entry of sub.entries) {
          pushAscii(formatClassicXrefEntry(entry));
        }
      }
    }

    const effectiveSize = Math.max(options.size, maxObjectNumber + 1);
    const trailer = buildTrailerDict({
      size: effectiveSize,
      rootRef: options.rootRef,
      infoRef: options.infoRef,
      id: options.id,
      prev: prevStartXref,
    });

    pushAscii("trailer\n");
    pushBytes(serializeObject(trailer));
    pushAscii(`\nstartxref\n${xrefOffset}\n%%EOF\n`);

    return concatBytes(chunks);
  });
