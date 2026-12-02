import { Effect, Schema as EffectSchema } from "effect";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { describe, expect, it } from "vitest";
import * as Asn1 from "../src/Asn1.js";
import * as Codec from "../src/Codec.js";
import * as Document from "../src/Document.js";
import * as Form from "../src/Form.js";
import { NodeCryptoLive } from "../src/node.js";
import {
  isPdfDict,
  isPdfStream,
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  pdfString,
  type PdfObject,
  type PdfRef,
} from "../src/Object.js";
import * as Schema from "../src/Schema.js";
import type { EncryptionAlgorithm } from "../src/Security.js";
import * as Signature from "../src/Signature.js";
import * as Xfa from "../src/Xfa.js";

const textEncoder = new TextEncoder();

const ALGORITHMS: ReadonlyArray<{
  readonly algorithm: EncryptionAlgorithm;
  readonly expectedV: number;
  readonly expectedR: number;
}> = [
  { algorithm: "AES-256", expectedV: 5, expectedR: 6 },
  { algorithm: "AES-128", expectedV: 4, expectedR: 4 },
  { algorithm: "RC4-128", expectedV: 2, expectedR: 3 },
  { algorithm: "RC4-40", expectedV: 1, expectedR: 2 },
];

const createMultiPagePdf = (title: string): Effect.Effect<Document.PdfDocument> =>
  Effect.gen(function* () {
    const base = yield* Document.create({
      pages: [
        { width: 612, height: 792 },
        { width: 595, height: 842 },
        { width: 420, height: 595 },
      ],
      metadata: {
        title,
        author: "Security Conformance Suite",
        subject: "End-to-End Encryption & Integrity",
        creator: "effect-pdf",
      },
    });

    // Attach a content stream on page 0 so stream encryption/decryption is exercised too
    const streamBytes = textEncoder.encode("q 50 700 200 40 re S Q\n");
    const [contentRef, docWithStream] = Document.allocateObject(
      base,
      pdfStream(pdfDict([["Length", pdfNumber(streamBytes.byteLength)]]), streamBytes),
    );
    const catalog = Document.getCatalog(docWithStream)!;
    const pagesDict = Document.resolve(docWithStream, catalog.entries.get("Pages"));
    if (pagesDict !== undefined && isPdfDict(pagesDict)) {
      const kids = Document.resolve(docWithStream, pagesDict.entries.get("Kids"));
      if (kids !== undefined && kids._tag === "PdfArray" && kids.items[0]?._tag === "PdfRef") {
        const page0Ref = kids.items[0];
        const page0Dict = Document.resolve(docWithStream, page0Ref);
        if (page0Dict !== undefined && isPdfDict(page0Dict)) {
          const nextEntries = new Map(page0Dict.entries);
          nextEntries.set("Contents", contentRef);
          return Document.setObject(docWithStream, page0Ref, pdfDict(nextEntries));
        }
      }
    }
    return docWithStream;
  });

const generateEcdsaP256KeyAndCert = async (
  commonName = "Alice ECDSA P-256",
): Promise<{ readonly keyPair: CryptoKeyPair; readonly certificateDer: Uint8Array }> => {
  const keyPair = await globalThis.crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const certificateDer = await Asn1.createSelfSignedCertificate({
    commonName,
    organization: "Effect PDF Conformance",
    country: "US",
    keyPair,
    digestAlgorithm: "SHA-256",
  });
  return { keyPair, certificateDer };
};

const generateRsa2048KeyAndCert = async (
  commonName = "Bob RSA-2048",
): Promise<{ readonly keyPair: CryptoKeyPair; readonly certificateDer: Uint8Array }> => {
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
    commonName,
    organization: "Effect PDF Conformance",
    country: "US",
    keyPair,
    digestAlgorithm: "SHA-256",
  });
  return { keyPair, certificateDer };
};

const makeFlateXfaStream = (xml: string) =>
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

