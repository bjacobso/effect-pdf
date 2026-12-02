import { Effect, Function as Fn, ParseResult, Schema, type SchemaAST } from "effect";
import { PdfFormError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfHexString,
  isPdfName,
  isPdfNull,
  isPdfNumber,
  isPdfRef,
  isPdfString,
  pdfArray,
  pdfBool,
  pdfDict,
  pdfName,
  pdfString,
  type PdfDict,
  type PdfObject,
  type PdfRef,
} from "./Object.js";

/**
 * Backend interface for reading and writing raw AcroForm field values on a
 * `PdfDocument`. Allows `Schema.ts` to work standalone via the built-in
 * AcroForm backend or plug into an external form engine (such as `Form.ts`).
 */
export interface FormDataBackend {
  readonly readValues: (
    doc: Document.PdfDocument,
  ) => Effect.Effect<Record<string, unknown>, PdfFormError>;
  readonly writeValues: (
    doc: Document.PdfDocument,
    values: Record<string, unknown>,
  ) => Effect.Effect<Document.PdfDocument, PdfFormError>;
}

export interface AcroFormBackendOptions {
  readonly ignoreMissingFields?: boolean | undefined;
}

export interface DecodeFormOptions {
  readonly backend?: FormDataBackend | undefined;
  readonly parseOptions?: SchemaAST.ParseOptions | undefined;
}

export interface FillFormOptions {
  readonly backend?: FormDataBackend | undefined;
  readonly parseOptions?: SchemaAST.ParseOptions | undefined;
  readonly ignoreMissingFields?: boolean | undefined;
}

// PDF AcroForm field flags (ISO 32000-1 Table 226 & 228)
const FLAG_RADIO = 1 << 15; // bit 16
const FLAG_PUSHBUTTON = 1 << 16; // bit 17
const FLAG_MULTISELECT = 1 << 21; // bit 22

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

interface CollectedField {
  readonly name: string;
  readonly fieldType: string | undefined;
  readonly flags: number;
  readonly ref: PdfRef | undefined;
  readonly dict: PdfDict;
  readonly widgetKids: ReadonlyArray<{ readonly ref: PdfRef | undefined; readonly dict: PdfDict }>;
}

const getAcroFormInfo = (
  doc: Document.PdfDocument,
): { readonly ref: PdfRef | undefined; readonly dict: PdfDict } | undefined => {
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
  return { ref, dict: resolved };
};

