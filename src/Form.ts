import { Effect, Function as Fn } from "effect";
import { formatNumber, type PdfColor } from "./Color.js";
import { PdfFormError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import { KAPPA } from "./Draw.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfHexString,
  isPdfName,
  isPdfNull,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  isPdfString,
  pdfArray,
  pdfBool,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
  type PdfDict,
  type PdfObject,
  type PdfRef,
} from "./Object.js";
import * as Page from "./Page.js";
import {
  encodeWinAnsi,
  getStandardCharWidth,
  isStandardFontName,
  type StandardFontName,
} from "./StandardFonts.js";

const textEncoder = new TextEncoder();

// ---------------------------------------------------------------------------
// AcroForm Field Flags (ISO 32000-1 Tables 221, 226, 228, 230)
// ---------------------------------------------------------------------------

const FF_READ_ONLY = 1 << 0; // Bit 1
const FF_REQUIRED = 1 << 1; // Bit 2
const FF_MULTILINE = 1 << 12; // Bit 13 (Tx)
const FF_RADIO = 1 << 15; // Bit 16 (Btn)
const FF_PUSHBUTTON = 1 << 16; // Bit 17 (Btn)
const FF_COMBO = 1 << 17; // Bit 18 (Ch)
const FF_EDIT = 1 << 18; // Bit 19 (Ch)
const FF_MULTI_SELECT = 1 << 21; // Bit 22 (Ch)

const ANNOT_FLAG_PRINT = 1 << 2; // Bit 3 = 4

// ---------------------------------------------------------------------------
// Public Field Model
// ---------------------------------------------------------------------------

export interface FormWidget {
  readonly ref: PdfRef;
  readonly rect?: readonly [number, number, number, number] | undefined;
  readonly pageIndex?: number | undefined;
  readonly pageRef?: PdfRef | undefined;
  readonly rotation?: number | undefined;
  readonly da?: string | undefined;
  readonly borderWidth?: number | undefined;
  readonly borderColor?: ReadonlyArray<number> | undefined;
  readonly backgroundColor?: ReadonlyArray<number> | undefined;
  readonly onValue?: string | undefined;
}

export interface TextField {
  readonly _tag: "TextField";
  readonly name: string;
  readonly ref: PdfRef;
  readonly value: string;
  readonly maxLength?: number | undefined;
  readonly multiline: boolean;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly rect?: Page.PageBox | undefined;
  readonly pageRef?: PdfRef | undefined;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export interface CheckBox {
  readonly _tag: "CheckBox";
  readonly name: string;
  readonly ref: PdfRef;
  readonly checked: boolean;
  readonly onValue: string;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export interface RadioGroup {
  readonly _tag: "RadioGroup";
  readonly name: string;
  readonly ref: PdfRef;
  readonly selected?: string | undefined;
  readonly options: ReadonlyArray<string>;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export interface Dropdown {
  readonly _tag: "Dropdown";
  readonly name: string;
  readonly ref: PdfRef;
  readonly selected?: string | undefined;
  readonly selectedValues?: ReadonlyArray<string> | undefined;
  readonly options: ReadonlyArray<string>;
  readonly editable: boolean;
  readonly multiSelect: boolean;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export interface OptionList {
  readonly _tag: "OptionList";
  readonly name: string;
  readonly ref: PdfRef;
  readonly selected: ReadonlyArray<string>;
  readonly options: ReadonlyArray<string>;
  readonly multiSelect: boolean;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export interface Button {
  readonly _tag: "Button";
  readonly name: string;
  readonly ref: PdfRef;
  readonly label?: string | undefined;
  readonly readOnly: boolean;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export interface SignatureField {
  readonly _tag: "SignatureField";
  readonly name: string;
  readonly ref: PdfRef;
  readonly isSigned: boolean;
  readonly signerName?: string | undefined;
  readonly reason?: string | undefined;
  readonly location?: string | undefined;
  readonly signingTime?: string | undefined;
  readonly filter?: string | undefined;
  readonly subFilter?: string | undefined;
  readonly byteRange?: ReadonlyArray<number> | undefined;
  readonly contentsLength?: number | undefined;
  readonly readOnly: boolean;
  readonly required: boolean;
  readonly widgets: ReadonlyArray<FormWidget>;
}

export type PdfFormField =
  | TextField
  | CheckBox
  | RadioGroup
  | Dropdown
  | OptionList
  | Button
  | SignatureField;

// ---------------------------------------------------------------------------
// Creation Option Types
// ---------------------------------------------------------------------------

export interface WidgetStyleOptions {
  readonly borderWidth?: number | undefined;
  readonly borderColor?: PdfColor | undefined;
  readonly backgroundColor?: PdfColor | undefined;
}

export interface CreateTextFieldOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly value?: string | undefined;
  readonly fontSize?: number | undefined;
  readonly multiline?: boolean | undefined;
  readonly maxLength?: number | undefined;
  readonly readOnly?: boolean | undefined;
  readonly required?: boolean | undefined;
}

export interface CreateCheckBoxOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly checked?: boolean | undefined;
  readonly onValue?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly required?: boolean | undefined;
}

export interface CreateRadioOptionSpec extends WidgetStyleOptions {
  readonly value: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CreateRadioGroupOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly options: ReadonlyArray<CreateRadioOptionSpec>;
  readonly selected?: string | undefined;
  readonly readOnly?: boolean | undefined;
  readonly required?: boolean | undefined;
}

export interface CreateDropdownOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly options: ReadonlyArray<string>;
  readonly selected?: string | ReadonlyArray<string> | undefined;
  readonly editable?: boolean | undefined;
  readonly multiSelect?: boolean | undefined;
  readonly fontSize?: number | undefined;
  readonly readOnly?: boolean | undefined;
  readonly required?: boolean | undefined;
}

export interface CreateOptionListOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly options: ReadonlyArray<string>;
  readonly selected?: ReadonlyArray<string> | undefined;
  readonly multiSelect?: boolean | undefined;
  readonly fontSize?: number | undefined;
  readonly readOnly?: boolean | undefined;
  readonly required?: boolean | undefined;
}

export interface CreateButtonOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly label?: string | undefined;
  readonly fontSize?: number | undefined;
  readonly readOnly?: boolean | undefined;
}

export interface CreateSignatureFieldOptions extends WidgetStyleOptions {
  readonly name: string;
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly required?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
}

export interface AddWidgetOptions extends WidgetStyleOptions {
  readonly pageIndex: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly onValue?: string | undefined;
  readonly rotation?: number | undefined;
}

export interface SetTextOptions {
  readonly fontSize?: number | undefined;
  readonly truncate?: boolean | undefined;
}

export interface GetFieldsOptions {
  readonly allowXfa?: boolean | undefined;
}

export interface FillFieldsOptions {
  readonly allowXfa?: boolean | undefined;
}

export interface FlattenOptions {
  readonly allowSigned?: boolean | undefined;
  readonly allowXfa?: boolean | undefined;
}

export type FillFieldValue = string | boolean | ReadonlyArray<string>;

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

interface InternalFieldRecord {
  readonly field: PdfFormField;
  readonly ref: PdfRef;
  readonly dict: PdfDict;
  readonly ft: string;
  readonly ff: number;
  readonly da?: string | undefined;
  readonly widgets: ReadonlyArray<{ readonly ref: PdfRef; readonly dict: PdfDict }>;
}

const failForm = (
  message: string,
  fieldName?: string,
  cause?: unknown,
): Effect.Effect<never, PdfFormError> =>
  Effect.fail(
    new PdfFormError({
      message,
      ...(fieldName !== undefined ? { fieldName } : {}),
      ...(cause !== undefined ? { cause } : {}),
    }),
  );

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

const escapePdfLiteral = (text: string): string => {
  let out = "(";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = text.charCodeAt(i);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === "(") {
      out += "\\(";
    } else if (ch === ")") {
      out += "\\)";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else if (code <= 0xff) {
      out += `\\${code.toString(8).padStart(3, "0")}`;
    } else {
      out += "?";
    }
  }
  out += ")";
  return out;
};

const parseRawRect = (
  doc: Document.PdfDocument,
  obj: PdfObject | undefined,
): readonly [number, number, number, number] | undefined => {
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
  return [n0.value, n1.value, n2.value, n3.value] as const;
};

const parseRect = (
  doc: Document.PdfDocument,
  obj: PdfObject | undefined,
): Page.PageBox | undefined => {
  const raw = parseRawRect(doc, obj);
  if (raw === undefined) {
    return undefined;
  }
  return {
    x: Math.min(raw[0], raw[2]),
    y: Math.min(raw[1], raw[3]),
    width: Math.abs(raw[2] - raw[0]),
    height: Math.abs(raw[3] - raw[1]),
  };
};

const extractNumberArray = (
  doc: Document.PdfDocument,
  obj: PdfObject | undefined,
): ReadonlyArray<number> | undefined => {
  const resolved = Document.resolve(doc, obj);
  if (resolved === undefined || !isPdfArray(resolved)) {
    return undefined;
  }
  const nums: Array<number> = [];
  for (const item of resolved.items) {
    const r = Document.resolve(doc, item);
    if (r === undefined || !isPdfNumber(r)) {
      return undefined;
    }
    nums.push(r.value);
  }
  return nums;
};

const colorToPdfArray = (color: PdfColor) => {
  switch (color._tag) {
    case "Gray":
      return pdfArray([pdfNumber(color.gray)]);
    case "Rgb":
      return pdfArray([pdfNumber(color.r), pdfNumber(color.g), pdfNumber(color.b)]);
    case "Cmyk":
      return pdfArray([
        pdfNumber(color.c),
        pdfNumber(color.m),
        pdfNumber(color.y),
        pdfNumber(color.k),
      ]);
  }
};

const applyWidgetStyling = (
  entries: Array<readonly [string, PdfObject]>,
  opts: {
    readonly borderWidth?: number | undefined;
    readonly borderColor?: PdfColor | undefined;
    readonly backgroundColor?: PdfColor | undefined;
    readonly rotation?: number | undefined;
    readonly label?: string | undefined;
  },
): void => {
  if (
    opts.borderWidth !== undefined &&
    Number.isFinite(opts.borderWidth) &&
    opts.borderWidth >= 0
  ) {
    entries.push(["BS", pdfDict([["W", pdfNumber(opts.borderWidth)]])]);
  }
  const mkEntries: Array<readonly [string, PdfObject]> = [];
  if (opts.label !== undefined) {
    mkEntries.push(["CA", pdfString(opts.label)]);
  }
  if (opts.borderColor !== undefined) {
    mkEntries.push(["BC", colorToPdfArray(opts.borderColor)]);
  }
  if (opts.backgroundColor !== undefined) {
    mkEntries.push(["BG", colorToPdfArray(opts.backgroundColor)]);
  }
  if (opts.rotation !== undefined && Number.isFinite(opts.rotation)) {
    mkEntries.push(["R", pdfNumber(opts.rotation)]);
  }
  if (mkEntries.length > 0) {
    entries.push(["MK", pdfDict(mkEntries)]);
  }
};

const updateDaFontSize = (existingDa: string | undefined, fontSize: number): string => {
  const formattedSize = formatNumber(fontSize);
  if (existingDa !== undefined && existingDa.trim().length > 0) {
    const pattern = /(\/[^\s/[\]()<>]+\s+)[0-9]+(?:\.[0-9]+)?(\s+Tf)/;
    if (pattern.test(existingDa)) {
      return existingDa.replace(pattern, `$1${formattedSize}$2`);
    }
  }
  return `/Helv ${formattedSize} Tf 0 g`;
};

const rectToPdfArray = (x: number, y: number, width: number, height: number) =>
  pdfArray([pdfNumber(x), pdfNumber(y), pdfNumber(x + width), pdfNumber(y + height)]);

const validateRect = (
  x: number,
  y: number,
  width: number,
  height: number,
  fieldName: string,
): Effect.Effect<void, PdfFormError> => {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return failForm(
      `Invalid field rectangle for "${fieldName}": x=${x}, y=${y}, width=${width}, height=${height}`,
      fieldName,
    );
  }
  return Effect.void;
};

const validateFieldName = (name: string): Effect.Effect<void, PdfFormError> => {
  if (name.trim().length === 0) {
    return failForm("Field name cannot be empty", name);
  }
  return Effect.void;
};

const getAcroFormInfo = (
  doc: Document.PdfDocument,
): { readonly ref?: PdfRef | undefined; readonly dict: PdfDict } | undefined => {
  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return undefined;
  }
  const entry = catalog.entries.get("AcroForm");
  if (entry === undefined) {
    return undefined;
  }
  const ref = isPdfRef(entry) ? entry : undefined;
  const resolved = Document.resolve(doc, entry);
  if (resolved === undefined || !isPdfDict(resolved)) {
    return undefined;
  }
  return { ...(ref !== undefined ? { ref } : {}), dict: resolved };
};

const XFA_ONLY_ERROR_MESSAGE =
  "XFA-only forms are not supported by AcroForm operations; use Xfa.readXfaData/fillXfaData or stripXfa";

const isXfaOnlyForm = (doc: Document.PdfDocument): boolean => {
  const acroInfo = getAcroFormInfo(doc);
  if (acroInfo === undefined) {
    return false;
  }
  const xfaEntry = acroInfo.dict.entries.get("XFA");
  if (xfaEntry === undefined) {
    return false;
  }
  const resolvedXfa = Document.resolve(doc, xfaEntry);
  if (resolvedXfa !== undefined && isPdfNull(resolvedXfa)) {
    return false;
  }
  const fieldsObj = Document.resolve(doc, acroInfo.dict.entries.get("Fields"));
  const hasFields = fieldsObj !== undefined && isPdfArray(fieldsObj) && fieldsObj.items.length > 0;
  return !hasFields;
};

const checkNotXfaOnly = (
  doc: Document.PdfDocument,
  allowXfa?: boolean,
): Effect.Effect<void, PdfFormError> => {
  if (allowXfa !== true && isXfaOnlyForm(doc)) {
    return failForm(XFA_ONLY_ERROR_MESSAGE);
  }
  return Effect.void;
};

const extractChoiceOptions = (
  doc: Document.PdfDocument,
  optObj: PdfObject | undefined,
): ReadonlyArray<string> => {
  const resolved = Document.resolve(doc, optObj);
  if (resolved === undefined || !isPdfArray(resolved)) {
    return [];
  }
  const options: Array<string> = [];
  for (const item of resolved.items) {
    const r = Document.resolve(doc, item);
    if (r === undefined) {
      continue;
    }
    if (isPdfString(r) || isPdfHexString(r)) {
      const decoded = decodePdfTextString(r);
      if (decoded !== undefined) {
        options.push(decoded);
      }
    } else if (isPdfArray(r) && r.items.length > 0) {
      // [exportValue, displayValue] — use displayValue if present, else exportValue
      const displayObj = Document.resolve(doc, r.items[1] ?? r.items[0]);
      const exportObj = Document.resolve(doc, r.items[0]);
      const decoded = decodePdfTextString(displayObj) ?? decodePdfTextString(exportObj);
      if (decoded !== undefined) {
        options.push(decoded);
      }
    }
  }
  return options;
};

const extractWidgetOnValue = (
  doc: Document.PdfDocument,
  widgetDict: PdfDict,
): string | undefined => {
  const apObj = Document.resolve(doc, widgetDict.entries.get("AP"));
  if (apObj !== undefined && isPdfDict(apObj)) {
    const nObj = Document.resolve(doc, apObj.entries.get("N"));
    if (nObj !== undefined && isPdfDict(nObj)) {
      for (const key of nObj.entries.keys()) {
        if (key !== "Off") {
          return key;
        }
      }
    }
  }
  const asObj = Document.resolve(doc, widgetDict.entries.get("AS"));
  if (asObj !== undefined && isPdfName(asObj) && asObj.value !== "Off") {
    return asObj.value;
  }
  return undefined;
};

const hasChildField = (doc: Document.PdfDocument, kids: ReadonlyArray<PdfObject>): boolean => {
  for (const kid of kids) {
    const resolved = Document.resolve(doc, kid);
    if (resolved !== undefined && isPdfDict(resolved)) {
      if (resolved.entries.has("T")) {
        return true;
      }
      const grandKids = Document.resolve(doc, resolved.entries.get("Kids"));
      if (grandKids !== undefined && isPdfArray(grandKids) && hasChildField(doc, grandKids.items)) {
        return true;
      }
    }
  }
  return false;
};

