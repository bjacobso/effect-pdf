import * as path from "node:path";
import { Effect, Schema } from "effect";
import { PDFDocument } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { PdfFormError } from "../src/Diagnostic.js";
import * as Document from "../src/Document.js";
import * as Form from "../src/Form.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfRef,
  isPdfStream,
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
} from "../src/Object.js";
import * as PdfSchema from "../src/Schema.js";

const buildSampleAcroFormPdf = async (): Promise<Uint8Array> => {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([612, 792]);
  const form = pdfDoc.getForm();

  const fullName = form.createTextField("fullName");
  fullName.addToPage(page, { x: 50, y: 700, width: 200, height: 24 });
  fullName.setText("Ada Lovelace");

  const age = form.createTextField("age");
  age.addToPage(page, { x: 50, y: 660, width: 100, height: 24 });
  age.setText("36");

  const startDate = form.createTextField("startDate");
  startDate.addToPage(page, { x: 50, y: 620, width: 150, height: 24 });
  startDate.setText("2026-01-15T00:00:00.000Z");

  const notes = form.createTextField("notes");
  notes.addToPage(page, { x: 50, y: 580, width: 200, height: 24 });
  notes.setText("");

  const agree = form.createCheckBox("agree");
  agree.addToPage(page, { x: 50, y: 540, width: 18, height: 18 });
  agree.check();

  const country = form.createDropdown("country");
  country.addOptions(["USA", "UK", "Canada"]);
  country.select("UK");
  country.addToPage(page, { x: 50, y: 490, width: 150, height: 24 });

  const plan = form.createRadioGroup("plan");
  plan.addOptionToPage("Basic", page, { x: 50, y: 440, width: 18, height: 18 });
  plan.addOptionToPage("Pro", page, { x: 100, y: 440, width: 18, height: 18 });
  plan.select("Pro");

  const tags = form.createOptionList("tags");
  tags.enableMultiselect();
  tags.addOptions(["effect", "pdf", "typescript"]);
  tags.select(["effect", "pdf"]);
  tags.addToPage(page, { x: 50, y: 360, width: 150, height: 60 });

  return pdfDoc.save();
};

const ApplicationSchema = Schema.Struct({
  fullName: PdfSchema.PdfTextField.pipe(Schema.check(Schema.isMinLength(2))),
  age: PdfSchema.PdfNumberField.pipe(
    Schema.check(Schema.isInt(), Schema.isBetween({ minimum: 18, maximum: 120 })),
  ),
  startDate: PdfSchema.PdfDateField,
  notes: PdfSchema.PdfOptionalField(PdfSchema.PdfTextField),
  agree: PdfSchema.PdfCheckbox,
  country: Schema.Literals(["USA", "UK", "Canada"]),
  plan: Schema.Literals(["Basic", "Pro"]),
  tags: Schema.Array(Schema.Literals(["effect", "pdf", "typescript"])),
});