const collectAcroFormFields = (doc: Document.PdfDocument): ReadonlyArray<CollectedField> => {
  const acroForm = getAcroFormInfo(doc);
  if (acroForm === undefined) {
    return [];
  }
  const fieldsObj = Document.resolve(doc, acroForm.dict.entries.get("Fields"));
  if (fieldsObj === undefined || !isPdfArray(fieldsObj)) {
    return [];
  }

  const results: Array<CollectedField> = [];
  const visited = new Set<number>();

  const walk = (
    nodeRefOrObj: PdfObject,
    parentName: string,
    inheritedFT: string | undefined,
    inheritedFf: number,
  ): void => {
    let ref: PdfRef | undefined;
    if (isPdfRef(nodeRefOrObj)) {
      if (visited.has(nodeRefOrObj.objectNumber)) {
        return;
      }
      visited.add(nodeRefOrObj.objectNumber);
      ref = nodeRefOrObj;
    }

    const resolved = Document.resolve(doc, nodeRefOrObj);
    if (resolved === undefined || !isPdfDict(resolved)) {
      return;
    }

    const partialName = decodePdfTextString(Document.resolve(doc, resolved.entries.get("T")));
    const fullName =
      partialName !== undefined && partialName.length > 0
        ? parentName.length > 0
          ? `${parentName}.${partialName}`
          : partialName
        : parentName;

    const ftObj = Document.resolve(doc, resolved.entries.get("FT"));
    const fieldType = ftObj !== undefined && isPdfName(ftObj) ? ftObj.value : inheritedFT;

    const ffObj = Document.resolve(doc, resolved.entries.get("Ff"));
    const flags = ffObj !== undefined && isPdfNumber(ffObj) ? ffObj.value : inheritedFf;

    const kidsObj = Document.resolve(doc, resolved.entries.get("Kids"));
    if (kidsObj !== undefined && isPdfArray(kidsObj) && kidsObj.items.length > 0) {
      let hasNamedChild = false;
      const widgetKids: Array<{ readonly ref: PdfRef | undefined; readonly dict: PdfDict }> = [];

      for (const kid of kidsObj.items) {
        const kidRef = isPdfRef(kid) ? kid : undefined;
        const kidDict = Document.resolve(doc, kid);
        if (kidDict === undefined || !isPdfDict(kidDict)) {
          continue;
        }
        const kidT = decodePdfTextString(Document.resolve(doc, kidDict.entries.get("T")));
        if (kidT !== undefined && kidT.length > 0) {
          hasNamedChild = true;
        } else {
          widgetKids.push({ ref: kidRef, dict: kidDict });
        }
      }

      if (hasNamedChild) {
        for (const kid of kidsObj.items) {
          walk(kid, fullName, fieldType, flags);
        }
        return;
      }

      if (fullName.length > 0) {
        results.push({
          name: fullName,
          fieldType,
          flags,
          ref,
          dict: resolved,
          widgetKids,
        });
      }
      return;
    }

    if (fullName.length > 0) {
      results.push({
        name: fullName,
        fieldType,
        flags,
        ref,
        dict: resolved,
        widgetKids: [],
      });
    }
  };

  for (const item of fieldsObj.items) {
    walk(item, "", undefined, 0);
  }

  return results;
};

const getNormalAppearanceKeys = (
  doc: Document.PdfDocument,
  dict: PdfDict,
): ReadonlyArray<string> => {
  const ap = Document.resolve(doc, dict.entries.get("AP"));
  if (ap === undefined || !isPdfDict(ap)) {
    return [];
  }
  const normal = Document.resolve(doc, ap.entries.get("N"));
  if (normal === undefined || !isPdfDict(normal)) {
    return [];
  }
  return Array.from(normal.entries.keys());
};

const findCheckboxOnState = (doc: Document.PdfDocument, field: CollectedField): string => {
  for (const key of getNormalAppearanceKeys(doc, field.dict)) {
    if (key !== "Off") {
      return key;
    }
  }
  for (const kid of field.widgetKids) {
    for (const key of getNormalAppearanceKeys(doc, kid.dict)) {
      if (key !== "Off") {
        return key;
      }
    }
  }
  return "Yes";
};

const getFieldOptions = (doc: Document.PdfDocument, dict: PdfDict): ReadonlyArray<string> => {
  const optObj = Document.resolve(doc, dict.entries.get("Opt"));
  if (optObj === undefined || !isPdfArray(optObj)) {
    return [];
  }
  const options: Array<string> = [];
  for (const item of optObj.items) {
    const resolved = Document.resolve(doc, item);
    if (resolved !== undefined && isPdfArray(resolved) && resolved.items.length > 0) {
      const exportVal = decodePdfTextString(Document.resolve(doc, resolved.items[0]));
      if (exportVal !== undefined) {
        options.push(exportVal);
      }
    } else {
      const text = decodePdfTextString(resolved);
      if (text !== undefined) {
        options.push(text);
      } else if (resolved !== undefined && isPdfName(resolved)) {
        options.push(resolved.value);
      }
    }
  }
  return options;
};

