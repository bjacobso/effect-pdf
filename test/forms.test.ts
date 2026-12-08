import { Cause, Effect, Exit, Option, pipe } from "effect";
import {
  PDFButton,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFRadioGroup,
  PDFTextField,
} from "pdf-lib";
import { describe, expect, it } from "vitest";
import { PdfFormError } from "../src/Diagnostic.js";
import * as Document from "../src/Document.js";
import * as Form from "../src/Form.js";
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
  pdfHexString,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
} from "../src/Object.js";
import * as Page from "../src/Page.js";

const decoder = new TextDecoder();

const expectFormError = async <A>(
  effect: Effect.Effect<A, PdfFormError>,
  expectedFieldName?: string,
): Promise<PdfFormError> => {
  const exit = await Effect.runPromiseExit(effect);
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const err = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(err).toBeInstanceOf(PdfFormError);
    if (expectedFieldName !== undefined && err instanceof PdfFormError) {
      expect(err.fieldName).toBe(expectedFieldName);
    }
    return err as PdfFormError;
  }
  throw new Error("Expected PdfFormError");
};

const createPdfLibFormBytes = async (): Promise<Uint8Array> => {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([612, 792]);
  const form = pdfDoc.getForm();

  const nameField = form.createTextField("customer.name");
  nameField.setText("Alice");
  nameField.setMaxLength(50);
  nameField.addToPage(page, { x: 50, y: 700, width: 200, height: 24 });

  const notesField = form.createTextField("customer.notes");
  notesField.enableMultiline();
  notesField.setText("Line 1\nLine 2");
  notesField.addToPage(page, { x: 50, y: 620, width: 200, height: 60 });

  const agreeBox = form.createCheckBox("terms.agree");
  agreeBox.uncheck();
  agreeBox.addToPage(page, { x: 50, y: 570, width: 18, height: 18 });

  const planRadio = form.createRadioGroup("plan.tier");
  planRadio.addOptionToPage("Basic", page, { x: 50, y: 520, width: 18, height: 18 });
  planRadio.addOptionToPage("Pro", page, { x: 100, y: 520, width: 18, height: 18 });
  planRadio.addOptionToPage("Enterprise", page, { x: 150, y: 520, width: 18, height: 18 });
  planRadio.select("Basic");

  const countryDropdown = form.createDropdown("address.country");
  countryDropdown.addOptions(["USA", "Canada", "UK", "Germany"]);
  countryDropdown.select("USA");
  countryDropdown.addToPage(page, { x: 50, y: 460, width: 180, height: 24 });

  const skillsList = form.createOptionList("profile.skills");
  skillsList.enableMultiselect();
  skillsList.addOptions(["TypeScript", "Effect", "PDF", "Rust"]);
  skillsList.select(["TypeScript"]);
  skillsList.addToPage(page, { x: 50, y: 350, width: 180, height: 80 });

  const submitBtn = form.createButton("actions.submit");
  submitBtn.addToPage("Submit Form", page, { x: 50, y: 300, width: 120, height: 28 });

  return pdfDoc.save({ useObjectStreams: false });
};

