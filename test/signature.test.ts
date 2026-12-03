import * as path from "node:path";
import { Clock, Effect, Layer } from "effect";
import { PDFDocument } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import * as Asn1 from "../src/Asn1.js";
import * as Document from "../src/Document.js";
import * as Signature from "../src/Signature.js";

const NODE_BUILTIN_PATTERN =
  /["']node:(fs|path|os|crypto|stream|zlib|buffer|http|https|net|tls|child_process|worker_threads|url|util)["']/;

const makeSamplePdf = async (): Promise<Uint8Array> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const doc = yield* Document.create({
        pages: [Document.LETTER_PAGE],
        metadata: {
          title: "Signed Contract",
          author: "effect-pdf",
        },
      });
      return yield* Document.save(doc);
    }),
  );

const generateEcdsaKeyAndCert = async (
  namedCurve: "P-256" | "P-384" = "P-256",
  commonName = "Alice ECDSA Signer",
): Promise<{ readonly keyPair: CryptoKeyPair; readonly certificateDer: Uint8Array }> => {
  const keyPair = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve }, true, [
    "sign",
    "verify",
  ]);
  const certificateDer = await Asn1.createSelfSignedCertificate({
    commonName,
    organization: "Effect PDF Test Org",
    country: "US",
    keyPair,
    digestAlgorithm: namedCurve === "P-384" ? "SHA-384" : "SHA-256",
  });
  return { keyPair, certificateDer };
};

const generateRsaKeyAndCert = async (
  commonName = "Bob RSA Signer",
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
    organization: "Effect PDF RSA Org",
    country: "US",
    keyPair,
    digestAlgorithm: "SHA-256",
  });
  return { keyPair, certificateDer };
};