const buildPageLookup = (
  doc: Document.PdfDocument,
): {
  readonly pageIndexByObjNum: ReadonlyMap<number, number>;
  readonly widgetToPage: ReadonlyMap<number, { readonly ref: PdfRef; readonly index: number }>;
} => {
  const pageIndexByObjNum = new Map<number, number>();
  const widgetToPage = new Map<number, { readonly ref: PdfRef; readonly index: number }>();
  const pageRefs = Page.getPageRefs(doc);
  for (let i = 0; i < pageRefs.length; i++) {
    const pageRef = pageRefs[i]!;
    pageIndexByObjNum.set(pageRef.objectNumber, i);
    const pageObj = Document.resolve(doc, pageRef);
    if (pageObj === undefined || !isPdfDict(pageObj)) {
      continue;
    }
    const annotsObj = Document.resolve(doc, pageObj.entries.get("Annots"));
    if (annotsObj === undefined || !isPdfArray(annotsObj)) {
      continue;
    }
    for (const item of annotsObj.items) {
      if (isPdfRef(item)) {
        widgetToPage.set(item.objectNumber, { ref: pageRef, index: i });
      }
    }
  }
  return { pageIndexByObjNum, widgetToPage };
};

const extractFormWidget = (
  doc: Document.PdfDocument,
  widgetRef: PdfRef,
  widgetDict: PdfDict,
  inheritedDa: string | undefined,
  pageIndexByObjNum: ReadonlyMap<number, number>,
  widgetToPage: ReadonlyMap<number, { readonly ref: PdfRef; readonly index: number }>,
): FormWidget => {
  const rect = parseRawRect(doc, widgetDict.entries.get("Rect"));

  let pageRef: PdfRef | undefined;
  let pageIndex: number | undefined;
  const pEntry = widgetDict.entries.get("P");
  if (pEntry !== undefined && isPdfRef(pEntry)) {
    pageRef = pEntry;
    pageIndex = pageIndexByObjNum.get(pEntry.objectNumber);
    if (pageIndex === undefined) {
      pageIndex = widgetToPage.get(widgetRef.objectNumber)?.index;
    }
  } else {
    const owner = widgetToPage.get(widgetRef.objectNumber);
    if (owner !== undefined) {
      pageRef = owner.ref;
      pageIndex = owner.index;
    }
  }

  let rotation: number | undefined;
  let borderColor: ReadonlyArray<number> | undefined;
  let backgroundColor: ReadonlyArray<number> | undefined;
  const mkObj = Document.resolve(doc, widgetDict.entries.get("MK"));
  if (mkObj !== undefined && isPdfDict(mkObj)) {
    const rObj = Document.resolve(doc, mkObj.entries.get("R"));
    if (rObj !== undefined && isPdfNumber(rObj)) {
      rotation = rObj.value;
    }
    borderColor = extractNumberArray(doc, mkObj.entries.get("BC"));
    backgroundColor = extractNumberArray(doc, mkObj.entries.get("BG"));
  }

  let borderWidth: number | undefined;
  const bsObj = Document.resolve(doc, widgetDict.entries.get("BS"));
  if (bsObj !== undefined && isPdfDict(bsObj)) {
    const wObj = Document.resolve(doc, bsObj.entries.get("W"));
    if (wObj !== undefined && isPdfNumber(wObj)) {
      borderWidth = wObj.value;
    }
  }

  const da =
    decodePdfTextString(Document.resolve(doc, widgetDict.entries.get("DA"))) ?? inheritedDa;
  const onValue = extractWidgetOnValue(doc, widgetDict);

  return {
    ref: widgetRef,
    ...(rect !== undefined ? { rect } : {}),
    ...(pageIndex !== undefined ? { pageIndex } : {}),
    ...(pageRef !== undefined ? { pageRef } : {}),
    ...(rotation !== undefined ? { rotation } : {}),
    ...(da !== undefined ? { da } : {}),
    ...(borderWidth !== undefined ? { borderWidth } : {}),
    ...(borderColor !== undefined ? { borderColor } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(onValue !== undefined ? { onValue } : {}),
  };
};

const collectInternalFields = (doc: Document.PdfDocument): ReadonlyArray<InternalFieldRecord> => {
  const acroInfo = getAcroFormInfo(doc);
  if (acroInfo === undefined) {
    return [];
  }
  const fieldsObj = Document.resolve(doc, acroInfo.dict.entries.get("Fields"));
  if (fieldsObj === undefined || !isPdfArray(fieldsObj)) {
    return [];
  }

  const { pageIndexByObjNum, widgetToPage } = buildPageLookup(doc);
  const rootDa = decodePdfTextString(Document.resolve(doc, acroInfo.dict.entries.get("DA")));
  const records: Array<InternalFieldRecord> = [];
  const visited = new Set<number>();

  interface InheritedAttrs {
    readonly ft?: string | undefined;
    readonly ff?: number | undefined;
    readonly da?: string | undefined;
    readonly v?: PdfObject | undefined;
    readonly opt?: PdfObject | undefined;
    readonly maxLen?: number | undefined;
  }

  const walk = (
    nodeObj: PdfObject,
    parentName: string | undefined,
    inherited: InheritedAttrs,
  ): void => {
    if (!isPdfRef(nodeObj)) {
      return;
    }
    if (visited.has(nodeObj.objectNumber)) {
      return;
    }
    visited.add(nodeObj.objectNumber);

    const dict = Document.resolve(doc, nodeObj);
    if (dict === undefined || !isPdfDict(dict)) {
      return;
    }

    const partialName = decodePdfTextString(Document.resolve(doc, dict.entries.get("T")));
    const qualifiedName =
      partialName !== undefined && partialName.length > 0
        ? parentName !== undefined && parentName.length > 0
          ? `${parentName}.${partialName}`
          : partialName
        : parentName;

    const ftObj = Document.resolve(doc, dict.entries.get("FT"));
    const ft = ftObj !== undefined && isPdfName(ftObj) ? ftObj.value : inherited.ft;

    const ffObj = Document.resolve(doc, dict.entries.get("Ff"));
    const ff = ffObj !== undefined && isPdfNumber(ffObj) ? ffObj.value : inherited.ff;

    const daObj = Document.resolve(doc, dict.entries.get("DA"));
    const da = decodePdfTextString(daObj) ?? inherited.da;

    const vObj = dict.entries.has("V") ? dict.entries.get("V") : inherited.v;
    const optObj = dict.entries.has("Opt") ? dict.entries.get("Opt") : inherited.opt;

    const maxLenObj = Document.resolve(doc, dict.entries.get("MaxLen"));
    const maxLen =
      maxLenObj !== undefined && isPdfNumber(maxLenObj) ? maxLenObj.value : inherited.maxLen;

    const nextInherited: InheritedAttrs = {
      ...(ft !== undefined ? { ft } : {}),
      ...(ff !== undefined ? { ff } : {}),
      ...(da !== undefined ? { da } : {}),
      ...(vObj !== undefined ? { v: vObj } : {}),
      ...(optObj !== undefined ? { opt: optObj } : {}),
      ...(maxLen !== undefined ? { maxLen } : {}),
    };

    const kidsObj = Document.resolve(doc, dict.entries.get("Kids"));
    if (kidsObj !== undefined && isPdfArray(kidsObj) && kidsObj.items.length > 0) {
      if (hasChildField(doc, kidsObj.items)) {
        for (const kid of kidsObj.items) {
          walk(kid, qualifiedName, nextInherited);
        }
        return;
      }
    }

    // Terminal field
    if (qualifiedName === undefined || ft === undefined) {
      return;
    }

    const flags = ff ?? 0;
    const readOnly = (flags & FF_READ_ONLY) !== 0;
    const required = (flags & FF_REQUIRED) !== 0;

    // Collect widget annotations for this terminal field
    const widgets: Array<{ readonly ref: PdfRef; readonly dict: PdfDict }> = [];
    if (kidsObj !== undefined && isPdfArray(kidsObj) && kidsObj.items.length > 0) {
      for (const kid of kidsObj.items) {
        if (isPdfRef(kid)) {
          const kidDict = Document.resolve(doc, kid);
          if (kidDict !== undefined && isPdfDict(kidDict)) {
            widgets.push({ ref: kid, dict: kidDict });
          }
        }
      }
    } else {
      widgets.push({ ref: nodeObj, dict });
    }

    const formWidgets: ReadonlyArray<FormWidget> = widgets.map((w) =>
      extractFormWidget(doc, w.ref, w.dict, da, pageIndexByObjNum, widgetToPage),
    );
    const firstWidget = widgets[0];
    const resolvedV = Document.resolve(doc, vObj);

    let field: PdfFormField | undefined;

    if (ft === "Tx") {
      const value = decodePdfTextString(resolvedV) ?? "";
      const multiline = (flags & FF_MULTILINE) !== 0;
      const rect =
        firstWidget !== undefined
          ? parseRect(doc, firstWidget.dict.entries.get("Rect"))
          : undefined;
      const pageRef = formWidgets[0]?.pageRef;
      field = {
        _tag: "TextField",
        name: qualifiedName,
        ref: nodeObj,
        value,
        ...(maxLen !== undefined ? { maxLength: maxLen } : {}),
        multiline,
        readOnly,
        required,
        ...(rect !== undefined ? { rect } : {}),
        ...(pageRef !== undefined ? { pageRef } : {}),
        widgets: formWidgets,
      };
    } else if (ft === "Btn") {
      if ((flags & FF_PUSHBUTTON) !== 0) {
        let label: string | undefined;
        for (const w of widgets) {
          const mkObj = Document.resolve(doc, w.dict.entries.get("MK"));
          if (mkObj !== undefined && isPdfDict(mkObj)) {
            const ca = decodePdfTextString(Document.resolve(doc, mkObj.entries.get("CA")));
            if (ca !== undefined) {
              label = ca;
              break;
            }
          }
        }
        field = {
          _tag: "Button",
          name: qualifiedName,
          ref: nodeObj,
          ...(label !== undefined ? { label } : {}),
          readOnly,
          widgets: formWidgets,
        };
      } else if ((flags & FF_RADIO) !== 0) {
        const optValues = extractChoiceOptions(doc, optObj);
        const optionSet = new Set<string>();
        const options: Array<string> = [];
        if (optValues.length > 0) {
          for (const opt of optValues) {
            if (!optionSet.has(opt)) {
              optionSet.add(opt);
              options.push(opt);
            }
          }
        } else {
          for (const w of widgets) {
            const onVal = extractWidgetOnValue(doc, w.dict);
            if (onVal !== undefined && !optionSet.has(onVal)) {
              optionSet.add(onVal);
              options.push(onVal);
            }
          }
        }

        const resolveRadioSelection = (rawState: string): string => {
          if (optValues.length === 0) {
            return rawState;
          }
          // Check if rawState matches a widget's appearance state name and map via /Opt[i]
          for (let i = 0; i < widgets.length; i++) {
            const w = widgets[i]!;
            const onVal = extractWidgetOnValue(doc, w.dict);
            if (onVal === rawState && optValues[i] !== undefined) {
              return optValues[i]!;
            }
          }
          // Fallback: numeric index into /Opt
          if (/^\d+$/.test(rawState)) {
            const idx = Number.parseInt(rawState, 10);
            if (optValues[idx] !== undefined) {
              return optValues[idx]!;
            }
          }
          return rawState;
        };

        let selected: string | undefined;
        if (resolvedV !== undefined && isPdfName(resolvedV) && resolvedV.value !== "Off") {
          selected = resolveRadioSelection(resolvedV.value);
        } else {
          for (let i = 0; i < widgets.length; i++) {
            const w = widgets[i]!;
            const asObj = Document.resolve(doc, w.dict.entries.get("AS"));
            if (asObj !== undefined && isPdfName(asObj) && asObj.value !== "Off") {
              selected = optValues[i] ?? resolveRadioSelection(asObj.value);
              break;
            }
          }
        }
        field = {
          _tag: "RadioGroup",
          name: qualifiedName,
          ref: nodeObj,
          ...(selected !== undefined ? { selected } : {}),
          options,
          readOnly,
          required,
          widgets: formWidgets,
        };
      } else {
        // CheckBox
        let onValue: string | undefined;
        for (const w of widgets) {
          onValue = extractWidgetOnValue(doc, w.dict);
          if (onValue !== undefined) {
            break;
          }
        }
        if (
          onValue === undefined &&
          resolvedV !== undefined &&
          isPdfName(resolvedV) &&
          resolvedV.value !== "Off"
        ) {
          onValue = resolvedV.value;
        }
        const resolvedOnValue = onValue ?? "Yes";

        let checked = false;
        if (resolvedV !== undefined && isPdfName(resolvedV)) {
          checked = resolvedV.value !== "Off" && resolvedV.value.length > 0;
        } else if (firstWidget !== undefined) {
          const asObj = Document.resolve(doc, firstWidget.dict.entries.get("AS"));
          if (asObj !== undefined && isPdfName(asObj)) {
            checked = asObj.value !== "Off" && asObj.value.length > 0;
          }
        }

        field = {
          _tag: "CheckBox",
          name: qualifiedName,
          ref: nodeObj,
          checked,
          onValue: resolvedOnValue,
          readOnly,
          required,
          widgets: formWidgets,
        };
      }
    } else if (ft === "Ch") {
      const options = extractChoiceOptions(doc, optObj);
      if ((flags & FF_COMBO) !== 0) {
        const multiSelect = (flags & FF_MULTI_SELECT) !== 0;
        const selectedValuesList: Array<string> = [];
        if (resolvedV !== undefined) {
          if (isPdfString(resolvedV) || isPdfHexString(resolvedV)) {
            const decoded = decodePdfTextString(resolvedV);
            if (decoded !== undefined) {
              selectedValuesList.push(decoded);
            }
          } else if (isPdfArray(resolvedV)) {
            for (const item of resolvedV.items) {
              const decoded = decodePdfTextString(Document.resolve(doc, item));
              if (decoded !== undefined) {
                selectedValuesList.push(decoded);
              }
            }
          }
        }
        const selected = selectedValuesList[0];
        field = {
          _tag: "Dropdown",
          name: qualifiedName,
          ref: nodeObj,
          ...(selected !== undefined ? { selected } : {}),
          ...(selectedValuesList.length > 0 ? { selectedValues: selectedValuesList } : {}),
          options,
          editable: (flags & FF_EDIT) !== 0,
          multiSelect,
          readOnly,
          required,
          widgets: formWidgets,
        };
      } else {
        const selected: Array<string> = [];
        if (resolvedV !== undefined) {
          if (isPdfString(resolvedV) || isPdfHexString(resolvedV)) {
            const decoded = decodePdfTextString(resolvedV);
            if (decoded !== undefined) {
              selected.push(decoded);
            }
          } else if (isPdfArray(resolvedV)) {
            for (const item of resolvedV.items) {
              const decoded = decodePdfTextString(Document.resolve(doc, item));
              if (decoded !== undefined) {
                selected.push(decoded);
              }
            }
          }
        }
        field = {
          _tag: "OptionList",
          name: qualifiedName,
          ref: nodeObj,
          selected,
          options,
          multiSelect: (flags & FF_MULTI_SELECT) !== 0,
          readOnly,
          required,
          widgets: formWidgets,
        };
      }
    } else if (ft === "Sig") {
      const isSigned = resolvedV !== undefined && isPdfDict(resolvedV);
      let signerName: string | undefined;
      let reason: string | undefined;
      let location: string | undefined;
      let signingTime: string | undefined;
      let filter: string | undefined;
      let subFilter: string | undefined;
      let byteRange: ReadonlyArray<number> | undefined;
      let contentsLength: number | undefined;

      if (isSigned) {
        signerName = decodePdfTextString(Document.resolve(doc, resolvedV.entries.get("Name")));
        reason = decodePdfTextString(Document.resolve(doc, resolvedV.entries.get("Reason")));
        location = decodePdfTextString(Document.resolve(doc, resolvedV.entries.get("Location")));
        signingTime = decodePdfTextString(Document.resolve(doc, resolvedV.entries.get("M")));

        const filterObj = Document.resolve(doc, resolvedV.entries.get("Filter"));
        if (filterObj !== undefined && isPdfName(filterObj)) {
          filter = filterObj.value;
        }

        const subFilterObj = Document.resolve(doc, resolvedV.entries.get("SubFilter"));
        if (subFilterObj !== undefined && isPdfName(subFilterObj)) {
          subFilter = subFilterObj.value;
        }

        const brObj = Document.resolve(doc, resolvedV.entries.get("ByteRange"));
        if (brObj !== undefined && isPdfArray(brObj)) {
          const nums: Array<number> = [];
          let allNumbers = true;
          for (const item of brObj.items) {
            const r = Document.resolve(doc, item);
            if (r !== undefined && isPdfNumber(r)) {
              nums.push(r.value);
            } else {
              allNumbers = false;
              break;
            }
          }
          if (allNumbers && nums.length > 0) {
            byteRange = nums;
          }
        }

        const contentsObj = Document.resolve(doc, resolvedV.entries.get("Contents"));
        if (contentsObj !== undefined) {
          if (isPdfHexString(contentsObj)) {
            contentsLength = contentsObj.bytes.byteLength;
          } else if (isPdfString(contentsObj)) {
            contentsLength = contentsObj.value.length;
          }
        }
      }

      field = {
        _tag: "SignatureField",
        name: qualifiedName,
        ref: nodeObj,
        isSigned,
        ...(signerName !== undefined ? { signerName } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(location !== undefined ? { location } : {}),
        ...(signingTime !== undefined ? { signingTime } : {}),
        ...(filter !== undefined ? { filter } : {}),
        ...(subFilter !== undefined ? { subFilter } : {}),
        ...(byteRange !== undefined ? { byteRange } : {}),
        ...(contentsLength !== undefined ? { contentsLength } : {}),
        readOnly,
        required,
        widgets: formWidgets,
      };
    }

    if (field !== undefined) {
      records.push({
        field,
        ref: nodeObj,
        dict,
        ft,
        ff: flags,
        ...(da !== undefined ? { da } : {}),
        widgets,
      });
    }
  };

  for (const fieldRef of fieldsObj.items) {
    walk(fieldRef, undefined, rootDa !== undefined ? { da: rootDa } : {});
  }

  return records;
};

const findInternalField = (
  doc: Document.PdfDocument,
  name: string,
): Effect.Effect<InternalFieldRecord, PdfFormError> => {
  const records = collectInternalFields(doc);
  const found = records.find((r) => r.field.name === name);
  if (found === undefined) {
    return failForm(`Form field "${name}" was not found`, name);
  }
  return Effect.succeed(found);
};

// ---------------------------------------------------------------------------
// AcroForm / DR Font / Page Annotation Helpers
// ---------------------------------------------------------------------------

const createHelveticaFontDict = (): PdfDict =>
  pdfDict([
    ["Type", pdfName("Font")],
    ["Subtype", pdfName("Type1")],
    ["BaseFont", pdfName("Helvetica")],
    ["Encoding", pdfName("WinAnsiEncoding")],
  ]);

/**
 * Ensures `/AcroForm` exists on the catalog with `/Fields`, `/DR /Font /Helv`,
 * `/DA`, and `/NeedAppearances true`. Returns the Helvetica font ref and updated doc.
 */
const ensureAcroForm = (
  doc: Document.PdfDocument,
): Effect.Effect<
  {
    readonly doc: Document.PdfDocument;
    readonly acroFormRef: PdfRef;
    readonly helvFontRef: PdfRef;
  },
  PdfFormError
> =>
  Effect.gen(function* () {
    const catalog = Document.getCatalog(doc);
    if (catalog === undefined) {
      return yield* failForm("PDF document is missing a valid /Catalog dictionary");
    }

    let current = doc;
    const existing = getAcroFormInfo(current);

    let acroFormRef: PdfRef;
    let acroEntries: Map<string, PdfObject>;

    if (existing !== undefined) {
      acroEntries = new Map(existing.dict.entries);
      if (existing.ref !== undefined) {
        acroFormRef = existing.ref;
      } else {
        const [allocatedRef, nextDoc] = Document.allocateObject(current, existing.dict);
        current = nextDoc;
        acroFormRef = allocatedRef;
        const nextCatalog = new Map(catalog.entries);
        nextCatalog.set("AcroForm", acroFormRef);
        current = Document.setObject(current, current.catalogRef, pdfDict(nextCatalog));
      }
    } else {
      acroEntries = new Map<string, PdfObject>();
      const [allocatedRef, nextDoc] = Document.allocateObject(current, pdfDict());
      current = nextDoc;
      acroFormRef = allocatedRef;
      const nextCatalog = new Map(catalog.entries);
      nextCatalog.set("AcroForm", acroFormRef);
      current = Document.setObject(current, current.catalogRef, pdfDict(nextCatalog));
    }

    // Ensure /Fields array exists
    if (!acroEntries.has("Fields")) {
      acroEntries.set("Fields", pdfArray([]));
    }

    // Ensure /DR /Font /Helv exists
    const drObj = Document.resolve(current, acroEntries.get("DR"));
    const drEntries = new Map<string, PdfObject>(
      drObj !== undefined && isPdfDict(drObj) ? drObj.entries : [],
    );
    const fontDictObj = Document.resolve(current, drEntries.get("Font"));
    const fontEntries = new Map<string, PdfObject>(
      fontDictObj !== undefined && isPdfDict(fontDictObj) ? fontDictObj.entries : [],
    );

    let helvFontRef: PdfRef;
    const existingHelv = fontEntries.get("Helv");
    if (existingHelv !== undefined && isPdfRef(existingHelv)) {
      helvFontRef = existingHelv;
    } else {
      const [allocatedFontRef, nextDoc] = Document.allocateObject(
        current,
        createHelveticaFontDict(),
      );
      current = nextDoc;
      helvFontRef = allocatedFontRef;
      fontEntries.set("Helv", helvFontRef);
    }

    drEntries.set("Font", pdfDict(fontEntries));
    acroEntries.set("DR", pdfDict(drEntries));

    if (!acroEntries.has("DA")) {
      acroEntries.set("DA", pdfString("/Helv 12 Tf 0 g"));
    }
    if (!acroEntries.has("NeedAppearances")) {
      acroEntries.set("NeedAppearances", pdfBool(true));
    }

    current = Document.setObject(current, acroFormRef, pdfDict(acroEntries));
    return { doc: current, acroFormRef, helvFontRef };
  });

const resolveAppearanceFont = (
  doc: Document.PdfDocument,
  da?: string,
): {
  readonly doc: Document.PdfDocument;
  readonly fontName: string;
  readonly fontRef: PdfRef;
  readonly fontSize: number;
} => {
  let parsedFontName = "Helv";
  let parsedFontSize = 0;

  if (da !== undefined) {
    const match = /\/([^\s/[\]()<>]+)\s+([0-9]+(?:\.[0-9]+)?)\s+Tf/.exec(da);
    if (match !== null) {
      if (match[1] !== undefined && match[1].length > 0) {
        parsedFontName = match[1];
      }
      if (match[2] !== undefined) {
        const size = Number.parseFloat(match[2]);
        if (Number.isFinite(size) && size >= 0) {
          parsedFontSize = size;
        }
      }
    }
  }

  // Look up parsedFontName in /AcroForm /DR /Font
  const acroInfo = getAcroFormInfo(doc);
  if (acroInfo !== undefined) {
    const drObj = Document.resolve(doc, acroInfo.dict.entries.get("DR"));
    if (drObj !== undefined && isPdfDict(drObj)) {
      const fontDictObj = Document.resolve(doc, drObj.entries.get("Font"));
      if (fontDictObj !== undefined && isPdfDict(fontDictObj)) {
        const entry = fontDictObj.entries.get(parsedFontName);
        if (entry !== undefined && isPdfRef(entry)) {
          return { doc, fontName: parsedFontName, fontRef: entry, fontSize: parsedFontSize };
        }
        if (entry !== undefined && isPdfDict(entry)) {
          const [ref, nextDoc] = Document.allocateObject(doc, entry);
          return { doc: nextDoc, fontName: parsedFontName, fontRef: ref, fontSize: parsedFontSize };
        }
        // Fallback to /Helv if present in /DR /Font
        const helvEntry = fontDictObj.entries.get("Helv");
        if (helvEntry !== undefined && isPdfRef(helvEntry)) {
          return { doc, fontName: "Helv", fontRef: helvEntry, fontSize: parsedFontSize };
        }
      }
    }
  }

  // Automatic Helvetica fallback when /DR font is missing
  const [helvRef, nextDoc] = Document.allocateObject(doc, createHelveticaFontDict());
  return { doc: nextDoc, fontName: "Helv", fontRef: helvRef, fontSize: parsedFontSize };
};

const addFieldToAcroForm = (
  doc: Document.PdfDocument,
  acroFormRef: PdfRef,
  fieldRef: PdfRef,
): Document.PdfDocument => {
  const acroObj = Document.resolve(doc, acroFormRef);
  if (acroObj === undefined || !isPdfDict(acroObj)) {
    return doc;
  }
  const fieldsObj = Document.resolve(doc, acroObj.entries.get("Fields"));
  const existingFields = fieldsObj !== undefined && isPdfArray(fieldsObj) ? fieldsObj.items : [];
  const nextEntries = new Map(acroObj.entries);
  nextEntries.set("Fields", pdfArray([...existingFields, fieldRef]));
  return Document.setObject(doc, acroFormRef, pdfDict(nextEntries));
};

const addWidgetToPageAnnots = (
  doc: Document.PdfDocument,
  pageRef: PdfRef,
  widgetRef: PdfRef,
): Effect.Effect<Document.PdfDocument, PdfFormError> => {
  const pageObj = Document.resolve(doc, pageRef);
  if (pageObj === undefined || !isPdfDict(pageObj)) {
    return failForm(
      `Page reference ${pageRef.objectNumber} ${pageRef.generation} R is missing or not a dictionary`,
    );
  }
  const annotsObj = Document.resolve(doc, pageObj.entries.get("Annots"));
  const existingAnnots = annotsObj !== undefined && isPdfArray(annotsObj) ? annotsObj.items : [];
  const nextEntries = new Map(pageObj.entries);
  nextEntries.set("Annots", pdfArray([...existingAnnots, widgetRef]));
  return Effect.succeed(Document.setObject(doc, pageRef, pdfDict(nextEntries)));
};

const getPageRefByIndex = (
  doc: Document.PdfDocument,
  pageIndex: number,
  fieldName: string,
): Effect.Effect<PdfRef, PdfFormError> => {
  const refs = Page.getPageRefs(doc);
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= refs.length) {
    return failForm(
      `Page index ${pageIndex} is out of bounds for field "${fieldName}" (document has ${refs.length} pages)`,
      fieldName,
    );
  }
  return Effect.succeed(refs[pageIndex]!);
};

// ---------------------------------------------------------------------------
// Appearance Stream Generation
// ---------------------------------------------------------------------------

const makeAppearanceStream = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
  content: string,
  fontResource?: { readonly name: string; readonly ref: PdfRef },
): readonly [PdfRef, Document.PdfDocument] => {
  const data = textEncoder.encode(content);
  const resourcesEntries: Array<readonly [string, PdfObject]> = [];
  if (fontResource !== undefined) {
    resourcesEntries.push(["Font", pdfDict([[fontResource.name, fontResource.ref]])]);
  }
  const streamDict = pdfDict([
    ["Type", pdfName("XObject")],
    ["Subtype", pdfName("Form")],
    ["FormType", pdfNumber(1)],
    ["BBox", pdfArray([pdfNumber(0), pdfNumber(0), pdfNumber(width), pdfNumber(height)])],
    ["Resources", pdfDict(resourcesEntries)],
    ["Length", pdfNumber(data.byteLength)],
  ]);
  return Document.allocateObject(doc, pdfStream(streamDict, data));
};