describe("AcroForm creation, reading, filling, and pdf-lib interop", () => {
  it("creates all 6 field types, fills them, reads them back, and verifies with pdf-lib", async () => {
    const doc = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "fullName",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 220,
            height: 24,
            value: "Jane Doe",
            maxLength: 40,
            required: true,
          }),
        ),
        Effect.flatMap(
          Form.createTextField({
            name: "bio",
            pageIndex: 0,
            x: 50,
            y: 620,
            width: 220,
            height: 60,
            multiline: true,
            value: "First line\nSecond line",
          }),
        ),
        Effect.flatMap(
          Form.createCheckBox({
            name: "subscribe",
            pageIndex: 0,
            x: 50,
            y: 580,
            width: 18,
            height: 18,
            checked: false,
            onValue: "Yes",
          }),
        ),
        Effect.flatMap(
          Form.createRadioGroup({
            name: "size",
            options: [
              { value: "Small", pageIndex: 0, x: 50, y: 540, width: 16, height: 16 },
              { value: "Medium", pageIndex: 0, x: 100, y: 540, width: 16, height: 16 },
              { value: "Large", pageIndex: 0, x: 150, y: 540, width: 16, height: 16 },
            ],
            selected: "Small",
          }),
        ),
        Effect.flatMap(
          Form.createDropdown({
            name: "color",
            pageIndex: 0,
            x: 50,
            y: 490,
            width: 160,
            height: 24,
            options: ["Red", "Green", "Blue"],
            selected: "Red",
          }),
        ),
        Effect.flatMap(
          Form.createOptionList({
            name: "toppings",
            pageIndex: 0,
            x: 50,
            y: 380,
            width: 160,
            height: 90,
            options: ["Cheese", "Pepperoni", "Mushrooms", "Olives"],
            selected: ["Cheese"],
            multiSelect: true,
          }),
        ),
        Effect.flatMap(
          Form.createButton({
            name: "submitBtn",
            pageIndex: 0,
            x: 50,
            y: 330,
            width: 110,
            height: 28,
            label: "Send",
          }),
        ),
      ),
    );

    // Verify initial readback
    const initialFields = await Effect.runPromise(Form.getFields(doc));
    expect(initialFields).toHaveLength(7);

    const tf = await Effect.runPromise(Form.getTextField(doc, "fullName"));
    expect(tf.value).toBe("Jane Doe");
    expect(tf.maxLength).toBe(40);
    expect(tf.required).toBe(true);
    expect(tf.multiline).toBe(false);
    expect(tf.rect).toEqual({ x: 50, y: 700, width: 220, height: 24 });
    expect(tf.pageRef).toBeDefined();

    const bio = await Effect.runPromise(Form.getTextField(doc, "bio"));
    expect(bio.multiline).toBe(true);
    expect(bio.value).toBe("First line\nSecond line");

    const cb = await Effect.runPromise(Form.getCheckBox(doc, "subscribe"));
    expect(cb.checked).toBe(false);
    expect(cb.onValue).toBe("Yes");

    const rg = await Effect.runPromise(Form.getRadioGroup(doc, "size"));
    expect(rg.selected).toBe("Small");
    expect(rg.options).toEqual(["Small", "Medium", "Large"]);

    const dd = await Effect.runPromise(Form.getDropdown(doc, "color"));
    expect(dd.selected).toBe("Red");
    expect(dd.options).toEqual(["Red", "Green", "Blue"]);
    expect(dd.editable).toBe(false);

    const ol = await Effect.runPromise(Form.getOptionList(doc, "toppings"));
    expect(ol.selected).toEqual(["Cheese"]);
    expect(ol.options).toEqual(["Cheese", "Pepperoni", "Mushrooms", "Olives"]);
    expect(ol.multiSelect).toBe(true);

    const btn = await Effect.runPromise(Form.getButton(doc, "submitBtn"));
    expect(btn.label).toBe("Send");

    // Fill fields using dual/pipeable setters + fillFields
    const filledDoc = await Effect.runPromise(
      pipe(
        doc,
        Form.setText("fullName", "John Smith"),
        Effect.flatMap(Form.check("subscribe")),
        Effect.flatMap(Form.selectRadio("size", "Large")),
        Effect.flatMap(Form.selectDropdown("color", "Blue")),
        Effect.flatMap(Form.selectOptions("toppings", ["Pepperoni", "Olives"])),
      ),
    );

    const values = await Effect.runPromise(Form.getFieldValues(filledDoc));
    expect(values).toEqual({
      fullName: "John Smith",
      bio: "First line\nSecond line",
      subscribe: true,
      size: "Large",
      color: "Blue",
      toppings: ["Pepperoni", "Olives"],
      submitBtn: "Send",
    });

    // Save and verify with pdf-lib
    const bytes = await Effect.runPromise(Document.save(filledDoc));
    const pdfLibDoc = await PDFDocument.load(bytes);
    const pdfLibForm = pdfLibDoc.getForm();
    const pdfLibFields = pdfLibForm.getFields();
    expect(pdfLibFields).toHaveLength(7);

    const plFullName = pdfLibForm.getTextField("fullName");
    expect(plFullName).toBeInstanceOf(PDFTextField);
    expect(plFullName.getText()).toBe("John Smith");
    expect(plFullName.getMaxLength()).toBe(40);

    const plBio = pdfLibForm.getTextField("bio");
    expect(plBio.isMultiline()).toBe(true);
    expect(plBio.getText()).toBe("First line\nSecond line");

    const plSubscribe = pdfLibForm.getCheckBox("subscribe");
    expect(plSubscribe).toBeInstanceOf(PDFCheckBox);
    expect(plSubscribe.isChecked()).toBe(true);

    const plSize = pdfLibForm.getRadioGroup("size");
    expect(plSize).toBeInstanceOf(PDFRadioGroup);
    expect(plSize.getSelected()).toBe("Large");
    expect(plSize.getOptions()).toEqual(["Small", "Medium", "Large"]);

    const plColor = pdfLibForm.getDropdown("color");
    expect(plColor).toBeInstanceOf(PDFDropdown);
    expect(plColor.getSelected()).toEqual(["Blue"]);
    expect(plColor.getOptions()).toEqual(["Red", "Green", "Blue"]);

    const plToppings = pdfLibForm.getOptionList("toppings");
    expect(plToppings).toBeInstanceOf(PDFOptionList);
    expect(plToppings.getSelected()).toEqual(["Pepperoni", "Olives"]);
    expect(plToppings.getOptions()).toEqual(["Cheese", "Pepperoni", "Mushrooms", "Olives"]);

    const plBtn = pdfLibForm.getButton("submitBtn");
    expect(plBtn).toBeInstanceOf(PDFButton);

    // Also test uncheck + fillFields batch update
    const updatedDoc = await Effect.runPromise(
      Form.fillFields(filledDoc, {
        fullName: "Ada Lovelace",
        subscribe: false,
        size: "Medium",
        color: "Green",
        toppings: ["Mushrooms"],
      }),
    );

    const updatedValues = await Effect.runPromise(Form.getFieldValues(updatedDoc));
    expect(updatedValues).toMatchObject({
      fullName: "Ada Lovelace",
      subscribe: false,
      size: "Medium",
      color: "Green",
      toppings: ["Mushrooms"],
    });
  });

  it("loads a real pdf-lib AcroForm, reads fields, fills them, saves, and verifies in pdf-lib", async () => {
    const inputBytes = await createPdfLibFormBytes();
    const doc = await Effect.runPromise(Document.load(inputBytes));

    const fields = await Effect.runPromise(Form.getFields(doc));
    expect(fields).toHaveLength(7);

    const initialValues = await Effect.runPromise(Form.getFieldValues(doc));
    expect(initialValues).toEqual({
      "customer.name": "Alice",
      "customer.notes": "Line 1\nLine 2",
      "terms.agree": false,
      "plan.tier": "Basic",
      "address.country": "USA",
      "profile.skills": ["TypeScript"],
      "actions.submit": "Submit Form",
    });

    // Fill all fillable fields in effect-pdf
    const filled = await Effect.runPromise(
      Form.fillFields(doc, {
        "customer.name": "Bob Ross",
        "customer.notes": "Happy little trees\nNo mistakes",
        "terms.agree": true,
        "plan.tier": "Enterprise",
        "address.country": "Germany",
        "profile.skills": ["Effect", "PDF", "Rust"],
      }),
    );

    const savedBytes = await Effect.runPromise(Document.save(filled));

    // Reload in effect-pdf and verify
    const reloaded = await Effect.runPromise(Document.load(savedBytes));
    const reloadedValues = await Effect.runPromise(Form.getFieldValues(reloaded));
    expect(reloadedValues).toEqual({
      "customer.name": "Bob Ross",
      "customer.notes": "Happy little trees\nNo mistakes",
      "terms.agree": true,
      "plan.tier": "Enterprise",
      "address.country": "Germany",
      "profile.skills": ["Effect", "PDF", "Rust"],
      "actions.submit": "Submit Form",
    });

    // Reload in pdf-lib and verify every field!
    const pdfLibDoc = await PDFDocument.load(savedBytes);
    const form = pdfLibDoc.getForm();
    expect(form.getTextField("customer.name").getText()).toBe("Bob Ross");
    expect(form.getTextField("customer.notes").getText()).toBe("Happy little trees\nNo mistakes");
    expect(form.getCheckBox("terms.agree").isChecked()).toBe(true);
    expect(form.getRadioGroup("plan.tier").getSelected()).toBe("Enterprise");
    expect(form.getDropdown("address.country").getSelected()).toEqual(["Germany"]);
    expect(form.getOptionList("profile.skills").getSelected()).toEqual(["Effect", "PDF", "Rust"]);
  });

  it("supports hierarchical /Kids qualified names and inherited /FT, /Ff, /DA with Helvetica fallback", async () => {
    const base = await Effect.runPromise(Document.create());
    const pageRef = Page.getPageRefs(base)[0]!;

    // Build a manual hierarchical AcroForm with parent "user" -> child "email"
    // Parent provides inherited /FT /Tx, /Ff (required), /DA (/MissingFont 11 Tf 0 g), and NO /DR!
    const [childRef, d1] = Document.allocateObject(
      base,
      pdfDict([
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Widget")],
        ["T", pdfString("email")],
        ["V", pdfString("alice@example.com")],
        ["Rect", pdfArray([pdfNumber(40), pdfNumber(600), pdfNumber(240), pdfNumber(624)])],
        ["P", pageRef],
      ]),
    );

    const [parentRef, d2] = Document.allocateObject(
      d1,
      pdfDict([
        ["T", pdfString("user")],
        ["FT", pdfName("Tx")],
        ["Ff", pdfNumber(2)], // Required
        ["DA", pdfString("/MissingFont 11 Tf 0 g")],
        ["Kids", pdfArray([childRef])],
      ]),
    );

    // Attach /AcroForm (without /DR) to catalog and widget to page /Annots
    const catalog = Document.getCatalog(d2)!;
    const nextCatalog = new Map(catalog.entries);
    nextCatalog.set("AcroForm", pdfDict([["Fields", pdfArray([parentRef])]]));
    let doc = Document.setObject(d2, d2.catalogRef, pdfDict(nextCatalog));

    const pageObj = Document.resolve(doc, pageRef);
    expect(pageObj !== undefined && isPdfDict(pageObj)).toBe(true);
    if (pageObj !== undefined && isPdfDict(pageObj)) {
      const nextPage = new Map(pageObj.entries);
      nextPage.set("Annots", pdfArray([childRef]));
      doc = Document.setObject(doc, pageRef, pdfDict(nextPage));
    }

    const emailField = await Effect.runPromise(Form.getTextField(doc, "user.email"));
    expect(emailField.name).toBe("user.email");
    expect(emailField.value).toBe("alice@example.com");
    expect(emailField.required).toBe(true);

    // Updating text should automatically fall back to Helvetica when /DR is missing
    const updated = await Effect.runPromise(Form.setText(doc, "user.email", "bob@example.com"));
    const updatedField = await Effect.runPromise(Form.getTextField(updated, "user.email"));
    expect(updatedField.value).toBe("bob@example.com");

    const widgetObj = Document.resolve(updated, childRef);
    expect(widgetObj !== undefined && isPdfDict(widgetObj)).toBe(true);
    if (widgetObj !== undefined && isPdfDict(widgetObj)) {
      const apObj = Document.resolve(updated, widgetObj.entries.get("AP"));
      expect(apObj !== undefined && isPdfDict(apObj)).toBe(true);
      if (apObj !== undefined && isPdfDict(apObj)) {
        const nStream = Document.resolve(updated, apObj.entries.get("N"));
        expect(nStream !== undefined && isPdfStream(nStream)).toBe(true);
        if (nStream !== undefined && isPdfStream(nStream)) {
          const apText = decoder.decode(nStream.data);
          expect(apText).toContain("/Helv 11 Tf");
          expect(apText).toContain("(bob@example.com) Tj");
        }
      }
    }
  });
});

