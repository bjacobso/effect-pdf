import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import * as Pdf from "../src/index.js";
import { NodeCryptoLive } from "../src/node.js";
import type { EncryptionAlgorithm } from "../src/Security.js";

const ALGORITHMS: ReadonlyArray<EncryptionAlgorithm> = ["RC4-40", "RC4-128", "AES-128", "AES-256"];

describe("Wave 1 integration", () => {
  it("exports Asn1, Crypto, Security, Signature, and Xfa from index with canonical PdfSignatureError", () => {
    expect(Pdf.Asn1).toBeDefined();
    expect(Pdf.Crypto).toBeDefined();
    expect(Pdf.Security).toBeDefined();
    expect(Pdf.Signature).toBeDefined();
    expect(Pdf.Xfa).toBeDefined();
    expect(Pdf.Signature.PdfSignatureError).toBe(Pdf.Diagnostic.PdfSignatureError);

    const err = new Pdf.Signature.PdfSignatureError({ message: "bad sig" });
    expect(err).toBeInstanceOf(Pdf.Diagnostic.PdfSignatureError);
    expect(err._tag).toBe("PdfSignatureError");
  });

  describe("Document.save + Document.load encryption round-trip", () => {
    for (const algorithm of ALGORITHMS) {
      it(`round-trips ${algorithm} with user/owner passwords, rejects wrong password, and supports ignoreEncryption`, async () => {
        const doc = await Effect.runPromise(
          Pdf.Document.create({
            pages: [{ width: 612, height: 792 }],
            metadata: { title: `Encrypted ${algorithm}`, author: "Alice" },
          }),
        );

        const encryptedBytes = await Effect.runPromise(
          Pdf.Document.save(doc, {
            encryption: {
              algorithm,
              userPassword: "user-secret",
              ownerPassword: "owner-secret",
              permissions: { print: true, modify: false, copy: false },
            },
          }),
        );

        // User password succeeds and decrypts metadata
        const loadedUser = await Effect.runPromise(
          Pdf.Document.load(encryptedBytes, { password: "user-secret" }),
        );
        expect(loadedUser.pages).toHaveLength(1);
        expect(loadedUser.metadata.title).toBe(`Encrypted ${algorithm}`);
        expect(loadedUser.metadata.author).toBe("Alice");

        // Owner password succeeds
        const loadedOwner = await Effect.runPromise(
          Pdf.Document.load(encryptedBytes, { password: "owner-secret" }),
        );
        expect(loadedOwner.metadata.title).toBe(`Encrypted ${algorithm}`);

        // Missing or wrong password fails with PdfEncryptedError preserving filter/V/R
        const wrongErr = await Effect.runPromise(
          Effect.flip(Pdf.Document.load(encryptedBytes, { password: "wrong" })),
        );
        expect(wrongErr._tag).toBe("PdfEncryptedError");
        if (wrongErr._tag === "PdfEncryptedError") {
          expect(wrongErr.filter).toBe("Standard");
          expect(wrongErr.version).toBeDefined();
          expect(wrongErr.revision).toBeDefined();
        }

        // ignoreEncryption allows structural load (e.g. page count) without password
        const structural = await Effect.runPromise(
          Pdf.Document.load(encryptedBytes, { ignoreEncryption: true }),
        );
        expect(structural.pages).toHaveLength(1);
      });
    }

    it("auto-decrypts owner-only (permissions-only) PDFs with empty user password when no password is provided", async () => {
      const doc = await Effect.runPromise(
        Pdf.Document.create({
          metadata: { title: "Permissions Only" },
        }),
      );

      const encryptedBytes = await Effect.runPromise(
        Pdf.Document.save(doc, {
          encryption: {
            algorithm: "AES-256",
            ownerPassword: "owner-only-password",
            permissions: { print: true, modify: false },
          },
        }),
      );

      // No password option passed -> automatically tries empty user password ""
      const loaded = await Effect.runPromise(Pdf.Document.load(encryptedBytes));
      expect(loaded.metadata.title).toBe("Permissions Only");
      expect(loaded.pages).toHaveLength(1);
    });
  });

  it("Document.load accepts ArrayBuffer input", async () => {
    const doc = await Effect.runPromise(
      Pdf.Document.create({ metadata: { title: "ArrayBuffer Test" } }),
    );
    const bytes = await Effect.runPromise(Pdf.Document.save(doc));
    const arrayBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(arrayBuffer).set(bytes);

    const loaded = await Effect.runPromise(Pdf.Document.load(arrayBuffer));
    expect(loaded.metadata.title).toBe("ArrayBuffer Test");
    expect(loaded.pages).toHaveLength(1);
  });

  it("Document.removeUsageRights deletes /Perms from catalog (direct and pipeable)", async () => {
    const base = await Effect.runPromise(Pdf.Document.create());
    const catalog = Pdf.Document.getCatalog(base)!;
    const entries = new Map(catalog.entries);
    entries.set("Perms", Pdf.PdfObject.pdfDict([["UR3", Pdf.PdfObject.pdfDict([])]]));
    const withPerms = Pdf.Document.setObject(base, base.catalogRef, Pdf.PdfObject.pdfDict(entries));

    expect(Pdf.Document.getCatalog(withPerms)?.entries.has("Perms")).toBe(true);

    const strippedDirect = Pdf.Document.removeUsageRights(withPerms);
    expect(Pdf.Document.getCatalog(strippedDirect)?.entries.has("Perms")).toBe(false);

    const strippedPiped = withPerms.pipe(Pdf.Document.removeUsageRights);
    expect(Pdf.Document.getCatalog(strippedPiped)?.entries.has("Perms")).toBe(false);

    // No-op when /Perms is absent
    expect(Pdf.Document.removeUsageRights(base)).toBe(base);
  });

  it("NodeCryptoLive interoperates with WebCrypto across all 4 encryption algorithms", async () => {
    const doc = await Effect.runPromise(
      Pdf.Document.create({ metadata: { title: "NodeCrypto Interop" } }),
    );

    for (const algorithm of ALGORITHMS) {
      // Encrypt with NodeCryptoLive, decrypt with default WebCrypto
      const encByNode = await Effect.runPromise(
        Pdf.Document.save(doc, {
          encryption: { algorithm, userPassword: "pw" },
        }).pipe(Effect.provide(NodeCryptoLive)),
      );
      const decByWeb = await Effect.runPromise(Pdf.Document.load(encByNode, { password: "pw" }));
      expect(decByWeb.metadata.title).toBe("NodeCrypto Interop");

      // Encrypt with default WebCrypto, decrypt with NodeCryptoLive
      const encByWeb = await Effect.runPromise(
        Pdf.Document.save(doc, {
          encryption: { algorithm, userPassword: "pw" },
        }),
      );
      const decByNode = await Effect.runPromise(
        Pdf.Document.load(encByWeb, { password: "pw" }).pipe(Effect.provide(NodeCryptoLive)),
      );
      expect(decByNode.metadata.title).toBe("NodeCrypto Interop");
    }
  });
});