const buildXfaOnlyDocument = () =>
  Effect.gen(function* () {
    let doc = yield* Document.create({
      pages: [Document.LETTER_PAGE],
      metadata: { title: "XFA-Only Form" },
    });

    const packets: ReadonlyArray<readonly [string, string]> = [
      ["preamble", `<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">`],
      [
        "config",
        `<config xmlns="http://www.xfa.org/schema/xci/3.0/"><present><pdf><version>1.7</version></pdf></present></config>`,
      ],
      [
        "template",
        `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="application"/></template>`,
      ],
      [
        "datasets",
        `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">
  <xfa:data>
    <application>
      <applicantName>Initial Applicant</applicantName>
      <email>initial@example.com</email>
      <company/>
      <notes>Draft &amp; pending</notes>
    </application>
  </xfa:data>
</xfa:datasets>`,
      ],
      ["postamble", `</xdp:xdp>`],
    ];

    const xfaArrayItems: Array<PdfObject> = [];
    for (const [name, xml] of packets) {
      const stream = yield* makeFlateXfaStream(xml);
      const [ref, nextDoc] = Document.allocateObject(doc, stream);
      doc = nextDoc;
      xfaArrayItems.push(pdfString(name), ref);
    }

    const acroDict = pdfDict([
      ["XFA", pdfArray(xfaArrayItems)],
      ["Fields", pdfArray([])],
    ]);
    let acroRef: PdfRef;
    [acroRef, doc] = Document.allocateObject(doc, acroDict);

    const catalog = Document.getCatalog(doc)!;
    const nextCatalogEntries = new Map(catalog.entries);
    nextCatalogEntries.set("AcroForm", acroRef);
    return Document.setObject(doc, doc.catalogRef, pdfDict(nextCatalogEntries));
  });