describe("AcroForm flattening", () => {
  it("flattens a filled AcroForm, removes /AcroForm and widgets, preserves non-widget annots, and loads in pdf-lib with 0 fields", async () => {
    const base = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "title",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 200,
            height: 24,
            value: "Flattened Title",
          }),
        ),
        Effect.flatMap(
          Form.createCheckBox({
            name: "approved",
            pageIndex: 0,
            x: 50,
            y: 660,
            width: 18,
            height: 18,
            checked: true,
          }),
        ),
        Effect.flatMap(
          Form.createRadioGroup({
            name: "choice",
            options: [
              { value: "A", pageIndex: 0, x: 50, y: 620, width: 16, height: 16 },
              { value: "B", pageIndex: 0, x: 90, y: 620, width: 16, height: 16 },
            ],
            selected: "B",
          }),
        ),
        Effect.flatMap(
          Form.createDropdown({
            name: "status",
            pageIndex: 0,
            x: 50,
            y: 580,
            width: 150,
            height: 24,
            options: ["Draft", "Final"],
            selected: "Final",
          }),
        ),
      ),
    );

    // Add a non-widget Link annotation to verify flatten preserves non-widget annotations
    const pageRef = Page.getPageRefs(base)[0]!;
    const [linkRef, docWithLink] = Document.allocateObject(
      base,
      pdfDict([
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Link")],
        ["Rect", pdfArray([pdfNumber(10), pdfNumber(10), pdfNumber(100), pdfNumber(30)])],
      ]),
    );
    const pageDictBefore = Document.resolve(docWithLink, pageRef);
    let docReady = docWithLink;
    if (pageDictBefore !== undefined && isPdfDict(pageDictBefore)) {
      const annotsBefore = Document.resolve(docWithLink, pageDictBefore.entries.get("Annots"));
      const items =
        annotsBefore !== undefined && isPdfArray(annotsBefore) ? annotsBefore.items : [];
      const nextEntries = new Map(pageDictBefore.entries);
      nextEntries.set("Annots", pdfArray([...items, linkRef]));
      docReady = Document.setObject(docWithLink, pageRef, pdfDict(nextEntries));
    }

    const flattened = await Effect.runPromise(Form.flatten(docReady));

    // No fields remain
    const fieldsAfter = await Effect.runPromise(Form.getFields(flattened));
    expect(fieldsAfter).toEqual([]);

    // /AcroForm removed from catalog
    const catalog = Document.getCatalog(flattened)!;
    expect(catalog.entries.has("AcroForm")).toBe(false);

    // Only the Link annotation remains in /Annots
    const pageDictAfter = Document.resolve(flattened, pageRef);
    expect(pageDictAfter !== undefined && isPdfDict(pageDictAfter)).toBe(true);
    if (pageDictAfter !== undefined && isPdfDict(pageDictAfter)) {
      const annotsAfter = Document.resolve(flattened, pageDictAfter.entries.get("Annots"));
      expect(annotsAfter !== undefined && isPdfArray(annotsAfter)).toBe(true);
      if (annotsAfter !== undefined && isPdfArray(annotsAfter)) {
        expect(annotsAfter.items).toHaveLength(1);
        const remaining = Document.resolve(flattened, annotsAfter.items[0]);
        expect(remaining !== undefined && isPdfDict(remaining)).toBe(true);
        if (remaining !== undefined && isPdfDict(remaining)) {
          const subtype = Document.resolve(flattened, remaining.entries.get("Subtype"));
          expect(subtype !== undefined && isPdfName(subtype) && subtype.value).toBe("Link");
        }
      }

      // Page /Resources /XObject has FormAp* entries (5 widgets total)
      const resObj = Document.resolve(flattened, pageDictAfter.entries.get("Resources"));
      expect(resObj !== undefined && isPdfDict(resObj)).toBe(true);
      if (resObj !== undefined && isPdfDict(resObj)) {
        const xobjs = Document.resolve(flattened, resObj.entries.get("XObject"));
        expect(xobjs !== undefined && isPdfDict(xobjs)).toBe(true);
        if (xobjs !== undefined && isPdfDict(xobjs)) {
          expect(xobjs.entries.size).toBe(5);
          for (const [key, val] of xobjs.entries) {
            expect(key.startsWith("FormAp")).toBe(true);
            expect(isPdfRef(val)).toBe(true);
            const streamObj = Document.resolve(flattened, val);
            expect(streamObj !== undefined && isPdfStream(streamObj)).toBe(true);
          }
        }
      }

      // Page /Contents references the FormAp* XObjects
      const contentsObj = Document.resolve(flattened, pageDictAfter.entries.get("Contents"));
      expect(contentsObj !== undefined && isPdfStream(contentsObj)).toBe(true);
      if (contentsObj !== undefined && isPdfStream(contentsObj)) {
        const contentStr = decoder.decode(contentsObj.data);
        expect(contentStr).toContain("/FormAp1 Do Q");
        expect(contentStr).toContain("cm /FormAp5 Do Q");
      }
    }

    // Save and verify with pdf-lib
    const bytes = await Effect.runPromise(Document.save(flattened));
    const pdfLibDoc = await PDFDocument.load(bytes);
    expect(pdfLibDoc.getPageCount()).toBe(1);
    expect(pdfLibDoc.getForm().getFields()).toHaveLength(0);
  });

  it("flattens a pdf-lib-created AcroForm cleanly", async () => {
    const inputBytes = await createPdfLibFormBytes();
    const doc = await Effect.runPromise(Document.load(inputBytes));
    const filled = await Effect.runPromise(
      Form.fillFields(doc, {
        "customer.name": "Flattened Customer",
        "terms.agree": true,
        "plan.tier": "Pro",
      }),
    );
    const flattened = await Effect.runPromise(Form.flatten(filled));

    expect(await Effect.runPromise(Form.getFields(flattened))).toEqual([]);

    const savedBytes = await Effect.runPromise(Document.save(flattened));
    const pdfLibDoc = await PDFDocument.load(savedBytes);
    expect(pdfLibDoc.getForm().getFields()).toHaveLength(0);
  });

  it("is a no-op when document has no AcroForm", async () => {
    const doc = await Effect.runPromise(Document.create());
    const flattened = await Effect.runPromise(Form.flatten(doc));
    expect(flattened).toBe(doc);
    expect(await Effect.runPromise(Form.getFields(flattened))).toEqual([]);
  });
});

