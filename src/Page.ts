import { Effect, Function as Fn } from "effect";
import * as Codec from "./Codec.js";
import { PdfParseError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfNull,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  pdfArray,
  pdfDict,
  pdfName,
  pdfNull,
  pdfNumber,
  pdfStream,
  type PdfDict,
  type PdfObject,
  type PdfRef,
  type PdfStream,
} from "./Object.js";

export const PageSizes = {
  Letter: [612, 792] as const,
  A4: [595.28, 841.89] as const,
  Legal: [612, 1008] as const,
  A3: [841.89, 1190.55] as const,
  A5: [419.53, 595.28] as const,
  Tabloid: [792, 1224] as const,
} as const;

export type PageSize = readonly [number, number] | Document.PdfPageSpec;

export type PageRotation = 0 | 90 | 180 | 270;

export type ResourceCategory = "Font" | "XObject" | "ExtGState";

export interface PageBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PdfPage {
  readonly ref: PdfRef;
  readonly index: number;
  readonly width: number;
  readonly height: number;
  readonly mediaBox: PageBox;
  readonly cropBox?: PageBox | undefined;
  readonly rotation: PageRotation;
}

export interface EmbeddedPage {
  readonly ref: PdfRef;
  readonly width: number;
  readonly height: number;
}

interface PageTreeEntry {
  readonly ref: PdfRef;
  readonly index: number;
  readonly dict: PdfDict;
  readonly parentChain: ReadonlyArray<PdfRef>;
  readonly mediaBox: PageBox;
  readonly cropBox?: PageBox | undefined;
  readonly rotation: PageRotation;
  readonly resources?: PdfObject | undefined;
  readonly inheritedCropBox?: PageBox | undefined;
  readonly inheritedRotation?: PageRotation | undefined;
}

const DEFAULT_MEDIA_BOX: PageBox = {
  x: 0,
  y: 0,
  width: PageSizes.Letter[0],
  height: PageSizes.Letter[1],
};

const normalizeSize = (size?: PageSize): Document.PdfPageSpec => {
  if (size === undefined) {
    return { width: PageSizes.Letter[0], height: PageSizes.Letter[1] };
  }
  if (Array.isArray(size)) {
    return { width: size[0], height: size[1] };
  }
  const spec = size as Document.PdfPageSpec;
  return { width: spec.width, height: spec.height };
};

const validateSize = (
  size: Document.PdfPageSpec,
): Effect.Effect<Document.PdfPageSpec, PdfParseError> => {
  if (
    !Number.isFinite(size.width) ||
    !Number.isFinite(size.height) ||
    size.width <= 0 ||
    size.height <= 0
  ) {
    return Effect.fail(
      new PdfParseError({
        message: `Invalid page dimensions: width=${size.width}, height=${size.height}`,
      }),
    );
  }
  return Effect.succeed(size);
};

const validateBox = (box: PageBox, label: string): Effect.Effect<PageBox, PdfParseError> => {
  if (
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return Effect.fail(
      new PdfParseError({
        message: `Invalid ${label}: x=${box.x}, y=${box.y}, width=${box.width}, height=${box.height}`,
      }),
    );
  }
  return Effect.succeed(box);
};

const normalizeRotationStrict = (degrees: number): PageRotation | undefined => {
  if (!Number.isFinite(degrees) || degrees % 90 !== 0) {
    return undefined;
  }
  const normalized = ((degrees % 360) + 360) % 360;
  if (normalized === 0 || normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  return undefined;
};

const parseBox = (doc: Document.PdfDocument, obj: PdfObject | undefined): PageBox | undefined => {
  const resolved = Document.resolve(doc, obj);
  if (resolved === undefined || !isPdfArray(resolved) || resolved.items.length < 4) {
    return undefined;
  }
  const n0 = Document.resolve(doc, resolved.items[0]);
  const n1 = Document.resolve(doc, resolved.items[1]);
  const n2 = Document.resolve(doc, resolved.items[2]);
  const n3 = Document.resolve(doc, resolved.items[3]);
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
    x: Math.min(n0.value, n2.value),
    y: Math.min(n1.value, n3.value),
    width: Math.abs(n2.value - n0.value),
    height: Math.abs(n3.value - n1.value),
  };
};

const boxToPdfArray = (box: PageBox) =>
  pdfArray([
    pdfNumber(box.x),
    pdfNumber(box.y),
    pdfNumber(box.x + box.width),
    pdfNumber(box.y + box.height),
  ]);

const parseRotation = (
  doc: Document.PdfDocument,
  obj: PdfObject | undefined,
): PageRotation | undefined => {
  const resolved = Document.resolve(doc, obj);
  if (resolved === undefined || !isPdfNumber(resolved)) {
    return undefined;
  }
  return normalizeRotationStrict(resolved.value);
};

const getRootPagesNode = (
  doc: Document.PdfDocument,
): Effect.Effect<readonly [PdfRef, PdfDict], PdfParseError> => {
  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return Effect.fail(
      new PdfParseError({
        message: "PDF document is missing a valid /Catalog dictionary",
      }),
    );
  }
  const pagesEntry = catalog.entries.get("Pages");
  if (pagesEntry === undefined || !isPdfRef(pagesEntry)) {
    return Effect.fail(
      new PdfParseError({
        message: "PDF catalog is missing an indirect /Pages reference",
      }),
    );
  }
  const pagesDict = Document.resolve(doc, pagesEntry);
  if (pagesDict === undefined || !isPdfDict(pagesDict)) {
    return Effect.fail(
      new PdfParseError({
        message: `PDF /Pages root object ${pagesEntry.objectNumber} is missing or not a dictionary`,
        objectNumber: pagesEntry.objectNumber,
      }),
    );
  }
  return Effect.succeed([pagesEntry, pagesDict] as const);
};

