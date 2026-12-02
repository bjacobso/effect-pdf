import { Effect, Function as Fn, Pipeable } from "effect";
import * as Codec from "./Codec.js";
import {
  PdfCompressionError,
  PdfEncryptedError,
  PdfLimitError,
  PdfParseError,
} from "./Diagnostic.js";
import * as Limits from "./Limits.js";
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
  pdfDict,
  pdfName,
  pdfNumber,
  pdfRef,
  pdfString,
  type PdfDict,
  type PdfObject,
  type PdfRef,
} from "./Object.js";
import * as Parser from "./Parser.js";
import type * as Security from "./Security.js";
import * as Writer from "./Writer.js";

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
  readonly version?: string | undefined;
  readonly pages?: ReadonlyArray<PdfPageSpec> | undefined;
  readonly metadata?: PdfMetadata | undefined;
}

export interface LoadOptions {
  readonly limits?: Partial<Limits.PdfLimits> | undefined;
  readonly password?: string | undefined;
  readonly ignoreEncryption?: boolean | undefined;
}

export interface SaveOptions {
  readonly maxBytes?: number | undefined;
  readonly useObjectStreams?: boolean | undefined;
  readonly version?: string | undefined;
  readonly compress?: Writer.CompressFn | undefined;
  readonly id?: readonly [Uint8Array, Uint8Array] | undefined;
  readonly encryption?: Security.EncryptionOptions | undefined;
}

export const LETTER_PAGE: PdfPageSpec = { width: 612, height: 792 };

export interface PdfDocument extends Pipeable.Pipeable {
  readonly [TypeId]: TypeId;
  readonly version: string;
  readonly objects: ReadonlyMap<number, PdfObject>;
  readonly generations: ReadonlyMap<number, number>;
  readonly catalogRef: PdfRef;
  readonly infoRef?: PdfRef | undefined;
  readonly trailer: PdfDict;
  readonly startXref?: number | undefined;
  readonly nextObjectNumber: number;
  readonly pages: ReadonlyArray<PdfPageSpec>;
  readonly metadata: PdfMetadata;
}

interface PdfDocumentInit {
  readonly version: string;
  readonly objects: ReadonlyMap<number, PdfObject>;
  readonly generations: ReadonlyMap<number, number>;
  readonly catalogRef: PdfRef;
  readonly infoRef?: PdfRef | undefined;
  readonly trailer: PdfDict;
  readonly startXref?: number | undefined;
  readonly nextObjectNumber: number;
  readonly pages: ReadonlyArray<PdfPageSpec>;
  readonly metadata: PdfMetadata;
}

const DocumentProto: Pipeable.Pipeable = {
  pipe() {
    return Pipeable.pipeArguments(this, arguments);
  },
};

const makeDocument = (init: PdfDocumentInit): PdfDocument =>
  Object.assign(Object.create(DocumentProto) as Pipeable.Pipeable, {
    [TypeId]: TypeId as TypeId,
    version: init.version,
    objects: init.objects,
    generations: init.generations,
    catalogRef: init.catalogRef,
    infoRef: init.infoRef,
    trailer: init.trailer,
    startXref: init.startXref,
    nextObjectNumber: init.nextObjectNumber,
    pages: [...init.pages],
    metadata: { ...init.metadata },
  });

export const isPdfDocument = (value: unknown): value is PdfDocument =>
  typeof value === "object" && value !== null && TypeId in value;

const buildInfoDict = (metadata: PdfMetadata, existing?: PdfDict): PdfDict => {
  const entries = new Map<string, PdfObject>(existing?.entries ?? []);
  const pairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["Title", metadata.title],
    ["Author", metadata.author],
    ["Subject", metadata.subject],
    ["Creator", metadata.creator],
    ["Producer", metadata.producer],
  ];
  for (const [key, value] of pairs) {
    if (value !== undefined) {
      entries.set(key, pdfString(value));
    }
  }
  return pdfDict(entries);
};

