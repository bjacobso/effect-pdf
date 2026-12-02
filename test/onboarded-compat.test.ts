import * as nodeCrypto from "node:crypto";
import { Effect } from "effect";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import * as Asn1 from "../src/Asn1.js";
import * as Color from "../src/Color.js";
import * as Document from "../src/Document.js";
import * as Form from "../src/Form.js";
import * as Node from "../src/node.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfRef,
  isPdfStream,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfString,
} from "../src/Object.js";
import * as Page from "../src/Page.js";
import * as Signature from "../src/Signature.js";

const textDecoder = new TextDecoder();

const createTwoPageDoc = () =>
  Document.create({
    pages: [Document.LETTER_PAGE, Document.LETTER_PAGE],
  });

const exportPrivateKeyToPem = async (
  privateKey: CryptoKey,
  passphrase?: string,
): Promise<string> => {
  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", privateKey));
  const keyObj = nodeCrypto.createPrivateKey({
    key: Buffer.from(pkcs8),
    format: "der",
    type: "pkcs8",
  });
  if (passphrase !== undefined) {
    return keyObj
      .export({
        format: "pem",
        type: "pkcs8",
        cipher: "aes-256-cbc",
        passphrase,
      })
      .toString();
  }
  return keyObj.export({ format: "pem", type: "pkcs8" }).toString();
};