const FONT_NAME_ALIASES: Readonly<Record<string, StandardFontName>> = {
  Helv: "Helvetica",
  HeBo: "Helvetica-Bold",
  HeOb: "Helvetica-Oblique",
  HeBI: "Helvetica-BoldOblique",
  TiRo: "Times-Roman",
  TiBo: "Times-Bold",
  TiIt: "Times-Italic",
  TiBI: "Times-BoldItalic",
  Cour: "Courier",
  CoBo: "Courier-Bold",
  CoOb: "Courier-Oblique",
  CoBI: "Courier-BoldOblique",
  Symb: "Symbol",
  ZaDb: "ZapfDingbats",
};

const resolveMetricsFontName = (
  doc: Document.PdfDocument,
  fontRef: PdfRef,
  fontName: string,
): StandardFontName => {
  const fontObj = Document.resolve(doc, fontRef);
  if (fontObj !== undefined && isPdfDict(fontObj)) {
    const baseFontObj = Document.resolve(doc, fontObj.entries.get("BaseFont"));
    if (baseFontObj !== undefined && isPdfName(baseFontObj)) {
      const stripped = baseFontObj.value.replace(/^[A-Z]{6}\+/, "");
      if (isStandardFontName(stripped)) return stripped;
      const alias = FONT_NAME_ALIASES[stripped];
      if (alias !== undefined) return alias;
    }
  }
  if (isStandardFontName(fontName)) return fontName;
  return FONT_NAME_ALIASES[fontName] ?? "Helvetica";
};

const measureAppearanceTextWidth = (
  text: string,
  fontSize: number,
  fontName: StandardFontName,
): number => {
  const bytes = encodeWinAnsi(text);
  let total = 0;
  for (let i = 0; i < bytes.length; i++) {
    total += getStandardCharWidth(fontName, bytes[i]!);
  }
  return (total * fontSize) / 1000;
};

const wrapAppearanceText = (
  value: string,
  maxWidth: number,
  fontSize: number,
  fontName: StandardFontName,
): ReadonlyArray<string> => {
  const paragraphs = value.split(/\r\n|\r|\n/);
  if (maxWidth <= 0) return paragraphs;
  const wrapped: Array<string> = [];
  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      wrapped.push("");
      continue;
    }
    if (measureAppearanceTextWidth(paragraph, fontSize, fontName) <= maxWidth) {
      wrapped.push(paragraph);
      continue;
    }
    const words = paragraph.split(/(\s+)/).filter((part) => part.length > 0);
    let current = "";
    for (const part of words) {
      const isSpace = /^\s+$/.test(part);
      if (current.length === 0) {
        if (isSpace) continue;
        if (measureAppearanceTextWidth(part, fontSize, fontName) <= maxWidth) {
          current = part;
        } else {
          // Break a single overlong word across lines by character
          let chunk = "";
          for (const ch of part) {
            const candidate = chunk + ch;
            if (
              chunk.length > 0 &&
              measureAppearanceTextWidth(candidate, fontSize, fontName) > maxWidth
            ) {
              wrapped.push(chunk);
              chunk = ch;
            } else {
              chunk = candidate;
            }
          }
          current = chunk;
        }
      } else {
        const candidate = current + part;
        if (measureAppearanceTextWidth(candidate, fontSize, fontName) <= maxWidth) {
          current = candidate;
        } else {
          wrapped.push(current.trimEnd());
          if (isSpace) {
            current = "";
          } else if (measureAppearanceTextWidth(part, fontSize, fontName) <= maxWidth) {
            current = part;
          } else {
            let chunk = "";
            for (const ch of part) {
              const nextChunk = chunk + ch;
              if (
                chunk.length > 0 &&
                measureAppearanceTextWidth(nextChunk, fontSize, fontName) > maxWidth
              ) {
                wrapped.push(chunk);
                chunk = ch;
              } else {
                chunk = nextChunk;
              }
            }
            current = chunk;
          }
        }
      }
    }
    if (current.length > 0) {
      wrapped.push(current.trimEnd());
    }
  }
  return wrapped;
};

const computeFontSize = (
  requestedSize: number,
  height: number,
  multiline: boolean,
  width?: number,
  value?: string,
  metricsFont: StandardFontName = "Helvetica",
): number => {
  if (requestedSize > 0) {
    return requestedSize;
  }
  const padding = 2;
  const availableWidth = width !== undefined ? Math.max(1, width - padding * 2 - 2) : undefined;
  const availableHeight = Math.max(1, height - padding * 2);

  if (multiline) {
    let size = Math.min(10, Math.max(4, Math.floor(availableHeight * 0.8 * 2) / 2));
    if (availableWidth !== undefined && value !== undefined && value.length > 0) {
      while (size > 4) {
        const lines = wrapAppearanceText(value, availableWidth, size, metricsFont);
        if (lines.length * size * 1.2 <= availableHeight) break;
        size = Math.max(4, Math.round((size - 0.5) * 10) / 10);
      }
    }
    return size;
  }

  const heightMax = Math.max(4, Math.min(12, Math.floor(height * 0.65)));
  if (availableWidth !== undefined && value !== undefined && value.length > 0) {
    const unitWidth = measureAppearanceTextWidth(value, 1, metricsFont);
    if (unitWidth > 0) {
      const widthFit = Math.floor((availableWidth / unitWidth) * 10) / 10;
      return Math.max(4, Math.min(heightMax, widthFit));
    }
  }
  return heightMax;
};

const extractColorNumbers = (
  doc: Document.PdfDocument,
  obj: PdfObject | undefined,
): ReadonlyArray<number> | undefined => {
  const resolved = Document.resolve(doc, obj);
  if (resolved === undefined || !isPdfArray(resolved)) return undefined;
  const nums: Array<number> = [];
  for (const item of resolved.items) {
    const val = Document.resolve(doc, item);
    if (val === undefined || !isPdfNumber(val)) return undefined;
    nums.push(val.value);
  }
  if (nums.length === 1 || nums.length === 3 || nums.length === 4) return nums;
  return undefined;
};

const formatColorOp = (nums: ReadonlyArray<number>, stroke: boolean): string => {
  const formatted = nums.map(formatNumber).join(" ");
  if (nums.length === 1) return `${formatted} ${stroke ? "G" : "g"}`;
  if (nums.length === 3) return `${formatted} ${stroke ? "RG" : "rg"}`;
  return `${formatted} ${stroke ? "K" : "k"}`;
};