const decodePdfTextString = (obj: PdfObject | undefined): string | undefined => {
  if (obj === undefined) {
    return undefined;
  }
  if (isPdfString(obj)) {
    const raw = obj.value;
    if (raw.length >= 2 && raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
      let decoded = "";
      for (let i = 2; i + 1 < raw.length; i += 2) {
        decoded += String.fromCharCode((raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1));
      }
      return decoded;
    }
    return raw;
  }
  if (isPdfHexString(obj)) {
    const bytes = obj.bytes;
    if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      let decoded = "";
      for (let i = 2; i + 1 < bytes.byteLength; i += 2) {
        decoded += String.fromCharCode(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
      }
      return decoded;
    }
    let decoded = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      decoded += String.fromCharCode(bytes[i] ?? 0);
    }
    return decoded;
  }
  return undefined;
};

const extractMetadata = (
  resolveObj: (obj: PdfObject | undefined) => PdfObject | undefined,
  infoEntry: PdfObject | undefined,
): PdfMetadata => {
  const infoObj = resolveObj(infoEntry);
  if (infoObj === undefined || !isPdfDict(infoObj)) {
    return {};
  }
  const title = decodePdfTextString(resolveObj(infoObj.entries.get("Title")));
  const author = decodePdfTextString(resolveObj(infoObj.entries.get("Author")));
  const subject = decodePdfTextString(resolveObj(infoObj.entries.get("Subject")));
  const creator = decodePdfTextString(resolveObj(infoObj.entries.get("Creator")));
  const producer = decodePdfTextString(resolveObj(infoObj.entries.get("Producer")));
  return {
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(creator !== undefined ? { creator } : {}),
    ...(producer !== undefined ? { producer } : {}),
  };
};

const parseMediaBox = (
  resolveObj: (obj: PdfObject | undefined) => PdfObject | undefined,
  boxObj: PdfObject | undefined,
): PdfPageSpec | undefined => {
  const resolved = resolveObj(boxObj);
  if (resolved === undefined || !isPdfArray(resolved) || resolved.items.length < 4) {
    return undefined;
  }
  const n0 = resolveObj(resolved.items[0]);
  const n1 = resolveObj(resolved.items[1]);
  const n2 = resolveObj(resolved.items[2]);
  const n3 = resolveObj(resolved.items[3]);
  if (
    n0 === undefined ||
    n1 === undefined ||
    n2 === undefined ||
    n3 === undefined ||
    !isPdfNumber(n0) ||
    !isPdfNumber(n1) ||
    !isPdfNumber(n2) ||
    !isPdfNumber(n3)
  ) {
    return undefined;
  }
  return {
    width: Math.abs(n2.value - n0.value),
    height: Math.abs(n3.value - n1.value),
  };
};

const collectPages = (
  resolveObj: (obj: PdfObject | undefined) => PdfObject | undefined,
  pagesEntry: PdfObject | undefined,
  limits: Limits.PdfLimits,
): Effect.Effect<ReadonlyArray<PdfPageSpec>, PdfLimitError> =>
  Effect.gen(function* () {
    const pages: Array<PdfPageSpec> = [];
    const visited = new Set<number>();

    const walk = (
      nodeRefOrObj: PdfObject | undefined,
      inheritedMediaBox: PdfPageSpec | undefined,
      depth: number,
    ): Effect.Effect<void, PdfLimitError> =>
      Effect.gen(function* () {
        yield* Limits.checkMaxDepth(depth, limits);
        if (nodeRefOrObj === undefined) {
          return;
        }
        if (isPdfRef(nodeRefOrObj)) {
          if (visited.has(nodeRefOrObj.objectNumber)) {
            return;
          }
          visited.add(nodeRefOrObj.objectNumber);
        }

        const node = resolveObj(nodeRefOrObj);
        if (node === undefined || !isPdfDict(node)) {
          return;
        }

        const mediaBox =
          parseMediaBox(resolveObj, node.entries.get("MediaBox")) ?? inheritedMediaBox;
        const typeObj = resolveObj(node.entries.get("Type"));
        const nodeType = typeObj !== undefined && isPdfName(typeObj) ? typeObj.value : undefined;

        if (nodeType === "Page") {
          pages.push(mediaBox ?? LETTER_PAGE);
          yield* Limits.checkMaxPages(pages.length, limits);
          return;
        }

        const countObj = resolveObj(node.entries.get("Count"));
        if (countObj !== undefined && isPdfNumber(countObj)) {
          yield* Limits.checkMaxPages(countObj.value, limits);
        }

        const kidsObj = resolveObj(node.entries.get("Kids"));
        if (kidsObj !== undefined && isPdfArray(kidsObj)) {
          for (const kid of kidsObj.items) {
            yield* walk(kid, mediaBox, depth + 1);
          }
        }
      });

    yield* walk(pagesEntry, undefined, 0);
    return pages;
  });