const readFieldValue = (doc: Document.PdfDocument, field: CollectedField): unknown => {
  const vObj = Document.resolve(doc, field.dict.entries.get("V"));

  switch (field.fieldType) {
    case "Tx": {
      if (vObj === undefined || isPdfNull(vObj)) {
        return undefined;
      }
      return decodePdfTextString(vObj);
    }

    case "Btn": {
      if ((field.flags & FLAG_PUSHBUTTON) !== 0) {
        return undefined;
      }
      if ((field.flags & FLAG_RADIO) !== 0) {
        let rawState: string | undefined;
        if (vObj !== undefined && isPdfName(vObj)) {
          rawState = vObj.value === "Off" ? undefined : vObj.value;
        } else {
          for (const kid of field.widgetKids) {
            const asObj = Document.resolve(doc, kid.dict.entries.get("AS"));
            if (asObj !== undefined && isPdfName(asObj) && asObj.value !== "Off") {
              rawState = asObj.value;
              break;
            }
          }
        }
        if (rawState === undefined) {
          return undefined;
        }
        const optValues = getFieldOptions(doc, field.dict);
        if (optValues.length > 0 && /^\d+$/.test(rawState)) {
          const idx = Number.parseInt(rawState, 10);
          if (idx >= 0 && idx < optValues.length) {
            return optValues[idx];
          }
        }
        return rawState;
      }
      // Checkbox
      if (vObj !== undefined && isPdfName(vObj)) {
        return vObj.value !== "Off";
      }
      const fieldAs = Document.resolve(doc, field.dict.entries.get("AS"));
      if (fieldAs !== undefined && isPdfName(fieldAs)) {
        return fieldAs.value !== "Off";
      }
      for (const kid of field.widgetKids) {
        const kidAs = Document.resolve(doc, kid.dict.entries.get("AS"));
        if (kidAs !== undefined && isPdfName(kidAs)) {
          return kidAs.value !== "Off";
        }
      }
      return false;
    }

    case "Ch": {
      const isMulti = (field.flags & FLAG_MULTISELECT) !== 0;
      if (vObj === undefined || isPdfNull(vObj)) {
        return undefined;
      }
      if (isPdfArray(vObj)) {
        const values: Array<string> = [];
        for (const item of vObj.items) {
          const resolvedItem = Document.resolve(doc, item);
          const text = decodePdfTextString(resolvedItem);
          if (text !== undefined) {
            values.push(text);
          } else if (resolvedItem !== undefined && isPdfName(resolvedItem)) {
            values.push(resolvedItem.value);
          }
        }
        return values;
      }
      const single = isPdfName(vObj) ? vObj.value : decodePdfTextString(vObj);
      if (single === undefined) {
        return undefined;
      }
      return isMulti ? [single] : single;
    }

    default: {
      if (vObj === undefined || isPdfNull(vObj)) {
        return undefined;
      }
      if (isPdfName(vObj)) {
        return vObj.value;
      }
      return decodePdfTextString(vObj);
    }
  }
};

const setNeedAppearances = (doc: Document.PdfDocument): Document.PdfDocument => {
  const acroForm = getAcroFormInfo(doc);
  if (acroForm === undefined) {
    return doc;
  }
  const updatedEntries = new Map(acroForm.dict.entries);
  updatedEntries.set("NeedAppearances", pdfBool(true));
  const updatedAcroForm = pdfDict(updatedEntries);

  if (acroForm.ref !== undefined) {
    return Document.setObject(doc, acroForm.ref, updatedAcroForm);
  }
  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return doc;
  }
  const catalogEntries = new Map(catalog.entries);
  catalogEntries.set("AcroForm", updatedAcroForm);
  return Document.setObject(doc, doc.catalogRef, pdfDict(catalogEntries));
};