describe("AcroForm error handling (PdfFormError)", () => {
  it("fails with PdfFormError on missing field, wrong field type, invalid options, and maxLength exceeded", async () => {
    const doc = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "code",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 100,
            height: 24,
            maxLength: 5,
          }),
        ),
        Effect.flatMap(
          Form.createCheckBox({
            name: "flag",
            pageIndex: 0,
            x: 50,
            y: 660,
            width: 18,
            height: 18,
          }),
        ),
        Effect.flatMap(
          Form.createRadioGroup({
            name: "tier",
            options: [
              { value: "Free", pageIndex: 0, x: 50, y: 620, width: 16, height: 16 },
              { value: "Paid", pageIndex: 0, x: 90, y: 620, width: 16, height: 16 },
            ],
          }),
        ),
        Effect.flatMap(
          Form.createDropdown({
            name: "role",
            pageIndex: 0,
            x: 50,
            y: 580,
            width: 120,
            height: 24,
            options: ["User", "Admin"],
            editable: false,
          }),
        ),
        Effect.flatMap(
          Form.createDropdown({
            name: "customRole",
            pageIndex: 0,
            x: 200,
            y: 580,
            width: 120,
            height: 24,
            options: ["User", "Admin"],
            editable: true,
          }),
        ),
        Effect.flatMap(
          Form.createOptionList({
            name: "singleList",
            pageIndex: 0,
            x: 50,
            y: 500,
            width: 120,
            height: 60,
            options: ["One", "Two", "Three"],
            multiSelect: false,
          }),
        ),
        Effect.flatMap(
          Form.createButton({
            name: "go",
            pageIndex: 0,
            x: 50,
            y: 450,
            width: 80,
            height: 24,
            label: "Go",
          }),
        ),
      ),
    );

    // Missing field
    await expectFormError(Form.getField(doc, "doesNotExist"), "doesNotExist");
    await expectFormError(Form.setText(doc, "doesNotExist", "hi"), "doesNotExist");

    // Wrong field type
    await expectFormError(Form.getCheckBox(doc, "code"), "code");
    await expectFormError(Form.setText(doc, "flag", "abc"), "flag");
    await expectFormError(Form.check(doc, "code"), "code");
    await expectFormError(Form.selectRadio(doc, "role", "Admin"), "role");
    await expectFormError(Form.selectDropdown(doc, "tier", "Free"), "tier");
    await expectFormError(Form.selectOptions(doc, "role", ["Admin"]), "role");
    await expectFormError(Form.fillFields(doc, { go: "click" }), "go");
    await expectFormError(Form.fillFields(doc, { code: true }), "code");
    await expectFormError(Form.fillFields(doc, { flag: "yes" }), "flag");

    // maxLength exceeded
    await expectFormError(Form.setText(doc, "code", "123456"), "code");
    await expectFormError(
      Form.createTextField(doc, {
        name: "tooLong",
        pageIndex: 0,
        x: 10,
        y: 10,
        width: 100,
        height: 20,
        maxLength: 3,
        value: "abcd",
      }),
      "tooLong",
    );

    // Invalid radio option
    await expectFormError(Form.selectRadio(doc, "tier", "Enterprise"), "tier");

    // Invalid dropdown option (non-editable)
    await expectFormError(Form.selectDropdown(doc, "role", "SuperAdmin"), "role");

    // Editable dropdown accepts custom value!
    const customSelected = await Effect.runPromise(
      Form.selectDropdown(doc, "customRole", "SuperAdmin"),
    );
    const customDd = await Effect.runPromise(Form.getDropdown(customSelected, "customRole"));
    expect(customDd.selected).toBe("SuperAdmin");

    // Invalid option list option & multi-select disallowed
    await expectFormError(Form.selectOptions(doc, "singleList", ["Four"]), "singleList");
    await expectFormError(Form.selectOptions(doc, "singleList", ["One", "Two"]), "singleList");

    // Duplicate field name & out-of-bounds pageIndex & invalid rect
    await expectFormError(
      Form.createTextField(doc, {
        name: "code",
        pageIndex: 0,
        x: 10,
        y: 10,
        width: 50,
        height: 20,
      }),
      "code",
    );
    await expectFormError(
      Form.createTextField(doc, {
        name: "oob",
        pageIndex: 5,
        x: 10,
        y: 10,
        width: 50,
        height: 20,
      }),
      "oob",
    );
    await expectFormError(
      Form.createTextField(doc, {
        name: "badRect",
        pageIndex: 0,
        x: 10,
        y: 10,
        width: 0,
        height: 20,
      }),
      "badRect",
    );
  });
});