const buildWidgetBoxOps = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
  widgetDict?: PdfDict,
): ReadonlyArray<string> => {
  if (widgetDict === undefined) return [];
  const mkObj = Document.resolve(doc, widgetDict.entries.get("MK"));
  if (mkObj === undefined || !isPdfDict(mkObj)) return [];

  const bg = extractColorNumbers(doc, mkObj.entries.get("BG"));
  const bc = extractColorNumbers(doc, mkObj.entries.get("BC"));
  if (bg === undefined && bc === undefined) return [];

  let borderWidth = 1;
  const bsObj = Document.resolve(doc, widgetDict.entries.get("BS"));
  if (bsObj !== undefined && isPdfDict(bsObj)) {
    const wObj = Document.resolve(doc, bsObj.entries.get("W"));
    if (wObj !== undefined && isPdfNumber(wObj) && wObj.value >= 0) {
      borderWidth = wObj.value;
    }
  }

  const ops: Array<string> = ["q"];
  if (bg !== undefined) {
    ops.push(formatColorOp(bg, false));
    ops.push(`0 0 ${formatNumber(width)} ${formatNumber(height)} re f`);
  }
  if (bc !== undefined && borderWidth > 0) {
    const inset = borderWidth / 2;
    ops.push(`${formatNumber(borderWidth)} w ${formatColorOp(bc, true)}`);
    ops.push(
      `${formatNumber(inset)} ${formatNumber(inset)} ${formatNumber(Math.max(0, width - borderWidth))} ${formatNumber(Math.max(0, height - borderWidth))} re S`,
    );
  }
  ops.push("Q");
  return ops;
};

const generateTextAppearance = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
  value: string,
  multiline: boolean,
  da?: string,
  widgetDict?: PdfDict,
): readonly [PdfRef, Document.PdfDocument] => {
  const { doc: docWithFont, fontName, fontRef, fontSize: daSize } = resolveAppearanceFont(doc, da);
  const metricsFont = resolveMetricsFontName(docWithFont, fontRef, fontName);
  const fontSize = computeFontSize(daSize, height, multiline, width, value, metricsFont);
  const padding = 2;
  const availableWidth = Math.max(1, width - padding * 2 - 2);

  const lines: Array<string> = [
    ...buildWidgetBoxOps(docWithFont, width, height, widgetDict),
    "/Tx BMC",
    "q",
    `1 1 ${formatNumber(Math.max(0, width - 2))} ${formatNumber(Math.max(0, height - 2))} re W n`,
    "BT",
    `/${fontName} ${formatNumber(fontSize)} Tf`,
    "0 g",
  ];

  if (value.length > 0) {
    if (multiline) {
      const textLines = wrapAppearanceText(value, availableWidth, fontSize, metricsFont);
      const lineHeight = fontSize * 1.2;
      let currentY = height - padding - fontSize;
      for (let i = 0; i < textLines.length; i++) {
        const line = textLines[i]!;
        if (i === 0) {
          lines.push(`${formatNumber(padding + 1)} ${formatNumber(currentY)} Td`);
        } else {
          lines.push(`0 ${formatNumber(-lineHeight)} Td`);
          currentY -= lineHeight;
        }
        lines.push(`${escapePdfLiteral(line)} Tj`);
      }
    } else {
      const baselineY = Math.max(padding, (height - fontSize * 0.72) / 2);
      lines.push(`${formatNumber(padding + 1)} ${formatNumber(baselineY)} Td`);
      lines.push(`${escapePdfLiteral(value)} Tj`);
    }
  }

  lines.push("ET", "Q", "EMC");
  return makeAppearanceStream(docWithFont, width, height, lines.join("\n"), {
    name: fontName,
    ref: fontRef,
  });
};

const generateCheckBoxAppearances = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
): readonly [PdfRef, PdfRef, Document.PdfDocument] => {
  const bw = Math.max(0.5, Math.min(width, height) * 0.08);
  const inset = bw / 2;

  const offOps = [
    "q",
    "1 g",
    `0 0 ${formatNumber(width)} ${formatNumber(height)} re f`,
    `${formatNumber(bw)} w 0 G`,
    `${formatNumber(inset)} ${formatNumber(inset)} ${formatNumber(Math.max(0, width - bw))} ${formatNumber(Math.max(0, height - bw))} re S`,
    "Q",
  ].join("\n");

  const checkWidth = Math.max(1, Math.min(width, height) * 0.14);
  const onOps = [
    offOps,
    "q",
    `${formatNumber(checkWidth)} w 1 J 1 j 0 G`,
    `${formatNumber(width * 0.2)} ${formatNumber(height * 0.5)} m`,
    `${formatNumber(width * 0.42)} ${formatNumber(height * 0.25)} l`,
    `${formatNumber(width * 0.8)} ${formatNumber(height * 0.78)} l`,
    "S",
    "Q",
  ].join("\n");

  const [onRef, d1] = makeAppearanceStream(doc, width, height, onOps);
  const [offRef, d2] = makeAppearanceStream(d1, width, height, offOps);
  return [onRef, offRef, d2] as const;
};

const circlePathOps = (cx: number, cy: number, r: number): string => {
  const o = r * KAPPA;
  return [
    `${formatNumber(cx + r)} ${formatNumber(cy)} m`,
    `${formatNumber(cx + r)} ${formatNumber(cy + o)} ${formatNumber(cx + o)} ${formatNumber(cy + r)} ${formatNumber(cx)} ${formatNumber(cy + r)} c`,
    `${formatNumber(cx - o)} ${formatNumber(cy + r)} ${formatNumber(cx - r)} ${formatNumber(cy + o)} ${formatNumber(cx - r)} ${formatNumber(cy)} c`,
    `${formatNumber(cx - r)} ${formatNumber(cy - o)} ${formatNumber(cx - o)} ${formatNumber(cy - r)} ${formatNumber(cx)} ${formatNumber(cy - r)} c`,
    `${formatNumber(cx + o)} ${formatNumber(cy - r)} ${formatNumber(cx + r)} ${formatNumber(cy - o)} ${formatNumber(cx + r)} ${formatNumber(cy)} c`,
    "h",
  ].join("\n");
};

const generateRadioAppearances = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
): readonly [PdfRef, PdfRef, Document.PdfDocument] => {
  const cx = width / 2;
  const cy = height / 2;
  const outerR = Math.max(1, Math.min(width, height) / 2 - 0.75);
  const innerR = outerR * 0.48;

  const offOps = ["q", "1 g 0 G 1 w", circlePathOps(cx, cy, outerR), "B", "Q"].join("\n");

  const onOps = [offOps, "q", "0 g", circlePathOps(cx, cy, innerR), "f", "Q"].join("\n");

  const [onRef, d1] = makeAppearanceStream(doc, width, height, onOps);
  const [offRef, d2] = makeAppearanceStream(d1, width, height, offOps);
  return [onRef, offRef, d2] as const;
};

const generateDropdownAppearance = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
  selected: string | undefined,
  da?: string,
): readonly [PdfRef, Document.PdfDocument] => {
  const { doc: docWithFont, fontName, fontRef, fontSize: daSize } = resolveAppearanceFont(doc, da);
  const fontSize = computeFontSize(daSize, height, false);
  const baselineY = Math.max(2, (height - fontSize * 0.72) / 2);

  const arrowBoxW = Math.min(14, height);
  const ax = width - arrowBoxW / 2;
  const ay = height / 2;
  const arrowHalf = Math.min(3, arrowBoxW * 0.25);

  const lines: Array<string> = [
    "q",
    "1 g",
    `0 0 ${formatNumber(width)} ${formatNumber(height)} re f`,
    "0.5 w 0.6 G",
    `0.25 0.25 ${formatNumber(Math.max(0, width - 0.5))} ${formatNumber(Math.max(0, height - 0.5))} re S`,
    "0.3 g",
    `${formatNumber(ax - arrowHalf)} ${formatNumber(ay + arrowHalf * 0.6)} m`,
    `${formatNumber(ax + arrowHalf)} ${formatNumber(ay + arrowHalf * 0.6)} l`,
    `${formatNumber(ax)} ${formatNumber(ay - arrowHalf * 0.8)} l`,
    "h f",
    "Q",
    "/Tx BMC",
    "q",
    `1 1 ${formatNumber(Math.max(0, width - arrowBoxW - 2))} ${formatNumber(Math.max(0, height - 2))} re W n`,
    "BT",
    `/${fontName} ${formatNumber(fontSize)} Tf`,
    "0 g",
  ];

  if (selected !== undefined && selected.length > 0) {
    lines.push(`3 ${formatNumber(baselineY)} Td`);
    lines.push(`${escapePdfLiteral(selected)} Tj`);
  }

  lines.push("ET", "Q", "EMC");
  return makeAppearanceStream(docWithFont, width, height, lines.join("\n"), {
    name: fontName,
    ref: fontRef,
  });
};

const generateOptionListAppearance = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
  options: ReadonlyArray<string>,
  selected: ReadonlyArray<string>,
  da?: string,
): readonly [PdfRef, Document.PdfDocument] => {
  const { doc: docWithFont, fontName, fontRef, fontSize: daSize } = resolveAppearanceFont(doc, da);
  const fontSize = daSize > 0 ? daSize : 10;
  const lineHeight = fontSize * 1.3;
  const selectedSet = new Set(selected);

  const lines: Array<string> = [
    "q",
    "1 g",
    `0 0 ${formatNumber(width)} ${formatNumber(height)} re f`,
    "0.5 w 0.6 G",
    `0.25 0.25 ${formatNumber(Math.max(0, width - 0.5))} ${formatNumber(Math.max(0, height - 0.5))} re S`,
    `1 1 ${formatNumber(Math.max(0, width - 2))} ${formatNumber(Math.max(0, height - 2))} re W n`,
  ];

  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    const rowTop = height - 2 - i * lineHeight;
    const rowBottom = rowTop - lineHeight;
    if (rowTop <= 0) {
      break;
    }
    const isSel = selectedSet.has(opt);
    if (isSel) {
      lines.push(
        "0.2 0.45 0.85 rg",
        `1 ${formatNumber(rowBottom)} ${formatNumber(Math.max(0, width - 2))} ${formatNumber(lineHeight)} re f`,
      );
    }
    lines.push(
      "BT",
      `/${fontName} ${formatNumber(fontSize)} Tf`,
      isSel ? "1 g" : "0 g",
      `3 ${formatNumber(rowBottom + fontSize * 0.25)} Td`,
      `${escapePdfLiteral(opt)} Tj`,
      "ET",
    );
  }

  lines.push("Q");
  return makeAppearanceStream(docWithFont, width, height, lines.join("\n"), {
    name: fontName,
    ref: fontRef,
  });
};

const generateButtonAppearance = (
  doc: Document.PdfDocument,
  width: number,
  height: number,
  label: string | undefined,
  da?: string,
): readonly [PdfRef, Document.PdfDocument] => {
  const { doc: docWithFont, fontName, fontRef, fontSize: daSize } = resolveAppearanceFont(doc, da);
  const fontSize = computeFontSize(daSize, height, false);

  const lines: Array<string> = [
    "q",
    "0.9 g",
    `0 0 ${formatNumber(width)} ${formatNumber(height)} re f`,
    "1 w 0.4 G",
    `0.5 0.5 ${formatNumber(Math.max(0, width - 1))} ${formatNumber(Math.max(0, height - 1))} re S`,
    "Q",
  ];

  if (label !== undefined && label.length > 0) {
    // Approximate centered x using 0.52 * fontSize average glyph width for Helvetica
    const approxWidth = label.length * fontSize * 0.52;
    const tx = Math.max(2, (width - approxWidth) / 2);
    const ty = Math.max(2, (height - fontSize * 0.72) / 2);
    lines.push(
      "q",
      "BT",
      `/${fontName} ${formatNumber(fontSize)} Tf`,
      "0 g",
      `${formatNumber(tx)} ${formatNumber(ty)} Td`,
      `${escapePdfLiteral(label)} Tj`,
      "ET",
      "Q",
    );
  }

  return makeAppearanceStream(docWithFont, width, height, lines.join("\n"), {
    name: fontName,
    ref: fontRef,
  });
};

// ---------------------------------------------------------------------------
// Reading AcroForms
// ---------------------------------------------------------------------------

export const getFields: {
  (
    options?: GetFieldsOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<ReadonlyArray<PdfFormField>, PdfFormError>;
  (
    doc: Document.PdfDocument,
    options?: GetFieldsOptions,
  ): Effect.Effect<ReadonlyArray<PdfFormField>, PdfFormError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    options?: GetFieldsOptions,
  ): Effect.Effect<ReadonlyArray<PdfFormField>, PdfFormError> =>
    Effect.gen(function* () {
      yield* checkNotXfaOnly(doc, options?.allowXfa);
      return collectInternalFields(doc).map((r) => r.field);
    }),
);

export const getField: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<PdfFormField, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<PdfFormField, PdfFormError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, name: string): Effect.Effect<PdfFormField, PdfFormError> =>
    Effect.map(findInternalField(doc, name), (r) => r.field),
);

const getTypedField = <T extends PdfFormField["_tag"]>(
  doc: Document.PdfDocument,
  name: string,
  tag: T,
): Effect.Effect<Extract<PdfFormField, { readonly _tag: T }>, PdfFormError> =>
  Effect.gen(function* () {
    const field = yield* getField(doc, name);
    if (field._tag !== tag) {
      return yield* failForm(`Form field "${name}" is a ${field._tag}, expected ${tag}`, name);
    }
    return field as Extract<PdfFormField, { readonly _tag: T }>;
  });

export const getTextField: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<TextField, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<TextField, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => getTypedField(doc, name, "TextField"));

export const getCheckBox: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<CheckBox, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<CheckBox, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => getTypedField(doc, name, "CheckBox"));

export const getRadioGroup: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<RadioGroup, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<RadioGroup, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => getTypedField(doc, name, "RadioGroup"));

export const getDropdown: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Dropdown, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Dropdown, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => getTypedField(doc, name, "Dropdown"));

export const getOptionList: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<OptionList, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<OptionList, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => getTypedField(doc, name, "OptionList"));

export const getButton: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Button, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Button, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => getTypedField(doc, name, "Button"));

export const getSignatureField: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<SignatureField, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<SignatureField, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) =>
  getTypedField(doc, name, "SignatureField"),
);

export const hasAcroForm = (doc: Document.PdfDocument): boolean =>
  getAcroFormInfo(doc) !== undefined;

export const hasSignatures = (doc: Document.PdfDocument): boolean =>
  collectInternalFields(doc).some((r) => r.field._tag === "SignatureField" && r.field.isSigned);

export const getFieldValues: {
  (
    options?: GetFieldsOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Record<string, unknown>, PdfFormError>;
  (
    doc: Document.PdfDocument,
    options?: GetFieldsOptions,
  ): Effect.Effect<Record<string, unknown>, PdfFormError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    options?: GetFieldsOptions,
  ): Effect.Effect<Record<string, unknown>, PdfFormError> =>
    Effect.map(getFields(doc, options), (fields) => {
      const out: Record<string, unknown> = {};
      for (const field of fields) {
        switch (field._tag) {
          case "TextField":
            out[field.name] = field.value;
            break;
          case "CheckBox":
            out[field.name] = field.checked;
            break;
          case "RadioGroup":
            out[field.name] = field.selected;
            break;
          case "Dropdown":
            out[field.name] = field.multiSelect ? (field.selectedValues ?? []) : field.selected;
            break;
          case "OptionList":
            out[field.name] = field.selected;
            break;
          case "Button":
            out[field.name] = field.label;
            break;
          case "SignatureField":
            break;
        }
      }
      return out;
    }),
);

// ---------------------------------------------------------------------------
// Creating AcroForm Fields
// ---------------------------------------------------------------------------

const ensureUniqueFieldName = (
  doc: Document.PdfDocument,
  name: string,
): Effect.Effect<void, PdfFormError> => {
  const existing = collectInternalFields(doc);
  if (existing.some((r) => r.field.name === name)) {
    return failForm(`Form field "${name}" already exists`, name);
  }
  return Effect.void;
};

export const createTextField: {
  (
    opts: CreateTextFieldOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateTextFieldOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateTextFieldOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      if (
        opts.maxLength !== undefined &&
        (!Number.isInteger(opts.maxLength) || opts.maxLength < 0)
      ) {
        return yield* failForm(
          `Invalid maxLength ${opts.maxLength} for field "${opts.name}"`,
          opts.name,
        );
      }

      const initialValue = opts.value ?? "";
      if (opts.maxLength !== undefined && initialValue.length > opts.maxLength) {
        return yield* failForm(
          `Initial value length (${initialValue.length}) exceeds maxLength (${opts.maxLength}) for field "${opts.name}"`,
          opts.name,
        );
      }

      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, opts.name);
      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = 0;
      if (opts.multiline === true) {
        flags |= FF_MULTILINE;
      }
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }
      if (opts.required === true) {
        flags |= FF_REQUIRED;
      }

      const fontSize = opts.fontSize ?? 12;
      const da = `/Helv ${formatNumber(fontSize)} Tf 0 g`;

      const [apRef, docWithAp] = generateTextAppearance(
        docWithAcro,
        opts.width,
        opts.height,
        initialValue,
        opts.multiline === true,
        da,
      );

      const entries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["FT", pdfName("Tx")],
        ["T", pdfString(opts.name)],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
        ["DA", pdfString(da)],
        ["V", pdfString(initialValue)],
        ["AP", pdfDict([["N", apRef]])],
      ];
      if (flags !== 0) {
        entries.push(["Ff", pdfNumber(flags)]);
      }
      if (opts.maxLength !== undefined) {
        entries.push(["MaxLen", pdfNumber(opts.maxLength)]);
      }
      applyWidgetStyling(entries, opts);

      const [fieldRef, docWithField] = Document.allocateObject(docWithAp, pdfDict(entries));
      const docWithForm = addFieldToAcroForm(docWithField, acroFormRef, fieldRef);
      return yield* addWidgetToPageAnnots(docWithForm, pageRef, fieldRef);
    }),
);

