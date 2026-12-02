export interface PdfNull {
  readonly _tag: "PdfNull";
}

export interface PdfBool {
  readonly _tag: "PdfBool";
  readonly value: boolean;
}

export interface PdfNumber {
  readonly _tag: "PdfNumber";
  readonly value: number;
}

export interface PdfName {
  readonly _tag: "PdfName";
  readonly value: string;
}

export interface PdfString {
  readonly _tag: "PdfString";
  readonly value: string;
}

export interface PdfHexString {
  readonly _tag: "PdfHexString";
  readonly bytes: Uint8Array;
}

export interface PdfArray {
  readonly _tag: "PdfArray";
  readonly items: ReadonlyArray<PdfObject>;
}

export interface PdfDict {
  readonly _tag: "PdfDict";
  readonly entries: ReadonlyMap<string, PdfObject>;
}

export interface PdfStream {
  readonly _tag: "PdfStream";
  readonly dict: PdfDict;
  readonly data: Uint8Array;
}

export interface PdfRef {
  readonly _tag: "PdfRef";
  readonly objectNumber: number;
  readonly generation: number;
}

export type PdfObject =
  | PdfNull
  | PdfBool
  | PdfNumber
  | PdfName
  | PdfString
  | PdfHexString
  | PdfArray
  | PdfDict
  | PdfStream
  | PdfRef;

const PDF_OBJECT_TAGS = new Set<PdfObject["_tag"]>([
  "PdfNull",
  "PdfBool",
  "PdfNumber",
  "PdfName",
  "PdfString",
  "PdfHexString",
  "PdfArray",
  "PdfDict",
  "PdfStream",
  "PdfRef",
]);

const NULL_SINGLETON: PdfNull = { _tag: "PdfNull" };

export const pdfNull = (): PdfNull => NULL_SINGLETON;

export const pdfBool = (value: boolean): PdfBool => ({ _tag: "PdfBool", value });

export const pdfNumber = (value: number): PdfNumber => ({ _tag: "PdfNumber", value });

export const pdfName = (value: string): PdfName => ({
  _tag: "PdfName",
  value: value.startsWith("/") ? value.slice(1) : value,
});

export const pdfString = (value: string): PdfString => ({ _tag: "PdfString", value });

export const pdfHexString = (bytes: Uint8Array): PdfHexString => ({
  _tag: "PdfHexString",
  bytes: new Uint8Array(bytes),
});

export const pdfArray = (items: ReadonlyArray<PdfObject> = []): PdfArray => ({
  _tag: "PdfArray",
  items: [...items],
});

export const pdfDict = (
  entries: Iterable<readonly [string, PdfObject]> | Record<string, PdfObject> = [],
): PdfDict => {
  const map = new Map<string, PdfObject>();
  if (Symbol.iterator in entries) {
    for (const [key, val] of entries) {
      map.set(key.startsWith("/") ? key.slice(1) : key, val);
    }
  } else {
    for (const [key, val] of Object.entries(entries)) {
      map.set(key.startsWith("/") ? key.slice(1) : key, val);
    }
  }
  return { _tag: "PdfDict", entries: map };
};

export const pdfStream = (dict: PdfDict, data: Uint8Array): PdfStream => ({
  _tag: "PdfStream",
  dict,
  data: new Uint8Array(data),
});

export const pdfRef = (objectNumber: number, generation = 0): PdfRef => ({
  _tag: "PdfRef",
  objectNumber,
  generation,
});

export const isPdfObject = (value: unknown): value is PdfObject =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  typeof (value as { _tag: unknown })._tag === "string" &&
  PDF_OBJECT_TAGS.has((value as { _tag: PdfObject["_tag"] })._tag);

export const isPdfNull = (value: PdfObject): value is PdfNull => value._tag === "PdfNull";

export const isPdfBool = (value: PdfObject): value is PdfBool => value._tag === "PdfBool";

export const isPdfNumber = (value: PdfObject): value is PdfNumber => value._tag === "PdfNumber";

export const isPdfName = (value: PdfObject): value is PdfName => value._tag === "PdfName";

export const isPdfString = (value: PdfObject): value is PdfString => value._tag === "PdfString";

export const isPdfHexString = (value: PdfObject): value is PdfHexString =>
  value._tag === "PdfHexString";

export const isPdfArray = (value: PdfObject): value is PdfArray => value._tag === "PdfArray";

export const isPdfDict = (value: PdfObject): value is PdfDict => value._tag === "PdfDict";

export const isPdfStream = (value: PdfObject): value is PdfStream => value._tag === "PdfStream";

export const isPdfRef = (value: PdfObject): value is PdfRef => value._tag === "PdfRef";