const collectPageEntries = (doc: Document.PdfDocument): ReadonlyArray<PageTreeEntry> => {
  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return [];
  }
  const pagesEntry = catalog.entries.get("Pages");
  if (pagesEntry === undefined) {
    return [];
  }

  const entries: Array<PageTreeEntry> = [];
  const visited = new Set<number>();

  const walk = (
    nodeRefOrObj: PdfObject | undefined,
    parentChain: ReadonlyArray<PdfRef>,
    inheritedMediaBox: PageBox | undefined,
    inheritedCropBox: PageBox | undefined,
    inheritedRotation: PageRotation | undefined,
    inheritedResources: PdfObject | undefined,
  ): void => {
    if (nodeRefOrObj === undefined) {
      return;
    }

    let currentRef: PdfRef | undefined;
    if (isPdfRef(nodeRefOrObj)) {
      if (visited.has(nodeRefOrObj.objectNumber)) {
        return;
      }
      visited.add(nodeRefOrObj.objectNumber);
      currentRef = nodeRefOrObj;
    }

    const node = Document.resolve(doc, nodeRefOrObj);
    if (node === undefined || !isPdfDict(node)) {
      return;
    }

    const ownMediaBox = parseBox(doc, node.entries.get("MediaBox"));
    const ownCropBox = parseBox(doc, node.entries.get("CropBox"));
    const ownRotation = parseRotation(doc, node.entries.get("Rotate"));
    const ownResources = node.entries.get("Resources");

    const mediaBox = ownMediaBox ?? inheritedMediaBox;
    const cropBox = ownCropBox ?? inheritedCropBox;
    const rotation = ownRotation ?? inheritedRotation;
    const resources = ownResources ?? inheritedResources;

    const typeObj = Document.resolve(doc, node.entries.get("Type"));
    const nodeType = typeObj !== undefined && isPdfName(typeObj) ? typeObj.value : undefined;

    if (nodeType === "Page") {
      if (currentRef === undefined) {
        return;
      }
      entries.push({
        ref: currentRef,
        index: entries.length,
        dict: node,
        parentChain,
        mediaBox: mediaBox ?? DEFAULT_MEDIA_BOX,
        ...(cropBox !== undefined ? { cropBox } : {}),
        rotation: rotation ?? 0,
        ...(resources !== undefined ? { resources } : {}),
        ...(inheritedCropBox !== undefined ? { inheritedCropBox } : {}),
        ...(inheritedRotation !== undefined ? { inheritedRotation } : {}),
      });
      return;
    }

    const nextChain = currentRef !== undefined ? [...parentChain, currentRef] : parentChain;
    const kidsObj = Document.resolve(doc, node.entries.get("Kids"));
    if (kidsObj !== undefined && isPdfArray(kidsObj)) {
      for (const kid of kidsObj.items) {
        walk(kid, nextChain, mediaBox, cropBox, rotation, resources);
      }
    }
  };

  walk(pagesEntry, [], undefined, undefined, undefined, undefined);
  return entries;
};

const entryToPdfPage = (entry: PageTreeEntry): PdfPage => ({
  ref: entry.ref,
  index: entry.index,
  width: entry.mediaBox.width,
  height: entry.mediaBox.height,
  mediaBox: entry.mediaBox,
  ...(entry.cropBox !== undefined ? { cropBox: entry.cropBox } : {}),
  rotation: entry.rotation,
});

const getPageEntryAt = (
  doc: Document.PdfDocument,
  index: number,
): Effect.Effect<PageTreeEntry, PdfParseError> => {
  const entries = collectPageEntries(doc);
  if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
    return Effect.fail(
      new PdfParseError({
        message: `Page index ${index} is out of bounds (document has ${entries.length} pages)`,
      }),
    );
  }
  return Effect.succeed(entries[index]!);
};

const resolvePageEntry = (
  doc: Document.PdfDocument,
  pageIndexOrRef: number | PdfRef,
): Effect.Effect<PageTreeEntry, PdfParseError> => {
  if (typeof pageIndexOrRef === "number") {
    return getPageEntryAt(doc, pageIndexOrRef);
  }
  const entries = collectPageEntries(doc);
  const found = entries.find(
    (entry) =>
      entry.ref.objectNumber === pageIndexOrRef.objectNumber &&
      entry.ref.generation === pageIndexOrRef.generation,
  );
  if (found !== undefined) {
    return Effect.succeed(found);
  }
  const resolved = Document.resolve(doc, pageIndexOrRef);
  if (resolved !== undefined && isPdfDict(resolved)) {
    const typeObj = Document.resolve(doc, resolved.entries.get("Type"));
    if (typeObj !== undefined && isPdfName(typeObj) && typeObj.value === "Page") {
      const mediaBox = parseBox(doc, resolved.entries.get("MediaBox")) ?? DEFAULT_MEDIA_BOX;
      const cropBox = parseBox(doc, resolved.entries.get("CropBox"));
      const rotation = parseRotation(doc, resolved.entries.get("Rotate")) ?? 0;
      const resources = resolved.entries.get("Resources");
      return Effect.succeed({
        ref: pageIndexOrRef,
        index: -1,
        dict: resolved,
        parentChain: [],
        mediaBox,
        ...(cropBox !== undefined ? { cropBox } : {}),
        rotation,
        ...(resources !== undefined ? { resources } : {}),
      });
    }
  }
  return Effect.fail(
    new PdfParseError({
      message: `Page reference ${pageIndexOrRef.objectNumber} ${pageIndexOrRef.generation} R was not found in document`,
      objectNumber: pageIndexOrRef.objectNumber,
      generation: pageIndexOrRef.generation,
    }),
  );
};