export const createCheckBox: {
  (
    opts: CreateCheckBoxOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateCheckBoxOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateCheckBoxOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      const onValue = opts.onValue ?? "Yes";
      if (onValue.length === 0 || onValue === "Off") {
        return yield* failForm(
          `Invalid CheckBox onValue "${onValue}" for field "${opts.name}"`,
          opts.name,
        );
      }

      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, opts.name);
      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = 0;
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }
      if (opts.required === true) {
        flags |= FF_REQUIRED;
      }

      const [onApRef, offApRef, docWithAp] = generateCheckBoxAppearances(
        docWithAcro,
        opts.width,
        opts.height,
      );

      const stateName = opts.checked === true ? onValue : "Off";

      const entries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["FT", pdfName("Btn")],
        ["T", pdfString(opts.name)],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
        ["V", pdfName(stateName)],
        ["AS", pdfName(stateName)],
        [
          "AP",
          pdfDict([
            [
              "N",
              pdfDict([
                [onValue, onApRef],
                ["Off", offApRef],
              ]),
            ],
          ]),
        ],
      ];
      if (flags !== 0) {
        entries.push(["Ff", pdfNumber(flags)]);
      }
      applyWidgetStyling(entries, opts);

      const [fieldRef, docWithField] = Document.allocateObject(docWithAp, pdfDict(entries));
      const docWithForm = addFieldToAcroForm(docWithField, acroFormRef, fieldRef);
      return yield* addWidgetToPageAnnots(docWithForm, pageRef, fieldRef);
    }),
);

export const createRadioGroup: {
  (
    opts: CreateRadioGroupOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateRadioGroupOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateRadioGroupOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      if (opts.options.length === 0) {
        return yield* failForm(
          `RadioGroup "${opts.name}" must have at least one option`,
          opts.name,
        );
      }

      const optionValues: Array<string> = [];
      for (const opt of opts.options) {
        if (opt.value.length === 0 || opt.value === "Off") {
          return yield* failForm(
            `Invalid RadioGroup option value "${opt.value}" for field "${opts.name}"`,
            opts.name,
          );
        }
        yield* validateRect(opt.x, opt.y, opt.width, opt.height, opts.name);
        yield* getPageRefByIndex(doc, opt.pageIndex, opts.name);
        optionValues.push(opt.value);
      }

      if (opts.selected !== undefined && !optionValues.includes(opts.selected)) {
        return yield* failForm(
          `Selected radio option "${opts.selected}" is not in options [${optionValues.join(", ")}] for field "${opts.name}"`,
          opts.name,
        );
      }

      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = FF_RADIO;
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }
      if (opts.required === true) {
        flags |= FF_REQUIRED;
      }

      // Allocate parent radio group field first so kids can reference /Parent
      const [parentRef, docWithPlaceholder] = Document.allocateObject(docWithAcro, pdfDict());
      let current = docWithPlaceholder;
      const kidRefs: Array<PdfRef> = [];

      for (const opt of opts.options) {
        const pageRef = yield* getPageRefByIndex(current, opt.pageIndex, opts.name);
        const [onApRef, offApRef, docWithAp] = generateRadioAppearances(
          current,
          opt.width,
          opt.height,
        );
        current = docWithAp;

        const stateName = opts.selected === opt.value ? opt.value : "Off";
        const kidEntries: Array<readonly [string, PdfObject]> = [
          ["Type", pdfName("Annot")],
          ["Subtype", pdfName("Widget")],
          ["Parent", parentRef],
          ["Rect", rectToPdfArray(opt.x, opt.y, opt.width, opt.height)],
          ["P", pageRef],
          ["F", pdfNumber(ANNOT_FLAG_PRINT)],
          ["AS", pdfName(stateName)],
          [
            "AP",
            pdfDict([
              [
                "N",
                pdfDict([
                  [opt.value, onApRef],
                  ["Off", offApRef],
                ]),
              ],
            ]),
          ],
        ];
        applyWidgetStyling(kidEntries, {
          borderWidth: opt.borderWidth ?? opts.borderWidth,
          borderColor: opt.borderColor ?? opts.borderColor,
          backgroundColor: opt.backgroundColor ?? opts.backgroundColor,
        });
        const kidDict = pdfDict(kidEntries);

        const [kidRef, docWithKid] = Document.allocateObject(current, kidDict);
        current = yield* addWidgetToPageAnnots(docWithKid, pageRef, kidRef);
        kidRefs.push(kidRef);
      }

      const parentEntries: Array<readonly [string, PdfObject]> = [
        ["FT", pdfName("Btn")],
        ["Ff", pdfNumber(flags)],
        ["T", pdfString(opts.name)],
        ["V", pdfName(opts.selected ?? "Off")],
        ["Kids", pdfArray(kidRefs)],
      ];
      current = Document.setObject(current, parentRef, pdfDict(parentEntries));
      return addFieldToAcroForm(current, acroFormRef, parentRef);
    }),
);

export const createDropdown: {
  (
    opts: CreateDropdownOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateDropdownOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateDropdownOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      const editable = opts.editable === true;
      const multiSelect = opts.multiSelect === true;
      const selectedList: ReadonlyArray<string> =
        opts.selected === undefined
          ? []
          : typeof opts.selected === "string"
            ? [opts.selected]
            : opts.selected;

      if (!multiSelect && selectedList.length > 1) {
        return yield* failForm(
          `Dropdown "${opts.name}" does not allow multiple selections`,
          opts.name,
        );
      }
      if (!editable) {
        for (const s of selectedList) {
          if (!opts.options.includes(s)) {
            return yield* failForm(
              `Selected dropdown option "${s}" is not in options [${opts.options.join(", ")}] for field "${opts.name}"`,
              opts.name,
            );
          }
        }
      }

      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, opts.name);
      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = FF_COMBO;
      if (editable) {
        flags |= FF_EDIT;
      }
      if (multiSelect) {
        flags |= FF_MULTI_SELECT;
      }
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }
      if (opts.required === true) {
        flags |= FF_REQUIRED;
      }

      const fontSize = opts.fontSize ?? 12;
      const da = `/Helv ${formatNumber(fontSize)} Tf 0 g`;
      const displayText = selectedList.length > 0 ? selectedList.join(", ") : undefined;

      const [apRef, docWithAp] = generateDropdownAppearance(
        docWithAcro,
        opts.width,
        opts.height,
        displayText,
        da,
      );

      const entries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["FT", pdfName("Ch")],
        ["Ff", pdfNumber(flags)],
        ["T", pdfString(opts.name)],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
        ["Opt", pdfArray(opts.options.map((o) => pdfString(o)))],
        ["DA", pdfString(da)],
        ["AP", pdfDict([["N", apRef]])],
      ];
      if (selectedList.length === 1 && !multiSelect) {
        entries.push(["V", pdfString(selectedList[0]!)]);
      } else if (selectedList.length > 0) {
        entries.push(["V", pdfArray(selectedList.map((s) => pdfString(s)))]);
      }
      if (selectedList.length > 0) {
        const indices = selectedList
          .map((s) => opts.options.indexOf(s))
          .filter((idx) => idx >= 0)
          .map((idx) => pdfNumber(idx));
        if (indices.length > 0) {
          entries.push(["I", pdfArray(indices)]);
        }
      }
      applyWidgetStyling(entries, opts);

      const [fieldRef, docWithField] = Document.allocateObject(docWithAp, pdfDict(entries));
      const docWithForm = addFieldToAcroForm(docWithField, acroFormRef, fieldRef);
      return yield* addWidgetToPageAnnots(docWithForm, pageRef, fieldRef);
    }),
);

export const createOptionList: {
  (
    opts: CreateOptionListOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateOptionListOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateOptionListOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      const multiSelect = opts.multiSelect === true;
      const selected = opts.selected ?? [];
      if (!multiSelect && selected.length > 1) {
        return yield* failForm(
          `OptionList "${opts.name}" does not allow multiple selections`,
          opts.name,
        );
      }
      for (const s of selected) {
        if (!opts.options.includes(s)) {
          return yield* failForm(
            `Selected option "${s}" is not in options [${opts.options.join(", ")}] for field "${opts.name}"`,
            opts.name,
          );
        }
      }

      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, opts.name);
      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = 0;
      if (multiSelect) {
        flags |= FF_MULTI_SELECT;
      }
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }
      if (opts.required === true) {
        flags |= FF_REQUIRED;
      }

      const fontSize = opts.fontSize ?? 10;
      const da = `/Helv ${formatNumber(fontSize)} Tf 0 g`;

      const [apRef, docWithAp] = generateOptionListAppearance(
        docWithAcro,
        opts.width,
        opts.height,
        opts.options,
        selected,
        da,
      );

      const entries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["FT", pdfName("Ch")],
        ["T", pdfString(opts.name)],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
        ["Opt", pdfArray(opts.options.map((o) => pdfString(o)))],
        ["DA", pdfString(da)],
        ["AP", pdfDict([["N", apRef]])],
      ];
      if (flags !== 0) {
        entries.push(["Ff", pdfNumber(flags)]);
      }
      if (selected.length === 1 && !multiSelect) {
        entries.push(["V", pdfString(selected[0]!)]);
      } else if (selected.length > 0) {
        entries.push(["V", pdfArray(selected.map((s) => pdfString(s)))]);
      }
      if (selected.length > 0) {
        const indices = selected
          .map((s) => opts.options.indexOf(s))
          .filter((idx) => idx >= 0)
          .map((idx) => pdfNumber(idx));
        if (indices.length > 0) {
          entries.push(["I", pdfArray(indices)]);
        }
      }
      applyWidgetStyling(entries, opts);

      const [fieldRef, docWithField] = Document.allocateObject(docWithAp, pdfDict(entries));
      const docWithForm = addFieldToAcroForm(docWithField, acroFormRef, fieldRef);
      return yield* addWidgetToPageAnnots(docWithForm, pageRef, fieldRef);
    }),
);

export const createButton: {
  (
    opts: CreateButtonOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateButtonOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateButtonOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, opts.name);
      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = FF_PUSHBUTTON;
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }

      const fontSize = opts.fontSize ?? 12;
      const da = `/Helv ${formatNumber(fontSize)} Tf 0 g`;

      const [apRef, docWithAp] = generateButtonAppearance(
        docWithAcro,
        opts.width,
        opts.height,
        opts.label,
        da,
      );

      const entries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["FT", pdfName("Btn")],
        ["Ff", pdfNumber(flags)],
        ["T", pdfString(opts.name)],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
        ["DA", pdfString(da)],
        ["AP", pdfDict([["N", apRef]])],
      ];
      applyWidgetStyling(entries, {
        borderWidth: opts.borderWidth,
        borderColor: opts.borderColor,
        backgroundColor: opts.backgroundColor,
        label: opts.label,
      });

      const [fieldRef, docWithField] = Document.allocateObject(docWithAp, pdfDict(entries));
      const docWithForm = addFieldToAcroForm(docWithField, acroFormRef, fieldRef);
      return yield* addWidgetToPageAnnots(docWithForm, pageRef, fieldRef);
    }),
);

export const createSignatureField: {
  (
    opts: CreateSignatureFieldOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    opts: CreateSignatureFieldOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    opts: CreateSignatureFieldOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateFieldName(opts.name);
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, opts.name);
      yield* ensureUniqueFieldName(doc, opts.name);

      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, opts.name);
      const { doc: docWithAcro, acroFormRef } = yield* ensureAcroForm(doc);

      let flags = 0;
      if (opts.readOnly === true) {
        flags |= FF_READ_ONLY;
      }
      if (opts.required === true) {
        flags |= FF_REQUIRED;
      }

      const entries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["FT", pdfName("Sig")],
        ["T", pdfString(opts.name)],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
      ];
      if (flags !== 0) {
        entries.push(["Ff", pdfNumber(flags)]);
      }
      applyWidgetStyling(entries, opts);

      const [fieldRef, docWithField] = Document.allocateObject(docWithAcro, pdfDict(entries));
      const docWithForm = addFieldToAcroForm(docWithField, acroFormRef, fieldRef);
      return yield* addWidgetToPageAnnots(docWithForm, pageRef, fieldRef);
    }),
);

const WIDGET_ONLY_KEYS = new Set<string>([
  "Type",
  "Subtype",
  "Rect",
  "P",
  "F",
  "AP",
  "AS",
  "MK",
  "BS",
  "Border",
  "H",
  "A",
]);

const replaceRefInPageAnnots = (
  doc: Document.PdfDocument,
  oldRef: PdfRef,
  newRef: PdfRef,
): Document.PdfDocument => {
  let current = doc;
  const pageRefs = Page.getPageRefs(current);
  for (const pageRef of pageRefs) {
    const pageObj = Document.resolve(current, pageRef);
    if (pageObj === undefined || !isPdfDict(pageObj)) {
      continue;
    }
    const annotsObj = Document.resolve(current, pageObj.entries.get("Annots"));
    if (annotsObj === undefined || !isPdfArray(annotsObj)) {
      continue;
    }
    let changed = false;
    const updatedItems = annotsObj.items.map((item) => {
      if (isPdfRef(item) && item.objectNumber === oldRef.objectNumber) {
        changed = true;
        return newRef;
      }
      return item;
    });
    if (changed) {
      const nextPageEntries = new Map(pageObj.entries);
      nextPageEntries.set("Annots", pdfArray(updatedItems));
      current = Document.setObject(current, pageRef, pdfDict(nextPageEntries));
    }
  }
  return current;
};