const writeFieldValue = (
  doc: Document.PdfDocument,
  field: CollectedField,
  value: unknown,
): Effect.Effect<Document.PdfDocument, PdfFormError> =>
  Effect.gen(function* () {
    if (field.ref === undefined) {
      return yield* Effect.fail(
        new PdfFormError({
          message: `Cannot update inline (non-indirect) AcroForm field "${field.name}"`,
          fieldName: field.name,
        }),
      );
    }

    const currentObj = Document.resolve(doc, field.ref);
    const currentDict = currentObj !== undefined && isPdfDict(currentObj) ? currentObj : field.dict;
    const entries = new Map(currentDict.entries);
    let nextDoc = doc;

    switch (field.fieldType) {
      case "Btn": {
        if ((field.flags & FLAG_PUSHBUTTON) !== 0) {
          return nextDoc;
        }
        if ((field.flags & FLAG_RADIO) !== 0) {
          const selected =
            value === undefined || value === null || value === ""
              ? "Off"
              : typeof value === "string"
                ? value
                : String(value);

          let pdfStateName = selected;
          if (selected !== "Off") {
            const optValues = getFieldOptions(nextDoc, currentDict);
            const optIdx = optValues.indexOf(selected);
            if (optIdx !== -1) {
              const idxName = String(optIdx);
              const usesIndexedStates = field.widgetKids.some((kid) =>
                getNormalAppearanceKeys(nextDoc, kid.dict).includes(idxName),
              );
              if (usesIndexedStates) {
                pdfStateName = idxName;
              }
            }
          }

          entries.set("V", pdfName(pdfStateName));
          nextDoc = Document.setObject(nextDoc, field.ref, pdfDict(entries));

          for (const kid of field.widgetKids) {
            if (kid.ref === undefined) {
              continue;
            }
            const kidKeys = getNormalAppearanceKeys(nextDoc, kid.dict);
            const kidMatches = pdfStateName !== "Off" && kidKeys.includes(pdfStateName);
            const kidEntries = new Map(kid.dict.entries);
            kidEntries.set("AS", pdfName(kidMatches ? pdfStateName : "Off"));
            nextDoc = Document.setObject(nextDoc, kid.ref, pdfDict(kidEntries));
          }
          return nextDoc;
        }

        // Checkbox
        if (value !== undefined && value !== null && typeof value !== "boolean") {
          return yield* Effect.fail(
            new PdfFormError({
              message: `Checkbox field "${field.name}" expects a boolean value`,
              fieldName: field.name,
            }),
          );
        }
        const checked = value === true;
        const onState = findCheckboxOnState(nextDoc, field);
        const stateName = pdfName(checked ? onState : "Off");
        entries.set("V", stateName);
        if (field.widgetKids.length === 0 || currentDict.entries.has("AS")) {
          entries.set("AS", stateName);
        }
        nextDoc = Document.setObject(nextDoc, field.ref, pdfDict(entries));

        for (const kid of field.widgetKids) {
          if (kid.ref === undefined) {
            continue;
          }
          const kidEntries = new Map(kid.dict.entries);
          kidEntries.set("AS", stateName);
          nextDoc = Document.setObject(nextDoc, kid.ref, pdfDict(kidEntries));
        }
        return nextDoc;
      }

      case "Ch": {
        if (value === undefined || value === null) {
          entries.delete("V");
        } else if (Array.isArray(value)) {
          entries.set("V", pdfArray(value.map((item) => pdfString(String(item)))));
        } else {
          entries.set("V", pdfString(String(value)));
        }
        return Document.setObject(nextDoc, field.ref, pdfDict(entries));
      }

      case "Tx":
      default: {
        if (value === undefined || value === null) {
          entries.delete("V");
        } else {
          entries.set("V", pdfString(String(value)));
        }
        return Document.setObject(nextDoc, field.ref, pdfDict(entries));
      }
    }
  });

/**
 * Creates an AcroForm `FormDataBackend` that reads and writes `/AcroForm`
 * `/Fields` directly on a `PdfDocument`.
 */