const getAncestorInheritedProps = (
  doc: Document.PdfDocument,
  parentChain: ReadonlyArray<PdfRef>,
): {
  readonly inheritedCropBox?: PageBox | undefined;
  readonly inheritedRotation?: PageRotation | undefined;
} => {
  let inheritedCropBox: PageBox | undefined;
  let inheritedRotation: PageRotation | undefined;
  for (const parentRef of parentChain) {
    const parentObj = Document.resolve(doc, parentRef);
    if (parentObj === undefined || !isPdfDict(parentObj)) {
      continue;
    }
    const cb = parseBox(doc, parentObj.entries.get("CropBox"));
    if (cb !== undefined) {
      inheritedCropBox = cb;
    }
    const rot = parseRotation(doc, parentObj.entries.get("Rotate"));
    if (rot !== undefined) {
      inheritedRotation = rot;
    }
  }
  return { inheritedCropBox, inheritedRotation };
};

const buildBlankPageDict = (
  parentRef: PdfRef,
  size: Document.PdfPageSpec,
  inherited: {
    readonly inheritedCropBox?: PageBox | undefined;
    readonly inheritedRotation?: PageRotation | undefined;
  },
): PdfDict => {
  const box: PageBox = { x: 0, y: 0, width: size.width, height: size.height };
  const entries: Array<readonly [string, PdfObject]> = [
    ["Type", pdfName("Page")],
    ["Parent", parentRef],
    ["MediaBox", boxToPdfArray(box)],
  ];
  if (inherited.inheritedCropBox !== undefined) {
    entries.push(["CropBox", boxToPdfArray(box)]);
  }
  if (inherited.inheritedRotation !== undefined && inherited.inheritedRotation !== 0) {
    entries.push(["Rotate", pdfNumber(0)]);
  }
  return pdfDict(entries);
};

const adjustAncestorCounts = (
  doc: Document.PdfDocument,
  parentChain: ReadonlyArray<PdfRef>,
  delta: number,
): Document.PdfDocument => {
  let current = doc;
  for (const ancestorRef of parentChain) {
    const ancestorObj = Document.resolve(current, ancestorRef);
    if (ancestorObj === undefined || !isPdfDict(ancestorObj)) {
      continue;
    }
    const countObj = Document.resolve(current, ancestorObj.entries.get("Count"));
    const prevCount = countObj !== undefined && isPdfNumber(countObj) ? countObj.value : 0;
    const nextEntries = new Map(ancestorObj.entries);
    nextEntries.set("Count", pdfNumber(Math.max(0, prevCount + delta)));
    current = Document.setObject(current, ancestorRef, pdfDict(nextEntries));
  }
  return current;
};

export const getPageRefs = (doc: Document.PdfDocument): ReadonlyArray<PdfRef> =>
  collectPageEntries(doc).map((entry) => entry.ref);

export const getPageCount = (doc: Document.PdfDocument): number => collectPageEntries(doc).length;

export const getPages = (doc: Document.PdfDocument): ReadonlyArray<PdfPage> =>
  collectPageEntries(doc).map(entryToPdfPage);

export const getPage: {
  (index: number): (doc: Document.PdfDocument) => Effect.Effect<PdfPage, PdfParseError>;
  (doc: Document.PdfDocument, index: number): Effect.Effect<PdfPage, PdfParseError>;
} = Fn.dual(2, (doc: Document.PdfDocument, index: number): Effect.Effect<PdfPage, PdfParseError> =>
  Effect.map(getPageEntryAt(doc, index), entryToPdfPage),
);

export const addPage: {
  (
    size?: PageSize,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (doc: Document.PdfDocument, size?: PageSize): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    size?: PageSize,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const spec = yield* validateSize(normalizeSize(size));
      const [rootPagesRef, rootPagesDict] = yield* getRootPagesNode(doc);
      const inherited = getAncestorInheritedProps(doc, [rootPagesRef]);
      const pageDict = buildBlankPageDict(rootPagesRef, spec, inherited);
      const [pageRef, docWithPage] = Document.allocateObject(doc, pageDict);

      const existingKidsObj = Document.resolve(docWithPage, rootPagesDict.entries.get("Kids"));
      const existingKids =
        existingKidsObj !== undefined && isPdfArray(existingKidsObj) ? existingKidsObj.items : [];
      const currentCount = getPageCount(doc);

      const nextRootEntries = new Map(rootPagesDict.entries);
      nextRootEntries.set("Kids", pdfArray([...existingKids, pageRef]));
      nextRootEntries.set("Count", pdfNumber(currentCount + 1));

      const updated = Document.setObject(docWithPage, rootPagesRef, pdfDict(nextRootEntries));
      return Document.syncPages(updated);
    }),
);

