import { Effect, Function as Fn, Pipeable } from "effect";
import { PdfLimitError } from "./Diagnostic.js";

export const TypeId: unique symbol = Symbol.for("effect-pdf/Document");
export type TypeId = typeof TypeId;

export interface PdfPageSpec {
  readonly width: number;
  readonly height: number;
}

export interface PdfMetadata {
  readonly title?: string | undefined;
  readonly author?: string | undefined;
  readonly subject?: string | undefined;
  readonly creator?: string | undefined;
  readonly producer?: string | undefined;
}

export interface CreateDocumentOptions {
  readonly pages?: ReadonlyArray<PdfPageSpec> | undefined;
  readonly metadata?: PdfMetadata | undefined;
}

export interface SaveOptions {
  readonly maxBytes?: number | undefined;
}

export const LETTER_PAGE: PdfPageSpec = { width: 612, height: 792 };

export interface PdfDocument extends Pipeable.Pipeable {
  readonly [TypeId]: TypeId;
  readonly version: "1.7";
  readonly pages: ReadonlyArray<PdfPageSpec>;
  readonly metadata: PdfMetadata;
}

const DocumentProto: Pipeable.Pipeable = {
  pipe() {
    return Pipeable.pipeArguments(this, arguments);
  },
};

const makeDocument = (pages: ReadonlyArray<PdfPageSpec>, metadata: PdfMetadata): PdfDocument =>
  Object.assign(Object.create(DocumentProto) as Pipeable.Pipeable, {
    [TypeId]: TypeId as TypeId,
    version: "1.7" as const,
    pages: [...pages],
    metadata: { ...metadata },
  });

export const isPdfDocument = (value: unknown): value is PdfDocument =>
  typeof value === "object" && value !== null && TypeId in value;

export const create = (options?: CreateDocumentOptions): Effect.Effect<PdfDocument> =>
  Effect.sync(() =>
    makeDocument(options?.pages ?? [LETTER_PAGE], {
      producer: "effect-pdf",
      ...options?.metadata,
    }),
  );

export const addPage: {
  (page?: PdfPageSpec): (self: PdfDocument) => PdfDocument;
  (self: PdfDocument, page?: PdfPageSpec): PdfDocument;
} = Fn.dual(
  (args) => isPdfDocument(args[0]),
  (self: PdfDocument, page: PdfPageSpec = LETTER_PAGE): PdfDocument =>
    makeDocument([...self.pages, page], self.metadata),
);

export const setMetadata: {
  (metadata: PdfMetadata): (self: PdfDocument) => PdfDocument;
  (self: PdfDocument, metadata: PdfMetadata): PdfDocument;
} = Fn.dual(2, (self: PdfDocument, metadata: PdfMetadata): PdfDocument =>
  makeDocument(self.pages, { ...self.metadata, ...metadata }),
);

const textEncoder = new TextEncoder();

const escapePdfLiteral = (value: string): string =>
  value
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n");

const formatNumber = (value: number): string => {
  if (Number.isInteger(value)) {
    return String(value);
  }
  return Number(value.toFixed(6)).toString();
};

const serializeMetadataEntries = (metadata: PdfMetadata): ReadonlyArray<string> => {
  const pairs: Array<readonly [string, string | undefined]> = [
    ["Title", metadata.title],
    ["Author", metadata.author],
    ["Subject", metadata.subject],
    ["Creator", metadata.creator],
    ["Producer", metadata.producer],
  ];
  const entries: Array<string> = [];
  for (const [key, value] of pairs) {
    if (value !== undefined) {
      entries.push(`/${key} (${escapePdfLiteral(value)})`);
    }
  }
  return entries;
};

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

const serializeDocument = (doc: PdfDocument): Uint8Array => {
  const chunks: Array<Uint8Array> = [];
  let cursor = 0;

  const pushBytes = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    cursor += bytes.byteLength;
  };

  const pushAscii = (text: string): void => {
    pushBytes(textEncoder.encode(text));
  };

  // PDF 1.7 header + binary comment marker (ISO 32000-1 §7.5.2)
  pushBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]));
  pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

  const metadataEntries = serializeMetadataEntries(doc.metadata);
  const hasInfo = metadataEntries.length > 0;
  const infoObjectNumber = hasInfo ? 3 : undefined;
  const firstPageObjectNumber = hasInfo ? 4 : 3;

  const pageRefs = doc.pages.map((_, idx) => `${firstPageObjectNumber + idx} 0 R`);

  const offsets: Array<number> = [];
  const writeIndirectObject = (objectNumber: number, body: string): void => {
    offsets[objectNumber] = cursor;
    pushAscii(`${objectNumber} 0 obj\n${body}\nendobj\n`);
  };

  // 1: Catalog
  writeIndirectObject(1, "<< /Type /Catalog /Pages 2 0 R >>");

  // 2: Pages tree
  writeIndirectObject(
    2,
    `<< /Type /Pages /Kids [${pageRefs.join(" ")}] /Count ${doc.pages.length} >>`,
  );

  // 3 (optional): Info dictionary
  if (infoObjectNumber !== undefined) {
    writeIndirectObject(infoObjectNumber, `<< ${metadataEntries.join(" ")} >>`);
  }

  // Page objects
  for (let i = 0; i < doc.pages.length; i++) {
    const page = doc.pages[i]!;
    const objectNumber = firstPageObjectNumber + i;
    const mediaBox = `[0 0 ${formatNumber(page.width)} ${formatNumber(page.height)}]`;
    writeIndirectObject(objectNumber, `<< /Type /Page /Parent 2 0 R /MediaBox ${mediaBox} >>`);
  }

  const totalObjects = firstPageObjectNumber + doc.pages.length;
  const xrefOffset = cursor;

  pushAscii(`xref\n0 ${totalObjects}\n`);
  pushAscii("0000000000 65535 f \n");
  for (let objNum = 1; objNum < totalObjects; objNum++) {
    const objOffset = offsets[objNum] ?? 0;
    pushAscii(`${String(objOffset).padStart(10, "0")} 00000 n \n`);
  }

  const infoRef = infoObjectNumber !== undefined ? ` /Info ${infoObjectNumber} 0 R` : "";
  pushAscii(
    `trailer\n<< /Size ${totalObjects} /Root 1 0 R${infoRef} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  return concatBytes(chunks);
};

export const save: {
  (options?: SaveOptions): (self: PdfDocument) => Effect.Effect<Uint8Array, PdfLimitError>;
  (self: PdfDocument, options?: SaveOptions): Effect.Effect<Uint8Array, PdfLimitError>;
} = Fn.dual(
  (args) => isPdfDocument(args[0]),
  (self: PdfDocument, options?: SaveOptions): Effect.Effect<Uint8Array, PdfLimitError> =>
    Effect.suspend(() => {
      const bytes = serializeDocument(self);
      const maxBytes = options?.maxBytes;
      if (maxBytes !== undefined && bytes.byteLength > maxBytes) {
        return Effect.fail(
          new PdfLimitError({
            message: `Serialized PDF (${bytes.byteLength} bytes) exceeds maxBytes limit (${maxBytes})`,
            limit: "maxBytes",
            actual: bytes.byteLength,
            max: maxBytes,
          }),
        );
      }
      return Effect.succeed(bytes);
    }),
);