describe("Wave 2 onboarded-compat: widget metadata on all PdfFormField variants", () => {
  it("exposes full FormWidget metadata on all 7 field types", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "fullName",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 200,
          height: 24,
          value: "Ada Lovelace",
          fontSize: 11,
          borderWidth: 2,
          borderColor: Color.rgb(0, 0, 1),
          backgroundColor: Color.rgb(0.95, 0.95, 1),
        });
        d = yield* Form.createCheckBox(d, {
          name: "agree",
          pageIndex: 0,
          x: 50,
          y: 650,
          width: 16,
          height: 16,
          checked: true,
          onValue: "Accepted",
          borderWidth: 1,
          borderColor: Color.gray(0.2),
          backgroundColor: Color.gray(1),
        });
        d = yield* Form.createRadioGroup(d, {
          name: "plan",
          selected: "Pro",
          borderWidth: 1.5,
          borderColor: Color.rgb(0.1, 0.2, 0.3),
          backgroundColor: Color.rgb(1, 1, 1),
          options: [
            { value: "Free", pageIndex: 0, x: 50, y: 600, width: 14, height: 14 },
            { value: "Pro", pageIndex: 1, x: 80, y: 600, width: 14, height: 14 },
          ],
        });
        d = yield* Form.createDropdown(d, {
          name: "country",
          pageIndex: 1,
          x: 50,
          y: 550,
          width: 150,
          height: 22,
          options: ["US", "UK", "CA"],
          selected: "US",
          borderWidth: 1,
          borderColor: Color.cmyk(0, 1, 1, 0),
          backgroundColor: Color.rgb(1, 1, 0.9),
        });
        d = yield* Form.createOptionList(d, {
          name: "skills",
          pageIndex: 1,
          x: 50,
          y: 450,
          width: 150,
          height: 60,
          options: ["TS", "Effect", "PDF"],
          selected: ["TS"],
          borderWidth: 0.5,
          borderColor: Color.gray(0),
          backgroundColor: Color.gray(0.98),
        });
        d = yield* Form.createButton(d, {
          name: "submitBtn",
          pageIndex: 1,
          x: 50,
          y: 380,
          width: 100,
          height: 28,
          label: "Submit",
          borderWidth: 1,
          borderColor: Color.rgb(0.2, 0.2, 0.2),
          backgroundColor: Color.rgb(0.85, 0.85, 0.85),
        });
        d = yield* Form.createSignatureField(d, {
          name: "employeeSig",
          pageIndex: 1,
          x: 50,
          y: 300,
          width: 220,
          height: 50,
          borderWidth: 2,
          borderColor: Color.rgb(0, 0.5, 0),
          backgroundColor: Color.rgb(0.9, 1, 0.9),
        });
        return d;
      }),
    );

    const bytes = await Effect.runPromise(Document.save(doc));
    const reloaded = await Effect.runPromise(Document.load(bytes));
    const pageRefs = Page.getPageRefs(reloaded);
    const fields = await Effect.runPromise(Form.getFields(reloaded));
    expect(fields).toHaveLength(7);

    const byName = new Map(fields.map((f) => [f.name, f]));

    const textField = byName.get("fullName")!;
    expect(textField._tag).toBe("TextField");
    expect(textField.widgets).toHaveLength(1);
    expect(textField.widgets[0]!.rect).toEqual([50, 700, 250, 724]);
    expect(textField.widgets[0]!.pageIndex).toBe(0);
    expect(textField.widgets[0]!.pageRef).toEqual(pageRefs[0]);
    expect(textField.widgets[0]!.da).toBe("/Helv 11 Tf 0 g");
    expect(textField.widgets[0]!.borderWidth).toBe(2);
    expect(textField.widgets[0]!.borderColor).toEqual([0, 0, 1]);
    expect(textField.widgets[0]!.backgroundColor).toEqual([0.95, 0.95, 1]);

    const checkBox = byName.get("agree")!;
    expect(checkBox._tag).toBe("CheckBox");
    expect(checkBox.widgets).toHaveLength(1);
    expect(checkBox.widgets[0]!.rect).toEqual([50, 650, 66, 666]);
    expect(checkBox.widgets[0]!.pageIndex).toBe(0);
    expect(checkBox.widgets[0]!.onValue).toBe("Accepted");
    expect(checkBox.widgets[0]!.borderWidth).toBe(1);
    expect(checkBox.widgets[0]!.borderColor).toEqual([0.2]);
    expect(checkBox.widgets[0]!.backgroundColor).toEqual([1]);

    const radio = byName.get("plan")!;
    expect(radio._tag).toBe("RadioGroup");
    expect(radio.widgets).toHaveLength(2);
    expect(radio.widgets[0]!.pageIndex).toBe(0);
    expect(radio.widgets[0]!.onValue).toBe("Free");
    expect(radio.widgets[0]!.borderWidth).toBe(1.5);
    expect(radio.widgets[1]!.pageIndex).toBe(1);
    expect(radio.widgets[1]!.pageRef).toEqual(pageRefs[1]);
    expect(radio.widgets[1]!.onValue).toBe("Pro");
    expect(radio.widgets[1]!.rect).toEqual([80, 600, 94, 614]);

    const dropdown = byName.get("country")!;
    expect(dropdown._tag).toBe("Dropdown");
    expect(dropdown.widgets).toHaveLength(1);
    expect(dropdown.widgets[0]!.pageIndex).toBe(1);
    expect(dropdown.widgets[0]!.borderColor).toEqual([0, 1, 1, 0]);

    const optionList = byName.get("skills")!;
    expect(optionList._tag).toBe("OptionList");
    expect(optionList.widgets).toHaveLength(1);
    expect(optionList.widgets[0]!.pageIndex).toBe(1);
    expect(optionList.widgets[0]!.borderWidth).toBe(0.5);

    const button = byName.get("submitBtn")!;
    expect(button._tag).toBe("Button");
    expect(button.widgets).toHaveLength(1);
    expect(button.widgets[0]!.pageIndex).toBe(1);
    expect(button.widgets[0]!.backgroundColor).toEqual([0.85, 0.85, 0.85]);

    const sigField = byName.get("employeeSig")!;
    expect(sigField._tag).toBe("SignatureField");
    expect(sigField.widgets).toHaveLength(1);
    expect(sigField.widgets[0]!.pageIndex).toBe(1);
    expect(sigField.widgets[0]!.rect).toEqual([50, 300, 270, 350]);
    expect(sigField.widgets[0]!.borderWidth).toBe(2);
    expect(sigField.widgets[0]!.borderColor).toEqual([0, 0.5, 0]);
  });

  it("falls back to page /Annots scan when widget /P is omitted and reads /MK /R rotation", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "noParentPage",
          pageIndex: 1,
          x: 40,
          y: 500,
          width: 120,
          height: 20,
        });
        const field = yield* Form.getTextField(d, "noParentPage");
        const wRef = field.widgets[0]!.ref;
        const wDict = Document.resolve(d, wRef);
        if (wDict !== undefined && isPdfDict(wDict)) {
          const next = new Map(wDict.entries);
          next.delete("P");
          next.set("MK", pdfDict([["R", pdfNumber(90)]]));
          d = Document.setObject(d, wRef, pdfDict(next));
        }
        return d;
      }),
    );

    const pageRefs = Page.getPageRefs(doc);
    const field = await Effect.runPromise(Form.getTextField(doc, "noParentPage"));
    expect(field.widgets).toHaveLength(1);
    expect(field.widgets[0]!.pageIndex).toBe(1);
    expect(field.widgets[0]!.pageRef).toEqual(pageRefs[1]);
    expect(field.widgets[0]!.rotation).toBe(90);
    expect(field.pageRef).toEqual(pageRefs[1]);
  });
});