export const makeAcroFormBackend = (options?: AcroFormBackendOptions): FormDataBackend => ({
  readValues: (doc) =>
    Effect.sync(() => {
      const fields = collectAcroFormFields(doc);
      const record: Record<string, unknown> = {};
      for (const field of fields) {
        if (field.fieldType === "Btn" && (field.flags & FLAG_PUSHBUTTON) !== 0) {
          continue;
        }
        const val = readFieldValue(doc, field);
        if (val !== undefined) {
          record[field.name] = val;
        }
      }
      return record;
    }),

  writeValues: (doc, values) =>
    Effect.gen(function* () {
      const entries = Object.entries(values);
      if (entries.length === 0) {
        return doc;
      }

      const acroForm = getAcroFormInfo(doc);
      if (acroForm === undefined) {
        const hasDefinedValue = entries.some(([, v]) => v !== undefined);
        if (!hasDefinedValue || options?.ignoreMissingFields === true) {
          return doc;
        }
        return yield* Effect.fail(
          new PdfFormError({
            message: "Cannot fill form: document has no /AcroForm dictionary",
          }),
        );
      }

      const fields = collectAcroFormFields(doc);
      const byName = new Map<string, CollectedField>();
      for (const field of fields) {
        byName.set(field.name, field);
      }

      let currentDoc = doc;
      let wroteAny = false;

      for (const [name, value] of entries) {
        const field = byName.get(name);
        if (field === undefined) {
          if (value === undefined || options?.ignoreMissingFields === true) {
            continue;
          }
          return yield* Effect.fail(
            new PdfFormError({
              message: `AcroForm field "${name}" does not exist in document`,
              fieldName: name,
            }),
          );
        }
        currentDoc = yield* writeFieldValue(currentDoc, field, value);
        wroteAny = true;
      }

      return wroteAny ? setNeedAppearances(currentDoc) : currentDoc;
    }),
});

/**
 * Default standalone AcroForm backend operating directly on `PdfDocument`.
 */
export const defaultAcroFormBackend: FormDataBackend = makeAcroFormBackend();

const extractFieldNameFromIssue = (issue: ParseResult.ParseIssue): string | undefined => {
  switch (issue._tag) {
    case "Pointer": {
      if (typeof issue.path === "string") {
        return issue.path;
      }
      if (Array.isArray(issue.path) && typeof issue.path[0] === "string") {
        return issue.path[0];
      }
      return extractFieldNameFromIssue(issue.issue);
    }
    case "Composite": {
      if ("_tag" in issue.issues) {
        return extractFieldNameFromIssue(issue.issues);
      }
      for (const child of issue.issues) {
        const found = extractFieldNameFromIssue(child);
        if (found !== undefined) {
          return found;
        }
      }
      return undefined;
    }
    case "Refinement":
    case "Transformation":
      return extractFieldNameFromIssue(issue.issue);
    default:
      return undefined;
  }
};

const parseErrorToFormError = (operation: string, error: ParseResult.ParseError): PdfFormError => {
  const formatted = ParseResult.TreeFormatter.formatErrorSync(error);
  const fieldName = extractFieldNameFromIssue(error.issue);
  return new PdfFormError({
    message: `Form ${operation} failed:\n${formatted}`,
    ...(fieldName !== undefined ? { fieldName } : {}),
    cause: error,
  });
};

/**
 * Extracts AcroForm field values from a `PdfDocument` and decodes/validates
 * them using an `Effect.Schema`.
 */
export const decodeForm: {
  <A, I, R>(
    schema: Schema.Schema<A, I, R>,
    options?: DecodeFormOptions,
  ): (self: Document.PdfDocument) => Effect.Effect<A, PdfFormError, R>;
  <A, I, R>(
    self: Document.PdfDocument,
    schema: Schema.Schema<A, I, R>,
    options?: DecodeFormOptions,
  ): Effect.Effect<A, PdfFormError, R>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  <A, I, R>(
    self: Document.PdfDocument,
    schema: Schema.Schema<A, I, R>,
    options?: DecodeFormOptions,
  ): Effect.Effect<A, PdfFormError, R> =>
    Effect.gen(function* () {
      const backend = options?.backend ?? defaultAcroFormBackend;
      const rawValues = yield* backend.readValues(self);
      return yield* Schema.decodeUnknown(schema)(rawValues, options?.parseOptions).pipe(
        Effect.mapError((err) => parseErrorToFormError("decoding", err)),
      );
    }),
);