export const addWidget: {
  (
    fieldName: string,
    opts: AddWidgetOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    fieldName: string,
    opts: AddWidgetOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    fieldName: string,
    opts: AddWidgetOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateRect(opts.x, opts.y, opts.width, opts.height, fieldName);
      const record = yield* findInternalField(doc, fieldName);
      const pageRef = yield* getPageRefByIndex(doc, opts.pageIndex, fieldName);

      if (record.field._tag === "RadioGroup") {
        if (opts.onValue === undefined || opts.onValue.length === 0 || opts.onValue === "Off") {
          return yield* failForm(
            `addWidget for RadioGroup "${fieldName}" requires a non-empty onValue other than "Off"`,
            fieldName,
          );
        }
      }

      let current = doc;

      // Determine if the field is currently merged (no /Kids) and needs splitting
      const existingKidsObj = Document.resolve(current, record.dict.entries.get("Kids"));
      const hasKids =
        existingKidsObj !== undefined &&
        isPdfArray(existingKidsObj) &&
        existingKidsObj.items.length > 0;

      let existingKidRefs: Array<PdfObject>;
      let parentEntries: Map<string, PdfObject>;

      if (hasKids) {
        existingKidRefs = [...existingKidsObj.items];
        parentEntries = new Map(record.dict.entries);
      } else {
        // Split merged field+widget into parent field + first child widget
        const firstWidgetEntries = new Map<string, PdfObject>();
        parentEntries = new Map<string, PdfObject>();

        for (const [key, val] of record.dict.entries) {
          if (WIDGET_ONLY_KEYS.has(key)) {
            firstWidgetEntries.set(key, val);
          } else {
            parentEntries.set(key, val);
          }
        }
        firstWidgetEntries.set("Type", pdfName("Annot"));
        firstWidgetEntries.set("Subtype", pdfName("Widget"));
        firstWidgetEntries.set("Parent", record.ref);
        if (record.da !== undefined && !firstWidgetEntries.has("DA")) {
          firstWidgetEntries.set("DA", pdfString(record.da));
        }

        const [firstWidgetRef, docWithFirst] = Document.allocateObject(
          current,
          pdfDict(firstWidgetEntries),
        );
        current = replaceRefInPageAnnots(docWithFirst, record.ref, firstWidgetRef);
        existingKidRefs = [firstWidgetRef];
      }

      // Build new widget dictionary
      const widgetEntries: Array<readonly [string, PdfObject]> = [
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["Parent", record.ref],
        ["Rect", rectToPdfArray(opts.x, opts.y, opts.width, opts.height)],
        ["P", pageRef],
        ["F", pdfNumber(ANNOT_FLAG_PRINT)],
      ];

      if (record.da !== undefined) {
        widgetEntries.push(["DA", pdfString(record.da)]);
      }

      const field = record.field;
      switch (field._tag) {
        case "TextField": {
          const [apRef, docWithAp] = generateTextAppearance(
            current,
            opts.width,
            opts.height,
            field.value,
            field.multiline,
            record.da,
          );
          current = docWithAp;
          widgetEntries.push(["AP", pdfDict([["N", apRef]])]);
          break;
        }
        case "CheckBox": {
          const onVal = opts.onValue ?? field.onValue;
          if (onVal.length === 0 || onVal === "Off") {
            return yield* failForm(
              `Invalid CheckBox onValue "${onVal}" for field "${fieldName}"`,
              fieldName,
            );
          }
          const [onApRef, offApRef, docWithAp] = generateCheckBoxAppearances(
            current,
            opts.width,
            opts.height,
          );
          current = docWithAp;
          const stateName = field.checked ? onVal : "Off";
          widgetEntries.push(["AS", pdfName(stateName)]);
          widgetEntries.push([
            "AP",
            pdfDict([
              [
                "N",
                pdfDict([
                  [onVal, onApRef],
                  ["Off", offApRef],
                ]),
              ],
            ]),
          ]);
          break;
        }
        case "RadioGroup": {
          const onVal = opts.onValue!;
          const [onApRef, offApRef, docWithAp] = generateRadioAppearances(
            current,
            opts.width,
            opts.height,
          );
          current = docWithAp;
          const stateName = field.selected === onVal ? onVal : "Off";
          widgetEntries.push(["AS", pdfName(stateName)]);
          widgetEntries.push([
            "AP",
            pdfDict([
              [
                "N",
                pdfDict([
                  [onVal, onApRef],
                  ["Off", offApRef],
                ]),
              ],
            ]),
          ]);
          break;
        }
        case "Dropdown": {
          const displayText =
            field.selectedValues !== undefined && field.selectedValues.length > 0
              ? field.selectedValues.join(", ")
              : field.selected;
          const [apRef, docWithAp] = generateDropdownAppearance(
            current,
            opts.width,
            opts.height,
            displayText,
            record.da,
          );
          current = docWithAp;
          widgetEntries.push(["AP", pdfDict([["N", apRef]])]);
          break;
        }
        case "OptionList": {
          const [apRef, docWithAp] = generateOptionListAppearance(
            current,
            opts.width,
            opts.height,
            field.options,
            field.selected,
            record.da,
          );
          current = docWithAp;
          widgetEntries.push(["AP", pdfDict([["N", apRef]])]);
          break;
        }
        case "Button": {
          const [apRef, docWithAp] = generateButtonAppearance(
            current,
            opts.width,
            opts.height,
            field.label,
            record.da,
          );
          current = docWithAp;
          widgetEntries.push(["AP", pdfDict([["N", apRef]])]);
          break;
        }
        case "SignatureField": {
          break;
        }
      }

      applyWidgetStyling(widgetEntries, {
        borderWidth: opts.borderWidth,
        borderColor: opts.borderColor,
        backgroundColor: opts.backgroundColor,
        rotation: opts.rotation,
        ...(field._tag === "Button" && field.label !== undefined ? { label: field.label } : {}),
      });

      const [newWidgetRef, docWithNewWidget] = Document.allocateObject(
        current,
        pdfDict(widgetEntries),
      );
      current = docWithNewWidget;

      parentEntries.set("Kids", pdfArray([...existingKidRefs, newWidgetRef]));
      current = Document.setObject(current, record.ref, pdfDict(parentEntries));
      return yield* addWidgetToPageAnnots(current, pageRef, newWidgetRef);
    }),
);

// ---------------------------------------------------------------------------
// Filling Fields
// ---------------------------------------------------------------------------

export const setText: {
  (
    name: string,
    value: string,
    options?: SetTextOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    value: string,
    options?: SetTextOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    name: string,
    value: string,
    options?: SetTextOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "TextField") {
        return yield* failForm(
          `Cannot setText on field "${name}": expected TextField, found ${record.field._tag}`,
          name,
        );
      }

      if (
        options?.fontSize !== undefined &&
        (!Number.isFinite(options.fontSize) || options.fontSize < 0)
      ) {
        return yield* failForm(`Invalid fontSize ${options.fontSize} for field "${name}"`, name);
      }

      let effectiveValue = value;
      if (record.field.maxLength !== undefined && effectiveValue.length > record.field.maxLength) {
        if (options?.truncate === true) {
          effectiveValue = effectiveValue.slice(0, record.field.maxLength);
        } else {
          return yield* failForm(
            `Value length (${effectiveValue.length}) exceeds maxLength (${record.field.maxLength}) for field "${name}"`,
            name,
          );
        }
      }

      let current = doc;
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("V", pdfString(effectiveValue));

      let effectiveFieldDa = record.da;
      if (options?.fontSize !== undefined) {
        effectiveFieldDa = updateDaFontSize(record.da, options.fontSize);
        nextFieldEntries.set("DA", pdfString(effectiveFieldDa));
      }

      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      for (const widget of record.widgets) {
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const nextWidgetEntries = new Map(wDictObj.entries);
        let widgetDa =
          decodePdfTextString(Document.resolve(current, wDictObj.entries.get("DA"))) ??
          effectiveFieldDa;
        if (options?.fontSize !== undefined) {
          widgetDa = updateDaFontSize(widgetDa, options.fontSize);
          nextWidgetEntries.set("DA", pdfString(widgetDa));
        }

        const rect = parseRect(current, wDictObj.entries.get("Rect"));
        if (rect !== undefined && rect.width > 0 && rect.height > 0) {
          const [apRef, docWithAp] = generateTextAppearance(
            current,
            rect.width,
            rect.height,
            effectiveValue,
            record.field.multiline,
            widgetDa,
            wDictObj,
          );
          current = docWithAp;
          nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
        }
        current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
      }

      return current;
    }),
);

export const setCheckBox: {
  (
    name: string,
    checked: boolean,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    checked: boolean,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    checked: boolean,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "CheckBox") {
        return yield* failForm(
          `Cannot setCheckBox on field "${name}": expected CheckBox, found ${record.field._tag}`,
          name,
        );
      }

      const onValue = record.field.onValue;
      const stateName = checked ? onValue : "Off";

      let current = doc;
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("V", pdfName(stateName));
      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      for (const widget of record.widgets) {
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const nextWidgetEntries = new Map(wDictObj.entries);
        nextWidgetEntries.set("AS", pdfName(stateName));

        // Ensure /AP /N has both onValue and Off streams
        const apObj = Document.resolve(current, wDictObj.entries.get("AP"));
        const nObj =
          apObj !== undefined && isPdfDict(apObj)
            ? Document.resolve(current, apObj.entries.get("N"))
            : undefined;
        const hasBothStates =
          nObj !== undefined &&
          isPdfDict(nObj) &&
          nObj.entries.has(onValue) &&
          nObj.entries.has("Off");

        if (!hasBothStates) {
          const rect = parseRect(current, wDictObj.entries.get("Rect"));
          if (rect !== undefined && rect.width > 0 && rect.height > 0) {
            const [onApRef, offApRef, docWithAp] = generateCheckBoxAppearances(
              current,
              rect.width,
              rect.height,
            );
            current = docWithAp;
            nextWidgetEntries.set(
              "AP",
              pdfDict([
                [
                  "N",
                  pdfDict([
                    [onValue, onApRef],
                    ["Off", offApRef],
                  ]),
                ],
              ]),
            );
          }
        }

        current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
      }

      return current;
    }),
);

export const check: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => setCheckBox(doc, name, true));

export const uncheck: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(2, (doc: Document.PdfDocument, name: string) => setCheckBox(doc, name, false));

export const selectRadio: {
  (
    name: string,
    option: string,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    option: string,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    option: string,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "RadioGroup") {
        return yield* failForm(
          `Cannot selectRadio on field "${name}": expected RadioGroup, found ${record.field._tag}`,
          name,
        );
      }
      if (!record.field.options.includes(option)) {
        return yield* failForm(
          `Invalid option "${option}" for RadioGroup "${name}" (valid options: ${record.field.options.join(", ")})`,
          name,
        );
      }

      const optValues = extractChoiceOptions(doc, record.dict.entries.get("Opt"));
      let selectedStateName = option;

      // When /Opt is present (e.g., pdf-lib / Acrobat radio groups), map option -> widget state name (e.g., "0", "1", "2")
      if (optValues.length > 0) {
        for (let i = 0; i < record.widgets.length; i++) {
          if (optValues[i] === option) {
            const widget = record.widgets[i]!;
            const wDictObj = Document.resolve(doc, widget.ref);
            const onVal =
              wDictObj !== undefined && isPdfDict(wDictObj)
                ? extractWidgetOnValue(doc, wDictObj)
                : undefined;
            selectedStateName = onVal ?? String(i);
            break;
          }
        }
      }

      let current = doc;
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("V", pdfName(selectedStateName));
      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      for (let i = 0; i < record.widgets.length; i++) {
        const widget = record.widgets[i]!;
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const widgetOnValue =
          extractWidgetOnValue(current, wDictObj) ??
          (optValues.length > 0 ? String(i) : record.field.options[i]);
        const isSelectedWidget =
          optValues.length > 0 ? optValues[i] === option : widgetOnValue === option;
        const stateName = isSelectedWidget && widgetOnValue !== undefined ? widgetOnValue : "Off";

        const nextWidgetEntries = new Map(wDictObj.entries);
        nextWidgetEntries.set("AS", pdfName(stateName));

        const apObj = Document.resolve(current, wDictObj.entries.get("AP"));
        const nObj =
          apObj !== undefined && isPdfDict(apObj)
            ? Document.resolve(current, apObj.entries.get("N"))
            : undefined;
        const hasAppearance =
          widgetOnValue !== undefined &&
          nObj !== undefined &&
          isPdfDict(nObj) &&
          nObj.entries.has(widgetOnValue) &&
          nObj.entries.has("Off");

        if (!hasAppearance && widgetOnValue !== undefined) {
          const rect = parseRect(current, wDictObj.entries.get("Rect"));
          if (rect !== undefined && rect.width > 0 && rect.height > 0) {
            const [onApRef, offApRef, docWithAp] = generateRadioAppearances(
              current,
              rect.width,
              rect.height,
            );
            current = docWithAp;
            nextWidgetEntries.set(
              "AP",
              pdfDict([
                [
                  "N",
                  pdfDict([
                    [widgetOnValue, onApRef],
                    ["Off", offApRef],
                  ]),
                ],
              ]),
            );
          }
        }

        current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
      }

      return current;
    }),
);

export const selectDropdown: {
  (
    name: string,
    option: string | ReadonlyArray<string>,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    option: string | ReadonlyArray<string>,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    option: string | ReadonlyArray<string>,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "Dropdown") {
        return yield* failForm(
          `Cannot selectDropdown on field "${name}": expected Dropdown, found ${record.field._tag}`,
          name,
        );
      }
      const field = record.field;
      const selectedList: ReadonlyArray<string> = typeof option === "string" ? [option] : option;

      if (!field.multiSelect && selectedList.length > 1) {
        return yield* failForm(`Dropdown "${name}" does not allow multiple selections`, name);
      }
      if (!field.editable) {
        for (const opt of selectedList) {
          if (!field.options.includes(opt)) {
            return yield* failForm(
              `Invalid option "${opt}" for Dropdown "${name}" (valid options: ${field.options.join(", ")})`,
              name,
            );
          }
        }
      }

      let current = doc;
      const nextFieldEntries = new Map(record.dict.entries);
      if (selectedList.length === 0) {
        nextFieldEntries.delete("V");
        nextFieldEntries.delete("I");
      } else if (selectedList.length === 1 && !field.multiSelect) {
        nextFieldEntries.set("V", pdfString(selectedList[0]!));
        const idx = field.options.indexOf(selectedList[0]!);
        if (idx >= 0) {
          nextFieldEntries.set("I", pdfArray([pdfNumber(idx)]));
        } else {
          nextFieldEntries.delete("I");
        }
      } else {
        nextFieldEntries.set("V", pdfArray(selectedList.map((o) => pdfString(o))));
        const indices = selectedList
          .map((o) => field.options.indexOf(o))
          .filter((idx) => idx >= 0)
          .map((idx) => pdfNumber(idx));
        if (indices.length > 0) {
          nextFieldEntries.set("I", pdfArray(indices));
        } else {
          nextFieldEntries.delete("I");
        }
      }
      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      const displayText = selectedList.length > 0 ? selectedList.join(", ") : undefined;
      for (const widget of record.widgets) {
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const rect = parseRect(current, wDictObj.entries.get("Rect"));
        if (rect !== undefined && rect.width > 0 && rect.height > 0) {
          const widgetDa =
            decodePdfTextString(Document.resolve(current, wDictObj.entries.get("DA"))) ?? record.da;
          const [apRef, docWithAp] = generateDropdownAppearance(
            current,
            rect.width,
            rect.height,
            displayText,
            widgetDa,
          );
          current = docWithAp;
          const nextWidgetEntries = new Map(wDictObj.entries);
          nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
          current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
        }
      }

      return current;
    }),
);

export const selectOptions: {
  (
    name: string,
    options: ReadonlyArray<string>,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    options: ReadonlyArray<string>,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    options: ReadonlyArray<string>,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "OptionList") {
        return yield* failForm(
          `Cannot selectOptions on field "${name}": expected OptionList, found ${record.field._tag}`,
          name,
        );
      }
      const field = record.field;
      if (!field.multiSelect && options.length > 1) {
        return yield* failForm(`OptionList "${name}" does not allow multiple selections`, name);
      }
      for (const opt of options) {
        if (!field.options.includes(opt)) {
          return yield* failForm(
            `Invalid option "${opt}" for OptionList "${name}" (valid options: ${field.options.join(", ")})`,
            name,
          );
        }
      }

      let current = doc;
      const nextFieldEntries = new Map(record.dict.entries);
      if (options.length === 0) {
        nextFieldEntries.delete("V");
        nextFieldEntries.delete("I");
      } else if (options.length === 1 && !field.multiSelect) {
        nextFieldEntries.set("V", pdfString(options[0]!));
        const idx = field.options.indexOf(options[0]!);
        if (idx >= 0) {
          nextFieldEntries.set("I", pdfArray([pdfNumber(idx)]));
        }
      } else {
        nextFieldEntries.set("V", pdfArray(options.map((o) => pdfString(o))));
        const indices = options
          .map((o) => field.options.indexOf(o))
          .filter((idx) => idx >= 0)
          .map((idx) => pdfNumber(idx));
        nextFieldEntries.set("I", pdfArray(indices));
      }
      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      for (const widget of record.widgets) {
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const rect = parseRect(current, wDictObj.entries.get("Rect"));
        if (rect !== undefined && rect.width > 0 && rect.height > 0) {
          const widgetDa =
            decodePdfTextString(Document.resolve(current, wDictObj.entries.get("DA"))) ?? record.da;
          const [apRef, docWithAp] = generateOptionListAppearance(
            current,
            rect.width,
            rect.height,
            record.field.options,
            options,
            widgetDa,
          );
          current = docWithAp;
          const nextWidgetEntries = new Map(wDictObj.entries);
          nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
          current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
        }
      }

      return current;
    }),
);

export const fillFields: {
  (
    values: Record<string, FillFieldValue>,
    options?: FillFieldsOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    values: Record<string, FillFieldValue>,
    options?: FillFieldsOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    values: Record<string, FillFieldValue>,
    options?: FillFieldsOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* checkNotXfaOnly(doc, options?.allowXfa);
      let current = doc;
      for (const [name, value] of Object.entries(values)) {
        const field = yield* getField(current, name);
        switch (field._tag) {
          case "TextField": {
            if (typeof value !== "string") {
              return yield* failForm(`Expected string value for TextField "${name}"`, name);
            }
            current = yield* setText(current, name, value);
            break;
          }
          case "CheckBox": {
            if (typeof value !== "boolean") {
              return yield* failForm(`Expected boolean value for CheckBox "${name}"`, name);
            }
            current = yield* setCheckBox(current, name, value);
            break;
          }
          case "RadioGroup": {
            if (typeof value !== "string") {
              return yield* failForm(`Expected string option for RadioGroup "${name}"`, name);
            }
            current = yield* selectRadio(current, name, value);
            break;
          }
          case "Dropdown": {
            if (typeof value === "string") {
              current = yield* selectDropdown(current, name, value);
            } else if (Array.isArray(value)) {
              current = yield* selectDropdown(current, name, value);
            } else {
              return yield* failForm(`Expected string or string[] for Dropdown "${name}"`, name);
            }
            break;
          }
          case "OptionList": {
            if (typeof value === "string") {
              current = yield* selectOptions(current, name, [value]);
            } else if (Array.isArray(value)) {
              current = yield* selectOptions(current, name, value);
            } else {
              return yield* failForm(`Expected string or string[] for OptionList "${name}"`, name);
            }
            break;
          }
          case "Button": {
            return yield* failForm(`Cannot fill pushbutton field "${name}"`, name);
          }
          case "SignatureField": {
            return yield* failForm(`Cannot fill signature field "${name}"`, name);
          }
        }
      }
      return current;
    }),
);

// ---------------------------------------------------------------------------
// Field Mutations, Styling & Appearance Updates
// ---------------------------------------------------------------------------