describe("Wave 2 onboarded-compat: read-only & field removal mutations", () => {
  it("toggles read-only via setReadOnly and locks all fields via makeAllReadOnly (verified with pdf-lib)", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "firstName",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 150,
          height: 20,
        });
        d = yield* Form.createCheckBox(d, {
          name: "optIn",
          pageIndex: 0,
          x: 50,
          y: 660,
          width: 14,
          height: 14,
        });
        // Pipeable setReadOnly
        d = yield* Form.setReadOnly("firstName", true)(d);
        return d;
      }),
    );

    expect((await Effect.runPromise(Form.getTextField(doc, "firstName"))).readOnly).toBe(true);
    expect((await Effect.runPromise(Form.getCheckBox(doc, "optIn"))).readOnly).toBe(false);

    const unlocked = await Effect.runPromise(Form.setReadOnly(doc, "firstName", false));
    expect((await Effect.runPromise(Form.getTextField(unlocked, "firstName"))).readOnly).toBe(
      false,
    );

    const allLocked = await Effect.runPromise(Form.makeAllReadOnly(unlocked));
    const fields = await Effect.runPromise(Form.getFields(allLocked));
    expect(fields.every((f) => f.readOnly)).toBe(true);

    // Verify with pdf-lib
    const bytes = await Effect.runPromise(Document.save(allLocked));
    const pdfLibDoc = await PDFDocument.load(bytes);
    const pdfLibForm = pdfLibDoc.getForm();
    expect(pdfLibForm.getTextField("firstName").isReadOnly()).toBe(true);
    expect(pdfLibForm.getCheckBox("optIn").isReadOnly()).toBe(true);
  });

  it("removes individual fields (including multi-widget) via removeField and clears all via removeAllFields", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        expect(Form.hasAcroForm(d)).toBe(false);
        d = yield* Form.createTextField(d, {
          name: "keepMe",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 120,
          height: 20,
        });
        d = yield* Form.createRadioGroup(d, {
          name: "removeMe",
          options: [
            { value: "A", pageIndex: 0, x: 50, y: 650, width: 14, height: 14 },
            { value: "B", pageIndex: 1, x: 50, y: 650, width: 14, height: 14 },
          ],
        });
        expect(Form.hasAcroForm(d)).toBe(true);
        return d;
      }),
    );

    const radioBefore = await Effect.runPromise(Form.getRadioGroup(doc, "removeMe"));
    const radioRef = radioBefore.ref;
    const radioWidgetRefs = radioBefore.widgets.map((w) => w.ref);

    // Remove the multi-widget radio group (pipeable)
    const afterSingleRemove = await Effect.runPromise(Form.removeField("removeMe")(doc));
    const remainingFields = await Effect.runPromise(Form.getFields(afterSingleRemove));
    expect(remainingFields.map((f) => f.name)).toEqual(["keepMe"]);
    expect(Document.getObject(afterSingleRemove, radioRef)).toBeUndefined();
    for (const wRef of radioWidgetRefs) {
      expect(Document.getObject(afterSingleRemove, wRef)).toBeUndefined();
    }

    // Page 1 should have no /Annots left since its only widget was removed
    const page1Obj = Document.resolve(afterSingleRemove, Page.getPageRefs(afterSingleRemove)[1]!);
    expect(page1Obj !== undefined && isPdfDict(page1Obj) && !page1Obj.entries.has("Annots")).toBe(
      true,
    );

    // Add a non-widget annotation to page 0 to ensure removeAllFields preserves non-widgets
    const page0Ref = Page.getPageRefs(afterSingleRemove)[0]!;
    const [linkRef, docWithLink] = Document.allocateObject(
      afterSingleRemove,
      pdfDict([
        ["Type", pdfName("Annot")],
        ["Subtype", pdfName("Link")],
        ["Rect", pdfString("dummy")],
      ]),
    );
    const page0Dict = Document.resolve(docWithLink, page0Ref);
    let docBeforeRemoveAll = docWithLink;
    if (page0Dict !== undefined && isPdfDict(page0Dict)) {
      const annots = Document.resolve(docWithLink, page0Dict.entries.get("Annots"));
      const items =
        annots !== undefined && isPdfArray(annots) ? [...annots.items, linkRef] : [linkRef];
      const nextPage = new Map(page0Dict.entries);
      nextPage.set("Annots", { _tag: "PdfArray", items });
      docBeforeRemoveAll = Document.setObject(docWithLink, page0Ref, pdfDict(nextPage));
    }

    const afterRemoveAll = await Effect.runPromise(Form.removeAllFields(docBeforeRemoveAll));
    expect(Form.hasAcroForm(afterRemoveAll)).toBe(false);
    expect(await Effect.runPromise(Form.getFields(afterRemoveAll))).toEqual([]);

    // Link annotation on page 0 must survive, widget must be gone
    const page0After = Document.resolve(afterRemoveAll, page0Ref);
    expect(page0After !== undefined && isPdfDict(page0After)).toBe(true);
    if (page0After !== undefined && isPdfDict(page0After)) {
      const annotsAfter = Document.resolve(afterRemoveAll, page0After.entries.get("Annots"));
      expect(annotsAfter !== undefined && isPdfArray(annotsAfter)).toBe(true);
      if (annotsAfter !== undefined && isPdfArray(annotsAfter)) {
        expect(annotsAfter.items).toHaveLength(1);
        expect(isPdfRef(annotsAfter.items[0]!) && annotsAfter.items[0]!.objectNumber).toBe(
          linkRef.objectNumber,
        );
      }
    }
  });
});