describe("AcroForm SignatureField and signed-document flatten guard", () => {
  it("creates an unsigned SignatureField, reads it back, detects signed /V dict, and guards flatten", async () => {
    const unsignedDoc = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "signerLabel",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 180,
            height: 24,
            value: "Authorized Signer",
          }),
        ),
        Effect.flatMap(
          Form.createSignatureField({
            name: "approvalSig",
            pageIndex: 0,
            x: 50,
            y: 620,
            width: 200,
            height: 60,
            required: true,
          }),
        ),
      ),
    );

    expect(Form.hasSignatures(unsignedDoc)).toBe(false);

    const fields = await Effect.runPromise(Form.getFields(unsignedDoc));
    expect(fields).toHaveLength(2);

    const sigField = await Effect.runPromise(Form.getSignatureField(unsignedDoc, "approvalSig"));
    expect(sigField._tag).toBe("SignatureField");
    expect(sigField.name).toBe("approvalSig");
    expect(sigField.isSigned).toBe(false);
    expect(sigField.required).toBe(true);
    expect(sigField.readOnly).toBe(false);
    expect(sigField.signerName).toBeUndefined();
    expect(sigField.byteRange).toBeUndefined();
    expect(sigField.contentsLength).toBeUndefined();

    // Wrong field type and attempting to fill a signature field fail with PdfFormError
    await expectFormError(Form.getSignatureField(unsignedDoc, "signerLabel"), "signerLabel");
    await expectFormError(Form.fillFields(unsignedDoc, { approvalSig: "nope" }), "approvalSig");

    // Unsigned signature field does NOT block flatten
    const flattenedUnsigned = await Effect.runPromise(Form.flatten(unsignedDoc));
    expect(await Effect.runPromise(Form.getFields(flattenedUnsigned))).toEqual([]);

    // Save & reload unsigned signature field roundtrip
    const savedUnsigned = await Effect.runPromise(Document.save(unsignedDoc));
    const reloadedUnsigned = await Effect.runPromise(Document.load(savedUnsigned));
    const reloadedSig = await Effect.runPromise(
      Form.getSignatureField(reloadedUnsigned, "approvalSig"),
    );
    expect(reloadedSig.isSigned).toBe(false);
    expect(Form.hasSignatures(reloadedUnsigned)).toBe(false);

    // Attach a /V signature dictionary to make the field signed
    const sigBytes = new Uint8Array([0x30, 0x82, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    const [sigValRef, docWithSigObj] = Document.allocateObject(
      unsignedDoc,
      pdfDict([
        ["Type", pdfName("Sig")],
        ["Filter", pdfName("Adobe.PPKLite")],
        ["SubFilter", pdfName("adbe.pkcs7.detached")],
        ["Name", pdfString("Alice Signer")],
        ["Reason", pdfString("Contract approval")],
        ["Location", pdfString("San Francisco, CA")],
        ["M", pdfString("D:20260401120000Z")],
        ["ByteRange", pdfArray([pdfNumber(0), pdfNumber(100), pdfNumber(200), pdfNumber(300)])],
        ["Contents", pdfHexString(sigBytes)],
      ]),
    );
    const sigWidgetDict = Document.resolve(docWithSigObj, sigField.ref);
    expect(sigWidgetDict !== undefined && isPdfDict(sigWidgetDict)).toBe(true);
    const nextSigEntries = new Map((sigWidgetDict as ReturnType<typeof pdfDict>).entries);
    nextSigEntries.set("V", sigValRef);
    const signedDoc = Document.setObject(docWithSigObj, sigField.ref, pdfDict(nextSigEntries));

    expect(Form.hasSignatures(signedDoc)).toBe(true);

    const parsedSigned = await Effect.runPromise(Form.getSignatureField(signedDoc, "approvalSig"));
    expect(parsedSigned).toMatchObject({
      _tag: "SignatureField",
      name: "approvalSig",
      isSigned: true,
      signerName: "Alice Signer",
      reason: "Contract approval",
      location: "San Francisco, CA",
      signingTime: "D:20260401120000Z",
      filter: "Adobe.PPKLite",
      subFilter: "adbe.pkcs7.detached",
      byteRange: [0, 100, 200, 300],
      contentsLength: 8,
      required: true,
      readOnly: false,
    });

    // flatten rejects signed PDF by default
    const flattenErr = await expectFormError(Form.flatten(signedDoc));
    expect(flattenErr.message).toContain("digital signatures");
    expect(flattenErr.message).toContain("allowSigned: true");

    // flatten succeeds when { allowSigned: true } is explicitly passed (data-first & pipeable)
    const flattenedSigned = await Effect.runPromise(Form.flatten(signedDoc, { allowSigned: true }));
    expect(Form.hasSignatures(flattenedSigned)).toBe(false);
    expect(await Effect.runPromise(Form.getFields(flattenedSigned))).toEqual([]);

    const flattenedPipe = await Effect.runPromise(
      pipe(signedDoc, Form.flatten({ allowSigned: true })),
    );
    expect(await Effect.runPromise(Form.getFields(flattenedPipe))).toEqual([]);
  });
});

describe("AcroForm XFA-only detection", () => {
  const buildXfaOnlyDoc = async (includeEmptyFieldsArray: boolean): Promise<Document.PdfDocument> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const base = yield* Document.create();
        const xfaBytes = new TextEncoder().encode("<xdp:xdp/>");
        const [xfaRef, d1] = Document.allocateObject(
          base,
          pdfStream(pdfDict([["Length", pdfNumber(xfaBytes.byteLength)]]), xfaBytes),
        );
        const acroEntries: Array<readonly [string, ReturnType<typeof pdfArray> | typeof xfaRef]> = [
          ["XFA", xfaRef],
        ];
        if (includeEmptyFieldsArray) {
          acroEntries.push(["Fields", pdfArray([])]);
        }
        const [acroRef, d2] = Document.allocateObject(d1, pdfDict(acroEntries));
        const catalog = Document.getCatalog(d2)!;
        const nextCatalog = new Map(catalog.entries);
        nextCatalog.set("AcroForm", acroRef);
        return Document.setObject(d2, d2.catalogRef, pdfDict(nextCatalog));
      }),
    );

  it("fails with PdfFormError on XFA-only forms in getFields, fillFields, and flatten unless allowXfa is true", async () => {
    const expectedMsg =
      "XFA-only forms are not supported by AcroForm operations; use Xfa.readXfaData/fillXfaData or stripXfa";

    for (const includeEmptyFields of [true, false]) {
      const xfaDoc = await buildXfaOnlyDoc(includeEmptyFields);

      const getErr = await expectFormError(Form.getFields(xfaDoc));
      expect(getErr.message).toBe(expectedMsg);

      const valuesErr = await expectFormError(Form.getFieldValues(xfaDoc));
      expect(valuesErr.message).toBe(expectedMsg);

      const fillErr = await expectFormError(Form.fillFields(xfaDoc, {}));
      expect(fillErr.message).toBe(expectedMsg);

      const flattenErr = await expectFormError(Form.flatten(xfaDoc));
      expect(flattenErr.message).toBe(expectedMsg);

      // Escape hatch { allowXfa: true }
      expect(await Effect.runPromise(Form.getFields(xfaDoc, { allowXfa: true }))).toEqual([]);
      expect(await Effect.runPromise(Form.getFieldValues(xfaDoc, { allowXfa: true }))).toEqual({});
      const filled = await Effect.runPromise(Form.fillFields(xfaDoc, {}, { allowXfa: true }));
      expect(filled).toBe(xfaDoc);
      const flattened = await Effect.runPromise(Form.flatten(xfaDoc, { allowXfa: true }));
      expect(Document.getCatalog(flattened)!.entries.has("AcroForm")).toBe(false);
    }
  });

  it("allows hybrid AcroForm + XFA documents when /Fields is populated", async () => {
    const docWithField = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "hybridName",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 200,
            height: 24,
            value: "Initial",
          }),
        ),
      ),
    );

    // Attach /XFA entry alongside the populated /Fields array
    const xfaBytes = new TextEncoder().encode("<xdp:xdp/>");
    const [xfaRef, d1] = Document.allocateObject(
      docWithField,
      pdfStream(pdfDict([["Length", pdfNumber(xfaBytes.byteLength)]]), xfaBytes),
    );
    const catalog = Document.getCatalog(d1)!;
    const acroRef = catalog.entries.get("AcroForm")!;
    expect(isPdfRef(acroRef)).toBe(true);
    const acroDict = Document.resolve(d1, acroRef);
    expect(acroDict !== undefined && isPdfDict(acroDict)).toBe(true);
    const nextAcro = new Map((acroDict as ReturnType<typeof pdfDict>).entries);
    nextAcro.set("XFA", xfaRef);
    const hybridDoc = Document.setObject(d1, acroRef as typeof xfaRef, pdfDict(nextAcro));

    const fields = await Effect.runPromise(Form.getFields(hybridDoc));
    expect(fields).toHaveLength(1);
    expect(fields[0]?.name).toBe("hybridName");

    const filled = await Effect.runPromise(Form.fillFields(hybridDoc, { hybridName: "Updated" }));
    const updatedField = await Effect.runPromise(Form.getTextField(filled, "hybridName"));
    expect(updatedField.value).toBe("Updated");

    const flattened = await Effect.runPromise(Form.flatten(filled));
    expect(await Effect.runPromise(Form.getFields(flattened))).toEqual([]);
  });
});