const regenerateWidgetAppearance = (
  doc: Document.PdfDocument,
  record: InternalFieldRecord,
  widgetIndex: number,
  widgetRef: PdfRef,
  overrideDa?: string,
): Document.PdfDocument => {
  let current = doc;
  const wDictObj = Document.resolve(current, widgetRef);
  if (wDictObj === undefined || !isPdfDict(wDictObj)) {
    return current;
  }
  const rect = parseRect(current, wDictObj.entries.get("Rect"));
  if (rect === undefined || rect.width <= 0 || rect.height <= 0) {
    return current;
  }

  const widgetDa =
    overrideDa ??
    decodePdfTextString(Document.resolve(current, wDictObj.entries.get("DA"))) ??
    record.da;
  const nextWidgetEntries = new Map(wDictObj.entries);
  const field = record.field;

  switch (field._tag) {
    case "TextField": {
      const [apRef, docWithAp] = generateTextAppearance(
        current,
        rect.width,
        rect.height,
        field.value,
        field.multiline,
        widgetDa,
        wDictObj,
      );
      current = docWithAp;
      nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
      break;
    }
    case "CheckBox": {
      const onVal = extractWidgetOnValue(current, wDictObj) ?? field.onValue;
      const [onApRef, offApRef, docWithAp] = generateCheckBoxAppearances(
        current,
        rect.width,
        rect.height,
      );
      current = docWithAp;
      nextWidgetEntries.set(
        "AP",
        pdfDict([
          [
            "N",
            pdfDict([
              [onVal, onApRef],
              ["Off", offApRef],
            ]),
          ],
        ]),
      );
      break;
    }
    case "RadioGroup": {
      const optValues = extractChoiceOptions(current, record.dict.entries.get("Opt"));
      const onVal =
        extractWidgetOnValue(current, wDictObj) ??
        (optValues.length > 0 ? String(widgetIndex) : field.options[widgetIndex]);
      if (onVal !== undefined) {
        const [onApRef, offApRef, docWithAp] = generateRadioAppearances(
          current,
          rect.width,
          rect.height,
        );
        current = docWithAp;
        nextWidgetEntries.set(
          "AP",
          pdfDict([
            [
              "N",
              pdfDict([
                [onVal, onApRef],
                ["Off", offApRef],
              ]),
            ],
          ]),
        );
      }
      break;
    }
    case "Dropdown": {
      const displayText =
        field.selectedValues !== undefined && field.selectedValues.length > 0
          ? field.selectedValues.join(", ")
          : field.selected;
      const [apRef, docWithAp] = generateDropdownAppearance(
        current,
        rect.width,
        rect.height,
        displayText,
        widgetDa,
      );
      current = docWithAp;
      nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
      break;
    }
    case "OptionList": {
      const [apRef, docWithAp] = generateOptionListAppearance(
        current,
        rect.width,
        rect.height,
        field.options,
        field.selected,
        widgetDa,
      );
      current = docWithAp;
      nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
      break;
    }
    case "Button": {
      const [apRef, docWithAp] = generateButtonAppearance(
        current,
        rect.width,
        rect.height,
        field.label,
        widgetDa,
      );
      current = docWithAp;
      nextWidgetEntries.set("AP", pdfDict([["N", apRef]]));
      break;
    }
    case "SignatureField": {
      return current;
    }
  }

  return Document.setObject(current, widgetRef, pdfDict(nextWidgetEntries));
};

export const setFontSize: {
  (
    name: string,
    fontSize: number,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    fontSize: number,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    fontSize: number,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      if (!Number.isFinite(fontSize) || fontSize < 0) {
        return yield* failForm(`Invalid fontSize ${fontSize} for field "${name}"`, name);
      }
      const record = yield* findInternalField(doc, name);

      let current = doc;
      const newFieldDa = updateDaFontSize(record.da, fontSize);
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("DA", pdfString(newFieldDa));
      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      for (let i = 0; i < record.widgets.length; i++) {
        const widget = record.widgets[i]!;
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const existingWidgetDa =
          decodePdfTextString(Document.resolve(current, wDictObj.entries.get("DA"))) ?? newFieldDa;
        const newWidgetDa = updateDaFontSize(existingWidgetDa, fontSize);
        const nextWidgetEntries = new Map(wDictObj.entries);
        nextWidgetEntries.set("DA", pdfString(newWidgetDa));
        current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
        current = regenerateWidgetAppearance(current, record, i, widget.ref, newWidgetDa);
      }

      return current;
    }),
);

export const updateFieldAppearances = (
  doc: Document.PdfDocument,
): Effect.Effect<Document.PdfDocument, PdfFormError> =>
  Effect.gen(function* () {
    yield* checkNotXfaOnly(doc);
    const records = collectInternalFields(doc);
    let current = doc;
    for (const record of records) {
      for (let i = 0; i < record.widgets.length; i++) {
        const widget = record.widgets[i]!;
        current = regenerateWidgetAppearance(current, record, i, widget.ref);
      }
    }
    return current;
  });

export const setReadOnly: {
  (
    name: string,
    readOnly: boolean,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    readOnly: boolean,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    readOnly: boolean,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      const nextFlags = readOnly ? record.ff | FF_READ_ONLY : record.ff & ~FF_READ_ONLY;
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("Ff", pdfNumber(nextFlags));
      return Document.setObject(doc, record.ref, pdfDict(nextFieldEntries));
    }),
);

/**
 * Sets or clears the Required flag (`FF_REQUIRED`) on an AcroForm field's `/Ff` entry.
 */
export const setRequired: {
  (
    name: string,
    required: boolean,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    required: boolean,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    required: boolean,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      const nextFlags = required ? record.ff | FF_REQUIRED : record.ff & ~FF_REQUIRED;
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("Ff", pdfNumber(nextFlags));
      return Document.setObject(doc, record.ref, pdfDict(nextFieldEntries));
    }),
);

/**
 * Updates the `/Rect` of a specific widget annotation belonging to an AcroForm field
 * and refreshes (or clears, for signature fields) its `/AP` appearance stream to match
 * the new geometry.
 */
export const setWidgetRect: {
  (
    name: string,
    widgetIndex: number,
    rect: Page.PageBox,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    widgetIndex: number,
    rect: Page.PageBox,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  4,
  (
    doc: Document.PdfDocument,
    name: string,
    widgetIndex: number,
    rect: Page.PageBox,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* validateRect(rect.x, rect.y, rect.width, rect.height, name);
      const record = yield* findInternalField(doc, name);
      if (
        !Number.isInteger(widgetIndex) ||
        widgetIndex < 0 ||
        widgetIndex >= record.widgets.length
      ) {
        return yield* failForm(
          `Widget index ${widgetIndex} is out of bounds for field "${name}" (field has ${record.widgets.length} widgets)`,
          name,
        );
      }
      const widget = record.widgets[widgetIndex]!;
      const wDictObj = Document.resolve(doc, widget.ref);
      if (wDictObj === undefined || !isPdfDict(wDictObj)) {
        return yield* failForm(
          `Widget ${widgetIndex} for field "${name}" is not a valid dictionary`,
          name,
        );
      }

      const nextWidgetEntries = new Map(wDictObj.entries);
      nextWidgetEntries.set("Rect", rectToPdfArray(rect.x, rect.y, rect.width, rect.height));
      if (record.field._tag === "SignatureField") {
        nextWidgetEntries.delete("AP");
        return Document.setObject(doc, widget.ref, pdfDict(nextWidgetEntries));
      }

      const current = Document.setObject(doc, widget.ref, pdfDict(nextWidgetEntries));
      return regenerateWidgetAppearance(current, record, widgetIndex, widget.ref);
    }),
);

/**
 * Reads an arbitrary dictionary entry by key from an AcroForm field dictionary.
 * Returns `undefined` if the key is not present on the field dictionary.
 */
export const getFieldEntry: {
  (
    name: string,
    key: string,
  ): (doc: Document.PdfDocument) => Effect.Effect<PdfObject | undefined, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    key: string,
  ): Effect.Effect<PdfObject | undefined, PdfFormError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    key: string,
  ): Effect.Effect<PdfObject | undefined, PdfFormError> =>
    Effect.gen(function* () {
      if (key.trim().length === 0) {
        return yield* failForm(`Field entry key cannot be empty for field "${name}"`, name);
      }
      const record = yield* findInternalField(doc, name);
      const entry = record.dict.entries.get(key);
      return entry !== undefined ? Document.resolve(doc, entry) : undefined;
    }),
);

/**
 * Writes or deletes (when `value` is `undefined`) a dictionary entry on an AcroForm
 * field dictionary without clobbering other entries.
 */
export const setFieldEntry: {
  (
    name: string,
    key: string,
    value: PdfObject | undefined,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    key: string,
    value: PdfObject | undefined,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    name: string,
    key: string,
    value: PdfObject | undefined,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      if (key.trim().length === 0) {
        return yield* failForm(`Field entry key cannot be empty for field "${name}"`, name);
      }
      const record = yield* findInternalField(doc, name);
      const nextFieldEntries = new Map(record.dict.entries);
      if (value === undefined) {
        nextFieldEntries.delete(key);
      } else {
        nextFieldEntries.set(key, value);
      }
      return Document.setObject(doc, record.ref, pdfDict(nextFieldEntries));
    }),
);

export const makeAllReadOnly = (
  doc: Document.PdfDocument,
): Effect.Effect<Document.PdfDocument, PdfFormError> =>
  Effect.gen(function* () {
    yield* checkNotXfaOnly(doc);
    const records = collectInternalFields(doc);
    let current = doc;
    for (const record of records) {
      const fieldObj = Document.resolve(current, record.ref);
      if (fieldObj === undefined || !isPdfDict(fieldObj)) {
        continue;
      }
      const nextFlags = record.ff | FF_READ_ONLY;
      const nextFieldEntries = new Map(fieldObj.entries);
      nextFieldEntries.set("Ff", pdfNumber(nextFlags));
      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));
    }
    return current;
  });

const removeRefsFromPageAnnots = (
  doc: Document.PdfDocument,
  objNumsToRemove: ReadonlySet<number>,
  removeAllWidgets: boolean,
): Document.PdfDocument => {
  let current = doc;
  const pageRefs = Page.getPageRefs(current);
  for (const pageRef of pageRefs) {
    const pageObj = Document.resolve(current, pageRef);
    if (pageObj === undefined || !isPdfDict(pageObj)) {
      continue;
    }
    const annotsObj = Document.resolve(current, pageObj.entries.get("Annots"));
    if (annotsObj === undefined || !isPdfArray(annotsObj)) {
      continue;
    }

    const remaining: Array<PdfObject> = [];
    let changed = false;
    for (const item of annotsObj.items) {
      if (isPdfRef(item) && objNumsToRemove.has(item.objectNumber)) {
        changed = true;
        continue;
      }
      if (removeAllWidgets) {
        const resolvedAnnot = Document.resolve(current, item);
        if (resolvedAnnot !== undefined && isPdfDict(resolvedAnnot)) {
          const subtypeObj = Document.resolve(current, resolvedAnnot.entries.get("Subtype"));
          if (subtypeObj !== undefined && isPdfName(subtypeObj) && subtypeObj.value === "Widget") {
            changed = true;
            continue;
          }
        }
      }
      remaining.push(item);
    }

    if (changed) {
      const nextPageEntries = new Map(pageObj.entries);
      if (remaining.length === 0) {
        nextPageEntries.delete("Annots");
      } else {
        nextPageEntries.set("Annots", pdfArray(remaining));
      }
      current = Document.setObject(current, pageRef, pdfDict(nextPageEntries));
    }
  }
  return current;
};

const removeRefFromAcroFormFields = (
  doc: Document.PdfDocument,
  targetObjNum: number,
): Document.PdfDocument => {
  const acroInfo = getAcroFormInfo(doc);
  if (acroInfo === undefined) {
    return doc;
  }
  const fieldsObj = Document.resolve(doc, acroInfo.dict.entries.get("Fields"));
  if (fieldsObj === undefined || !isPdfArray(fieldsObj)) {
    return doc;
  }
  const filtered = fieldsObj.items.filter(
    (item) => !(isPdfRef(item) && item.objectNumber === targetObjNum),
  );
  if (filtered.length === fieldsObj.items.length) {
    return doc;
  }
  const nextAcroEntries = new Map(acroInfo.dict.entries);
  nextAcroEntries.set("Fields", pdfArray(filtered));
  const nextAcroDict = pdfDict(nextAcroEntries);

  if (acroInfo.ref !== undefined) {
    return Document.setObject(doc, acroInfo.ref, nextAcroDict);
  }
  const catalog = Document.getCatalog(doc);
  if (catalog !== undefined) {
    const nextCatalogEntries = new Map(catalog.entries);
    nextCatalogEntries.set("AcroForm", nextAcroDict);
    return Document.setObject(doc, doc.catalogRef, pdfDict(nextCatalogEntries));
  }
  return doc;
};

export const removeField: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      let current = doc;

      const refsToDelete = new Map<number, PdfRef>();
      refsToDelete.set(record.ref.objectNumber, record.ref);
      const widgetObjNums = new Set<number>();
      for (const w of record.widgets) {
        refsToDelete.set(w.ref.objectNumber, w.ref);
        widgetObjNums.add(w.ref.objectNumber);
      }

      // Remove from parent /Kids (and prune empty non-terminal parents) or /AcroForm /Fields
      let currentRef: PdfRef = record.ref;
      let parentEntry = record.dict.entries.get("Parent");
      while (parentEntry !== undefined && isPdfRef(parentEntry)) {
        const parentRef: PdfRef = parentEntry;
        const parentObj = Document.resolve(current, parentRef);
        if (parentObj === undefined || !isPdfDict(parentObj)) {
          break;
        }
        const kidsObj = Document.resolve(current, parentObj.entries.get("Kids"));
        if (kidsObj === undefined || !isPdfArray(kidsObj)) {
          break;
        }
        const remainingKids = kidsObj.items.filter(
          (item) => !(isPdfRef(item) && item.objectNumber === currentRef.objectNumber),
        );
        if (remainingKids.length > 0) {
          const nextParentEntries = new Map(parentObj.entries);
          nextParentEntries.set("Kids", pdfArray(remainingKids));
          current = Document.setObject(current, parentRef, pdfDict(nextParentEntries));
          break;
        }
        // Parent now has no kids — prune it as well
        refsToDelete.set(parentRef.objectNumber, parentRef);
        currentRef = parentRef;
        parentEntry = parentObj.entries.get("Parent");
      }

      current = removeRefFromAcroFormFields(current, currentRef.objectNumber);
      current = removeRefsFromPageAnnots(current, widgetObjNums, false);

      for (const ref of refsToDelete.values()) {
        current = Document.deleteObject(current, ref);
      }

      return current;
    }),
);

export const removeAllFields = (
  doc: Document.PdfDocument,
): Effect.Effect<Document.PdfDocument, PdfFormError> =>
  Effect.sync(() => {
    let current = doc;
    const acroInfo = getAcroFormInfo(current);
    const refsToDelete = new Map<number, PdfRef>();
    const widgetObjNums = new Set<number>();

    if (acroInfo !== undefined) {
      const fieldsObj = Document.resolve(current, acroInfo.dict.entries.get("Fields"));
      if (fieldsObj !== undefined && isPdfArray(fieldsObj)) {
        const collectAllFieldRefs = (items: ReadonlyArray<PdfObject>): void => {
          for (const item of items) {
            if (!isPdfRef(item) || refsToDelete.has(item.objectNumber)) {
              continue;
            }
            refsToDelete.set(item.objectNumber, item);
            widgetObjNums.add(item.objectNumber);
            const obj = Document.resolve(current, item);
            if (obj !== undefined && isPdfDict(obj)) {
              const kidsObj = Document.resolve(current, obj.entries.get("Kids"));
              if (kidsObj !== undefined && isPdfArray(kidsObj)) {
                collectAllFieldRefs(kidsObj.items);
              }
            }
          }
        };
        collectAllFieldRefs(fieldsObj.items);
      }
      if (acroInfo.ref !== undefined) {
        refsToDelete.set(acroInfo.ref.objectNumber, acroInfo.ref);
      }
    }

    current = removeRefsFromPageAnnots(current, widgetObjNums, true);

    const catalog = Document.getCatalog(current);
    if (catalog !== undefined && catalog.entries.has("AcroForm")) {
      const nextCatalogEntries = new Map(catalog.entries);
      nextCatalogEntries.delete("AcroForm");
      current = Document.setObject(current, current.catalogRef, pdfDict(nextCatalogEntries));
    }

    for (const ref of refsToDelete.values()) {
      current = Document.deleteObject(current, ref);
    }

    return current;
  });