describe("Wave 2 onboarded-compat: multi-widget addWidget, fontSize, truncation, appearances", () => {
  it("adds multiple widgets across pages with styling and updates all widget appearances on setText/setFontSize", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "ssn",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 120,
          height: 20,
          maxLength: 9,
          fontSize: 12,
        });
        d = yield* Form.addWidget(d, "ssn", {
          pageIndex: 1,
          x: 100,
          y: 600,
          width: 140,
          height: 24,
          borderWidth: 1.5,
          borderColor: Color.rgb(1, 0, 0),
          backgroundColor: Color.rgb(1, 0.95, 0.95),
          rotation: 180,
        });
        return d;
      }),
    );

    const fieldBefore = await Effect.runPromise(Form.getTextField(doc, "ssn"));
    expect(fieldBefore.widgets).toHaveLength(2);
    expect(fieldBefore.widgets[0]!.pageIndex).toBe(0);
    expect(fieldBefore.widgets[0]!.rect).toEqual([50, 700, 170, 720]);
    expect(fieldBefore.widgets[1]!.pageIndex).toBe(1);
    expect(fieldBefore.widgets[1]!.rect).toEqual([100, 600, 240, 624]);
    expect(fieldBefore.widgets[1]!.borderWidth).toBe(1.5);
    expect(fieldBefore.widgets[1]!.borderColor).toEqual([1, 0, 0]);
    expect(fieldBefore.widgets[1]!.backgroundColor).toEqual([1, 0.95, 0.95]);
    expect(fieldBefore.widgets[1]!.rotation).toBe(180);

    // Without truncate, exceeding maxLength fails
    const failResult = await Effect.runPromise(
      Effect.result(Form.setText(doc, "ssn", "123456789012")),
    );
    expect(failResult._tag).toBe("Failure");

    // With truncate: true and fontSize: 9, truncates and updates /DA on field + both widgets
    const updated = await Effect.runPromise(
      Form.setText(doc, "ssn", "123456789012", { truncate: true, fontSize: 9 }),
    );
    const fieldAfter = await Effect.runPromise(Form.getTextField(updated, "ssn"));
    expect(fieldAfter.value).toBe("123456789");
    expect(fieldAfter.widgets[0]!.da).toBe("/Helv 9 Tf 0 g");
    expect(fieldAfter.widgets[1]!.da).toBe("/Helv 9 Tf 0 g");

    // Verify setFontSize updates /DA on field and all widgets and regenerates /AP /N
    const resized = await Effect.runPromise(Form.setFontSize("ssn", 7.5)(updated));
    const fieldResized = await Effect.runPromise(Form.getTextField(resized, "ssn"));
    expect(fieldResized.widgets[0]!.da).toBe("/Helv 7.5 Tf 0 g");
    expect(fieldResized.widgets[1]!.da).toBe("/Helv 7.5 Tf 0 g");

    for (const w of fieldResized.widgets) {
      const wDict = Document.resolve(resized, w.ref);
      expect(wDict !== undefined && isPdfDict(wDict)).toBe(true);
      if (wDict !== undefined && isPdfDict(wDict)) {
        const apDict = Document.resolve(resized, wDict.entries.get("AP"));
        expect(apDict !== undefined && isPdfDict(apDict)).toBe(true);
        if (apDict !== undefined && isPdfDict(apDict)) {
          const nStream = Document.resolve(resized, apDict.entries.get("N"));
          expect(nStream !== undefined && isPdfStream(nStream)).toBe(true);
          if (nStream !== undefined && isPdfStream(nStream)) {
            const apText = textDecoder.decode(nStream.data);
            expect(apText).toContain("/Helv 7.5 Tf");
            expect(apText).toContain("(123456789) Tj");
          }
        }
      }
    }

    // Verify pdf-lib can read the split multi-widget field cleanly
    const bytes = await Effect.runPromise(Document.save(resized));
    const pdfLibDoc = await PDFDocument.load(bytes);
    const pdfLibField = pdfLibDoc.getForm().getTextField("ssn");
    expect(pdfLibField.getText()).toBe("123456789");
    expect(pdfLibField.acroField.getWidgets()).toHaveLength(2);
  });

  it("regenerates appearances for all fields via updateFieldAppearances", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "notes",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 150,
          height: 20,
          value: "Hello",
        });
        d = yield* Form.createCheckBox(d, {
          name: "done",
          pageIndex: 0,
          x: 50,
          y: 650,
          width: 14,
          height: 14,
          checked: true,
        });
        // Strip appearances first
        d = yield* Form.clearWidgetAppearance(d, "notes");
        d = yield* Form.clearWidgetAppearance(d, "done");
        return d;
      }),
    );

    // Confirm /AP is gone
    const notesCleared = await Effect.runPromise(Form.getTextField(doc, "notes"));
    const notesDictBefore = Document.resolve(doc, notesCleared.widgets[0]!.ref);
    expect(
      notesDictBefore !== undefined &&
        isPdfDict(notesDictBefore) &&
        !notesDictBefore.entries.has("AP"),
    ).toBe(true);

    // Regenerate all appearances
    const regenerated = await Effect.runPromise(Form.updateFieldAppearances(doc));
    for (const name of ["notes", "done"]) {
      const f = await Effect.runPromise(Form.getField(regenerated, name));
      const wDict = Document.resolve(regenerated, f.widgets[0]!.ref);
      expect(wDict !== undefined && isPdfDict(wDict) && wDict.entries.has("AP")).toBe(true);
    }
  });
});