const attachXfaPacketArrayToHybridDoc = (doc: Document.PdfDocument) =>
  Effect.gen(function* () {
    let current = doc;
    const datasetsXml = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">
  <xfa:data>
    <hybrid>
      <fullName>Stale XFA Name</fullName>
      <agreed>false</agreed>
    </hybrid>
  </xfa:data>
</xfa:datasets>`;
    const stream = yield* makeFlateXfaStream(datasetsXml);
    let datasetsRef: PdfRef;
    [datasetsRef, current] = Document.allocateObject(current, stream);

    const catalog = Document.getCatalog(current)!;
    const acroEntry = catalog.entries.get("AcroForm");
    const resolvedAcro = Document.resolve(current, acroEntry);
    if (resolvedAcro === undefined || !isPdfDict(resolvedAcro)) {
      throw new Error("Expected AcroForm dictionary on hybrid document");
    }

    const nextAcroEntries = new Map(resolvedAcro.entries);
    nextAcroEntries.set("XFA", pdfArray([pdfString("datasets"), datasetsRef]));

    if (acroEntry !== undefined && acroEntry._tag === "PdfRef") {
      return Document.setObject(current, acroEntry, pdfDict(nextAcroEntries));
    }
    const nextCatalogEntries = new Map(catalog.entries);
    nextCatalogEntries.set("AcroForm", pdfDict(nextAcroEntries));
    return Document.setObject(current, current.catalogRef, pdfDict(nextCatalogEntries));
  });

describe("Security, Signature, and XFA Conformance Suite", () => {
  describe("Encryption & Decryption round-trips", () => {
    for (const { algorithm, expectedV, expectedR } of ALGORITHMS) {
      it(`round-trips multi-page PDF with ${algorithm}, enforcing password checks and ignoreEncryption`, async () => {
        const doc = await Effect.runPromise(createMultiPagePdf(`Encrypted ${algorithm}`));

        const encryptedBytes = await Effect.runPromise(
          Document.save(doc, {
            encryption: {
              algorithm,
              userPassword: "user-pass-123",
              ownerPassword: "owner-pass-456",
              permissions: {
                print: true,
                modify: false,
                copy: false,
                fillForms: true,
              },
            },
          }),
        );

        // 1. Missing password fails with PdfEncryptedError
        const noPassErr = await Effect.runPromise(Effect.flip(Document.load(encryptedBytes)));
        expect(noPassErr._tag).toBe("PdfEncryptedError");
        if (noPassErr._tag === "PdfEncryptedError") {
          expect(noPassErr.filter).toBe("Standard");
          expect(noPassErr.version).toBe(expectedV);
          expect(noPassErr.revision).toBe(expectedR);
        }

        // 2. Wrong password fails with PdfEncryptedError
        const wrongPassErr = await Effect.runPromise(
          Effect.flip(Document.load(encryptedBytes, { password: "not-the-password" })),
        );
        expect(wrongPassErr._tag).toBe("PdfEncryptedError");
        if (wrongPassErr._tag === "PdfEncryptedError") {
          expect(wrongPassErr.filter).toBe("Standard");
          expect(wrongPassErr.version).toBe(expectedV);
          expect(wrongPassErr.revision).toBe(expectedR);
        }

        // 3. User password succeeds and decrypts all pages & metadata
        const loadedUser = await Effect.runPromise(
          Document.load(encryptedBytes, { password: "user-pass-123" }),
        );
        expect(loadedUser.pages).toEqual([
          { width: 612, height: 792 },
          { width: 595, height: 842 },
          { width: 420, height: 595 },
        ]);
        expect(loadedUser.metadata.title).toBe(`Encrypted ${algorithm}`);
        expect(loadedUser.metadata.author).toBe("Security Conformance Suite");
        expect(loadedUser.metadata.subject).toBe("End-to-End Encryption & Integrity");

        // 4. Owner password succeeds and decrypts all pages & metadata
        const loadedOwner = await Effect.runPromise(
          Document.load(encryptedBytes, { password: "owner-pass-456" }),
        );
        expect(loadedOwner.pages).toHaveLength(3);
        expect(loadedOwner.metadata.title).toBe(`Encrypted ${algorithm}`);
        expect(loadedOwner.metadata.author).toBe("Security Conformance Suite");

        // 5. ignoreEncryption: true loads structure & page count without failing
        const ignored = await Effect.runPromise(
          Document.load(encryptedBytes, { ignoreEncryption: true }),
        );
        expect(ignored.pages).toEqual([
          { width: 612, height: 792 },
          { width: 595, height: 842 },
          { width: 420, height: 595 },
        ]);
      });
    }

    it("auto-decrypts owner-only encrypted PDFs (empty userPassword) with no password provided", async () => {
      for (const { algorithm } of ALGORITHMS) {
        const doc = await Effect.runPromise(createMultiPagePdf(`Owner-Only ${algorithm}`));
        const encryptedBytes = await Effect.runPromise(
          Document.save(doc, {
            encryption: {
              algorithm,
              userPassword: "",
              ownerPassword: "strict-owner-secret",
              permissions: {
                print: true,
                modify: false,
                copy: false,
                annotate: false,
              },
            },
          }),
        );

        const loaded = await Effect.runPromise(Document.load(encryptedBytes));
        expect(loaded.pages).toHaveLength(3);
        expect(loaded.metadata.title).toBe(`Owner-Only ${algorithm}`);
        expect(loaded.metadata.author).toBe("Security Conformance Suite");
      }
    });

    it("loads both plain and encrypted PDFs directly from ArrayBuffer", async () => {
      const doc = await Effect.runPromise(createMultiPagePdf("ArrayBuffer Conformance"));
      const plainBytes = await Effect.runPromise(Document.save(doc));
      const plainBuffer = new ArrayBuffer(plainBytes.byteLength);
      new Uint8Array(plainBuffer).set(plainBytes);

      const loadedPlain = await Effect.runPromise(Document.load(plainBuffer));
      expect(loadedPlain.pages).toHaveLength(3);
      expect(loadedPlain.metadata.title).toBe("ArrayBuffer Conformance");

      const encryptedBytes = await Effect.runPromise(
        Document.save(doc, {
          encryption: {
            algorithm: "AES-256",
            userPassword: "ab-password",
            ownerPassword: "ab-owner",
          },
        }),
      );
      const encryptedBuffer = new ArrayBuffer(encryptedBytes.byteLength);
      new Uint8Array(encryptedBuffer).set(encryptedBytes);

      const loadedEncrypted = await Effect.runPromise(
        Document.load(encryptedBuffer, { password: "ab-password" }),
      );
      expect(loadedEncrypted.pages).toHaveLength(3);
      expect(loadedEncrypted.metadata.title).toBe("ArrayBuffer Conformance");
    });

    it("interoperates seamlessly between default WebCrypto and NodeCryptoLive in both directions", async () => {
      for (const { algorithm } of ALGORITHMS) {
        const doc = await Effect.runPromise(createMultiPagePdf(`Interop ${algorithm}`));

        // WebCrypto encrypt -> NodeCryptoLive decrypt
        const webEncrypted = await Effect.runPromise(
          Document.save(doc, {
            encryption: {
              algorithm,
              userPassword: "interop-user",
              ownerPassword: "interop-owner",
            },
          }),
        );

        const nodeDecryptedUser = await Effect.runPromise(
          Document.load(webEncrypted, { password: "interop-user" }).pipe(
            Effect.provide(NodeCryptoLive),
          ),
        );
        expect(nodeDecryptedUser.pages).toHaveLength(3);
        expect(nodeDecryptedUser.metadata.title).toBe(`Interop ${algorithm}`);

        const nodeDecryptedOwner = await Effect.runPromise(
          Document.load(webEncrypted, { password: "interop-owner" }).pipe(
            Effect.provide(NodeCryptoLive),
          ),
        );
        expect(nodeDecryptedOwner.metadata.author).toBe("Security Conformance Suite");

        // NodeCryptoLive encrypt -> WebCrypto decrypt
        const nodeEncrypted = await Effect.runPromise(
          Document.save(doc, {
            encryption: {
              algorithm,
              userPassword: "interop-user",
              ownerPassword: "interop-owner",
            },
          }).pipe(Effect.provide(NodeCryptoLive)),
        );

        const webDecryptedUser = await Effect.runPromise(
          Document.load(nodeEncrypted, { password: "interop-user" }),
        );
        expect(webDecryptedUser.pages).toHaveLength(3);
        expect(webDecryptedUser.metadata.title).toBe(`Interop ${algorithm}`);

        const webDecryptedOwner = await Effect.runPromise(
          Document.load(nodeEncrypted, { password: "interop-owner" }),
        );
        expect(webDecryptedOwner.metadata.author).toBe("Security Conformance Suite");
      }
    });
  });

  describe("Digital Signatures end-to-end", () => {
    const ContractFormSchema = EffectSchema.Struct({
      signerName: EffectSchema.String,
      contractId: EffectSchema.String,
      accepted: EffectSchema.Boolean,
    });

    const buildFilledFormWithSignatureField = () =>
      Effect.gen(function* () {
        let doc = yield* Document.create({
          pages: [Document.LETTER_PAGE],
          metadata: {
            title: "Executed Contract",
            author: "effect-pdf",
          },
        });

        doc = yield* Form.createTextField(doc, {
          name: "signerName",
          pageIndex: 0,
          x: 72,
          y: 680,
          width: 220,
          height: 24,
        });
        doc = yield* Form.createTextField(doc, {
          name: "contractId",
          pageIndex: 0,
          x: 72,
          y: 640,
          width: 160,
          height: 24,
        });
        doc = yield* Form.createCheckBox(doc, {
          name: "accepted",
          pageIndex: 0,
          x: 72,
          y: 600,
          width: 18,
          height: 18,
        });
        doc = yield* Form.createSignatureField(doc, {
          name: "ExistingSigField",
          pageIndex: 0,
          x: 72,
          y: 520,
          width: 200,
          height: 50,
        });

        // Attach a /Perms usage-rights dictionary to catalog so removeUsageRights is exercised
        const catalog = Document.getCatalog(doc)!;
        const catalogEntries = new Map(catalog.entries);
        catalogEntries.set("Perms", pdfDict([["UR3", pdfDict([])]]));
        doc = Document.setObject(doc, doc.catalogRef, pdfDict(catalogEntries));

        // Fill via Schema.fillForm (which delegates to Form.fillFields and builds /AP /N)
        doc = yield* Schema.fillForm(doc, ContractFormSchema, {
          signerName: "Jane Doe",
          contractId: "CTR-2026-0042",
          accepted: true,
        });

        return doc;
      });

    const assertAppearanceStreamPresent = (doc: Document.PdfDocument, fieldName: string): void => {
      const fields = Effect.runSync(Form.getFields(doc));
      const field = fields.find((f) => f.name === fieldName);
      expect(field).toBeDefined();
      const fieldObj = Document.resolve(doc, field!.ref);
      expect(fieldObj !== undefined && isPdfDict(fieldObj)).toBe(true);
      if (fieldObj !== undefined && isPdfDict(fieldObj)) {
        const ap = Document.resolve(doc, fieldObj.entries.get("AP"));
        expect(ap !== undefined && isPdfDict(ap)).toBe(true);
        if (ap !== undefined && isPdfDict(ap)) {
          const normal = Document.resolve(doc, ap.entries.get("N"));
          expect(normal).toBeDefined();
          // TextField /AP /N is a PdfStream; CheckBox /AP /N is a dict of state -> PdfStream
          const hasStream =
            (normal !== undefined && isPdfStream(normal)) ||
            (normal !== undefined &&
              isPdfDict(normal) &&
              Array.from(normal.entries.values()).some((v) => {
                const resolved = Document.resolve(doc, v);
                return resolved !== undefined && isPdfStream(resolved);
              }));
          expect(hasStream).toBe(true);
        }
      }
    };

    const runEndToEndSigningScenario = async (
      algorithmLabel: string,
      keyAndCert: { readonly keyPair: CryptoKeyPair; readonly certificateDer: Uint8Array },
      signatureAlgorithm: Signature.SignatureAlgorithm,
      commonName: string,
    ): Promise<void> => {
      const filledDoc = await Effect.runPromise(buildFilledFormWithSignatureField());

      // Verify /AP /N appearance streams were generated by Schema.fillForm
      assertAppearanceStreamPresent(filledDoc, "signerName");
      assertAppearanceStreamPresent(filledDoc, "contractId");
      assertAppearanceStreamPresent(filledDoc, "accepted");

      // Verify SignatureField exists and Schema.decodeForm decodes filled values
      const fieldsBefore = await Effect.runPromise(Form.getFields(filledDoc));
      expect(
        fieldsBefore.some((f) => f._tag === "SignatureField" && f.name === "ExistingSigField"),
      ).toBe(true);
      const decoded = await Effect.runPromise(Schema.decodeForm(filledDoc, ContractFormSchema));
      expect(decoded).toEqual({
        signerName: "Jane Doe",
        contractId: "CTR-2026-0042",
        accepted: true,
      });

      // Remove usage rights (/Perms) before saving & signing
      expect(Document.getCatalog(filledDoc)?.entries.has("Perms")).toBe(true);
      const cleanedDoc = Document.removeUsageRights(filledDoc);
      expect(Document.getCatalog(cleanedDoc)?.entries.has("Perms")).toBe(false);

      const unsignedBytes = await Effect.runPromise(Document.save(cleanedDoc));

      const signerLayer = Signature.PdfSigner.layer(
        Signature.makeWebCryptoSigner({
          privateKey: keyAndCert.keyPair.privateKey,
          certificateDer: keyAndCert.certificateDer,
          digestAlgorithm: "SHA-256",
          signatureAlgorithm,
        }),
      );

      const signedBytes = await Effect.runPromise(
        Signature.signPdf(unsignedBytes, {
          fieldName: `Sig_${algorithmLabel}`,
          reason: `Approved via ${algorithmLabel}`,
          location: "San Francisco, CA",
        }).pipe(Effect.provide(signerLayer)),
      );

      // 1. Verify signature is completely valid
      const results = await Effect.runPromise(Signature.verifySignatures(signedBytes));
      expect(results).toHaveLength(1);
      const sig = results[0]!;
      expect(sig.valid).toBe(true);
      expect(sig.integrityValid).toBe(true);
      expect(sig.signatureValid).toBe(true);
      expect(sig.coversWholeDocument).toBe(true);
      expect(sig.fieldName).toBe(`Sig_${algorithmLabel}`);
      expect(sig.signerCommonName).toBe(commonName);
      expect(sig.reason).toBe(`Approved via ${algorithmLabel}`);
      expect(sig.location).toBe("San Francisco, CA");

      // 2. Verify Document.load reads the signed PDF cleanly
      const reloaded = await Effect.runPromise(Document.load(signedBytes));
      expect(reloaded.pages).toHaveLength(1);
      expect(reloaded.metadata.title).toBe("Executed Contract");
      expect(Document.getCatalog(reloaded)?.entries.has("Perms")).toBe(false);
      const reloadedData = await Effect.runPromise(Schema.decodeForm(reloaded, ContractFormSchema));
      expect(reloadedData).toEqual({
        signerName: "Jane Doe",
        contractId: "CTR-2026-0042",
        accepted: true,
      });

      // 3. Verify pdf-lib loads the signed PDF cleanly
      const pdfLibDoc = await PDFDocument.load(signedBytes);
      expect(pdfLibDoc.getPageCount()).toBe(1);
      expect(pdfLibDoc.getTitle()).toBe("Executed Contract");
      const pdfLibForm = pdfLibDoc.getForm();
      expect(pdfLibForm.getTextField("signerName").getText()).toBe("Jane Doe");
      expect(pdfLibForm.getTextField("contractId").getText()).toBe("CTR-2026-0042");
      expect(pdfLibForm.getCheckBox("accepted").isChecked()).toBe(true);

      // 4. Flipping 1 byte inside the signed range invalidates the signature
      const tamperedInside = new Uint8Array(signedBytes);
      const needle = textEncoder.encode("Executed Contract");
      let tamperOffset = -1;
      for (let i = 0; i <= tamperedInside.byteLength - needle.byteLength; i++) {
        let matched = true;
        for (let j = 0; j < needle.byteLength; j++) {
          if (tamperedInside[i + j] !== needle[j]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          tamperOffset = i;
          break;
        }
      }
      expect(tamperOffset).toBeGreaterThanOrEqual(0);
      tamperedInside[tamperOffset] = (tamperedInside[tamperOffset]! ^ 0x01) & 0xff;
      const tamperedInsideResults = await Effect.runPromise(
        Signature.verifySignatures(tamperedInside),
      );
      expect(tamperedInsideResults).toHaveLength(1);
      expect(tamperedInsideResults[0]!.valid).toBe(false);
      expect(tamperedInsideResults[0]!.integrityValid).toBe(false);

      // 5. Appending bytes after %%EOF invalidates coversWholeDocument and valid
      const trailingComment = textEncoder.encode("\n% appended after %%EOF\n");
      const tamperedAppended = new Uint8Array(signedBytes.byteLength + trailingComment.byteLength);
      tamperedAppended.set(signedBytes, 0);
      tamperedAppended.set(trailingComment, signedBytes.byteLength);

      const tamperedAppendedResults = await Effect.runPromise(
        Signature.verifySignatures(tamperedAppended),
      );
      expect(tamperedAppendedResults).toHaveLength(1);
      expect(tamperedAppendedResults[0]!.valid).toBe(false);
      expect(tamperedAppendedResults[0]!.coversWholeDocument).toBe(false);
      expect(tamperedAppendedResults[0]!.integrityValid).toBe(true);
      expect(tamperedAppendedResults[0]!.signatureValid).toBe(true);
    };

    it("fills form via Schema.fillForm, removes usage rights, signs with ECDSA P-256, verifies, and detects tampering", async () => {
      const ecdsa = await generateEcdsaP256KeyAndCert("Alice ECDSA P-256");
      await runEndToEndSigningScenario("ECDSA_P256", ecdsa, "ECDSA", "Alice ECDSA P-256");
    });

    it("fills form via Schema.fillForm, removes usage rights, signs with RSA-2048, verifies, and detects tampering", async () => {
      const rsa = await generateRsa2048KeyAndCert("Bob RSA-2048");
      await runEndToEndSigningScenario("RSA_2048", rsa, "RSASSA-PKCS1-v1_5", "Bob RSA-2048");
    });
  });

  describe("XFA end-to-end", () => {
    const SimpleSchema = EffectSchema.Struct({
      applicantName: EffectSchema.String,
    });

    it("rejects XFA-only PDF in Form.getFields / Schema.decodeForm with PdfFormError, yet supports full Xfa read/fill/save/load round-trip", async () => {
      const xfaDoc = await Effect.runPromise(buildXfaOnlyDocument());
      expect(Xfa.hasXfa(xfaDoc)).toBe(true);
      expect(Xfa.isXfaOnly(xfaDoc)).toBe(true);

      // Form.getFields rejects XFA-only PDF with PdfFormError
      const formErr = await Effect.runPromise(Effect.flip(Form.getFields(xfaDoc)));
      expect(formErr._tag).toBe("PdfFormError");

      // Schema.decodeForm also rejects XFA-only PDF with PdfFormError
      const schemaErr = await Effect.runPromise(
        Effect.flip(Schema.decodeForm(xfaDoc, SimpleSchema)),
      );
      expect(schemaErr._tag).toBe("PdfFormError");

      // Read initial XFA data
      const initialData = await Effect.runPromise(Xfa.readXfaData(xfaDoc));
      expect(initialData["application.applicantName"]).toBe("Initial Applicant");
      expect(initialData["applicantName"]).toBe("Initial Applicant");
      expect(initialData["email"]).toBe("initial@example.com");
      expect(initialData["company"]).toBe("");
      expect(initialData["notes"]).toBe("Draft & pending");

      // Fill XFA data (including XML special chars and self-closing <company/>)
      const filledDoc = await Effect.runPromise(
        Xfa.fillXfaData(xfaDoc, {
          applicantName: "Ada Lovelace",
          "application.email": "ada@analytical.engine",
          company: "Babbage & Sons <UK>",
          notes: "Approved > 100%",
        }),
      );

      // Save -> Load -> Read XFA data
      const savedBytes = await Effect.runPromise(Document.save(filledDoc));
      const reloaded = await Effect.runPromise(Document.load(savedBytes));
      expect(Xfa.hasXfa(reloaded)).toBe(true);
      expect(Xfa.isXfaOnly(reloaded)).toBe(true);

      const roundTrippedData = await Effect.runPromise(Xfa.readXfaData(reloaded));
      expect(roundTrippedData["application.applicantName"]).toBe("Ada Lovelace");
      expect(roundTrippedData["email"]).toBe("ada@analytical.engine");
      expect(roundTrippedData["company"]).toBe("Babbage & Sons <UK>");
      expect(roundTrippedData["notes"]).toBe("Approved > 100%");
    });

    it("strips /XFA from hybrid AcroForm + XFA PDF, fills AcroForm fields, saves, and verifies cleanly in pdf-lib", async () => {
      const hybridDoc = await Effect.runPromise(
        Effect.gen(function* () {
          let doc = yield* Document.create({
            pages: [Document.LETTER_PAGE],
            metadata: { title: "Hybrid AcroForm + XFA" },
          });
          doc = yield* Form.createTextField(doc, {
            name: "fullName",
            pageIndex: 0,
            x: 72,
            y: 700,
            width: 240,
            height: 24,
            value: "Original Name",
          });
          doc = yield* Form.createCheckBox(doc, {
            name: "agreed",
            pageIndex: 0,
            x: 72,
            y: 660,
            width: 18,
            height: 18,
            checked: false,
          });
          return yield* attachXfaPacketArrayToHybridDoc(doc);
        }),
      );

      expect(Xfa.hasXfa(hybridDoc)).toBe(true);
      expect(Xfa.isXfaOnly(hybridDoc)).toBe(false);

      // Strip /XFA so viewers honor updated AcroForm /V values
      const stripped = Xfa.stripXfa(hybridDoc);
      expect(Xfa.hasXfa(stripped)).toBe(false);
      expect(Xfa.isXfaOnly(stripped)).toBe(false);

      // Fill AcroForm fields and save
      const filled = await Effect.runPromise(
        Form.fillFields(stripped, {
          fullName: "Grace Hopper",
          agreed: true,
        }),
      );
      const savedBytes = await Effect.runPromise(Document.save(filled));

      // Verify cleanly in pdf-lib
      const pdfLibDoc = await PDFDocument.load(savedBytes);
      expect(pdfLibDoc.getPageCount()).toBe(1);
      expect(pdfLibDoc.getTitle()).toBe("Hybrid AcroForm + XFA");

      const acroFormObj = pdfLibDoc.catalog.lookup(PDFName.of("AcroForm"));
      expect(acroFormObj).toBeInstanceOf(PDFDict);
      if (acroFormObj instanceof PDFDict) {
        expect(acroFormObj.get(PDFName.of("XFA"))).toBeUndefined();
      }

      const pdfLibForm = pdfLibDoc.getForm();
      expect(pdfLibForm.getTextField("fullName").getText()).toBe("Grace Hopper");
      expect(pdfLibForm.getCheckBox("agreed").isChecked()).toBe(true);
    });
  });
});