export const insertPage: {
  (
    index: number,
    size?: PageSize,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    index: number,
    size?: PageSize,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    index: number,
    size?: PageSize,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const spec = yield* validateSize(normalizeSize(size));
      const entries = collectPageEntries(doc);
      if (!Number.isInteger(index) || index < 0 || index > entries.length) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Insert index ${index} is out of bounds (valid range: 0..${entries.length})`,
          }),
        );
      }

      if (index === entries.length) {
        return yield* addPage(doc, spec);
      }

      const targetEntry = entries[index]!;
      const immediateParentRef = targetEntry.parentChain[targetEntry.parentChain.length - 1];
      if (immediateParentRef === undefined) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Page at index ${index} has no parent /Pages node`,
            objectNumber: targetEntry.ref.objectNumber,
          }),
        );
      }

      const immediateParentObj = Document.resolve(doc, immediateParentRef);
      if (immediateParentObj === undefined || !isPdfDict(immediateParentObj)) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Parent /Pages node ${immediateParentRef.objectNumber} is missing or not a dictionary`,
            objectNumber: immediateParentRef.objectNumber,
          }),
        );
      }

      const inherited = getAncestorInheritedProps(doc, targetEntry.parentChain);
      const pageDict = buildBlankPageDict(immediateParentRef, spec, inherited);
      const [newPageRef, docWithPage] = Document.allocateObject(doc, pageDict);

      const kidsObj = Document.resolve(docWithPage, immediateParentObj.entries.get("Kids"));
      const existingKids = kidsObj !== undefined && isPdfArray(kidsObj) ? [...kidsObj.items] : [];
      const kidIdx = existingKids.findIndex(
        (item) =>
          isPdfRef(item) &&
          item.objectNumber === targetEntry.ref.objectNumber &&
          item.generation === targetEntry.ref.generation,
      );
      if (kidIdx < 0) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Page ${targetEntry.ref.objectNumber} not found in parent /Pages /Kids array`,
            objectNumber: targetEntry.ref.objectNumber,
          }),
        );
      }

      existingKids.splice(kidIdx, 0, newPageRef);
      const nextParentEntries = new Map(immediateParentObj.entries);
      nextParentEntries.set("Kids", pdfArray(existingKids));

      let updated = Document.setObject(docWithPage, immediateParentRef, pdfDict(nextParentEntries));
      updated = adjustAncestorCounts(updated, targetEntry.parentChain, 1);
      return Document.syncPages(updated);
    }),
);