describe("AcroForm field mutators (setRequired, setWidgetRect, field entries, multi-select Dropdown)", () => {
  it("toggles FF_REQUIRED via setRequired (data-first & pipeable), preserves other flags, and round-trips", async () => {
    const base = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "notes",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 200,
            height: 60,
            multiline: true,
            readOnly: true,
            required: false,
            value: "Keep flags",
          }),
        ),
      ),
    );

    // Enable required (data-first)
    const reqOn = await Effect.runPromise(Form.setRequired(base, "notes", true));
    const tfOn = await Effect.runPromise(Form.getTextField(reqOn, "notes"));
    expect(tfOn.required).toBe(true);
    expect(tfOn.readOnly).toBe(true);
    expect(tfOn.multiline).toBe(true);
    expect(tfOn.value).toBe("Keep flags");

    // Round-trip save -> load with required: true
    const bytesOn = await Effect.runPromise(Document.save(reqOn));
    const reloadedOn = await Effect.runPromise(Document.load(bytesOn));
    const reloadedTfOn = await Effect.runPromise(Form.getTextField(reloadedOn, "notes"));
    expect(reloadedTfOn.required).toBe(true);
    expect(reloadedTfOn.readOnly).toBe(true);
    expect(reloadedTfOn.multiline).toBe(true);

    // Disable required (pipeable)
    const reqOff = await Effect.runPromise(pipe(reloadedOn, Form.setRequired("notes", false)));
    const bytesOff = await Effect.runPromise(Document.save(reqOff));
    const reloadedOff = await Effect.runPromise(Document.load(bytesOff));
    const reloadedTfOff = await Effect.runPromise(Form.getTextField(reloadedOff, "notes"));
    expect(reloadedTfOff.required).toBe(false);
    expect(reloadedTfOff.readOnly).toBe(true);
    expect(reloadedTfOff.multiline).toBe(true);

    // Missing field fails with PdfFormError
    await expectFormError(Form.setRequired(base, "missing", true), "missing");
  });

  it("updates widget /Rect in place and refreshes /AP via setWidgetRect, including multi-widget fields and round-trip", async () => {
    const base = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "title",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 150,
            height: 24,
            value: "Resize me",
          }),
        ),
        Effect.flatMap(
          Form.createRadioGroup({
            name: "tier",
            options: [
              { value: "Basic", pageIndex: 0, x: 50, y: 640, width: 16, height: 16 },
              { value: "Pro", pageIndex: 0, x: 100, y: 640, width: 16, height: 16 },
            ],
            selected: "Pro",
          }),
        ),
        Effect.flatMap(
          Form.createSignatureField({
            name: "sig",
            pageIndex: 0,
            x: 50,
            y: 550,
            width: 180,
            height: 50,
          }),
        ),
      ),
    );

    // Resize merged TextField widget 0 (data-first) and RadioGroup widget 1 (pipeable)
    const resized = await Effect.runPromise(
      pipe(
        Form.setWidgetRect(base, "title", 0, { x: 80, y: 680, width: 260, height: 36 }),
        Effect.flatMap(Form.setWidgetRect("tier", 1, { x: 140, y: 620, width: 24, height: 24 })),
        Effect.flatMap(Form.setWidgetRect("sig", 0, { x: 60, y: 500, width: 220, height: 60 })),
      ),
    );

    // Verify in-memory and after save -> load round-trip
    const saved = await Effect.runPromise(Document.save(resized));
    const reloaded = await Effect.runPromise(Document.load(saved));

    const tf = await Effect.runPromise(Form.getTextField(reloaded, "title"));
    expect(tf.rect).toEqual({ x: 80, y: 680, width: 260, height: 36 });
    expect(tf.widgets[0]?.rect).toEqual([80, 680, 340, 716]);

    // Verify /AP BBox matches new geometry
    const tfWidgetDict = Document.resolve(reloaded, tf.widgets[0]!.ref);
    expect(tfWidgetDict !== undefined && isPdfDict(tfWidgetDict)).toBe(true);
    if (tfWidgetDict !== undefined && isPdfDict(tfWidgetDict)) {
      const apDict = Document.resolve(reloaded, tfWidgetDict.entries.get("AP"));
      expect(apDict !== undefined && isPdfDict(apDict)).toBe(true);
      if (apDict !== undefined && isPdfDict(apDict)) {
        const nStream = Document.resolve(reloaded, apDict.entries.get("N"));
        expect(nStream !== undefined && isPdfStream(nStream)).toBe(true);
        if (nStream !== undefined && isPdfStream(nStream)) {
          const bbox = Document.resolve(reloaded, nStream.dict.entries.get("BBox"));
          expect(bbox !== undefined && isPdfArray(bbox)).toBe(true);
          if (bbox !== undefined && isPdfArray(bbox)) {
            const nums = bbox.items.map((item) => {
              const r = Document.resolve(reloaded, item);
              return r !== undefined && isPdfNumber(r) ? r.value : -1;
            });
            expect(nums).toEqual([0, 0, 260, 36]);
          }
        }
      }
    }

    // Verify RadioGroup widget 0 untouched and widget 1 resized
    const rg = await Effect.runPromise(Form.getRadioGroup(reloaded, "tier"));
    expect(rg.widgets[0]?.rect).toEqual([50, 640, 66, 656]);
    expect(rg.widgets[1]?.rect).toEqual([140, 620, 164, 644]);
    expect(rg.selected).toBe("Pro");

    // Verify SignatureField widget resized
    const sig = await Effect.runPromise(Form.getSignatureField(reloaded, "sig"));
    expect(sig.widgets[0]?.rect).toEqual([60, 500, 280, 560]);

    // Error cases: missing field, out-of-bounds/non-integer widgetIndex, invalid rect
    await expectFormError(
      Form.setWidgetRect(base, "noSuchField", 0, { x: 0, y: 0, width: 10, height: 10 }),
      "noSuchField",
    );
    await expectFormError(
      Form.setWidgetRect(base, "title", -1, { x: 0, y: 0, width: 10, height: 10 }),
      "title",
    );
    await expectFormError(
      Form.setWidgetRect(base, "title", 1, { x: 0, y: 0, width: 10, height: 10 }),
      "title",
    );
    await expectFormError(
      Form.setWidgetRect(base, "tier", 0.5, { x: 0, y: 0, width: 10, height: 10 }),
      "tier",
    );
    await expectFormError(
      Form.setWidgetRect(base, "title", 0, { x: 0, y: 0, width: 0, height: 10 }),
      "title",
    );
    await expectFormError(
      Form.setWidgetRect(base, "title", 0, { x: 0, y: 0, width: 10, height: -5 }),
      "title",
    );
    await expectFormError(
      Form.setWidgetRect(base, "title", 0, { x: Number.NaN, y: 0, width: 10, height: 10 }),
      "title",
    );
  });

  it("reads, writes, deletes, and round-trips custom entries via getFieldEntry / setFieldEntry without clobbering other entries", async () => {
    const base = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createTextField({
            name: "accountId",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 200,
            height: 24,
            value: "ACC-42",
          }),
        ),
      ),
    );

    // Missing key returns undefined
    expect(
      await Effect.runPromise(Form.getFieldEntry(base, "accountId", "CustomMeta")),
    ).toBeUndefined();

    const metaBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x23]);
    const withEntries = await Effect.runPromise(
      pipe(
        Form.setFieldEntry(base, "accountId", "CustomMeta", pdfHexString(metaBytes)),
        Effect.flatMap(Form.setFieldEntry("accountId", "CustomTag", pdfString("v1"))),
      ),
    );

    // Round-trip save -> load
    const saved = await Effect.runPromise(Document.save(withEntries));
    const reloaded = await Effect.runPromise(Document.load(saved));

    // Existing field properties are preserved
    const tf = await Effect.runPromise(Form.getTextField(reloaded, "accountId"));
    expect(tf.value).toBe("ACC-42");

    // Read custom entries (data-first & pipeable)
    const metaObj = await Effect.runPromise(
      Form.getFieldEntry(reloaded, "accountId", "CustomMeta"),
    );
    expect(metaObj !== undefined && isPdfHexString(metaObj)).toBe(true);
    if (metaObj !== undefined && isPdfHexString(metaObj)) {
      expect(Array.from(metaObj.bytes)).toEqual(Array.from(metaBytes));
    }

    const tagObj = await Effect.runPromise(
      pipe(reloaded, Form.getFieldEntry("accountId", "CustomTag")),
    );
    expect(tagObj !== undefined && isPdfString(tagObj) && tagObj.value).toBe("v1");

    // Delete CustomMeta via undefined without clobbering CustomTag or /V
    const afterDelete = await Effect.runPromise(
      pipe(reloaded, Form.setFieldEntry("accountId", "CustomMeta", undefined)),
    );
    const savedDeleted = await Effect.runPromise(Document.save(afterDelete));
    const reloadedDeleted = await Effect.runPromise(Document.load(savedDeleted));

    expect(
      await Effect.runPromise(Form.getFieldEntry(reloadedDeleted, "accountId", "CustomMeta")),
    ).toBeUndefined();
    const survivingTag = await Effect.runPromise(
      Form.getFieldEntry(reloadedDeleted, "accountId", "CustomTag"),
    );
    expect(survivingTag !== undefined && isPdfString(survivingTag) && survivingTag.value).toBe(
      "v1",
    );
    expect((await Effect.runPromise(Form.getTextField(reloadedDeleted, "accountId"))).value).toBe(
      "ACC-42",
    );

    // Error cases: missing field, empty key
    await expectFormError(Form.getFieldEntry(base, "missing", "CustomMeta"), "missing");
    await expectFormError(
      Form.setFieldEntry(base, "missing", "CustomMeta", pdfString("x")),
      "missing",
    );
    await expectFormError(Form.getFieldEntry(base, "accountId", ""), "accountId");
    await expectFormError(Form.setFieldEntry(base, "accountId", "  ", pdfString("x")), "accountId");
  });

  it("supports Dropdown multi-select parity with backwards-compatible selected and round-trip", async () => {
    const base = await Effect.runPromise(
      pipe(
        Document.create(),
        Effect.flatMap(
          Form.createDropdown({
            name: "singleColor",
            pageIndex: 0,
            x: 50,
            y: 700,
            width: 160,
            height: 24,
            options: ["Red", "Green", "Blue"],
            selected: "Red",
          }),
        ),
        Effect.flatMap(
          Form.createDropdown({
            name: "multiTags",
            pageIndex: 0,
            x: 50,
            y: 650,
            width: 180,
            height: 24,
            options: ["Alpha", "Beta", "Gamma", "Delta"],
            selected: ["Alpha", "Gamma"],
            multiSelect: true,
          }),
        ),
      ),
    );

    // Initial readback
    const singleDd = await Effect.runPromise(Form.getDropdown(base, "singleColor"));
    expect(singleDd.multiSelect).toBe(false);
    expect(singleDd.selected).toBe("Red");
    expect(singleDd.selectedValues).toEqual(["Red"]);

    const multiDd = await Effect.runPromise(Form.getDropdown(base, "multiTags"));
    expect(multiDd.multiSelect).toBe(true);
    expect(multiDd.selected).toBe("Alpha");
    expect(multiDd.selectedValues).toEqual(["Alpha", "Gamma"]);

    // Mutate multi-select dropdown with array (pipeable) and single string (data-first)
    const updated = await Effect.runPromise(
      pipe(
        base,
        Form.selectDropdown("multiTags", ["Beta", "Delta"]),
        Effect.flatMap(Form.selectDropdown("singleColor", "Blue")),
      ),
    );

    const values = await Effect.runPromise(Form.getFieldValues(updated));
    expect(values).toEqual({
      singleColor: "Blue",
      multiTags: ["Beta", "Delta"],
    });

    // Save -> reload in effect-pdf and verify in pdf-lib
    const savedBytes = await Effect.runPromise(Document.save(updated));
    const reloaded = await Effect.runPromise(Document.load(savedBytes));

    const reloadedMulti = await Effect.runPromise(Form.getDropdown(reloaded, "multiTags"));
    expect(reloadedMulti.multiSelect).toBe(true);
    expect(reloadedMulti.selected).toBe("Beta");
    expect(reloadedMulti.selectedValues).toEqual(["Beta", "Delta"]);

    const pdfLibDoc = await PDFDocument.load(savedBytes);
    const plMulti = pdfLibDoc.getForm().getDropdown("multiTags");
    expect(plMulti.isMultiselect()).toBe(true);
    expect(plMulti.getSelected()).toEqual(["Beta", "Delta"]);

    // Selecting single string or empty array on multi-select dropdown
    const singleOnMulti = await Effect.runPromise(
      Form.selectDropdown(reloaded, "multiTags", "Gamma"),
    );
    const ddSingleOnMulti = await Effect.runPromise(Form.getDropdown(singleOnMulti, "multiTags"));
    expect(ddSingleOnMulti.selected).toBe("Gamma");
    expect(ddSingleOnMulti.selectedValues).toEqual(["Gamma"]);

    const clearedMulti = await Effect.runPromise(
      Form.selectDropdown(singleOnMulti, "multiTags", []),
    );
    const ddCleared = await Effect.runPromise(Form.getDropdown(clearedMulti, "multiTags"));
    expect(ddCleared.selected).toBeUndefined();
    expect(ddCleared.selectedValues).toBeUndefined();

    // fillFields also accepts string[] for multi-select dropdown
    const filled = await Effect.runPromise(
      Form.fillFields(clearedMulti, { multiTags: ["Alpha", "Delta"] }),
    );
    const ddFilled = await Effect.runPromise(Form.getDropdown(filled, "multiTags"));
    expect(ddFilled.selectedValues).toEqual(["Alpha", "Delta"]);

    // Error cases: multi-value on single-select dropdown, invalid option in multi-select
    await expectFormError(Form.selectDropdown(base, "singleColor", ["Red", "Blue"]), "singleColor");
    await expectFormError(
      Form.selectDropdown(base, "multiTags", ["Alpha", "Invalid"]),
      "multiTags",
    );
    await expectFormError(
      Form.createDropdown(base, {
        name: "badSingle",
        pageIndex: 0,
        x: 50,
        y: 600,
        width: 120,
        height: 24,
        options: ["A", "B"],
        selected: ["A", "B"],
        multiSelect: false,
      }),
      "badSingle",
    );
  });
});