describe("Wave 2 onboarded-compat: ergonomic helpers", () => {
  it("clearWidgetAppearance clears /AP, /MK /BG, and /MK /BC while preserving /MK /R", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "sigBox",
          pageIndex: 0,
          x: 50,
          y: 500,
          width: 200,
          height: 40,
          borderColor: Color.rgb(0, 0, 0),
          backgroundColor: Color.rgb(1, 1, 1),
        });
        const f = yield* Form.getTextField(d, "sigBox");
        const wDict = Document.resolve(d, f.widgets[0]!.ref);
        if (wDict !== undefined && isPdfDict(wDict)) {
          const mk = Document.resolve(d, wDict.entries.get("MK"));
          if (mk !== undefined && isPdfDict(mk)) {
            const nextMk = new Map(mk.entries);
            nextMk.set("R", pdfNumber(90));
            const nextW = new Map(wDict.entries);
            nextW.set("MK", pdfDict(nextMk));
            d = Document.setObject(d, f.widgets[0]!.ref, pdfDict(nextW));
          }
        }
        return yield* Form.clearWidgetAppearance(d, "sigBox");
      }),
    );

    const field = await Effect.runPromise(Form.getTextField(doc, "sigBox"));
    expect(field.widgets[0]!.backgroundColor).toBeUndefined();
    expect(field.widgets[0]!.borderColor).toBeUndefined();
    expect(field.widgets[0]!.rotation).toBe(90);

    const wDict = Document.resolve(doc, field.widgets[0]!.ref);
    expect(wDict !== undefined && isPdfDict(wDict) && !wDict.entries.has("AP")).toBe(true);
  });

  it("renameOnValue renames /AP /N key and updates /V and /AS on CheckBox and RadioGroup", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createCheckBox(d, {
          name: "citizen",
          pageIndex: 0,
          x: 50,
          y: 700,
          width: 14,
          height: 14,
          checked: true,
          onValue: "Yes",
        });
        d = yield* Form.createRadioGroup(d, {
          name: "filingStatus",
          selected: "Single",
          options: [
            { value: "Single", pageIndex: 0, x: 50, y: 650, width: 14, height: 14 },
            { value: "Married", pageIndex: 0, x: 80, y: 650, width: 14, height: 14 },
          ],
        });
        d = yield* Form.renameOnValue(d, "citizen", "Yes", "USCitizen");
        d = yield* Form.renameOnValue("filingStatus", "Single", "Individual")(d);
        return d;
      }),
    );

    const cb = await Effect.runPromise(Form.getCheckBox(doc, "citizen"));
    expect(cb.checked).toBe(true);
    expect(cb.onValue).toBe("USCitizen");
    expect(cb.widgets[0]!.onValue).toBe("USCitizen");
    const cbDict = Document.resolve(doc, cb.ref);
    if (cbDict !== undefined && isPdfDict(cbDict)) {
      const vObj = Document.resolve(doc, cbDict.entries.get("V"));
      const asObj = Document.resolve(doc, cbDict.entries.get("AS"));
      expect(vObj !== undefined && isPdfName(vObj) && vObj.value).toBe("USCitizen");
      expect(asObj !== undefined && isPdfName(asObj) && asObj.value).toBe("USCitizen");
    }

    const radio = await Effect.runPromise(Form.getRadioGroup(doc, "filingStatus"));
    expect(radio.options).toEqual(["Individual", "Married"]);
    expect(radio.selected).toBe("Individual");
    expect(radio.widgets[0]!.onValue).toBe("Individual");
  });

  it("convertFieldToSignature converts a TextField to /FT /Sig in-place while preserving widget rects & pages", async () => {
    const doc = await Effect.runPromise(
      Effect.gen(function* () {
        let d = yield* createTwoPageDoc();
        d = yield* Form.createTextField(d, {
          name: "applicantSig",
          pageIndex: 0,
          x: 60,
          y: 200,
          width: 240,
          height: 48,
          value: "placeholder",
          required: true,
        });
        d = yield* Form.addWidget(d, "applicantSig", {
          pageIndex: 1,
          x: 60,
          y: 120,
          width: 240,
          height: 48,
        });
        return yield* Form.convertFieldToSignature(d, "applicantSig");
      }),
    );

    const sigField = await Effect.runPromise(Form.getSignatureField(doc, "applicantSig"));
    expect(sigField._tag).toBe("SignatureField");
    expect(sigField.isSigned).toBe(false);
    expect(sigField.required).toBe(true);
    expect(sigField.widgets).toHaveLength(2);
    expect(sigField.widgets[0]!.pageIndex).toBe(0);
    expect(sigField.widgets[0]!.rect).toEqual([60, 200, 300, 248]);
    expect(sigField.widgets[1]!.pageIndex).toBe(1);
    expect(sigField.widgets[1]!.rect).toEqual([60, 120, 300, 168]);
  });
});