export const removePage: {
  (
    index: number,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (doc: Document.PdfDocument, index: number): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, index: number): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const targetEntry = yield* getPageEntryAt(doc, index);
      const immediateParentRef = targetEntry.parentChain[targetEntry.parentChain.length - 1];
      if (immediateParentRef === undefined) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Page at index ${index} has no parent /Pages node`,
            objectNumber: targetEntry.ref.objectNumber,
          }),
        );
      }

      const immediateParentObj = Document.resolve(doc, immediateParentRef);
      if (immediateParentObj === undefined || !isPdfDict(immediateParentObj)) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Parent /Pages node ${immediateParentRef.objectNumber} is missing or not a dictionary`,
            objectNumber: immediateParentRef.objectNumber,
          }),
        );
      }

      const kidsObj = Document.resolve(doc, immediateParentObj.entries.get("Kids"));
      const existingKids = kidsObj !== undefined && isPdfArray(kidsObj) ? [...kidsObj.items] : [];
      const kidIdx = existingKids.findIndex(
        (item) =>
          isPdfRef(item) &&
          item.objectNumber === targetEntry.ref.objectNumber &&
          item.generation === targetEntry.ref.generation,
      );
      if (kidIdx < 0) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Page ${targetEntry.ref.objectNumber} not found in parent /Pages /Kids array`,
            objectNumber: targetEntry.ref.objectNumber,
          }),
        );
      }

      existingKids.splice(kidIdx, 1);
      const nextParentEntries = new Map(immediateParentObj.entries);
      nextParentEntries.set("Kids", pdfArray(existingKids));

      let updated = Document.setObject(doc, immediateParentRef, pdfDict(nextParentEntries));
      updated = adjustAncestorCounts(updated, targetEntry.parentChain, -1);

      // Prune empty intermediate /Pages nodes (never prune the root /Pages node at index 0)
      for (let i = targetEntry.parentChain.length - 1; i >= 1; i--) {
        const nodeRef = targetEntry.parentChain[i]!;
        const parentRef = targetEntry.parentChain[i - 1]!;
        const nodeObj = Document.resolve(updated, nodeRef);
        if (nodeObj === undefined || !isPdfDict(nodeObj)) {
          break;
        }
        const nodeKidsObj = Document.resolve(updated, nodeObj.entries.get("Kids"));
        const nodeKids =
          nodeKidsObj !== undefined && isPdfArray(nodeKidsObj) ? nodeKidsObj.items : [];
        if (nodeKids.length > 0) {
          break;
        }
        const parentObj = Document.resolve(updated, parentRef);
        if (parentObj !== undefined && isPdfDict(parentObj)) {
          const parentKidsObj = Document.resolve(updated, parentObj.entries.get("Kids"));
          if (parentKidsObj !== undefined && isPdfArray(parentKidsObj)) {
            const filtered = parentKidsObj.items.filter(
              (item) => !(isPdfRef(item) && item.objectNumber === nodeRef.objectNumber),
            );
            const updatedParentEntries = new Map(parentObj.entries);
            updatedParentEntries.set("Kids", pdfArray(filtered));
            updated = Document.setObject(updated, parentRef, pdfDict(updatedParentEntries));
          }
        }
        updated = Document.deleteObject(updated, nodeRef);
      }

      updated = Document.deleteObject(updated, targetEntry.ref);
      return Document.syncPages(updated);
    }),
);

interface CloneContext {
  readonly sourceDoc: Document.PdfDocument;
  targetDoc: Document.PdfDocument;
  readonly refMap: Map<number, PdfRef>;
  readonly pageOverride?: readonly [number, PdfRef] | undefined;
}

const isPagesTreeNode = (doc: Document.PdfDocument, obj: PdfObject): boolean => {
  if (!isPdfDict(obj)) {
    return false;
  }
  const typeObj = Document.resolve(doc, obj.entries.get("Type"));
  return typeObj !== undefined && isPdfName(typeObj) && typeObj.value === "Pages";
};

const clonePdfObject = (ctx: CloneContext, obj: PdfObject): PdfObject => {
  if (isPdfRef(obj)) {
    if (ctx.pageOverride !== undefined && obj.objectNumber === ctx.pageOverride[0]) {
      return ctx.pageOverride[1];
    }

    const existing = ctx.refMap.get(obj.objectNumber);
    if (existing !== undefined) {
      return existing;
    }

    const sourceObj = Document.getObject(ctx.sourceDoc, obj);
    if (sourceObj === undefined) {
      return pdfNull();
    }

    // Never drag the source document's /Pages tree into the target document
    if (isPagesTreeNode(ctx.sourceDoc, sourceObj)) {
      return pdfNull();
    }

    // Reserve target ref BEFORE recursing to handle object graph cycles safely
    const [targetRef, docWithPlaceholder] = Document.allocateObject(ctx.targetDoc, pdfNull());
    ctx.targetDoc = docWithPlaceholder;
    ctx.refMap.set(obj.objectNumber, targetRef);

    const cloned = clonePdfObject(ctx, sourceObj);
    ctx.targetDoc = Document.setObject(ctx.targetDoc, targetRef, cloned);
    return targetRef;
  }

  if (isPdfArray(obj)) {
    return pdfArray(obj.items.map((item) => clonePdfObject(ctx, item)));
  }

  if (isPdfDict(obj)) {
    const entries = new Map<string, PdfObject>();
    for (const [key, value] of obj.entries) {
      if (key === "Parent" && isPdfRef(value)) {
        const target = Document.getObject(ctx.sourceDoc, value);
        if (target !== undefined && isPagesTreeNode(ctx.sourceDoc, target)) {
          continue;
        }
      }
      entries.set(key, clonePdfObject(ctx, value));
    }
    return pdfDict(entries);
  }

  if (isPdfStream(obj)) {
    const entries = new Map<string, PdfObject>();
    for (const [key, value] of obj.dict.entries) {
      if (key === "Length") {
        entries.set("Length", pdfNumber(obj.data.byteLength));
      } else {
        entries.set(key, clonePdfObject(ctx, value));
      }
    }
    if (!entries.has("Length")) {
      entries.set("Length", pdfNumber(obj.data.byteLength));
    }
    return pdfStream(pdfDict(entries), obj.data);
  }

  return obj;
};

export const copyPages: {
  (
    sourceDoc: Document.PdfDocument,
    pageIndices: ReadonlyArray<number>,
  ): (
    targetDoc: Document.PdfDocument,
  ) => Effect.Effect<readonly [ReadonlyArray<PdfRef>, Document.PdfDocument], PdfParseError>;
  (
    targetDoc: Document.PdfDocument,
    sourceDoc: Document.PdfDocument,
    pageIndices: ReadonlyArray<number>,
  ): Effect.Effect<readonly [ReadonlyArray<PdfRef>, Document.PdfDocument], PdfParseError>;
} = Fn.dual(
  3,
  (
    targetDoc: Document.PdfDocument,
    sourceDoc: Document.PdfDocument,
    pageIndices: ReadonlyArray<number>,
  ): Effect.Effect<readonly [ReadonlyArray<PdfRef>, Document.PdfDocument], PdfParseError> =>
    Effect.gen(function* () {
      const sourceEntries = collectPageEntries(sourceDoc);
      for (const idx of pageIndices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= sourceEntries.length) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Source page index ${idx} is out of bounds (source document has ${sourceEntries.length} pages)`,
            }),
          );
        }
      }

      const sharedRefMap = new Map<number, PdfRef>();
      let currentTarget = targetDoc;
      const copiedRefs: Array<PdfRef> = [];

      for (const idx of pageIndices) {
        const sourceEntry = sourceEntries[idx]!;
        const [clonedPageRef, docWithSlot] = Document.allocateObject(currentTarget, pdfNull());
        currentTarget = docWithSlot;

        const ctx: CloneContext = {
          sourceDoc,
          targetDoc: currentTarget,
          refMap: sharedRefMap,
          pageOverride: [sourceEntry.ref.objectNumber, clonedPageRef],
        };

        const clonedEntries = new Map<string, PdfObject>();
        for (const [key, value] of sourceEntry.dict.entries) {
          if (key === "Parent") {
            continue;
          }
          clonedEntries.set(key, clonePdfObject(ctx, value));
        }

        // Materialize inherited page attributes so the cloned page is self-contained
        if (!clonedEntries.has("Type")) {
          clonedEntries.set("Type", pdfName("Page"));
        }
        if (!clonedEntries.has("MediaBox")) {
          clonedEntries.set("MediaBox", boxToPdfArray(sourceEntry.mediaBox));
        }
        if (!clonedEntries.has("CropBox") && sourceEntry.cropBox !== undefined) {
          clonedEntries.set("CropBox", boxToPdfArray(sourceEntry.cropBox));
        }
        if (!clonedEntries.has("Rotate") && sourceEntry.rotation !== 0) {
          clonedEntries.set("Rotate", pdfNumber(sourceEntry.rotation));
        }
        if (!clonedEntries.has("Resources") && sourceEntry.resources !== undefined) {
          clonedEntries.set("Resources", clonePdfObject(ctx, sourceEntry.resources));
        }

        currentTarget = Document.setObject(ctx.targetDoc, clonedPageRef, pdfDict(clonedEntries));
        copiedRefs.push(clonedPageRef);
      }

      return [copiedRefs, currentTarget] as const;
    }),
);