const isInternalStreamObject = (obj: PdfObject): boolean => {
  if (!isPdfStream(obj)) {
    return false;
  }
  const typeEntry = obj.dict.entries.get("Type");
  return (
    typeEntry !== undefined &&
    isPdfName(typeEntry) &&
    (typeEntry.value === "ObjStm" || typeEntry.value === "XRef")
  );
};

export const create = (options?: CreateDocumentOptions): Effect.Effect<PdfDocument> =>
  Effect.sync(() => {
    const version = options?.version ?? "1.7";
    const pageSpecs = options?.pages ?? [LETTER_PAGE];
    const metadata: PdfMetadata = {
      producer: "effect-pdf",
      ...options?.metadata,
    };

    const objects = new Map<number, PdfObject>();
    const generations = new Map<number, number>();

    const catalogRef = pdfRef(1, 0);
    const pagesRef = pdfRef(2, 0);

    const infoDict = buildInfoDict(metadata);
    const hasInfo = infoDict.entries.size > 0;
    const infoRef = hasInfo ? pdfRef(3, 0) : undefined;
    const firstPageObjNum = hasInfo ? 4 : 3;

    const pageRefs: Array<PdfRef> = [];
    for (let i = 0; i < pageSpecs.length; i++) {
      const spec = pageSpecs[i]!;
      const objNum = firstPageObjNum + i;
      pageRefs.push(pdfRef(objNum, 0));
      objects.set(
        objNum,
        pdfDict([
          ["Type", pdfName("Page")],
          ["Parent", pagesRef],
          [
            "MediaBox",
            pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(spec.width), pdfNumber(spec.height)]),
          ],
        ]),
      );
      generations.set(objNum, 0);
    }

    objects.set(
      1,
      pdfDict([
        ["Type", pdfName("Catalog")],
        ["Pages", pagesRef],
      ]),
    );
    generations.set(1, 0);

    objects.set(
      2,
      pdfDict([
        ["Type", pdfName("Pages")],
        ["Kids", pdfArray(pageRefs)],
        ["Count", pdfNumber(pageRefs.length)],
      ]),
    );
    generations.set(2, 0);

    if (infoRef !== undefined) {
      objects.set(infoRef.objectNumber, infoDict);
      generations.set(infoRef.objectNumber, 0);
    }

    const nextObjectNumber = firstPageObjNum + pageSpecs.length;
    const trailerEntries: Array<readonly [string, PdfObject]> = [
      ["Size", pdfNumber(nextObjectNumber)],
      ["Root", catalogRef],
    ];
    if (infoRef !== undefined) {
      trailerEntries.push(["Info", infoRef]);
    }

    return makeDocument({
      version,
      objects,
      generations,
      catalogRef,
      infoRef,
      trailer: pdfDict(trailerEntries),
      nextObjectNumber,
      pages: pageSpecs,
      metadata,
    });
  });

export const load = (
  bytes: Uint8Array | ArrayBuffer,
  options?: LoadOptions,
): Effect.Effect<
  PdfDocument,
  PdfParseError | PdfEncryptedError | PdfCompressionError | PdfLimitError