/**
 * Validates and encodes typed `data` using an `Effect.Schema`, then writes the
 * encoded field values into the `PdfDocument`'s AcroForm fields.
 */
export const fillForm: {
  <A, I, R>(
    schema: Schema.Schema<A, I, R>,
    data: A,
    options?: FillFormOptions,
  ): (self: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfFormError, R>;
  <A, I, R>(
    self: Document.PdfDocument,
    schema: Schema.Schema<A, I, R>,
    data: A,
    options?: FillFormOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError, R>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  <A, I, R>(
    self: Document.PdfDocument,
    schema: Schema.Schema<A, I, R>,
    data: A,
    options?: FillFormOptions,
  ): Effect.Effect<Document.PdfDocument, PdfFormError, R> =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encode(schema)(data, options?.parseOptions).pipe(
        Effect.mapError((err) => parseErrorToFormError("encoding", err)),
      );

      if (typeof encoded !== "object" || encoded === null || Array.isArray(encoded)) {
        return yield* Effect.fail(
          new PdfFormError({
            message: "Form schema must encode to a key-value record of field values",
          }),
        );
      }

      const backend =
        options?.backend ??
        (options?.ignoreMissingFields === true
          ? makeAcroFormBackend({ ignoreMissingFields: true })
          : defaultAcroFormBackend);

      return yield* backend.writeValues(self, encoded as Record<string, unknown>);
    }),
);

/**
 * Validates `data` against an `Effect.Schema`, mapping `ParseError` to a typed
 * `PdfFormError`.
 */
export const validateFormData = <A, I, R>(
  schema: Schema.Schema<A, I, R>,
  data: unknown,
  parseOptions?: SchemaAST.ParseOptions,
): Effect.Effect<A, PdfFormError, R> =>
  Schema.validate(schema)(data, parseOptions).pipe(
    Effect.mapError((err) => parseErrorToFormError("validation", err)),
  );

/**
 * Schema for a PDF AcroForm checkbox (`boolean`).
 */
export const PdfCheckbox: Schema.Schema<boolean, boolean> = Schema.Boolean.annotations({
  identifier: "PdfCheckbox",
});

/**
 * Schema for a PDF AcroForm text field (`string`).
 */
export const PdfTextField: Schema.Schema<string, string> = Schema.String.annotations({
  identifier: "PdfTextField",
});

/**
 * Schema for a PDF AcroForm numeric text field (parses string <-> number).
 */
export const PdfNumberField: Schema.Schema<number, string> = Schema.NumberFromString.annotations({
  identifier: "PdfNumberField",
});

/**
 * Schema for a PDF AcroForm ISO date text field (parses ISO string <-> Date).
 */
export const PdfDateField: Schema.Schema<Date, string> = Schema.DateFromString.annotations({
  identifier: "PdfDateField",
});

/**
 * Combinator for an optional PDF form field that treats both `undefined`
 * (missing `/V`) and empty string `""` as `undefined`.
 */
export const PdfOptionalField = <A, I, R>(schema: Schema.Schema<A, I, R>) => {
  const from = Schema.Union(Schema.Literal(""), Schema.Undefined, Schema.encodedSchema(schema));
  const to = Schema.Union(Schema.Undefined, Schema.typeSchema(schema));
  return Schema.optional(
    Schema.transformOrFail(from, to, {
      strict: true,
      decode: (input, options) => {
        if (input === undefined || input === "") {
          return ParseResult.succeed(undefined);
        }
        return ParseResult.decodeUnknown(schema)(input, options);
      },
      encode: (value, options) => {
        if (value === undefined) {
          return ParseResult.succeed(undefined);
        }
        return ParseResult.encodeUnknown(schema)(value, options);
      },
    }),
  );
};