export const appendCopiedPages: {
  (
    pageRefs: ReadonlyArray<PdfRef>,
  ): (targetDoc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    targetDoc: Document.PdfDocument,
    pageRefs: ReadonlyArray<PdfRef>,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  2,
  (
    targetDoc: Document.PdfDocument,
    pageRefs: ReadonlyArray<PdfRef>,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      if (pageRefs.length === 0) {
        return targetDoc;
      }

      const [rootPagesRef, rootPagesDict] = yield* getRootPagesNode(targetDoc);
      const inherited = getAncestorInheritedProps(targetDoc, [rootPagesRef]);
      let current = targetDoc;

      for (const pageRef of pageRefs) {
        const pageObj = Document.resolve(current, pageRef);
        if (pageObj === undefined || !isPdfDict(pageObj)) {
          return yield* Effect.fail(
            new PdfParseError({
              message: `Copied page reference ${pageRef.objectNumber} ${pageRef.generation} R is missing or not a dictionary`,
              objectNumber: pageRef.objectNumber,
              generation: pageRef.generation,
            }),
          );
        }
        const nextPageEntries = new Map(pageObj.entries);
        nextPageEntries.set("Parent", rootPagesRef);
        if (
          !nextPageEntries.has("Rotate") &&
          inherited.inheritedRotation !== undefined &&
          inherited.inheritedRotation !== 0
        ) {
          nextPageEntries.set("Rotate", pdfNumber(0));
        }
        current = Document.setObject(current, pageRef, pdfDict(nextPageEntries));
      }

      const existingKidsObj = Document.resolve(current, rootPagesDict.entries.get("Kids"));
      const existingKids =
        existingKidsObj !== undefined && isPdfArray(existingKidsObj) ? existingKidsObj.items : [];
      const currentCount = getPageCount(targetDoc);

      const nextRootEntries = new Map(rootPagesDict.entries);
      nextRootEntries.set("Kids", pdfArray([...existingKids, ...pageRefs]));
      nextRootEntries.set("Count", pdfNumber(currentCount + pageRefs.length));

      current = Document.setObject(current, rootPagesRef, pdfDict(nextRootEntries));
      return Document.syncPages(current);
    }),
);

export const merge = (
  docs: ReadonlyArray<Document.PdfDocument>,
): Effect.Effect<Document.PdfDocument, PdfParseError> =>
  Effect.gen(function* () {
    let merged = yield* Document.create({ pages: [] });
    for (const sourceDoc of docs) {
      const count = getPageCount(sourceDoc);
      if (count === 0) {
        continue;
      }
      const indices = Array.from({ length: count }, (_, i) => i);
      const [copiedRefs, docWithCopied] = yield* copyPages(merged, sourceDoc, indices);
      merged = yield* appendCopiedPages(docWithCopied, copiedRefs);
    }
    return merged;
  });

const extractStreamFilters = (
  doc: Document.PdfDocument,
  dict: PdfDict,
): {
  readonly filters: ReadonlyArray<string>;
  readonly decodeParms: ReadonlyArray<PdfDict | undefined>;
} => {
  const filterObj = Document.resolve(doc, dict.entries.get("Filter"));
  const filters: Array<string> = [];
  if (filterObj !== undefined) {
    if (isPdfName(filterObj)) {
      filters.push(filterObj.value);
    } else if (isPdfArray(filterObj)) {
      for (const item of filterObj.items) {
        const resolvedItem = Document.resolve(doc, item);
        if (resolvedItem !== undefined && isPdfName(resolvedItem)) {
          filters.push(resolvedItem.value);
        }
      }
    }
  }

  const parmsObj = Document.resolve(doc, dict.entries.get("DecodeParms") ?? dict.entries.get("DP"));
  const decodeParms: Array<PdfDict | undefined> = [];
  if (parmsObj !== undefined) {
    if (isPdfDict(parmsObj)) {
      decodeParms.push(parmsObj);
    } else if (isPdfArray(parmsObj)) {
      for (const item of parmsObj.items) {
        const resolvedItem = Document.resolve(doc, item);
        if (resolvedItem !== undefined && isPdfDict(resolvedItem)) {
          decodeParms.push(resolvedItem);
        } else if (resolvedItem === undefined || isPdfNull(resolvedItem)) {
          decodeParms.push(undefined);
        }
      }
    }
  }

  return { filters, decodeParms };
};