export const clearWidgetAppearance: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      let current = doc;

      const targetRefs = new Map<number, PdfRef>();
      targetRefs.set(record.ref.objectNumber, record.ref);
      for (const w of record.widgets) {
        targetRefs.set(w.ref.objectNumber, w.ref);
      }

      for (const ref of targetRefs.values()) {
        const dictObj = Document.resolve(current, ref);
        if (dictObj === undefined || !isPdfDict(dictObj)) {
          continue;
        }
        const nextEntries = new Map(dictObj.entries);
        nextEntries.delete("AP");

        const mkObj = Document.resolve(current, nextEntries.get("MK"));
        if (mkObj !== undefined && isPdfDict(mkObj)) {
          const nextMk = new Map(mkObj.entries);
          nextMk.delete("BG");
          nextMk.delete("BC");
          if (nextMk.size === 0) {
            nextEntries.delete("MK");
          } else {
            nextEntries.set("MK", pdfDict(nextMk));
          }
        }

        current = Document.setObject(current, ref, pdfDict(nextEntries));
      }

      return current;
    }),
);

export const renameOnValue: {
  (
    name: string,
    oldOnValue: string,
    newOnValue: string,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    name: string,
    oldOnValue: string,
    newOnValue: string,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  4,
  (
    doc: Document.PdfDocument,
    name: string,
    oldOnValue: string,
    newOnValue: string,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      if (newOnValue.length === 0 || newOnValue === "Off") {
        return yield* failForm(`Invalid new onValue "${newOnValue}" for field "${name}"`, name);
      }
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "CheckBox" && record.field._tag !== "RadioGroup") {
        return yield* failForm(
          `Cannot renameOnValue on field "${name}": expected CheckBox or RadioGroup, found ${record.field._tag}`,
          name,
        );
      }
      if (oldOnValue === newOnValue) {
        return doc;
      }

      let current = doc;

      // Update field /V and /Opt if matching oldOnValue
      const nextFieldEntries = new Map(record.dict.entries);
      let fieldChanged = false;
      const vObj = Document.resolve(current, nextFieldEntries.get("V"));
      if (vObj !== undefined && isPdfName(vObj) && vObj.value === oldOnValue) {
        nextFieldEntries.set("V", pdfName(newOnValue));
        fieldChanged = true;
      }
      const optObj = Document.resolve(current, nextFieldEntries.get("Opt"));
      if (optObj !== undefined && isPdfArray(optObj)) {
        let optChanged = false;
        const nextOptItems = optObj.items.map((item) => {
          const decoded = decodePdfTextString(Document.resolve(current, item));
          if (decoded === oldOnValue) {
            optChanged = true;
            return pdfString(newOnValue);
          }
          return item;
        });
        if (optChanged) {
          nextFieldEntries.set("Opt", pdfArray(nextOptItems));
          fieldChanged = true;
        }
      }
      if (fieldChanged) {
        current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));
      }

      for (const widget of record.widgets) {
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const nextWidgetEntries = new Map(wDictObj.entries);
        let widgetChanged = false;

        const apObj = Document.resolve(current, nextWidgetEntries.get("AP"));
        if (apObj !== undefined && isPdfDict(apObj)) {
          const nObj = Document.resolve(current, apObj.entries.get("N"));
          if (nObj !== undefined && isPdfDict(nObj) && nObj.entries.has(oldOnValue)) {
            const nextNEntries = new Map<string, PdfObject>();
            for (const [k, v] of nObj.entries) {
              nextNEntries.set(k === oldOnValue ? newOnValue : k, v);
            }
            const nextApEntries = new Map(apObj.entries);
            nextApEntries.set("N", pdfDict(nextNEntries));
            nextWidgetEntries.set("AP", pdfDict(nextApEntries));
            widgetChanged = true;
          }
        }

        const asObj = Document.resolve(current, nextWidgetEntries.get("AS"));
        if (asObj !== undefined && isPdfName(asObj) && asObj.value === oldOnValue) {
          nextWidgetEntries.set("AS", pdfName(newOnValue));
          widgetChanged = true;
        }

        if (widgetChanged) {
          current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
        }
      }

      return current;
    }),
);

export const convertFieldToSignature: {
  (name: string): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  2,
  (doc: Document.PdfDocument, name: string): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      const record = yield* findInternalField(doc, name);
      if (record.field._tag !== "TextField") {
        return yield* failForm(
          `Cannot convertFieldToSignature on field "${name}": expected TextField, found ${record.field._tag}`,
          name,
        );
      }

      let current = doc;
      const nextFieldEntries = new Map(record.dict.entries);
      nextFieldEntries.set("FT", pdfName("Sig"));
      nextFieldEntries.delete("V");
      nextFieldEntries.delete("DV");
      nextFieldEntries.delete("MaxLen");
      nextFieldEntries.delete("DA");
      nextFieldEntries.delete("Q");
      nextFieldEntries.delete("AP");

      // Preserve only universal field flags (readOnly, required)
      const preservedFlags = record.ff & (FF_READ_ONLY | FF_REQUIRED);
      if (preservedFlags !== 0) {
        nextFieldEntries.set("Ff", pdfNumber(preservedFlags));
      } else {
        nextFieldEntries.delete("Ff");
      }

      current = Document.setObject(current, record.ref, pdfDict(nextFieldEntries));

      // Clear text-specific /DA and /AP on separated child widgets while preserving rects/pages
      for (const widget of record.widgets) {
        if (widget.ref.objectNumber === record.ref.objectNumber) {
          continue;
        }
        const wDictObj = Document.resolve(current, widget.ref);
        if (wDictObj === undefined || !isPdfDict(wDictObj)) {
          continue;
        }
        const nextWidgetEntries = new Map(wDictObj.entries);
        nextWidgetEntries.delete("DA");
        nextWidgetEntries.delete("AP");
        current = Document.setObject(current, widget.ref, pdfDict(nextWidgetEntries));
      }

      return current;
    }),
);

// ---------------------------------------------------------------------------
// Flattening AcroForms
// ---------------------------------------------------------------------------

const extractStreamRefFromEntry = (
  doc: Document.PdfDocument,
  entry: PdfObject | undefined,
): readonly [PdfRef | undefined, Document.PdfDocument] => {
  if (entry === undefined) {
    return [undefined, doc] as const;
  }
  if (isPdfRef(entry)) {
    const resolved = Document.resolve(doc, entry);
    if (resolved !== undefined && isPdfStream(resolved)) {
      return [entry, doc] as const;
    }
    return [undefined, doc] as const;
  }
  if (isPdfStream(entry)) {
    const [ref, nextDoc] = Document.allocateObject(doc, entry);
    return [ref, nextDoc] as const;
  }
  return [undefined, doc] as const;
};

const ensureWidgetAppearanceStream = (
  doc: Document.PdfDocument,
  record: InternalFieldRecord,
  widgetRef: PdfRef,
  widgetDict: PdfDict,
  rect: Page.PageBox,
): readonly [PdfRef | undefined, Document.PdfDocument] => {
  const apObj = Document.resolve(doc, widgetDict.entries.get("AP"));
  if (apObj !== undefined && isPdfDict(apObj)) {
    const nEntry = apObj.entries.get("N");
    const nResolved = Document.resolve(doc, nEntry);
    if (nResolved !== undefined && isPdfStream(nResolved)) {
      return extractStreamRefFromEntry(doc, nEntry);
    }
    if (nResolved !== undefined && isPdfDict(nResolved)) {
      const asObj = Document.resolve(doc, widgetDict.entries.get("AS"));
      let stateKey = asObj !== undefined && isPdfName(asObj) ? asObj.value : undefined;
      if (stateKey === undefined) {
        const vObj = Document.resolve(doc, record.dict.entries.get("V"));
        stateKey = vObj !== undefined && isPdfName(vObj) ? vObj.value : "Off";
      }
      const stateEntry = nResolved.entries.get(stateKey);
      const [ref, nextDoc] = extractStreamRefFromEntry(doc, stateEntry);
      if (ref !== undefined) {
        return [ref, nextDoc] as const;
      }
    }
  }

  // Generate appearance stream on the fly if missing
  const widgetDa =
    decodePdfTextString(Document.resolve(doc, widgetDict.entries.get("DA"))) ?? record.da;
  const field = record.field;

  switch (field._tag) {
    case "TextField": {
      return generateTextAppearance(
        doc,
        rect.width,
        rect.height,
        field.value,
        field.multiline,
        widgetDa,
        widgetDict,
      );
    }
    case "CheckBox": {
      const [onRef, offRef, nextDoc] = generateCheckBoxAppearances(doc, rect.width, rect.height);
      return [field.checked ? onRef : offRef, nextDoc] as const;
    }
    case "RadioGroup": {
      const [onRef, offRef, nextDoc] = generateRadioAppearances(doc, rect.width, rect.height);
      const asObj = Document.resolve(nextDoc, widgetDict.entries.get("AS"));
      const isOn =
        asObj !== undefined && isPdfName(asObj)
          ? asObj.value !== "Off"
          : extractWidgetOnValue(nextDoc, widgetDict) === field.selected &&
            field.selected !== undefined;
      return [isOn ? onRef : offRef, nextDoc] as const;
    }
    case "Dropdown": {
      const displayText =
        field.selectedValues !== undefined && field.selectedValues.length > 0
          ? field.selectedValues.join(", ")
          : field.selected;
      return generateDropdownAppearance(doc, rect.width, rect.height, displayText, widgetDa);
    }
    case "OptionList": {
      return generateOptionListAppearance(
        doc,
        rect.width,
        rect.height,
        field.options,
        field.selected,
        widgetDa,
      );
    }
    case "Button": {
      return generateButtonAppearance(doc, rect.width, rect.height, field.label, widgetDa);
    }
    case "SignatureField": {
      return [undefined, doc] as const;
    }
  }
};

const getNextFormApName = (doc: Document.PdfDocument, pageRef: PdfRef, counter: number): string => {
  const pageObj = Document.resolve(doc, pageRef);
  const existingNames = new Set<string>();
  if (pageObj !== undefined && isPdfDict(pageObj)) {
    const resObj = Document.resolve(doc, pageObj.entries.get("Resources"));
    if (resObj !== undefined && isPdfDict(resObj)) {
      const xobjDict = Document.resolve(doc, resObj.entries.get("XObject"));
      if (xobjDict !== undefined && isPdfDict(xobjDict)) {
        for (const key of xobjDict.entries.keys()) {
          existingNames.add(key);
        }
      }
    }
  }
  let idx = counter;
  while (existingNames.has(`FormAp${idx}`)) {
    idx += 1;
  }
  return `FormAp${idx}`;
};

const buildPlacementOperators = (
  doc: Document.PdfDocument,
  apRef: PdfRef,
  apName: string,
  rect: Page.PageBox,
): string => {
  const apObj = Document.resolve(doc, apRef);
  let sx = 1;
  let sy = 1;
  let tx = rect.x;
  let ty = rect.y;

  if (apObj !== undefined && isPdfStream(apObj)) {
    const bbox = parseRect(doc, apObj.dict.entries.get("BBox"));
    if (bbox !== undefined && bbox.width > 0 && bbox.height > 0) {
      sx = rect.width / bbox.width;
      sy = rect.height / bbox.height;
      tx = rect.x - bbox.x * sx;
      ty = rect.y - bbox.y * sy;
    }
  }

  return `q ${formatNumber(sx)} 0 0 ${formatNumber(sy)} ${formatNumber(tx)} ${formatNumber(ty)} cm /${apName} Do Q`;
};

const buildWidgetToPageMap = (doc: Document.PdfDocument): ReadonlyMap<number, PdfRef> => {
  const map = new Map<number, PdfRef>();
  const pageRefs = Page.getPageRefs(doc);
  for (const pageRef of pageRefs) {
    const pageObj = Document.resolve(doc, pageRef);
    if (pageObj === undefined || !isPdfDict(pageObj)) {
      continue;
    }
    const annotsObj = Document.resolve(doc, pageObj.entries.get("Annots"));
    if (annotsObj === undefined || !isPdfArray(annotsObj)) {
      continue;
    }
    for (const item of annotsObj.items) {
      if (isPdfRef(item)) {
        map.set(item.objectNumber, pageRef);
      }
    }
  }
  return map;
};

export const flatten: {
  (
    options?: FlattenOptions,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError>;
  (
    doc: Document.PdfDocument,
    options?: FlattenOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    options?: FlattenOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError> =>
    Effect.gen(function* () {
      yield* checkNotXfaOnly(doc, options?.allowXfa);

      if (options?.allowSigned !== true && hasSignatures(doc)) {
        return yield* failForm(
          "Cannot flatten a signed PDF: flattening invalidates existing digital signatures. Pass { allowSigned: true } if this is intentional.",
        );
      }

      const acroInfo = getAcroFormInfo(doc);
      if (acroInfo === undefined) {
        return doc;
      }

      const records = collectInternalFields(doc);
      const widgetToPage = buildWidgetToPageMap(doc);
      const flattenedWidgetObjNums = new Set<number>();

      let current = doc;
      let apCounter = 1;

      // Group draw operators per page so we append cleanly
      const pageOpsMap = new Map<number, { readonly ref: PdfRef; readonly ops: Array<string> }>();

      for (const record of records) {
        for (const widget of record.widgets) {
          flattenedWidgetObjNums.add(widget.ref.objectNumber);

          const wDictObj = Document.resolve(current, widget.ref);
          if (wDictObj === undefined || !isPdfDict(wDictObj)) {
            continue;
          }

          const rect = parseRect(current, wDictObj.entries.get("Rect"));
          if (rect === undefined || rect.width <= 0 || rect.height <= 0) {
            continue;
          }

          // Determine owning page from /P or page /Annots scan
          const pEntry = wDictObj.entries.get("P");
          const ownerPageRef =
            pEntry !== undefined && isPdfRef(pEntry)
              ? pEntry
              : widgetToPage.get(widget.ref.objectNumber);
          if (ownerPageRef === undefined) {
            continue;
          }

          const [apRef, docWithAp] = ensureWidgetAppearanceStream(
            current,
            record,
            widget.ref,
            wDictObj,
            rect,
          );
          current = docWithAp;
          if (apRef === undefined) {
            continue;
          }

          const apName = getNextFormApName(current, ownerPageRef, apCounter);
          apCounter += 1;

          current = yield* Page.addPageResource(
            current,
            ownerPageRef,
            "XObject",
            apName,
            apRef,
          ).pipe(
            Effect.mapError(
              (err) =>
                new PdfFormError({
                  message: `Failed to register appearance XObject /${apName} on page ${ownerPageRef.objectNumber}: ${err.message}`,
                  fieldName: record.field.name,
                  cause: err,
                }),
            ),
          );

          const op = buildPlacementOperators(current, apRef, apName, rect);
          const existingBucket = pageOpsMap.get(ownerPageRef.objectNumber);
          if (existingBucket !== undefined) {
            existingBucket.ops.push(op);
          } else {
            pageOpsMap.set(ownerPageRef.objectNumber, { ref: ownerPageRef, ops: [op] });
          }
        }
      }

      // Append accumulated appearance drawing operators to each affected page
      for (const { ref: pageRef, ops } of pageOpsMap.values()) {
        const contentBytes = textEncoder.encode(ops.join("\n"));
        current = yield* Page.appendPageContent(current, pageRef, contentBytes).pipe(
          Effect.mapError(
            (err) =>
              new PdfFormError({
                message: `Failed to append flattened appearance content to page ${pageRef.objectNumber}: ${err.message}`,
                cause: err,
              }),
          ),
        );
      }

      // Remove widget annotations from every page's /Annots
      const pageRefs = Page.getPageRefs(current);
      for (const pageRef of pageRefs) {
        const pageObj = Document.resolve(current, pageRef);
        if (pageObj === undefined || !isPdfDict(pageObj)) {
          continue;
        }
        const annotsObj = Document.resolve(current, pageObj.entries.get("Annots"));
        if (annotsObj === undefined || !isPdfArray(annotsObj)) {
          continue;
        }

        const remaining: Array<PdfObject> = [];
        let changed = false;
        for (const item of annotsObj.items) {
          if (isPdfRef(item) && flattenedWidgetObjNums.has(item.objectNumber)) {
            changed = true;
            continue;
          }
          const resolvedAnnot = Document.resolve(current, item);
          if (resolvedAnnot !== undefined && isPdfDict(resolvedAnnot)) {
            const subtypeObj = Document.resolve(current, resolvedAnnot.entries.get("Subtype"));
            if (
              subtypeObj !== undefined &&
              isPdfName(subtypeObj) &&
              subtypeObj.value === "Widget"
            ) {
              changed = true;
              continue;
            }
          }
          remaining.push(item);
        }

        if (changed) {
          const nextPageEntries = new Map(pageObj.entries);
          if (remaining.length === 0) {
            nextPageEntries.delete("Annots");
          } else {
            nextPageEntries.set("Annots", pdfArray(remaining));
          }
          current = Document.setObject(current, pageRef, pdfDict(nextPageEntries));
        }
      }

      // Remove /AcroForm from the catalog
      const catalog = Document.getCatalog(current);
      if (catalog !== undefined) {
        const nextCatalogEntries = new Map(catalog.entries);
        nextCatalogEntries.delete("AcroForm");
        current = Document.setObject(current, current.catalogRef, pdfDict(nextCatalogEntries));
      }

      return current;
    }),
);