describe("TextField appearance generation", () => {
  const getAppearanceText = (
    doc: Document.PdfDocument,
    fieldRef: ReturnType<typeof Document.allocateObject>[0],
  ): string => {
    const fieldDict = Document.resolve(doc, fieldRef);
    expect(fieldDict !== undefined && isPdfDict(fieldDict)).toBe(true);
    const apDict = Document.resolve(
      doc,
      (fieldDict as ReturnType<typeof pdfDict>).entries.get("AP"),
    );
    expect(apDict !== undefined && isPdfDict(apDict)).toBe(true);
    const normal = Document.resolve(doc, (apDict as ReturnType<typeof pdfDict>).entries.get("N"));
    expect(normal !== undefined && isPdfStream(normal)).toBe(true);
    return new TextDecoder().decode((normal as ReturnType<typeof pdfStream>).data);
  };

  it("auto-fits single-line font size by widget width when fontSize is 0", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        const d0 = yield* Document.create();
        const d1 = yield* Page.addPage(d0);
        return yield* Form.createTextField(d1, {
          name: "narrow",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 60,
          height: 20,
          fontSize: 0,
        });
      }),
    );

    const shortDoc = await Effect.runPromise(Form.setText(doc, "narrow", "Hi"));
    const shortField = await Effect.runPromise(Form.getTextField(shortDoc, "narrow"));
    const shortAp = getAppearanceText(shortDoc, shortField.ref);
    const shortSize = Number(/\/Helv\s+([0-9.]+)\s+Tf/.exec(shortAp)?.[1]);
    expect(shortSize).toBe(12);

    const longDoc = await Effect.runPromise(Form.setText(doc, "narrow", "Alexander Bartholomew"));
    const longField = await Effect.runPromise(Form.getTextField(longDoc, "narrow"));
    const longAp = getAppearanceText(longDoc, longField.ref);
    const longSize = Number(/\/Helv\s+([0-9.]+)\s+Tf/.exec(longAp)?.[1]);
    expect(longSize).toBeGreaterThanOrEqual(4);
    expect(longSize).toBeLessThan(8);
  });

  it("keeps text field appearance transparent unless widget /MK specifies /BG or /BC", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        const d0 = yield* Document.create();
        const d1 = yield* Page.addPage(d0);
        return yield* Form.createTextField(d1, {
          name: "plain",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 150,
          height: 20,
          value: "Jane Doe",
        });
      }),
    );

    const plainField = await Effect.runPromise(Form.getTextField(doc, "plain"));
    const plainAp = getAppearanceText(doc, plainField.ref);
    expect(plainAp).not.toContain("re f");
    expect(plainAp).not.toContain("re S");

    // Add /MK with /BG and /BC on the widget and regenerate via setText
    const widgetDict = Document.resolve(doc, plainField.ref) as ReturnType<typeof pdfDict>;
    const nextEntries = new Map(widgetDict.entries);
    nextEntries.set(
      "MK",
      pdfDict([
        ["BG", pdfArray([pdfNumber(1), pdfNumber(1), pdfNumber(0.9)])],
        ["BC", pdfArray([pdfNumber(0.2)])],
      ]),
    );
    const styledDoc = await Effect.runPromise(
      Form.setText(
        Document.setObject(doc, plainField.ref, pdfDict(nextEntries)),
        "plain",
        "Jane Doe",
      ),
    );
    const styledAp = getAppearanceText(styledDoc, plainField.ref);
    expect(styledAp).toContain("1 1 0.9 rg");
    expect(styledAp).toContain("re f");
    expect(styledAp).toContain("0.2 G");
    expect(styledAp).toContain("re S");
  });

  it("word-wraps multiline text fields to widget width and auto-fits height when fontSize is 0", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        const d0 = yield* Document.create();
        const d1 = yield* Page.addPage(d0);
        return yield* Form.createTextField(d1, {
          name: "notes",
          pageIndex: 0,
          x: 50,
          y: 600,
          width: 80,
          height: 36,
          multiline: true,
          fontSize: 0,
        });
      }),
    );

    const filled = await Effect.runPromise(
      Form.setText(
        doc,
        "notes",
        "The quick brown fox jumps over the lazy dog in a narrow multiline box",
      ),
    );
    const field = await Effect.runPromise(Form.getTextField(filled, "notes"));
    const ap = getAppearanceText(filled, field.ref);
    const tjMatches = ap.match(/\) Tj/g) ?? [];
    expect(tjMatches.length).toBeGreaterThan(2);
    const fontSize = Number(/\/Helv\s+([0-9.]+)\s+Tf/.exec(ap)?.[1]);
    expect(fontSize).toBeGreaterThanOrEqual(4);
    expect(fontSize).toBeLessThan(10);
  });
});