const decodePdfStream = (
  doc: Document.PdfDocument,
  stream: PdfStream,
): Effect.Effect<Uint8Array, PdfParseError> => {
  const { filters, decodeParms } = extractStreamFilters(doc, stream.dict);
  if (filters.length === 0) {
    return Effect.succeed(stream.data);
  }
  return Codec.decodeFilterChain(stream.data, filters, decodeParms).pipe(
    Effect.mapError(
      (err) =>
        new PdfParseError({
          message: `Failed to decode page content stream (${filters.join(", ")}): ${err.message}`,
          cause: err,
        }),
    ),
  );
};

const concatContentStreams = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return new Uint8Array(chunks[0]!);
  }
  let totalLength = 0;
  for (let i = 0; i < chunks.length; i++) {
    totalLength += chunks[i]!.byteLength;
    if (i > 0) {
      totalLength += 1; // newline separator between concatenated content streams
    }
  }
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (i > 0) {
      out[offset++] = 0x0a;
    }
    const chunk = chunks[i]!;
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export const embedPdf: {
  (
    sourceDoc: Document.PdfDocument,
    pageIndex?: number,
  ): (
    targetDoc: Document.PdfDocument,
  ) => Effect.Effect<readonly [EmbeddedPage, Document.PdfDocument], PdfParseError>;
  (
    targetDoc: Document.PdfDocument,
    sourceDoc: Document.PdfDocument,
    pageIndex?: number,
  ): Effect.Effect<readonly [EmbeddedPage, Document.PdfDocument], PdfParseError>;
} = Fn.dual(
  (args) => args.length >= 2 && Document.isPdfDocument(args[0]) && Document.isPdfDocument(args[1]),
  (
    targetDoc: Document.PdfDocument,
    sourceDoc: Document.PdfDocument,
    pageIndex = 0,
  ): Effect.Effect<readonly [EmbeddedPage, Document.PdfDocument], PdfParseError> =>
    Effect.gen(function* () {
      const sourceEntry = yield* getPageEntryAt(sourceDoc, pageIndex);
      const bbox = sourceEntry.cropBox ?? sourceEntry.mediaBox;

      // Decode and concatenate all content streams of the source page
      const contentsObj = Document.resolve(sourceDoc, sourceEntry.dict.entries.get("Contents"));
      const decodedStreams: Array<Uint8Array> = [];

      if (contentsObj !== undefined) {
        if (isPdfStream(contentsObj)) {
          decodedStreams.push(yield* decodePdfStream(sourceDoc, contentsObj));
        } else if (isPdfArray(contentsObj)) {
          for (const item of contentsObj.items) {
            const resolvedItem = Document.resolve(sourceDoc, item);
            if (resolvedItem !== undefined && isPdfStream(resolvedItem)) {
              decodedStreams.push(yield* decodePdfStream(sourceDoc, resolvedItem));
            }
          }
        }
      }

      const contentBytes = concatContentStreams(decodedStreams);

      // Deep-clone source page's resources (own or inherited) into targetDoc
      const ctx: CloneContext = {
        sourceDoc,
        targetDoc,
        refMap: new Map<number, PdfRef>(),
      };

      const clonedResources =
        sourceEntry.resources !== undefined
          ? clonePdfObject(ctx, sourceEntry.resources)
          : pdfDict();

      const tx = bbox.x === 0 ? 0 : -bbox.x;
      const ty = bbox.y === 0 ? 0 : -bbox.y;

      const formDict = pdfDict([
        ["Type", pdfName("XObject")],
        ["Subtype", pdfName("Form")],
        ["FormType", pdfNumber(1)],
        ["BBox", boxToPdfArray(bbox)],
        [
          "Matrix",
          pdfArray([
            pdfNumber(1),
            pdfNumber(0),
            pdfNumber(0),
            pdfNumber(1),
            pdfNumber(tx),
            pdfNumber(ty),
          ]),
        ],
        ["Resources", clonedResources],
        ["Length", pdfNumber(contentBytes.byteLength)],
      ]);

      const [formRef, finalDoc] = Document.allocateObject(
        ctx.targetDoc,
        pdfStream(formDict, contentBytes),
      );

      const embedded: EmbeddedPage = {
        ref: formRef,
        width: bbox.width,
        height: bbox.height,
      };
      return [embedded, finalDoc] as const;
    }),
);

export const getRotation: {
  (pageIndex: number): (doc: Document.PdfDocument) => Effect.Effect<PageRotation, PdfParseError>;
  (doc: Document.PdfDocument, pageIndex: number): Effect.Effect<PageRotation, PdfParseError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, pageIndex: number): Effect.Effect<PageRotation, PdfParseError> =>
    Effect.map(getPageEntryAt(doc, pageIndex), (entry) => entry.rotation),
);