> =>
  Effect.gen(function* () {
    const inputBytes = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    const limits = yield* Limits.getLimits(options?.limits);
    const parsed = yield* Parser.parsePdf(inputBytes, {
      limits,
      password: options?.password,
      ignoreEncryption: options?.ignoreEncryption,
      decodeStream: (data, filters, decodeParms) =>
        Codec.decodeFilterChain(data, filters, decodeParms, {
          maxDecompressedBytes: limits.maxDecompressedBytes,
          maxInflationRatio: limits.maxInflationRatio,
        }),
    });

    const rootEntry = parsed.trailer.entries.get("Root");
    if (rootEntry === undefined || !isPdfRef(rootEntry)) {
      return yield* Effect.fail(
        new PdfParseError({
          message: "PDF trailer is missing an indirect /Root catalog reference",
        }),
      );
    }

    const infoEntry = parsed.trailer.entries.get("Info");
    const infoRef = infoEntry !== undefined && isPdfRef(infoEntry) ? infoEntry : undefined;

    const objects = new Map<number, PdfObject>();
    const generations = new Map<number, number>();
    let maxObjectNumber = rootEntry.objectNumber;
    if (infoRef !== undefined && infoRef.objectNumber > maxObjectNumber) {
      maxObjectNumber = infoRef.objectNumber;
    }

    for (const [objNum, obj] of parsed.objects) {
      if (objNum > maxObjectNumber) {
        maxObjectNumber = objNum;
      }
      if (isInternalStreamObject(obj)) {
        continue;
      }
      objects.set(objNum, obj);
      generations.set(objNum, parsed.generations.get(objNum) ?? 0);
    }

    const catalogObj = parsed.resolve(rootEntry);
    if (catalogObj === undefined || !isPdfDict(catalogObj)) {
      return yield* Effect.fail(
        new PdfParseError({
          message: `PDF catalog object ${rootEntry.objectNumber} is missing or not a dictionary`,
          objectNumber: rootEntry.objectNumber,
        }),
      );
    }

    const pages = yield* collectPages(parsed.resolve, catalogObj.entries.get("Pages"), limits);
    const metadata = extractMetadata(parsed.resolve, infoEntry);

    return makeDocument({
      version: parsed.version,
      objects,
      generations,
      catalogRef: rootEntry,
      infoRef,
      trailer: parsed.trailer,
      startXref: parsed.startXref,
      nextObjectNumber: maxObjectNumber + 1,
      pages,
      metadata,
    });
  });

export const getObject: {
  (ref: PdfRef | number): (self: PdfDocument) => PdfObject | undefined;
  (self: PdfDocument, ref: PdfRef | number): PdfObject | undefined;
} = Fn.dual(2, (self: PdfDocument, ref: PdfRef | number): PdfObject | undefined => {
  if (typeof ref === "number") {
    return self.objects.get(ref);
  }
  const gen = self.generations.get(ref.objectNumber);
  if (gen !== undefined && gen !== ref.generation) {
    return undefined;
  }
  return self.objects.get(ref.objectNumber);
});

export const resolve: {
  (obj: PdfObject | undefined): (self: PdfDocument) => PdfObject | undefined;
  (self: PdfDocument, obj: PdfObject | undefined): PdfObject | undefined;
} = Fn.dual(2, (self: PdfDocument, obj: PdfObject | undefined): PdfObject | undefined => {
  let current = obj;
  const seen = new Set<number>();
  while (current !== undefined && isPdfRef(current)) {
    if (seen.has(current.objectNumber)) {
      return undefined;
    }
    seen.add(current.objectNumber);
    current = getObject(self, current);
  }
  return current;
});

export const getCatalog = (self: PdfDocument): PdfDict | undefined => {
  const catalog = resolve(self, self.catalogRef);
  return catalog !== undefined && isPdfDict(catalog) ? catalog : undefined;
};

const collectPageSpecsSync = (self: PdfDocument): ReadonlyArray<PdfPageSpec> => {
  const catalog = getCatalog(self);
  if (catalog === undefined) {
    return self.pages;
  }
  const pages: Array<PdfPageSpec> = [];
  const visited = new Set<number>();

  const walk = (
    nodeRefOrObj: PdfObject | undefined,
    inheritedMediaBox: PdfPageSpec | undefined,
  ): void => {
    if (nodeRefOrObj === undefined) {
      return;
    }
    if (isPdfRef(nodeRefOrObj)) {
      if (visited.has(nodeRefOrObj.objectNumber)) {
        return;
      }
      visited.add(nodeRefOrObj.objectNumber);
    }

    const node = resolve(self, nodeRefOrObj);
    if (node === undefined || !isPdfDict(node)) {
      return;
    }

    const mediaBox =
      parseMediaBox((o) => resolve(self, o), node.entries.get("MediaBox")) ?? inheritedMediaBox;
    const typeObj = resolve(self, node.entries.get("Type"));
    const nodeType = typeObj !== undefined && isPdfName(typeObj) ? typeObj.value : undefined;

    if (nodeType === "Page") {
      pages.push(mediaBox ?? LETTER_PAGE);
      return;
    }

    const kidsObj = resolve(self, node.entries.get("Kids"));
    if (kidsObj !== undefined && isPdfArray(kidsObj)) {
      for (const kid of kidsObj.items) {
        walk(kid, mediaBox);
      }
    }
  };

  walk(catalog.entries.get("Pages"), undefined);
  return pages;
};