describe("Schema (AcroForm decode & fill)", () => {
  it("decodes a pdf-lib AcroForm PDF with data-first and pipeable APIs", async () => {
    const bytes = await buildSampleAcroFormPdf();

    const { dataFirst, dataLast } = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Document.load(bytes);
        const first = yield* PdfSchema.decodeForm(doc, ApplicationSchema);
        const last = yield* doc.pipe(PdfSchema.decodeForm(ApplicationSchema));
        return { dataFirst: first, dataLast: last };
      }),
    );

    expect(dataFirst).toEqual({
      fullName: "Ada Lovelace",
      age: 36,
      startDate: new Date("2026-01-15T00:00:00.000Z"),
      notes: undefined,
      agree: true,
      country: "UK",
      plan: "Pro",
      tags: ["effect", "pdf"],
    });
    expect(dataLast).toEqual(dataFirst);
  });

  it("fills a pdf-lib AcroForm PDF (data-first & pipeable) and verifies updated values in pdf-lib", async () => {
    const bytes = await buildSampleAcroFormPdf();

    const updatedData = {
      fullName: "Grace Hopper",
      age: 42,
      startDate: new Date("2026-06-01T00:00:00.000Z"),
      notes: "Compiler pioneer",
      agree: false,
      country: "USA" as const,
      plan: "Basic" as const,
      tags: ["typescript", "effect"] as const,
    };

    // Data-first fillForm -> save
    const savedDataFirst = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Document.load(bytes);
        const filled = yield* PdfSchema.fillForm(doc, ApplicationSchema, updatedData);
        return yield* Document.save(filled);
      }),
    );

    const parsedFirst = await PDFDocument.load(savedDataFirst);
    const formFirst = parsedFirst.getForm();
    expect(formFirst.getTextField("fullName").getText()).toBe("Grace Hopper");
    expect(formFirst.getTextField("age").getText()).toBe("42");
    expect(formFirst.getTextField("startDate").getText()).toBe("2026-06-01T00:00:00.000Z");
    expect(formFirst.getTextField("notes").getText()).toBe("Compiler pioneer");
    expect(formFirst.getCheckBox("agree").isChecked()).toBe(false);
    expect(formFirst.getDropdown("country").getSelected()).toEqual(["USA"]);
    expect(formFirst.getRadioGroup("plan").getSelected()).toBe("Basic");
    expect(formFirst.getOptionList("tags").getSelected()).toEqual(["typescript", "effect"]);

    // Pipeable fillForm -> decodeForm roundtrip -> save
    const { roundTripped, savedPipe } = await Effect.runPromise(
      Document.load(bytes).pipe(
        Effect.flatMap(
          PdfSchema.fillForm(ApplicationSchema, {
            ...updatedData,
            notes: undefined,
            agree: true,
          }),
        ),
        Effect.flatMap((filled) =>
          Effect.gen(function* () {
            const decoded = yield* filled.pipe(PdfSchema.decodeForm(ApplicationSchema));
            const outBytes = yield* Document.save(filled);
            return { roundTripped: decoded, savedPipe: outBytes };
          }),
        ),
      ),
    );

    expect(roundTripped).toEqual({
      ...updatedData,
      notes: undefined,
      agree: true,
    });

    const parsedPipe = await PDFDocument.load(savedPipe);
    const formPipe = parsedPipe.getForm();
    expect(formPipe.getTextField("notes").getText()).toBeUndefined();
    expect(formPipe.getCheckBox("agree").isChecked()).toBe(true);
  });

  it("supports hierarchical /Kids qualified field names (/T parent.child)", async () => {
    const bytes = await Effect.runPromise(
      Effect.gen(function* () {
        let doc = yield* Document.create();

        const [cityRef, d1] = Document.allocateObject(
          doc,
          pdfDict([
            ["FT", pdfName("Tx")],
            ["T", pdfString("city")],
            ["V", pdfString("London")],
          ]),
        );
        doc = d1;

        const [zipRef, d2] = Document.allocateObject(
          doc,
          pdfDict([
            ["FT", pdfName("Tx")],
            ["T", pdfString("zip")],
            ["V", pdfString("10001")],
          ]),
        );
        doc = d2;

        const [addressRef, d3] = Document.allocateObject(
          doc,
          pdfDict([
            ["T", pdfString("address")],
            ["Kids", pdfArray([cityRef, zipRef])],
          ]),
        );
        doc = d3;

        const [acroFormRef, d4] = Document.allocateObject(
          doc,
          pdfDict([["Fields", pdfArray([addressRef])]]),
        );
        doc = d4;

        const catalog = Document.getCatalog(doc)!;
        const nextCatalog = new Map(catalog.entries);
        nextCatalog.set("AcroForm", acroFormRef);
        doc = Document.setObject(doc, doc.catalogRef, pdfDict(nextCatalog));

        return yield* Document.save(doc);
      }),
    );

    const AddressSchema = Schema.Struct({
      "address.city": PdfSchema.PdfTextField,
      "address.zip": PdfSchema.PdfNumberField,
    });

    const decoded = await Effect.runPromise(
      Document.load(bytes).pipe(
        Effect.flatMap(
          PdfSchema.fillForm(AddressSchema, { "address.city": "NYC", "address.zip": 10002 }),
        ),
        Effect.flatMap(PdfSchema.decodeForm(AddressSchema)),
      ),
    );

    expect(decoded).toEqual({
      "address.city": "NYC",
      "address.zip": 10002,
    });
  });

  it("handles PdfOptionalField with empty string, missing field, and valid/invalid values", async () => {
    const OptionalSchema = Schema.Struct({
      fullName: PdfSchema.PdfTextField,
      notes: PdfSchema.PdfOptionalField(PdfSchema.PdfTextField),
      nickname: PdfSchema.PdfOptionalField(PdfSchema.PdfTextField),
      optionalAge: PdfSchema.PdfOptionalField(PdfSchema.PdfNumberField),
    });

    const bytes = await buildSampleAcroFormPdf();
    const decoded = await Effect.runPromise(
      Document.load(bytes).pipe(Effect.flatMap(PdfSchema.decodeForm(OptionalSchema))),
    );

    expect(decoded.fullName).toBe("Ada Lovelace");
    expect(decoded.notes).toBeUndefined();
    expect(decoded.nickname).toBeUndefined();
    expect(decoded.optionalAge).toBeUndefined();
  });

  it("fails with typed PdfFormError on schema validation failures (type, refinement, missing field)", async () => {
    const bytes = await buildSampleAcroFormPdf();
    const doc = await Effect.runPromise(Document.load(bytes));

    // 1. Missing required field during decode
    const MissingFieldSchema = Schema.Struct({
      fullName: PdfSchema.PdfTextField,
      nonExistentRequired: PdfSchema.PdfTextField,
    });

    const missingErr = await Effect.runPromise(
      Effect.flip(PdfSchema.decodeForm(doc, MissingFieldSchema)),
    );
    expect(missingErr._tag).toBe("PdfFormError");
    expect(missingErr.fieldName).toBe("nonExistentRequired");
    expect(missingErr.message).toContain("nonExistentRequired");
    expect(Schema.isSchemaError(missingErr.cause)).toBe(true);

    // 2. Invalid type during decode (expecting number from non-numeric text field)
    const BadTypeSchema = Schema.Struct({
      fullName: PdfSchema.PdfNumberField,
    });

    const typeErr = await Effect.runPromise(Effect.flip(PdfSchema.decodeForm(doc, BadTypeSchema)));
    expect(typeErr._tag).toBe("PdfFormError");
    expect(typeErr.fieldName).toBe("fullName");
    expect(Schema.isSchemaError(typeErr.cause)).toBe(true);

    // 3. Failed refinement during fillForm (age out of range)
    const refinementErr = await Effect.runPromise(
      Effect.flip(
        PdfSchema.fillForm(doc, ApplicationSchema, {
          fullName: "Ada Lovelace",
          age: 10, // violates Schema.between(18, 120)
          startDate: new Date("2026-01-15T00:00:00.000Z"),
          notes: undefined,
          agree: true,
          country: "UK",
          plan: "Pro",
          tags: ["effect"],
        }),
      ),
    );
    expect(refinementErr._tag).toBe("PdfFormError");
    expect(refinementErr.fieldName).toBe("age");
    expect(refinementErr.message).toContain("age");
    expect(Schema.isSchemaError(refinementErr.cause)).toBe(true);

    // 4. Filling a field that does not exist in the PDF fails with PdfFormError
    const unknownFieldErr = await Effect.runPromise(
      Effect.flip(
        PdfSchema.fillForm(doc, Schema.Struct({ doesNotExist: PdfSchema.PdfTextField }), {
          doesNotExist: "value",
        }),
      ),
    );
    expect(unknownFieldErr._tag).toBe("PdfFormError");
    expect(unknownFieldErr.fieldName).toBe("doesNotExist");
  });

  it("validates standalone data via validateFormData", async () => {
    const SimpleSchema = Schema.Struct({
      email: PdfSchema.PdfTextField.pipe(Schema.check(Schema.isPattern(/^[^@]+@[^@]+\.[^@]+$/))),
      count: PdfSchema.PdfNumberField.pipe(Schema.check(Schema.isGreaterThan(0))),
    });

    const valid = await Effect.runPromise(
      PdfSchema.validateFormData(SimpleSchema, { email: "ada@example.com", count: 5 }),
    );
    expect(valid).toEqual({ email: "ada@example.com", count: 5 });

    const invalidErr = await Effect.runPromise(
      Effect.flip(PdfSchema.validateFormData(SimpleSchema, { email: "not-an-email", count: -1 })),
    );
    expect(invalidErr._tag).toBe("PdfFormError");
    expect(invalidErr.fieldName).toBe("email");
    expect(Schema.isSchemaError(invalidErr.cause)).toBe(true);
  });

  it("supports custom FormDataBackend injection", async () => {
    const store: Record<string, unknown> = {
      username: "custom-user",
      retries: "3",
      enabled: true,
    };
    let writeCount = 0;

    const customBackend: PdfSchema.FormDataBackend = {
      readValues: () => Effect.succeed({ ...store }),
      writeValues: (doc, values) =>
        Effect.sync(() => {
          writeCount += 1;
          Object.assign(store, values);
          return doc;
        }),
    };

    const CustomSchema = Schema.Struct({
      username: PdfSchema.PdfTextField,
      retries: PdfSchema.PdfNumberField,
      enabled: PdfSchema.PdfCheckbox,
    });

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Document.create();
        const initial = yield* PdfSchema.decodeForm(doc, CustomSchema, {
          backend: customBackend,
        });
        expect(initial).toEqual({ username: "custom-user", retries: 3, enabled: true });

        const updatedDoc = yield* doc.pipe(
          PdfSchema.fillForm(
            CustomSchema,
            { username: "updated-user", retries: 7, enabled: false },
            { backend: customBackend },
          ),
        );
        return yield* updatedDoc.pipe(
          PdfSchema.decodeForm(CustomSchema, { backend: customBackend }),
        );
      }),
    );

    expect(writeCount).toBe(1);
    expect(result).toEqual({ username: "updated-user", retries: 7, enabled: false });
    expect(store).toEqual({ username: "updated-user", retries: "7", enabled: false });
  });

  it("ignores pushbutton fields and supports ignoreMissingFields option", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* Document.create();
        const [btnRef, d1] = Document.allocateObject(
          d,
          pdfDict([
            ["FT", pdfName("Btn")],
            ["Ff", pdfNumber(1 << 16)],
            ["T", pdfString("submitBtn")],
          ]),
        );
        d = d1;
        const [acroRef, d2] = Document.allocateObject(d, pdfDict([["Fields", pdfArray([btnRef])]]));
        d = d2;
        const catalog = Document.getCatalog(d)!;
        const nextCatalog = new Map(catalog.entries);
        nextCatalog.set("AcroForm", acroRef);
        return Document.setObject(d, d.catalogRef, pdfDict(nextCatalog));
      }),
    );

    const raw = await Effect.runPromise(PdfSchema.defaultAcroFormBackend.readValues(doc));
    expect(raw).toEqual({});

    const updated = await Effect.runPromise(
      PdfSchema.fillForm(
        doc,
        Schema.Struct({ missingField: PdfSchema.PdfTextField }),
        { missingField: "ignored" },
        { ignoreMissingFields: true },
      ),
    );
    expect(updated).toBe(doc);
  });

  it("propagates custom backend PdfFormError", async () => {
    const failingBackend: PdfSchema.FormDataBackend = {
      readValues: () =>
        Effect.fail(new PdfFormError({ message: "backend read failed", fieldName: "x" })),
      writeValues: () =>
        Effect.fail(new PdfFormError({ message: "backend write failed", fieldName: "y" })),
    };

    const doc = await Effect.runPromise(Document.create());
    const err = await Effect.runPromise(
      Effect.flip(
        PdfSchema.decodeForm(doc, Schema.Struct({ x: PdfSchema.PdfTextField }), {
          backend: failingBackend,
        }),
      ),
    );
    expect(err._tag).toBe("PdfFormError");
    expect(err.message).toBe("backend read failed");
    expect(err.fieldName).toBe("x");
  });

  it("bundles src/Schema.ts for the browser with zero Node built-ins", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: path.resolve("src/Schema.ts"),
      platform: "browser",
      external: [/^effect(\/.*)?$/],
      onwarn: (warning) => {
        warnings.push(warning.message);
      },
    });
    try {
      const { output } = await bundle.generate({ format: "esm" });
      expect(warnings).toEqual([]);
      const chunks = output.filter((item) => item.type === "chunk");
      expect(chunks).toHaveLength(1);

      const chunk = chunks[0]!;
      expect(chunk.moduleIds.some((input) => input.startsWith("node:"))).toBe(false);
      expect(chunk.imports.some((imp) => imp.startsWith("node:"))).toBe(false);
      expect(chunk.code).not.toMatch(/node:(fs|path|os|crypto|stream|zlib|buffer)/);
      expect(chunk.code).not.toMatch(/\bBuffer\./);
    } finally {
      await bundle.close();
    }
  });

  it("generates /AP /N appearance streams via Form.ts when filling with Schema.fillForm", async () => {
    const decoder = new TextDecoder();
    const bytes = await buildSampleAcroFormPdf();

    const getWidgetRef = (doc: Document.PdfDocument, fieldRef: Form.TextField["ref"]) => {
      const obj = Document.resolve(doc, fieldRef);
      if (obj !== undefined && isPdfDict(obj)) {
        const kids = Document.resolve(doc, obj.entries.get("Kids"));
        if (kids !== undefined && isPdfArray(kids) && kids.items.length > 0) {
          const firstKid = kids.items[0];
          if (firstKid !== undefined && isPdfRef(firstKid)) {
            return firstKid;
          }
        }
      }
      return fieldRef;
    };

    const filledDoc = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Document.load(bytes);

        // Strip /AP from fullName and country widgets first so we prove fillForm regenerates them
        const fullNameField = yield* Form.getTextField(doc, "fullName");
        const countryField = yield* Form.getDropdown(doc, "country");
        let stripped = doc;
        for (const fieldRef of [fullNameField.ref, countryField.ref]) {
          const widgetRef = getWidgetRef(stripped, fieldRef);
          const obj = Document.resolve(stripped, widgetRef);
          if (obj !== undefined && isPdfDict(obj)) {
            const nextEntries = new Map(obj.entries);
            nextEntries.delete("AP");
            stripped = Document.setObject(stripped, widgetRef, pdfDict(nextEntries));
          }
        }

        return yield* PdfSchema.fillForm(stripped, ApplicationSchema, {
          fullName: "Katherine Johnson",
          age: 50,
          startDate: new Date("2026-07-04T00:00:00.000Z"),
          notes: "Orbital mechanics",
          agree: true,
          country: "Canada",
          plan: "Pro",
          tags: ["pdf", "typescript"],
        });
      }),
    );

    const fullNameField = await Effect.runPromise(Form.getTextField(filledDoc, "fullName"));
    const fullNameWidget = Document.resolve(filledDoc, getWidgetRef(filledDoc, fullNameField.ref));
    expect(fullNameWidget !== undefined && isPdfDict(fullNameWidget)).toBe(true);
    if (fullNameWidget !== undefined && isPdfDict(fullNameWidget)) {
      const apObj = Document.resolve(filledDoc, fullNameWidget.entries.get("AP"));
      expect(apObj !== undefined && isPdfDict(apObj)).toBe(true);
      if (apObj !== undefined && isPdfDict(apObj)) {
        const nStream = Document.resolve(filledDoc, apObj.entries.get("N"));
        expect(nStream !== undefined && isPdfStream(nStream)).toBe(true);
        if (nStream !== undefined && isPdfStream(nStream)) {
          expect(decoder.decode(nStream.data)).toContain("(Katherine Johnson) Tj");
        }
      }
    }

    const countryField = await Effect.runPromise(Form.getDropdown(filledDoc, "country"));
    const countryWidget = Document.resolve(filledDoc, getWidgetRef(filledDoc, countryField.ref));
    expect(countryWidget !== undefined && isPdfDict(countryWidget)).toBe(true);
    if (countryWidget !== undefined && isPdfDict(countryWidget)) {
      const apObj = Document.resolve(filledDoc, countryWidget.entries.get("AP"));
      expect(apObj !== undefined && isPdfDict(apObj)).toBe(true);
      if (apObj !== undefined && isPdfDict(apObj)) {
        const nStream = Document.resolve(filledDoc, apObj.entries.get("N"));
        expect(nStream !== undefined && isPdfStream(nStream)).toBe(true);
        if (nStream !== undefined && isPdfStream(nStream)) {
          expect(decoder.decode(nStream.data)).toContain("(Canada) Tj");
        }
      }
    }

    // Verify saved PDF loads cleanly in pdf-lib with updated values
    const saved = await Effect.runPromise(Document.save(filledDoc));
    const pdfLibDoc = await PDFDocument.load(saved);
    const pdfLibForm = pdfLibDoc.getForm();
    expect(pdfLibForm.getTextField("fullName").getText()).toBe("Katherine Johnson");
    expect(pdfLibForm.getDropdown("country").getSelected()).toEqual(["Canada"]);
  });

  it("rejects XFA-only forms in decodeForm and fillForm via Form.ts backend", async () => {
    const xfaDoc = await Effect.runPromise(
      Effect.gen(function* () {
        const base = yield* Document.create();
        const xfaBytes = new TextEncoder().encode("<xdp:xdp/>");
        const [xfaRef, d1] = Document.allocateObject(
          base,
          pdfStream(pdfDict([["Length", pdfNumber(xfaBytes.byteLength)]]), xfaBytes),
        );
        const [acroRef, d2] = Document.allocateObject(
          d1,
          pdfDict([
            ["XFA", xfaRef],
            ["Fields", pdfArray([])],
          ]),
        );
        const catalog = Document.getCatalog(d2)!;
        const nextCatalog = new Map(catalog.entries);
        nextCatalog.set("AcroForm", acroRef);
        return Document.setObject(d2, d2.catalogRef, pdfDict(nextCatalog));
      }),
    );

    const SimpleSchema = Schema.Struct({ name: PdfSchema.PdfTextField });

    const decodeErr = await Effect.runPromise(
      Effect.flip(PdfSchema.decodeForm(xfaDoc, SimpleSchema)),
    );
    expect(decodeErr._tag).toBe("PdfFormError");
    expect(decodeErr.message).toContain("XFA-only forms are not supported");

    const fillErr = await Effect.runPromise(
      Effect.flip(PdfSchema.fillForm(xfaDoc, SimpleSchema, { name: "Ada" })),
    );
    expect(fillErr._tag).toBe("PdfFormError");
    expect(fillErr.message).toContain("XFA-only forms are not supported");
  });
});