describe("Wave 2 onboarded-compat: SignPdfOptions.contactInfo & makeNodePemSigner", () => {
  it("signs with RSA PEM (plain & encrypted passphrase) + contactInfo and verifies via verifySignatures", async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const certificateDer = await Asn1.createSelfSignedCertificate({
      commonName: "Node PEM RSA Signer",
      organization: "Onboarded Inc",
      country: "US",
      keyPair,
      digestAlgorithm: "SHA-256",
    });

    const plainPem = await exportPrivateKeyToPem(keyPair.privateKey);
    const encryptedPem = await exportPrivateKeyToPem(keyPair.privateKey, "s3cret-pass");

    const basePdf = await Effect.runPromise(
      Effect.gen(function* () {
        const d = yield* Document.create({ pages: [Document.LETTER_PAGE] });
        return yield* Document.save(d);
      }),
    );

    // 1. Plain RSA PEM via PdfSigner.layer
    const rsaSigner = Node.makeNodePemSigner({
      privateKeyPem: plainPem,
      certificateDer,
      digestAlgorithm: "SHA-256",
    });
    expect(rsaSigner.signatureAlgorithm).toBe("RSASSA-PKCS1-v1_5");

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        fieldName: "RsaPemSig",
        reason: "Employment agreement",
        location: "New York, NY",
        contactInfo: "legal@onboarded.com",
      }).pipe(Effect.provide(Signature.PdfSigner.layer(rsaSigner))),
    );

    const verified = await Effect.runPromise(Signature.verifySignatures(signedPdf));
    expect(verified).toHaveLength(1);
    expect(verified[0]!.valid).toBe(true);
    expect(verified[0]!.integrityValid).toBe(true);
    expect(verified[0]!.signatureValid).toBe(true);
    expect(verified[0]!.contactInfo).toBe("legal@onboarded.com");
    expect(verified[0]!.reason).toBe("Employment agreement");
    expect(verified[0]!.location).toBe("New York, NY");
    expect(verified[0]!.signerCommonName).toBe("Node PEM RSA Signer");

    // 2. Encrypted PEM with passphrase (as Uint8Array)
    const encSigner = Node.makeNodePemSigner({
      privateKeyPem: new TextEncoder().encode(encryptedPem),
      certificateDer,
      passphrase: "s3cret-pass",
      digestAlgorithm: "SHA-256",
    });
    const signedEncrypted = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: encSigner,
        contactInfo: "security@onboarded.com",
      }),
    );
    const verifiedEnc = await Effect.runPromise(Signature.verifySignatures(signedEncrypted));
    expect(verifiedEnc).toHaveLength(1);
    expect(verifiedEnc[0]!.valid).toBe(true);
    expect(verifiedEnc[0]!.contactInfo).toBe("security@onboarded.com");
  });

  it("auto-detects ECDSA from PEM private key and verifies round-trip", async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const certificateDer = await Asn1.createSelfSignedCertificate({
      commonName: "Node PEM ECDSA Signer",
      organization: "Onboarded Inc",
      country: "US",
      keyPair,
      digestAlgorithm: "SHA-256",
    });
    const ecPem = await exportPrivateKeyToPem(keyPair.privateKey);

    const ecSigner = Node.makeNodePemSigner({
      privateKeyPem: ecPem,
      certificateDer,
    });
    expect(ecSigner.signatureAlgorithm).toBe("ECDSA");

    const basePdf = await Effect.runPromise(
      Effect.gen(function* () {
        const d = yield* Document.create({ pages: [Document.LETTER_PAGE] });
        return yield* Document.save(d);
      }),
    );

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: ecSigner,
        contactInfo: "ecdsa@onboarded.com",
      }),
    );
    const verified = await Effect.runPromise(Signature.verifySignatures(signedPdf));
    expect(verified).toHaveLength(1);
    expect(verified[0]!.valid).toBe(true);
    expect(verified[0]!.contactInfo).toBe("ecdsa@onboarded.com");
  });

  it("fails with PdfSignatureError when PEM or passphrase is invalid", async () => {
    const badSigner = Node.makeNodePemSigner({
      privateKeyPem: "not-a-valid-pem",
      certificateDer: new Uint8Array([0x30, 0x00]),
    });
    const result = await Effect.runPromise(
      Effect.result(badSigner.sign(new Uint8Array([1, 2, 3]))),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("PdfSignatureError");
    }
  });
});