export const syncPages = (self: PdfDocument): PdfDocument =>
  makeDocument({
    ...self,
    pages: collectPageSpecsSync(self),
  });

export const allocateObject: {
  (obj: PdfObject, generation?: number): (self: PdfDocument) => readonly [PdfRef, PdfDocument];
  (self: PdfDocument, obj: PdfObject, generation?: number): readonly [PdfRef, PdfDocument];
} = Fn.dual(
  (args) => isPdfDocument(args[0]),
  (self: PdfDocument, obj: PdfObject, generation = 0): readonly [PdfRef, PdfDocument] => {
    const objectNumber = self.nextObjectNumber;
    const ref = pdfRef(objectNumber, generation);
    const objects = new Map(self.objects);
    objects.set(objectNumber, obj);
    const generations = new Map(self.generations);
    generations.set(objectNumber, generation);
    const nextDoc = makeDocument({
      ...self,
      objects,
      generations,
      nextObjectNumber: objectNumber + 1,
    });
    return [ref, nextDoc] as const;
  },
);

export const setObject: {
  (ref: PdfRef | number, obj: PdfObject, generation?: number): (self: PdfDocument) => PdfDocument;
  (self: PdfDocument, ref: PdfRef | number, obj: PdfObject, generation?: number): PdfDocument;
} = Fn.dual(
  (args) => isPdfDocument(args[0]),
  (self: PdfDocument, ref: PdfRef | number, obj: PdfObject, generation?: number): PdfDocument => {
    const objectNumber = typeof ref === "number" ? ref : ref.objectNumber;
    const resolvedGen =
      generation ??
      (typeof ref === "number" ? (self.generations.get(objectNumber) ?? 0) : ref.generation);
    const objects = new Map(self.objects);
    objects.set(objectNumber, obj);
    const generations = new Map(self.generations);
    generations.set(objectNumber, resolvedGen);
    return makeDocument({
      ...self,
      objects,
      generations,
      nextObjectNumber: Math.max(self.nextObjectNumber, objectNumber + 1),
    });
  },
);

export const deleteObject: {
  (ref: PdfRef | number): (self: PdfDocument) => PdfDocument;
  (self: PdfDocument, ref: PdfRef | number): PdfDocument;
} = Fn.dual(2, (self: PdfDocument, ref: PdfRef | number): PdfDocument => {
  const objectNumber = typeof ref === "number" ? ref : ref.objectNumber;
  if (!self.objects.has(objectNumber)) {
    return self;
  }
  const objects = new Map(self.objects);
  objects.delete(objectNumber);
  const generations = new Map(self.generations);
  generations.delete(objectNumber);
  return makeDocument({
    ...self,
    objects,
    generations,
  });
});

