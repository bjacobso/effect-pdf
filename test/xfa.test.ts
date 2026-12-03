import * as path from "node:path";
import { Cause, Effect, Exit, Option } from "effect";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import * as Codec from "../src/Codec.js";
import * as Document from "../src/Document.js";
import {
  isPdfArray,
  isPdfDict,
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
  type PdfObject,
  type PdfRef,
} from "../src/Object.js";
import * as Xfa from "../src/Xfa.js";

const textEncoder = new TextEncoder();

const NODE_BUILTIN_PATTERN =
  /["']node:(fs|path|os|crypto|stream|zlib|buffer|http|https|net|tls|child_process|worker_threads|url|util)["']/;

const makeFlateStream = (xml: string) =>
  Effect.gen(function* () {
    const compressed = yield* Codec.flateEncode(textEncoder.encode(xml));
    return pdfStream(
      pdfDict([
        ["Filter", pdfName("FlateDecode")],
        ["Length", pdfNumber(compressed.byteLength)],
      ]),
      compressed,
    );
  });

const makeUncompressedStream = (xml: string) => {
  const bytes = textEncoder.encode(xml);
  return pdfStream(pdfDict([["Length", pdfNumber(bytes.byteLength)]]), bytes);
};

const attachAcroForm = (
  doc: Document.PdfDocument,
  acroEntries: ReadonlyArray<readonly [string, PdfObject]>,
  options?: { readonly inline?: boolean },
): Document.PdfDocument => {
  const acroDict = pdfDict(acroEntries);
  const catalog = Document.getCatalog(doc)!;
  const nextCatalogEntries = new Map(catalog.entries);

  if (options?.inline) {
    nextCatalogEntries.set("AcroForm", acroDict);
    return Document.setObject(doc, doc.catalogRef, pdfDict(nextCatalogEntries));
  }

  const [acroRef, docWithAcro] = Document.allocateObject(doc, acroDict);
  nextCatalogEntries.set("AcroForm", acroRef);
  return Document.setObject(docWithAcro, docWithAcro.catalogRef, pdfDict(nextCatalogEntries));
};

const buildMultiPacketXfaDoc = (options?: {
  readonly datasetsXml?: string;
  readonly fields?: ReadonlyArray<PdfObject>;
  readonly omitFields?: boolean;
  readonly inlineAcroForm?: boolean;
}) =>
  Effect.gen(function* () {
    let doc = yield* Document.create();

    const preambleXml = `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">`;
    const configXml = `<config xmlns="http://www.xfa.org/schema/xci/3.0/"><present><pdf><version>1.7</version></pdf></present></config>`;
    const templateXml = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="form1"/></template>`;
    const datasetsXml =
      options?.datasetsXml ??
      `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">
  <xfa:data>
    <form1>
      <firstName xfa:dataNode="dataValue">Alice</firstName>
      <lastName>Smith</lastName>
      <age>30</age>
      <active>false</active>
      <address>
        <street>123 Main St</street>
        <city/>
        <zip code="us" />
      </address>
      <notes>A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos; &#65; &#x1F680;</notes>
    </form1>
  </xfa:data>
</xfa:datasets>`;
    const postambleXml = `</xdp:xdp>`;

    const packets: Array<readonly [string, string]> = [
      ["preamble", preambleXml],
      ["config", configXml],
      ["template", templateXml],
      ["datasets", datasetsXml],
      ["postamble", postambleXml],
    ];

    const xfaArrayItems: Array<PdfObject> = [];
    for (const [name, xml] of packets) {
      const stream = yield* makeFlateStream(xml);
      const [ref, nextDoc] = Document.allocateObject(doc, stream);
      doc = nextDoc;
      xfaArrayItems.push(pdfString(name), ref);
    }

    const acroEntries: Array<readonly [string, PdfObject]> = [["XFA", pdfArray(xfaArrayItems)]];
    if (!options?.omitFields) {
      acroEntries.push(["Fields", pdfArray(options?.fields ?? [])]);
    }

    return attachAcroForm(doc, acroEntries, { inline: options?.inlineAcroForm ?? false });
  });

const buildSingleStreamXfaDoc = (options?: {
  readonly xdpXml?: string;
  readonly compressed?: boolean;
  readonly fields?: ReadonlyArray<PdfObject>;
}) =>
  Effect.gen(function* () {
    let doc = yield* Document.create();
    const xdpXml =
      options?.xdpXml ??
      `<?xml version="1.0" encoding="UTF-8"?>
<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">
  <config xmlns="http://www.xfa.org/schema/xci/3.0/"><present/></config>
  <template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="invoice"/></template>
  <xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">
    <xfa:data>
      <invoice>
        <customer>Acme &amp; Co.</customer>
        <total>100</total>
        <memo/>
      </invoice>
    </xfa:data>
  </xfa:datasets>
</xdp:xdp>`;

    const stream =
      options?.compressed === false
        ? makeUncompressedStream(xdpXml)
        : yield* makeFlateStream(xdpXml);
    let xfaRef: PdfRef;
    [xfaRef, doc] = Document.allocateObject(doc, stream);

    const acroEntries: Array<readonly [string, PdfObject]> = [["XFA", xfaRef]];
    if (options?.fields !== undefined) {
      acroEntries.push(["Fields", pdfArray(options.fields)]);
    }
    return attachAcroForm(doc, acroEntries);
  });

describe("Xfa", () => {
  describe("detection and hybrid stripping", () => {
    it("detects non-XFA documents accurately", async () => {
      const plainDoc = await Effect.runPromise(Document.create());
      expect(Xfa.hasXfa(plainDoc)).toBe(false);
      expect(Xfa.isXfaOnly(plainDoc)).toBe(false);
      expect(Xfa.stripXfa(plainDoc)).toBe(plainDoc);

      const [fieldRef, docWithField] = Document.allocateObject(
        plainDoc,
        pdfDict([
          ["FT", pdfName("Tx")],
          ["T", pdfString("name")],
        ]),
      );
      const acroOnlyDoc = attachAcroForm(docWithField, [["Fields", pdfArray([fieldRef])]]);
      expect(Xfa.hasXfa(acroOnlyDoc)).toBe(false);
      expect(Xfa.isXfaOnly(acroOnlyDoc)).toBe(false);
      expect(Xfa.stripXfa(acroOnlyDoc)).toBe(acroOnlyDoc);
    });

    it("detects XFA-only documents (empty /Fields or missing /Fields)", async () => {
      const emptyFieldsDoc = await Effect.runPromise(buildMultiPacketXfaDoc({ fields: [] }));
      expect(Xfa.hasXfa(emptyFieldsDoc)).toBe(true);
      expect(Xfa.isXfaOnly(emptyFieldsDoc)).toBe(true);

      const missingFieldsDoc = await Effect.runPromise(
        buildMultiPacketXfaDoc({ omitFields: true }),
      );
      expect(Xfa.hasXfa(missingFieldsDoc)).toBe(true);
      expect(Xfa.isXfaOnly(missingFieldsDoc)).toBe(true);
    });

    it("detects hybrid AcroForm + XFA documents and strips /XFA while preserving /Fields", async () => {
      const base = await Effect.runPromise(Document.create());
      const [fieldRef] = Document.allocateObject(
        base,
        pdfDict([
          ["FT", pdfName("Tx")],
          ["T", pdfString("firstName")],
        ]),
      );

      // Indirect /AcroForm
      const hybridIndirect = await Effect.runPromise(
        buildMultiPacketXfaDoc({ fields: [fieldRef], inlineAcroForm: false }),
      );
      expect(Xfa.hasXfa(hybridIndirect)).toBe(true);
      expect(Xfa.isXfaOnly(hybridIndirect)).toBe(false);

      const strippedIndirect = hybridIndirect.pipe(Xfa.stripXfa);
      expect(Xfa.hasXfa(strippedIndirect)).toBe(false);
      expect(Xfa.isXfaOnly(strippedIndirect)).toBe(false);

      const savedBytes = await Effect.runPromise(Document.save(strippedIndirect));
      const reloaded = await Effect.runPromise(Document.load(savedBytes));
      expect(Xfa.hasXfa(reloaded)).toBe(false);
      const catalog = Document.getCatalog(reloaded)!;
      const acro = Document.resolve(reloaded, catalog.entries.get("AcroForm"));
      expect(acro !== undefined && isPdfDict(acro)).toBe(true);
      if (acro !== undefined && isPdfDict(acro)) {
        const fields = Document.resolve(reloaded, acro.entries.get("Fields"));
        expect(fields !== undefined && isPdfArray(fields) && fields.items.length === 1).toBe(true);
      }

      // Inline /AcroForm
      const hybridInline = await Effect.runPromise(
        buildMultiPacketXfaDoc({ fields: [fieldRef], inlineAcroForm: true }),
      );
      expect(Xfa.hasXfa(hybridInline)).toBe(true);
      const strippedInline = Xfa.stripXfa(hybridInline);
      expect(Xfa.hasXfa(strippedInline)).toBe(false);
    });
  });

  describe("packet access", () => {
    it("reads and updates multi-packet array /XFA streams", async () => {
      const doc = await Effect.runPromise(buildMultiPacketXfaDoc());
      const packets = await Effect.runPromise(Xfa.getXfaPackets(doc));
      expect(packets.map((p) => p.name)).toEqual([
        "preamble",
        "config",
        "template",
        "datasets",
        "postamble",
      ]);

      const templatePacket = await Effect.runPromise(doc.pipe(Xfa.getXfaPacket("template")));
      expect(templatePacket.name).toBe("template");
      expect(templatePacket.xml).toContain(`<subform name="form1"/>`);

      const updatedTemplate = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="form2"/></template>`;
      const updatedDoc = await Effect.runPromise(
        doc.pipe(Xfa.setXfaPacket("template", updatedTemplate)),
      );
      const bytes = await Effect.runPromise(Document.save(updatedDoc));
      const reloaded = await Effect.runPromise(Document.load(bytes));

      const reloadedTemplate = await Effect.runPromise(Xfa.getXfaPacket(reloaded, "template"));
      expect(reloadedTemplate.xml).toBe(updatedTemplate);
    });

    it("fails with PdfFormError when requesting or setting a missing packet", async () => {
      const doc = await Effect.runPromise(buildMultiPacketXfaDoc());
      const getExit = await Effect.runPromiseExit(Xfa.getXfaPacket(doc, "nonexistent"));
      expect(Exit.isFailure(getExit)).toBe(true);
      if (Exit.isFailure(getExit)) {
        const err = Cause.findErrorOption(getExit.cause);
        expect(Option.isSome(err)).toBe(true);
        if (Option.isSome(err)) {
          expect(err.value._tag).toBe("PdfFormError");
        }
      }

      const setExit = await Effect.runPromiseExit(Xfa.setXfaPacket(doc, "nonexistent", "<x/>"));
      expect(Exit.isFailure(setExit)).toBe(true);
      if (Exit.isFailure(setExit)) {
        const err = Cause.findErrorOption(setExit.cause);
        expect(Option.isSome(err)).toBe(true);
        if (Option.isSome(err)) {
          expect(err.value._tag).toBe("PdfFormError");
        }
      }
    });

    it("returns empty array for getXfaPackets on non-XFA documents", async () => {
      const doc = await Effect.runPromise(Document.create());
      const packets = await Effect.runPromise(Xfa.getXfaPackets(doc));
      expect(packets).toEqual([]);
    });
  });

  describe("datasets XML read/write round-trips", () => {
    it("round-trips multi-packet /XFA through fillXfaData, save, load, and readXfaData", async () => {
      const doc = await Effect.runPromise(buildMultiPacketXfaDoc());
      const initial = await Effect.runPromise(Xfa.readXfaData(doc));

      expect(initial["form1.firstName"]).toBe("Alice");
      expect(initial["firstName"]).toBe("Alice");
      expect(initial["form1.address.city"]).toBe("");
      expect(initial["city"]).toBe("");
      expect(initial["form1.address.zip"]).toBe("");
      expect(initial["notes"]).toBe(`A & B < C > "D" 'E' A 🚀`);

      const filled = await Effect.runPromise(
        doc.pipe(
          Xfa.fillXfaData({
            firstName: "José <Admin> & \"Owner\" '1'",
            "form1.address.city": "Denver",
            "form1.address.zip": "80202",
            age: 42,
            active: true,
            notes: "日本語 & 🚀",
          }),
        ),
      );

      const saved = await Effect.runPromise(Document.save(filled));
      const reloaded = await Effect.runPromise(Document.load(saved));
      const after = await Effect.runPromise(Xfa.readXfaData(reloaded));

      expect(after["form1.firstName"]).toBe(`José <Admin> & "Owner" '1'`);
      expect(after["firstName"]).toBe(`José <Admin> & "Owner" '1'`);
      expect(after["form1.lastName"]).toBe("Smith");
      expect(after["form1.address.street"]).toBe("123 Main St");
      expect(after["form1.address.city"]).toBe("Denver");
      expect(after["form1.address.zip"]).toBe("80202");
      expect(after["age"]).toBe("42");
      expect(after["active"]).toBe("true");
      expect(after["notes"]).toBe("日本語 & 🚀");

      // Verify surrounding attributes, namespaces, and other packets were preserved
      const datasetsPacket = await Effect.runPromise(Xfa.getXfaPacket(reloaded, "datasets"));
      expect(datasetsPacket.xml).toContain(`xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"`);
      expect(datasetsPacket.xml).toContain(`<firstName xfa:dataNode="dataValue">`);
      expect(datasetsPacket.xml).toContain(`<zip code="us">80202</zip>`);
      expect(datasetsPacket.xml).toContain(`<city>Denver</city>`);

      const templatePacket = await Effect.runPromise(Xfa.getXfaPacket(reloaded, "template"));
      expect(templatePacket.xml).toContain(`<subform name="form1"/>`);
    });

    it("round-trips single-stream /XFA (both compressed and uncompressed)", async () => {
      for (const compressed of [true, false]) {
        const doc = await Effect.runPromise(buildSingleStreamXfaDoc({ compressed }));
        expect(Xfa.hasXfa(doc)).toBe(true);
        expect(Xfa.isXfaOnly(doc)).toBe(true);

        const packets = await Effect.runPromise(Xfa.getXfaPackets(doc));
        expect(packets).toHaveLength(1);
        expect(packets[0]?.name).toBe("xdp");

        const initial = await Effect.runPromise(Xfa.readXfaData(doc));
        expect(initial["invoice.customer"]).toBe("Acme & Co.");
        expect(initial["customer"]).toBe("Acme & Co.");
        expect(initial["invoice.memo"]).toBe("");

        const filled = await Effect.runPromise(
          Xfa.fillXfaData(doc, {
            "invoice.customer": "Beta <LLC>",
            total: 250.5,
            memo: "Paid in full",
          }),
        );

        const saved = await Effect.runPromise(Document.save(filled));
        const reloaded = await Effect.runPromise(Document.load(saved));
        const after = await Effect.runPromise(Xfa.readXfaData(reloaded));

        expect(after["invoice.customer"]).toBe("Beta <LLC>");
        expect(after["invoice.total"]).toBe("250.5");
        expect(after["invoice.memo"]).toBe("Paid in full");

        const xdpPacket = await Effect.runPromise(Xfa.getXfaPacket(reloaded, "xdp"));
        expect(xdpPacket.xml).toContain(`<subform name="invoice"/>`);
        expect(xdpPacket.xml).toContain(`<?xml version="1.0" encoding="UTF-8"?>`);
      }
    });

    it("handles duplicate leaf names via qualified paths, CDATA, comments, and double-escaped entities", async () => {
      const datasetsXml = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">
  <xfa:data>
    <order>
      <billing>
        <city><!-- comment -->Boston</city>
      </billing>
      <shipping>
        <city>Seattle</city>
      </shipping>
      <raw><![CDATA[1 < 2 & 3 > 0]]></raw>
      <escaped>&amp;lt;literal&amp;gt;</escaped>
    </order>
  </xfa:data>
</xfa:datasets>`;

      const doc = await Effect.runPromise(buildMultiPacketXfaDoc({ datasetsXml }));
      const data = await Effect.runPromise(Xfa.readXfaData(doc));

      // Ambiguous leaf name "city" is not exposed; qualified paths are exposed
      expect(data["city"]).toBeUndefined();
      expect(data["order.billing.city"]).toBe("Boston");
      expect(data["order.shipping.city"]).toBe("Seattle");
      expect(data["raw"]).toBe("1 < 2 & 3 > 0");
      expect(data["escaped"]).toBe("&lt;literal&gt;");

      const filled = await Effect.runPromise(
        Xfa.fillXfaData(doc, {
          city: "ShouldNotMatchAmbiguous",
          "order.billing.city": "Austin",
          "order.shipping.city": "Portland",
        }),
      );
      const after = await Effect.runPromise(Xfa.readXfaData(filled));
      expect(after["order.billing.city"]).toBe("Austin");
      expect(after["order.shipping.city"]).toBe("Portland");
    });

    it("fails with PdfFormError on malformed XML or missing <xfa:data>", async () => {
      const malformedCases = [
        `<xfa:datasets><xfa:data><form1><name>Unclosed</form1></xfa:data></xfa:datasets>`,
        `<xfa:datasets><xfa:data><form1><name>MissingClose</name></form1>`,
        `<xfa:datasets><xfa:data><!-- unterminated comment`,
        `<xfa:datasets><xfa:data><form1 attr="unterminated/></xfa:data></xfa:datasets>`,
        `   `,
      ];

      for (const badXml of malformedCases) {
        const doc = await Effect.runPromise(buildMultiPacketXfaDoc({ datasetsXml: badXml }));
        const readExit = await Effect.runPromiseExit(Xfa.readXfaData(doc));
        expect(Exit.isFailure(readExit)).toBe(true);
        if (Exit.isFailure(readExit)) {
          const err = Cause.findErrorOption(readExit.cause);
          expect(Option.isSome(err)).toBe(true);
          if (Option.isSome(err)) {
            expect(err.value._tag).toBe("PdfFormError");
          }
        }

        const fillExit = await Effect.runPromiseExit(Xfa.fillXfaData(doc, { name: "Bob" }));
        expect(Exit.isFailure(fillExit)).toBe(true);
        if (Exit.isFailure(fillExit)) {
          const err = Cause.findErrorOption(fillExit.cause);
          expect(Option.isSome(err)).toBe(true);
          if (Option.isSome(err)) {
            expect(err.value._tag).toBe("PdfFormError");
          }
        }
      }

      // Valid XML without <xfa:data>
      const noDataDoc = await Effect.runPromise(
        buildMultiPacketXfaDoc({
          datasetsXml: `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><other/></xfa:datasets>`,
        }),
      );
      const noDataExit = await Effect.runPromiseExit(Xfa.readXfaData(noDataDoc));
      expect(Exit.isFailure(noDataExit)).toBe(true);
      if (Exit.isFailure(noDataExit)) {
        const err = Cause.findErrorOption(noDataExit.cause);
        expect(Option.isSome(err)).toBe(true);
        if (Option.isSome(err)) {
          expect(err.value._tag).toBe("PdfFormError");
        }
      }

      // Document without XFA at all
      const plainDoc = await Effect.runPromise(Document.create());
      const plainExit = await Effect.runPromiseExit(Xfa.readXfaData(plainDoc));
      expect(Exit.isFailure(plainExit)).toBe(true);
      if (Exit.isFailure(plainExit)) {
        const err = Cause.findErrorOption(plainExit.cause);
        expect(Option.isSome(err)).toBe(true);
        if (Option.isSome(err)) {
          expect(err.value._tag).toBe("PdfFormError");
        }
      }
    });
  });

  describe("browser compatibility", () => {
    it("bundles src/Xfa.ts with rolldown (platform: browser) with zero Node built-ins", async () => {
      const warnings: Array<string> = [];
      const bundle = await rolldown({
        input: path.resolve("src/Xfa.ts"),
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
        const nodeInputs = chunk.moduleIds.filter((input) => input.startsWith("node:"));
        expect(nodeInputs).toEqual([]);
        const nodeImports = chunk.imports.filter((imp) => imp.startsWith("node:"));
        expect(nodeImports).toEqual([]);

        expect(chunk.code).not.toMatch(NODE_BUILTIN_PATTERN);
        expect(chunk.code).not.toMatch(/\bBuffer\./);
      } finally {
        await bundle.close();
      }
    });
  });
});