describe("Asn1 DER encoder/decoder and X.509 helpers", () => {
  it("round-trips primitives, integers with MSB set, OIDs, times, sequences, sets, and context tags", () => {
    const fixedDate = new Date(Date.UTC(2026, 5, 15, 12, 30, 45));
    const futureDate = new Date(Date.UTC(2065, 0, 2, 3, 4, 5));

    // INTEGER with MSB set (0x80 and 0xff) must get leading 0x00 in DER
    const int128 = Asn1.derInteger(0x80);
    expect(Array.from(int128.content)).toEqual([0x00, 0x80]);
    expect(Asn1.decodeIntegerNumber(Asn1.decodeDer(Asn1.encodeDer(int128)))).toBe(128);

    const intBytesMsb = Asn1.derInteger(new Uint8Array([0xff, 0x01, 0x02]));
    expect(Array.from(intBytesMsb.content)).toEqual([0x00, 0xff, 0x01, 0x02]);
    expect(
      Array.from(Asn1.decodeIntegerBytes(Asn1.decodeDer(Asn1.encodeDer(intBytesMsb)))),
    ).toEqual([0xff, 0x01, 0x02]);

    const intZero = Asn1.derInteger(0);
    expect(Array.from(intZero.content)).toEqual([0x00]);
    expect(Asn1.decodeIntegerNumber(Asn1.decodeDer(Asn1.encodeDer(intZero)))).toBe(0);

    // OID round-trip
    for (const oid of [
      Asn1.OID.SHA256,
      Asn1.OID.CMS_SIGNED_DATA,
      Asn1.OID.ECDSA_WITH_SHA256,
      Asn1.OID.COMMON_NAME,
    ]) {
      const encoded = Asn1.encodeDer(Asn1.derOid(oid));
      const decoded = Asn1.decodeDer(encoded);
      expect(decoded.tag).toBe(Asn1.ASN1_TAG_OID);
      expect(Asn1.decodeOid(decoded.content)).toBe(oid);
    }

    // SET sorts children lexicographically by DER encoding
    const setNode = Asn1.derSet([
      Asn1.derUtf8String("zebra"),
      Asn1.derUtf8String("alpha"),
      Asn1.derInteger(5),
    ]);
    const decodedSet = Asn1.decodeDer(Asn1.encodeDer(setNode));
    expect(decodedSet.tag).toBe(Asn1.ASN1_TAG_SET);
    expect(decodedSet.children).toHaveLength(3);
    // INTEGER (tag 0x02) sorts before UTF8String (tag 0x0c), and "alpha" before "zebra"
    expect(decodedSet.children![0]!.tag).toBe(Asn1.ASN1_TAG_INTEGER);
    expect(Asn1.decodeAsn1String(decodedSet.children![1]!)).toBe("alpha");
    expect(Asn1.decodeAsn1String(decodedSet.children![2]!)).toBe("zebra");

    // Full SEQUENCE with mixed types + context tags + long-form length (> 127 bytes)
    const bigOctets = new Uint8Array(300).fill(0xab);
    const seq = Asn1.derSequence([
      Asn1.derBoolean(true),
      Asn1.derBitString(new Uint8Array([0xde, 0xad, 0xbe, 0xef]), 0),
      Asn1.derOctetString(bigOctets),
      Asn1.derNull(),
      Asn1.derPrintableString("US"),
      Asn1.derUtcTime(fixedDate),
      Asn1.derGeneralizedTime(futureDate),
      Asn1.derContext(0, new Uint8Array([0x01, 0x02])), // primitive 0x80
      Asn1.derContext(1, [Asn1.derInteger(42)]), // constructed 0xa1
    ]);

    const encodedSeq = Asn1.encodeDer(seq);
    const decodedSeq = Asn1.decodeDer(encodedSeq);
    expect(decodedSeq.tag).toBe(Asn1.ASN1_TAG_SEQUENCE);
    expect(decodedSeq.children).toHaveLength(9);
    expect(decodedSeq.children![0]!.content[0]).toBe(0xff);
    expect(decodedSeq.children![2]!.content.byteLength).toBe(300);
    expect(Asn1.decodeAsn1Time(decodedSeq.children![5]!).getTime()).toBe(fixedDate.getTime());
    expect(Asn1.decodeAsn1Time(decodedSeq.children![6]!).getTime()).toBe(futureDate.getTime());
    expect(decodedSeq.children![7]!.tag).toBe(0x80);
    expect(decodedSeq.children![7]!.constructed).toBe(false);
    expect(decodedSeq.children![8]!.tag).toBe(0xa1);
    expect(decodedSeq.children![8]!.constructed).toBe(true);
    expect(Asn1.decodeIntegerNumber(decodedSeq.children![8]!.children![0]!)).toBe(42);
  });

  it("round-trips ECDSA raw P1363 <-> DER signatures", () => {
    const raw = new Uint8Array(64);
    raw[0] = 0x80; // MSB set on r
    raw[31] = 0x11;
    raw[32] = 0x00; // leading zero on s
    raw[33] = 0x7f;
    raw[63] = 0x22;

    const der = Asn1.ecdsaRawToDer(raw);
    const roundTripped = Asn1.ecdsaDerToRaw(der, 32);
    expect(Array.from(roundTripped)).toEqual(Array.from(raw));
  });

  it("generates and parses self-signed ECDSA and RSA X.509 certificates", async () => {
    const ecdsa = await generateEcdsaKeyAndCert("P-256", "ECDSA Test Cert");
    const parsedEcdsa = Asn1.parseX509Certificate(ecdsa.certificateDer);
    expect(parsedEcdsa.version).toBe(3);
    expect(parsedEcdsa.commonName).toBe("ECDSA Test Cert");
    expect(parsedEcdsa.signatureAlgorithmOid).toBe(Asn1.OID.ECDSA_WITH_SHA256);
    expect(parsedEcdsa.subjectPublicKeyInfoDer.byteLength).toBeGreaterThan(30);
    expect(parsedEcdsa.tbsCertificateDer.byteLength).toBeGreaterThan(50);

    const rsa = await generateRsaKeyAndCert("RSA Test Cert");
    const parsedRsa = Asn1.parseX509Certificate(rsa.certificateDer);
    expect(parsedRsa.version).toBe(3);
    expect(parsedRsa.commonName).toBe("RSA Test Cert");
    expect(parsedRsa.signatureAlgorithmOid).toBe(Asn1.OID.SHA256_WITH_RSA);
  });
});