export const addPage: {
  (page?: PdfPageSpec): (self: PdfDocument) => PdfDocument;
  (self: PdfDocument, page?: PdfPageSpec): PdfDocument;
} = Fn.dual(
  (args) => isPdfDocument(args[0]),
  (self: PdfDocument, page: PdfPageSpec = LETTER_PAGE): PdfDocument => {
    const catalog = getCatalog(self);
    if (catalog === undefined) {
      return makeDocument({
        ...self,
        pages: [...self.pages, page],
      });
    }

    const pagesEntry = catalog.entries.get("Pages");
    const pagesRef = pagesEntry !== undefined && isPdfRef(pagesEntry) ? pagesEntry : undefined;
    const resolvedPages = resolve(self, pagesEntry);

    if (pagesRef === undefined || resolvedPages === undefined || !isPdfDict(resolvedPages)) {
      return makeDocument({
        ...self,
        pages: [...self.pages, page],
      });
    }

    const pageDict = pdfDict([
      ["Type", pdfName("Page")],
      ["Parent", pagesRef],
      [
        "MediaBox",
        pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(page.width), pdfNumber(page.height)]),
      ],
    ]);

    const [pageRef, docWithPage] = allocateObject(self, pageDict);

    const existingKidsObj = resolve(docWithPage, resolvedPages.entries.get("Kids"));
    const existingKids =
      existingKidsObj !== undefined && isPdfArray(existingKidsObj) ? existingKidsObj.items : [];
    const existingCountObj = resolve(docWithPage, resolvedPages.entries.get("Count"));
    const existingCount =
      existingCountObj !== undefined && isPdfNumber(existingCountObj)
        ? existingCountObj.value
        : self.pages.length;

    const updatedPagesEntries = new Map(resolvedPages.entries);
    updatedPagesEntries.set("Kids", pdfArray([...existingKids, pageRef]));
    updatedPagesEntries.set("Count", pdfNumber(existingCount + 1));

    const updated = setObject(docWithPage, pagesRef, pdfDict(updatedPagesEntries));
    return makeDocument({
      ...updated,
      pages: [...self.pages, page],
    });
  },
);

export const setMetadata: {
  (metadata: PdfMetadata): (self: PdfDocument) => PdfDocument;
  (self: PdfDocument, metadata: PdfMetadata): PdfDocument;
} = Fn.dual(2, (self: PdfDocument, metadata: PdfMetadata): PdfDocument => {
  const mergedMetadata: PdfMetadata = { ...self.metadata, ...metadata };
  const existingInfo = self.infoRef !== undefined ? resolve(self, self.infoRef) : undefined;
  const infoDict = buildInfoDict(
    mergedMetadata,
    existingInfo !== undefined && isPdfDict(existingInfo) ? existingInfo : undefined,
  );

  if (self.infoRef !== undefined) {
    const updated = setObject(self, self.infoRef, infoDict);
    return makeDocument({
      ...updated,
      metadata: mergedMetadata,
    });
  }

  const [newInfoRef, docWithInfo] = allocateObject(self, infoDict);
  const trailerEntries = new Map(docWithInfo.trailer.entries);
  trailerEntries.set("Info", newInfoRef);
  return makeDocument({
    ...docWithInfo,
    infoRef: newInfoRef,
    trailer: pdfDict(trailerEntries),
    metadata: mergedMetadata,
  });
});

export const removeUsageRights = (self: PdfDocument): PdfDocument => {
  const catalog = getCatalog(self);
  if (catalog === undefined || !catalog.entries.has("Perms")) {
    return self;
  }
  const nextEntries = new Map(catalog.entries);
  nextEntries.delete("Perms");
  return setObject(self, self.catalogRef, pdfDict(nextEntries));
};

export const save: {
  (
    options?: SaveOptions,
  ): (
    self: PdfDocument,
  ) => Effect.Effect<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError>;
  (
    self: PdfDocument,
    options?: SaveOptions,
  ): Effect.Effect<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError>;
} = Fn.dual(
  (args) => isPdfDocument(args[0]),
  (
    self: PdfDocument,
    options?: SaveOptions,
  ): Effect.Effect<Uint8Array, PdfCompressionError | PdfEncryptedError | PdfLimitError> =>
    Effect.gen(function* () {
      const limits = yield* Limits.getLimits(
        options?.maxBytes !== undefined ? { maxBytes: options.maxBytes } : undefined,
      );

      const indirectObjects: Array<Writer.IndirectObject> = [];
      for (const [objectNumber, object] of self.objects) {
        indirectObjects.push({
          objectNumber,
          generation: self.generations.get(objectNumber) ?? 0,
          object,
        });
      }

      const bytes = yield* Writer.writePdf(indirectObjects, {
        version: options?.version ?? self.version,
        rootRef: self.catalogRef,
        infoRef: self.infoRef,
        id: options?.id,
        useObjectStreams: options?.useObjectStreams,
        compress: options?.compress ?? (options?.useObjectStreams ? Codec.flateEncode : undefined),
        encryption: options?.encryption,
      });

      yield* Limits.checkMaxBytes(bytes.byteLength, limits);
      return bytes;
    }),
);