export const setRotation: {
  (
    pageIndex: number,
    degrees: number,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    degrees: number,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    degrees: number,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const normalized = normalizeRotationStrict(degrees);
      if (normalized === undefined) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Invalid page rotation ${degrees}: must be a multiple of 90 degrees`,
          }),
        );
      }
      const entry = yield* getPageEntryAt(doc, pageIndex);
      const nextEntries = new Map(entry.dict.entries);
      nextEntries.set("Rotate", pdfNumber(normalized));
      return Document.setObject(doc, entry.ref, pdfDict(nextEntries));
    }),
);

export const getMediaBox: {
  (pageIndex: number): (doc: Document.PdfDocument) => Effect.Effect<PageBox, PdfParseError>;
  (doc: Document.PdfDocument, pageIndex: number): Effect.Effect<PageBox, PdfParseError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, pageIndex: number): Effect.Effect<PageBox, PdfParseError> =>
    Effect.map(getPageEntryAt(doc, pageIndex), (entry) => entry.mediaBox),
);

export const setMediaBox: {
  (
    pageIndex: number,
    box: PageBox,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    box: PageBox,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    box: PageBox,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const valid = yield* validateBox(box, "MediaBox");
      const entry = yield* getPageEntryAt(doc, pageIndex);
      const nextEntries = new Map(entry.dict.entries);
      nextEntries.set("MediaBox", boxToPdfArray(valid));
      const updated = Document.setObject(doc, entry.ref, pdfDict(nextEntries));
      return Document.syncPages(updated);
    }),
);

export const getCropBox: {
  (
    pageIndex: number,
  ): (doc: Document.PdfDocument) => Effect.Effect<PageBox | undefined, PdfParseError>;
  (doc: Document.PdfDocument, pageIndex: number): Effect.Effect<PageBox | undefined, PdfParseError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    pageIndex: number,
  ): Effect.Effect<PageBox | undefined, PdfParseError> =>
    Effect.map(getPageEntryAt(doc, pageIndex), (entry) => entry.cropBox),
);

export const setCropBox: {
  (
    pageIndex: number,
    box: PageBox,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    box: PageBox,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    box: PageBox,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const valid = yield* validateBox(box, "CropBox");
      const entry = yield* getPageEntryAt(doc, pageIndex);
      const nextEntries = new Map(entry.dict.entries);
      nextEntries.set("CropBox", boxToPdfArray(valid));
      return Document.setObject(doc, entry.ref, pdfDict(nextEntries));
    }),
);

export const appendPageContent: {
  (
    pageIndexOrRef: number | PdfRef,
    contentBytes: Uint8Array,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    pageIndexOrRef: number | PdfRef,
    contentBytes: Uint8Array,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    pageIndexOrRef: number | PdfRef,
    contentBytes: Uint8Array,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const entry = yield* resolvePageEntry(doc, pageIndexOrRef);
      const streamObj = pdfStream(
        pdfDict([["Length", pdfNumber(contentBytes.byteLength)]]),
        contentBytes,
      );
      const [streamRef, docWithStream] = Document.allocateObject(doc, streamObj);

      const nextPageEntries = new Map(entry.dict.entries);
      const existingContents = entry.dict.entries.get("Contents");

      if (existingContents === undefined) {
        nextPageEntries.set("Contents", streamRef);
      } else {
        const resolvedContents = Document.resolve(docWithStream, existingContents);
        if (resolvedContents !== undefined && isPdfArray(resolvedContents)) {
          nextPageEntries.set("Contents", pdfArray([...resolvedContents.items, streamRef]));
        } else {
          nextPageEntries.set("Contents", pdfArray([existingContents, streamRef]));
        }
      }

      return Document.setObject(docWithStream, entry.ref, pdfDict(nextPageEntries));
    }),
);

export const addPageResource: {
  (
    pageIndexOrRef: number | PdfRef,
    category: ResourceCategory,
    name: string,
    ref: PdfRef,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    pageIndexOrRef: number | PdfRef,
    category: ResourceCategory,
    name: string,
    ref: PdfRef,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  5,
  (
    doc: Document.PdfDocument,
    pageIndexOrRef: number | PdfRef,
    category: ResourceCategory,
    name: string,
    ref: PdfRef,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      const entry = yield* resolvePageEntry(doc, pageIndexOrRef);
      const normalizedName = name.startsWith("/") ? name.slice(1) : name;
      if (normalizedName.length === 0) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Resource name for category /${category} cannot be empty`,
          }),
        );
      }

      const existingResourcesObj = Document.resolve(doc, entry.resources);
      const resourcesEntries = new Map<string, PdfObject>(
        existingResourcesObj !== undefined && isPdfDict(existingResourcesObj)
          ? existingResourcesObj.entries
          : [],
      );

      const existingCatObj = Document.resolve(doc, resourcesEntries.get(category));
      const catEntries = new Map<string, PdfObject>(
        existingCatObj !== undefined && isPdfDict(existingCatObj) ? existingCatObj.entries : [],
      );
      catEntries.set(normalizedName, ref);

      resourcesEntries.set(category, pdfDict(catEntries));

      const nextPageEntries = new Map(entry.dict.entries);
      nextPageEntries.set("Resources", pdfDict(resourcesEntries));

      return Document.setObject(doc, entry.ref, pdfDict(nextPageEntries));
    }),
);