describe("PDF digital signatures (signPdf & verifySignatures)", () => {
  it("signs and verifies a PDF with ECDSA P-256 via PdfSigner Layer", async () => {
    const basePdf = await makeSamplePdf();
    const { keyPair, certificateDer } = await generateEcdsaKeyAndCert("P-256", "Alice ECDSA");

    const signerLayer = Signature.PdfSigner.layer(
      Signature.makeWebCryptoSigner({
        privateKey: keyPair.privateKey,
        certificateDer,
        digestAlgorithm: "SHA-256",
        signatureAlgorithm: "ECDSA",
      }),
    );

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        fieldName: "ApprovalSig",
        reason: "Approved for release",
        location: "San Francisco, CA",
      }).pipe(Effect.provide(signerLayer)),
    );

    expect(signedPdf.byteLength).toBeGreaterThan(basePdf.byteLength);

    const results = await Effect.runPromise(Signature.verifySignatures(signedPdf));
    expect(results).toHaveLength(1);
    const sig = results[0]!;
    expect(sig.valid).toBe(true);
    expect(sig.integrityValid).toBe(true);
    expect(sig.signatureValid).toBe(true);
    expect(sig.coversWholeDocument).toBe(true);
    expect(sig.fieldName).toBe("ApprovalSig");
    expect(sig.signerCommonName).toBe("Alice ECDSA");
    expect(sig.reason).toBe("Approved for release");
    expect(sig.location).toBe("San Francisco, CA");
    expect(sig.subFilter).toBe("adbe.pkcs7.detached");
    expect(sig.signingTime).toBeInstanceOf(Date);
    expect(sig.error).toBeUndefined();

    // Verify signed PDF loads cleanly in effect-pdf and pdf-lib
    const reloaded = await Effect.runPromise(Document.load(signedPdf));
    expect(reloaded.pages).toHaveLength(1);
    expect(reloaded.metadata.title).toBe("Signed Contract");

    const oracleDoc = await PDFDocument.load(signedPdf);
    expect(oracleDoc.getPageCount()).toBe(1);
    expect(oracleDoc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });

  it("signs and verifies a PDF with RSASSA-PKCS1-v1_5 (2048-bit) using direct options.signer", async () => {
    const basePdf = await makeSamplePdf();
    const { keyPair, certificateDer } = await generateRsaKeyAndCert("Bob RSA");

    const signer = Signature.makeWebCryptoSigner({
      privateKey: keyPair.privateKey,
      certificateDer,
      digestAlgorithm: "SHA-256",
      signatureAlgorithm: "RSASSA-PKCS1-v1_5",
    });

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer,
        reason: "RSA Approval",
        subFilter: "ETSI.CAdES.detached",
      }),
    );

    const results = await Effect.runPromise(Signature.verifySignatures(signedPdf));
    expect(results).toHaveLength(1);
    const sig = results[0]!;
    expect(sig.valid).toBe(true);
    expect(sig.integrityValid).toBe(true);
    expect(sig.signatureValid).toBe(true);
    expect(sig.coversWholeDocument).toBe(true);
    expect(sig.signerCommonName).toBe("Bob RSA");
    expect(sig.subFilter).toBe("ETSI.CAdES.detached");
    expect(sig.reason).toBe("RSA Approval");

    const oracleDoc = await PDFDocument.load(signedPdf);
    expect(oracleDoc.getPageCount()).toBe(1);
  });

  it("uses Effect Clock for deterministic signing timestamps", async () => {
    const basePdf = await makeSamplePdf();
    const { keyPair, certificateDer } = await generateEcdsaKeyAndCert("P-256", "Clock Signer");

    const fixedTimestampMs = Date.UTC(2026, 2, 14, 9, 26, 53);
    const fixedTimestampNs = BigInt(fixedTimestampMs) * 1_000_000n;
    const customClockLayer = Layer.succeed(Clock.Clock, {
      currentTimeMillisUnsafe: () => fixedTimestampMs,
      currentTimeMillis: Effect.succeed(fixedTimestampMs),
      currentTimeNanosUnsafe: () => fixedTimestampNs,
      currentTimeNanos: Effect.succeed(fixedTimestampNs),
      monotonicTimeNanosUnsafe: () => fixedTimestampNs,
      monotonicTimeNanos: Effect.succeed(fixedTimestampNs),
      sleep: () => Effect.void,
    });

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: keyPair.privateKey,
          certificateDer,
        }),
      }).pipe(Effect.provide(customClockLayer)),
    );

    const results = await Effect.runPromise(Signature.verifySignatures(signedPdf));
    expect(results).toHaveLength(1);
    expect(results[0]!.valid).toBe(true);
    expect(results[0]!.signingTime?.getTime()).toBe(fixedTimestampMs);
  });

  it("detects tampering when a single byte inside signed content is flipped", async () => {
    const basePdf = await makeSamplePdf();
    const { keyPair, certificateDer } = await generateEcdsaKeyAndCert("P-256", "Tamper Test");

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: keyPair.privateKey,
          certificateDer,
        }),
      }),
    );

    // Flip 1 byte in the PDF title string inside the signed byte range
    const tampered = new Uint8Array(signedPdf);
    const titleNeedle = new TextEncoder().encode("Signed Contract");
    let titleOffset = -1;
    for (let i = 0; i <= tampered.byteLength - titleNeedle.byteLength; i++) {
      let match = true;
      for (let j = 0; j < titleNeedle.byteLength; j++) {
        if (tampered[i + j] !== titleNeedle[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        titleOffset = i;
        break;
      }
    }
    expect(titleOffset).toBeGreaterThan(0);
    tampered[titleOffset] = tampered[titleOffset]! ^ 0x01;

    const results = await Effect.runPromise(Signature.verifySignatures(tampered));
    expect(results).toHaveLength(1);
    expect(results[0]!.valid).toBe(false);
    expect(results[0]!.integrityValid).toBe(false);
    expect(results[0]!.coversWholeDocument).toBe(true);
    expect(results[0]!.error).toBeDefined();
  });

  it("detects unauthorized trailing bytes appended after %%EOF", async () => {
    const basePdf = await makeSamplePdf();
    const { keyPair, certificateDer } = await generateEcdsaKeyAndCert("P-256", "Trailing Test");

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: keyPair.privateKey,
          certificateDer,
        }),
      }),
    );

    const trailing = new TextEncoder().encode("\n% unauthorized trailing comment\n");
    const appended = new Uint8Array(signedPdf.byteLength + trailing.byteLength);
    appended.set(signedPdf, 0);
    appended.set(trailing, signedPdf.byteLength);

    const results = await Effect.runPromise(Signature.verifySignatures(appended));
    expect(results).toHaveLength(1);
    expect(results[0]!.valid).toBe(false);
    expect(results[0]!.coversWholeDocument).toBe(false);
    expect(results[0]!.integrityValid).toBe(true);
    expect(results[0]!.signatureValid).toBe(true);
  });

  it("supports pluggable mock PdfSigner and PdfSignatureVerifier layers (KMS/HSM pattern)", async () => {
    const basePdf = await makeSamplePdf();
    const { certificateDer } = await generateRsaKeyAndCert("Mock KMS Signer");

    const mockSignatureBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe]);
    let signedPayloadLength = 0;

    const mockSignerLayer = Signature.PdfSigner.layer({
      certificateDer,
      digestAlgorithm: "SHA-256",
      signatureAlgorithm: "RSASSA-PKCS1-v1_5",
      sign: (payload) =>
        Effect.sync(() => {
          signedPayloadLength = payload.byteLength;
          return mockSignatureBytes;
        }),
    });

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, { fieldName: "KmsSig" }).pipe(Effect.provide(mockSignerLayer)),
    );
    expect(signedPayloadLength).toBeGreaterThan(0);

    let verifiedSignature: Uint8Array | undefined;
    const mockVerifierLayer = Signature.PdfSignatureVerifier.layer({
      verify: (opts) =>
        Effect.sync(() => {
          verifiedSignature = opts.signature;
          return (
            opts.digestAlgorithm === "SHA-256" &&
            opts.signatureAlgorithm === "RSASSA-PKCS1-v1_5" &&
            opts.signature.byteLength === mockSignatureBytes.byteLength &&
            opts.signature.every((b, idx) => b === mockSignatureBytes[idx])
          );
        }),
    });

    const passResults = await Effect.runPromise(
      Signature.verifySignatures(signedPdf).pipe(Effect.provide(mockVerifierLayer)),
    );
    expect(passResults).toHaveLength(1);
    expect(passResults[0]!.valid).toBe(true);
    expect(passResults[0]!.signatureValid).toBe(true);
    expect(passResults[0]!.signerCommonName).toBe("Mock KMS Signer");
    expect(verifiedSignature).toBeDefined();

    // Failing verifier returns signatureValid: false
    const rejectVerifierLayer = Signature.PdfSignatureVerifier.layer({
      verify: () => Effect.succeed(false),
    });
    const failResults = await Effect.runPromise(
      Signature.verifySignatures(signedPdf).pipe(Effect.provide(rejectVerifierLayer)),
    );
    expect(failResults).toHaveLength(1);
    expect(failResults[0]!.valid).toBe(false);
    expect(failResults[0]!.integrityValid).toBe(true);
    expect(failResults[0]!.signatureValid).toBe(false);
  });

  it("returns empty array for unsigned PDFs and fails with PdfSignatureError if placeholderBytes is too small", async () => {
    const basePdf = await makeSamplePdf();
    const unsignedResults = await Effect.runPromise(Signature.verifySignatures(basePdf));
    expect(unsignedResults).toEqual([]);

    const { keyPair, certificateDer } = await generateEcdsaKeyAndCert("P-256", "Small Slot");
    const exit = await Effect.runPromiseExit(
      Signature.signPdf(basePdf, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: keyPair.privateKey,
          certificateDer,
        }),
        placeholderBytes: 128,
      }),
    );
    expect(exit._tag).toBe("Failure");
  });

  it("signs and verifies ECDSA P-384 with SHA-384 and supports sequential multi-signing", async () => {
    const basePdf = await makeSamplePdf();
    const p384 = await generateEcdsaKeyAndCert("P-384", "P384 First Signer");
    const p256 = await generateEcdsaKeyAndCert("P-256", "P256 Counter Signer");

    const onceSigned = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: p384.keyPair.privateKey,
          certificateDer: p384.certificateDer,
          digestAlgorithm: "SHA-384",
          signatureAlgorithm: "ECDSA",
        }),
        reason: "First signature",
      }),
    );

    const firstCheck = await Effect.runPromise(Signature.verifySignatures(onceSigned));
    expect(firstCheck).toHaveLength(1);
    expect(firstCheck[0]!.valid).toBe(true);
    expect(firstCheck[0]!.fieldName).toBe("Signature1");

    const twiceSigned = await Effect.runPromise(
      Signature.signPdf(onceSigned, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: p256.keyPair.privateKey,
          certificateDer: p256.certificateDer,
          digestAlgorithm: "SHA-256",
          signatureAlgorithm: "ECDSA",
        }),
        reason: "Counter signature",
      }),
    );

    const secondCheck = await Effect.runPromise(Signature.verifySignatures(twiceSigned));
    expect(secondCheck).toHaveLength(2);
    const sig1 = secondCheck.find((r) => r.fieldName === "Signature1")!;
    const sig2 = secondCheck.find((r) => r.fieldName === "Signature2")!;
    expect(sig1.integrityValid).toBe(true);
    expect(sig1.signatureValid).toBe(true);
    expect(sig1.coversWholeDocument).toBe(false);
    expect(sig2.valid).toBe(true);
    expect(sig2.integrityValid).toBe(true);
    expect(sig2.signatureValid).toBe(true);
    expect(sig2.coversWholeDocument).toBe(true);
    expect(sig2.signerCommonName).toBe("P256 Counter Signer");
  });

  it("rejects CMS SignedData with signedAttrs missing messageDigest and returns typed PdfSignatureError from parseCmsSignedData", async () => {
    // parseCmsSignedData returns typed PdfSignatureError on malformed input
    const badExit = await Effect.runPromise(
      Effect.result(Signature.parseCmsSignedData(new Uint8Array([0x01, 0x02]))),
    );
    expect(badExit._tag).toBe("Failure");
    if (badExit._tag === "Failure") {
      expect(badExit.failure._tag).toBe("PdfSignatureError");
    }

    // Build a PDF signed with a CMS whose signedAttrs omits messageDigest (RFC 5652 §5.3 violation)
    const basePdf = await makeSamplePdf();
    const { keyPair, certificateDer } = await generateEcdsaKeyAndCert("P-256", "NoDigest Signer");
    const parsedCert = Asn1.parseX509Certificate(certificateDer);

    const signedPdf = await Effect.runPromise(
      Signature.signPdf(basePdf, {
        signer: Signature.makeWebCryptoSigner({
          privateKey: keyPair.privateKey,
          certificateDer,
        }),
      }),
    );

    // Construct a validly signed CMS whose signedAttrs only has contentType (no messageDigest)
    const signedAttrsSet = Asn1.derSet([
      Asn1.derSequence([
        Asn1.derOid(Asn1.OID.CONTENT_TYPE),
        Asn1.derSet([Asn1.derOid(Asn1.OID.CMS_DATA)]),
      ]),
    ]);
    const signedAttrsSetDer = Asn1.encodeDer(signedAttrsSet);
    const rawSig = new Uint8Array(
      await globalThis.crypto.subtle.sign(
        { name: "ECDSA", hash: { name: "SHA-256" } },
        keyPair.privateKey,
        new Uint8Array(signedAttrsSetDer),
      ),
    );
    const derSig = Asn1.ecdsaRawToDer(rawSig);
    const digestAlgNode = Asn1.derSequence([Asn1.derOid(Asn1.OID.SHA256), Asn1.derNull()]);
    const signerInfo = Asn1.derSequence([
      Asn1.derInteger(1),
      Asn1.derSequence([
        Asn1.decodeDer(parsedCert.issuerDer),
        Asn1.derInteger(parsedCert.serialNumber),
      ]),
      digestAlgNode,
      Asn1.derContext(0, signedAttrsSet.children ?? []),
      Asn1.derSequence([Asn1.derOid(Asn1.OID.ECDSA_WITH_SHA256)]),
      Asn1.derOctetString(derSig),
    ]);
    const craftedCms = Asn1.encodeDer(
      Asn1.derSequence([
        Asn1.derOid(Asn1.OID.CMS_SIGNED_DATA),
        Asn1.derContext(0, [
          Asn1.derSequence([
            Asn1.derInteger(1),
            Asn1.derSet([digestAlgNode]),
            Asn1.derSequence([Asn1.derOid(Asn1.OID.CMS_DATA)]),
            Asn1.derContext(0, [Asn1.decodeDer(certificateDer)]),
            Asn1.derSet([signerInfo]),
          ]),
        ]),
      ]),
    );

    // Splice craftedCms hex into the /Contents <...> slot of signedPdf
    const patched = new Uint8Array(signedPdf);
    const marker = new TextEncoder().encode("/Contents <");
    let contentsStart = -1;
    for (let i = 0; i <= patched.byteLength - marker.byteLength; i++) {
      let ok = true;
      for (let j = 0; j < marker.byteLength; j++) {
        if (patched[i + j] !== marker[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        contentsStart = i + marker.byteLength;
        break;
      }
    }
    expect(contentsStart).toBeGreaterThan(0);
    let contentsEnd = contentsStart;
    while (contentsEnd < patched.byteLength && patched[contentsEnd] !== 0x3e) {
      patched[contentsEnd] = 0x30; // zero-fill
      contentsEnd += 1;
    }
    const hexChars = "0123456789ABCDEF";
    for (let i = 0; i < craftedCms.byteLength; i++) {
      const b = craftedCms[i]!;
      patched[contentsStart + i * 2] = hexChars.charCodeAt((b >> 4) & 0x0f);
      patched[contentsStart + i * 2 + 1] = hexChars.charCodeAt(b & 0x0f);
    }

    const results = await Effect.runPromise(Signature.verifySignatures(patched));
    expect(results).toHaveLength(1);
    expect(results[0]!.signatureValid).toBe(true);
    expect(results[0]!.integrityValid).toBe(false);
    expect(results[0]!.valid).toBe(false);
  });

  it("bundles src/Asn1.ts and src/Signature.ts for browser with zero Node built-ins", async () => {
    for (const relPath of ["src/Asn1.ts", "src/Signature.ts"]) {
      const warnings: Array<string> = [];
      const bundle = await rolldown({
        input: path.resolve(relPath),
        platform: "browser",
        external: [/^effect(\/.*)?$/],
        onwarn: (warning) => {
          warnings.push(warning.message);
        },
      });
      try {
        const { output } = await bundle.generate({ format: "esm" });
        expect(warnings, `rolldown warnings for ${relPath}`).toEqual([]);
        const chunks = output.filter((item) => item.type === "chunk");
        expect(chunks).toHaveLength(1);

        const chunk = chunks[0]!;
        const nodeInputs = chunk.moduleIds.filter((input) => input.startsWith("node:"));
        expect(nodeInputs, `Node built-in inputs for ${relPath}`).toEqual([]);
        const nodeImports = chunk.imports.filter((imp) => imp.startsWith("node:"));
        expect(nodeImports, `Node built-in imports for ${relPath}`).toEqual([]);

        expect(chunk.code, `Node built-in reference in bundle for ${relPath}`).not.toMatch(
          NODE_BUILTIN_PATTERN,
        );
        expect(chunk.code, `Buffer usage in bundle for ${relPath}`).not.toMatch(/\bBuffer\./);
      } finally {
        await bundle.close();
      }
    }
  });
});
