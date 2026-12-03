import * as path from "node:path";
import { Effect } from "effect";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { PdfCrypto, getCrypto, withCrypto } from "../src/Crypto.js";
import { PdfEncryptedError } from "../src/Diagnostic.js";
import {
  type PdfDict,
  type PdfHexString,
  type PdfStream,
  type PdfString,
  pdfArray,
  pdfBool,
  pdfDict,
  pdfHexString,
  pdfName,
  pdfNull,
  pdfNumber,
  pdfRef,
  pdfStream,
  pdfString,
} from "../src/Object.js";
import {
  DEFAULT_PERMISSIONS,
  type EncryptionAlgorithm,
  type PdfPermissions,
  authenticateEncryptDict,
  createSecurityContext,
  decodePermissions,
  decryptBytes,
  decryptPdfObject,
  encodePermissions,
  encryptBytes,
  encryptPdfObject,
} from "../src/Security.js";

const encoder = new TextEncoder();

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

const fromHex = (hex: string): Uint8Array => {
  const clean = hex.replace(/\s+/g, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
};

const makeDeterministicRandom = (seed = 1) => {
  let counter = seed;
  return (length: number): Effect.Effect<Uint8Array, PdfEncryptedError> =>
    Effect.sync(() => {
      const out = new Uint8Array(length);
      for (let i = 0; i < length; i++) {
        out[i] = (counter++ * 31 + 17) & 0xff;
      }
      return out;
    });
};

describe("PdfCrypto", () => {
  describe("RFC 1321 MD5 test vectors", () => {
    const vectors: ReadonlyArray<readonly [string, string]> = [
      ["", "d41d8cd98f00b204e9800998ecf8427e"],
      ["a", "0cc175b9c0f1b6a831c399e269772661"],
      ["abc", "900150983cd24fb0d6963f7d28e17f72"],
      ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
      ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
      [
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
        "d174ab98d277d9f5a5611c2c9f419d9f",
      ],
      [
        "12345678901234567890123456789012345678901234567890123456789012345678901234567890",
        "57edf4a22be3c955ac49da2e2107b67a",
      ],
    ];

    for (const [input, expected] of vectors) {
      it(`computes MD5 for "${input.slice(0, 24)}${input.length > 24 ? "..." : ""}"`, async () => {
        const digest = await Effect.runPromise(
          Effect.flatMap(getCrypto, (c) => c.md5(encoder.encode(input))),
        );
        expect(toHex(digest)).toBe(expected);
      });
    }
  });

  describe("RFC 6229 RC4 test vectors", () => {
    it("matches RFC 6229 40-bit keystream vector", async () => {
      // RFC 6229 Section 2: 40-bit key = 0x0102030405, first 16 bytes of keystream
      const key = fromHex("0102030405");
      const zeros = new Uint8Array(16);
      const keystream = await Effect.runPromise(
        Effect.flatMap(getCrypto, (c) => c.rc4(key, zeros)),
      );
      expect(toHex(keystream)).toBe("b2396305f03dc027ccc3524a0a1118a8");
    });

    it("matches RFC 6229 128-bit keystream vector", async () => {
      // RFC 6229 Section 2: 128-bit key = 0x0102030405060708090a0b0c0d0e0f10
      const key = fromHex("0102030405060708090a0b0c0d0e0f10");
      const zeros = new Uint8Array(16);
      const keystream = await Effect.runPromise(
        Effect.flatMap(getCrypto, (c) => c.rc4(key, zeros)),
      );
      expect(toHex(keystream)).toBe("9ac7cc9a609d1ef7b2932899cde41b97");
    });

    it("round-trips arbitrary payload with RC4", async () => {
      const key = encoder.encode("secret-key");
      const plaintext = encoder.encode("Hello RC4 world!");
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const crypto = yield* getCrypto;
          const ct = yield* crypto.rc4(key, plaintext);
          expect(ct).not.toEqual(plaintext);
          return yield* crypto.rc4(key, ct);
        }),
      );
      expect(result).toEqual(plaintext);
    });

    it("fails with PdfEncryptedError on empty RC4 key", async () => {
      const err = await Effect.runPromise(
        Effect.flip(
          Effect.flatMap(getCrypto, (c) => c.rc4(new Uint8Array(0), encoder.encode("a"))),
        ),
      );
      expect(err).toBeInstanceOf(PdfEncryptedError);
    });
  });

  describe("WebCrypto SHA, AES-CBC, AES-ECB, and layer overrides", () => {
    it("computes SHA-256, SHA-384, and SHA-512 known digests", async () => {
      const data = encoder.encode("abc");
      const [h256, h384, h512] = await Effect.runPromise(
        Effect.gen(function* () {
          const crypto = yield* getCrypto;
          return [
            yield* crypto.sha256(data),
            yield* crypto.sha384(data),
            yield* crypto.sha512(data),
          ] as const;
        }),
      );
      expect(toHex(h256)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
      expect(toHex(h384)).toBe(
        "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
      );
      expect(toHex(h512)).toBe(
        "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
      );
    });

    it("round-trips AES-128-CBC and AES-256-CBC with and without padding", async () => {
      const iv = fromHex("000102030405060708090a0b0c0d0e0f");
      const key128 = fromHex("2b7e151628aed2a6abf7158809cf4f3c");
      const key256 = fromHex("603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4");
      const unaligned = encoder.encode("Unaligned message!");
      const aligned32 = fromHex("6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51");

      await Effect.runPromise(
        Effect.gen(function* () {
          const crypto = yield* getCrypto;

          // Padded AES-128
          const ct1 = yield* crypto.aesCbcEncrypt(key128, iv, unaligned, true);
          expect(ct1.byteLength).toBe(32);
          const pt1 = yield* crypto.aesCbcDecrypt(key128, iv, ct1, true);
          expect(pt1).toEqual(unaligned);

          // Unpadded AES-128 (32 bytes -> 32 bytes)
          const ct2 = yield* crypto.aesCbcEncrypt(key128, iv, aligned32, false);
          expect(ct2.byteLength).toBe(32);
          const pt2 = yield* crypto.aesCbcDecrypt(key128, iv, ct2, false);
          expect(pt2).toEqual(aligned32);

          // Unpadded AES-256 (32 bytes -> 32 bytes)
          const ct3 = yield* crypto.aesCbcEncrypt(key256, iv, aligned32, false);
          expect(ct3.byteLength).toBe(32);
          const pt3 = yield* crypto.aesCbcDecrypt(key256, iv, ct3, false);
          expect(pt3).toEqual(aligned32);

          // AES-ECB matches NIST FIPS 197 Appendix B test vector
          const ecbPt = fromHex("3243f6a8885a308d313198a2e0370734");
          const ecbCt = yield* crypto.aesEcbEncrypt(key128, ecbPt);
          expect(toHex(ecbCt)).toBe("3925841d02dc09fbdc118597196a0b32");

          // Multi-block AES-ECB encrypts each block independently
          const twoBlocks = new Uint8Array(32);
          twoBlocks.set(ecbPt, 0);
          twoBlocks.set(ecbPt, 16);
          const twoBlocksCt = yield* crypto.aesEcbEncrypt(key128, twoBlocks);
          expect(toHex(twoBlocksCt.subarray(0, 16))).toBe("3925841d02dc09fbdc118597196a0b32");
          expect(toHex(twoBlocksCt.subarray(16, 32))).toBe("3925841d02dc09fbdc118597196a0b32");
        }),
      );
    });

    it("supports PdfCrypto.Default, PdfCrypto.layer overrides, and withCrypto", async () => {
      const customLayer = PdfCrypto.layer({
        randomBytes: (len) => Effect.succeed(new Uint8Array(len).fill(0xab)),
      });

      const overridden = await Effect.runPromise(
        Effect.provide(
          Effect.flatMap(getCrypto, (c) => c.randomBytes(8)),
          customLayer,
        ),
      );
      expect(overridden).toEqual(new Uint8Array(8).fill(0xab));

      // Non-overridden methods still delegate to WebCrypto
      const digest = await Effect.runPromise(
        Effect.provide(
          Effect.flatMap(getCrypto, (c) => c.sha256(encoder.encode("abc"))),
          customLayer,
        ),
      );
      expect(toHex(digest)).toBe(
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );

      // Default layer works
      const defaultRand = await Effect.runPromise(
        Effect.provide(
          Effect.flatMap(PdfCrypto, (c) => c.randomBytes(16)),
          PdfCrypto.Default,
        ),
      );
      expect(defaultRand.byteLength).toBe(16);

      // withCrypto helper works in pipeable and data-first forms
      const piped = await Effect.runPromise(
        Effect.flatMap(getCrypto, (c) => c.randomBytes(4)).pipe(
          withCrypto({ randomBytes: (n) => Effect.succeed(new Uint8Array(n).fill(0x42)) }),
        ),
      );
      expect(piped).toEqual(new Uint8Array([0x42, 0x42, 0x42, 0x42]));
    });
  });
});

describe("Security", () => {
  describe("permissions bitflags", () => {
    it("encodes all-allowed permissions as -4 and all-denied as -3904", () => {
      expect(encodePermissions()).toBe(-4);
      expect(encodePermissions(DEFAULT_PERMISSIONS)).toBe(-4);
      expect(decodePermissions(-4)).toEqual(DEFAULT_PERMISSIONS);

      const allDenied: PdfPermissions = {
        print: false,
        modify: false,
        copy: false,
        annotate: false,
        fillForms: false,
        extractAccessibility: false,
        assemble: false,
        printHighRes: false,
      };
      expect(encodePermissions(allDenied)).toBe(-3904);
      expect(decodePermissions(-3904)).toEqual(allDenied);
    });

    it("round-trips each individual permission bit independently", () => {
      const keys: ReadonlyArray<keyof PdfPermissions> = [
        "print",
        "modify",
        "copy",
        "annotate",
        "fillForms",
        "extractAccessibility",
        "assemble",
        "printHighRes",
      ];
      for (const key of keys) {
        const onlyOne: PdfPermissions = {
          print: false,
          modify: false,
          copy: false,
          annotate: false,
          fillForms: false,
          extractAccessibility: false,
          assemble: false,
          printHighRes: false,
          [key]: true,
        };
        const encoded = encodePermissions(onlyOne);
        expect(decodePermissions(encoded)).toEqual(onlyOne);
      }
    });
  });

  describe("Standard Security Handler round-trips (all 4 algorithms)", () => {
    const algorithms: ReadonlyArray<{
      readonly algorithm: EncryptionAlgorithm;
      readonly expectedV: number;
      readonly expectedR: number;
    }> = [
      { algorithm: "RC4-40", expectedV: 1, expectedR: 2 },
      { algorithm: "RC4-128", expectedV: 2, expectedR: 3 },
      { algorithm: "AES-128", expectedV: 4, expectedR: 4 },
      { algorithm: "AES-256", expectedV: 5, expectedR: 6 },
    ];

    const fileId = fromHex("0123456789abcdef0123456789abcdef");

    for (const { algorithm, expectedV, expectedR } of algorithms) {
      describe(algorithm, () => {
        it("authenticates user password, owner password, and rejects wrong password", async () => {
          const customPerms: Partial<PdfPermissions> = {
            print: true,
            modify: false,
            copy: false,
            annotate: true,
            fillForms: true,
            extractAccessibility: true,
            assemble: false,
            printHighRes: false,
          };

          const created = await Effect.runPromise(
            createSecurityContext(
              {
                algorithm,
                userPassword: "user-secret",
                ownerPassword: "owner-secret",
                permissions: customPerms,
              },
              fileId,
            ),
          );

          expect(created.algorithm).toBe(algorithm);
          expect(created.version).toBe(expectedV);
          expect(created.revision).toBe(expectedR);
          expect(created.permissions).toEqual(customPerms);

          // Authenticate with user password
          const authUser = await Effect.runPromise(
            authenticateEncryptDict(created.encryptDict, fileId, "user-secret"),
          );
          expect(authUser.algorithm).toBe(algorithm);
          expect(authUser.fileKey).toEqual(created.fileKey);
          expect(authUser.permissions).toEqual(customPerms);

          // Authenticate with owner password
          const authOwner = await Effect.runPromise(
            authenticateEncryptDict(created.encryptDict, fileId, "owner-secret"),
          );
          expect(authOwner.algorithm).toBe(algorithm);
          expect(authOwner.fileKey).toEqual(created.fileKey);

          // Wrong password fails with PdfEncryptedError
          const err = await Effect.runPromise(
            Effect.flip(authenticateEncryptDict(created.encryptDict, fileId, "wrong-password")),
          );
          expect(err).toBeInstanceOf(PdfEncryptedError);
          expect(err.filter).toBe("Standard");
          expect(err.version).toBe(expectedV);
          expect(err.revision).toBe(expectedR);
        });

        it("supports empty user password (omitted password defaults to empty string)", async () => {
          const created = await Effect.runPromise(
            createSecurityContext(
              {
                algorithm,
                ownerPassword: "owner-only",
              },
              fileId,
            ),
          );

          const authEmpty = await Effect.runPromise(
            authenticateEncryptDict(created.encryptDict, fileId),
          );
          expect(authEmpty.fileKey).toEqual(created.fileKey);

          const authOwner = await Effect.runPromise(
            authenticateEncryptDict(created.encryptDict, fileId, "owner-only"),
          );
          expect(authOwner.fileKey).toEqual(created.fileKey);
        });

        it("round-trips encryptPdfObject and decryptPdfObject on nested objects and streams", async () => {
          const ctx = await Effect.runPromise(
            createSecurityContext(
              {
                algorithm,
                userPassword: "pw",
                ownerPassword: "opw",
              },
              fileId,
            ),
          );
          const authCtx = await Effect.runPromise(
            authenticateEncryptDict(ctx.encryptDict, fileId, "pw"),
          );

          const originalDict = pdfDict([
            ["Title", pdfString("Confidential Report")],
            ["Unicode", pdfString("Hello 世界 📄")],
            ["RawHex", pdfHexString(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))],
            ["Count", pdfNumber(42)],
            ["Flag", pdfBool(true)],
            ["Type", pdfName("Catalog")],
            ["Empty", pdfNull()],
            ["Pages", pdfRef(2, 0)],
            [
              "Nested",
              pdfArray([
                pdfString("item-1"),
                pdfHexString(new Uint8Array([1, 2, 3])),
                pdfDict([["Inner", pdfString("nested-secret")]]),
              ]),
            ],
            ["Encrypt", ctx.encryptDict],
          ]);

          const encryptedDictObj = (await Effect.runPromise(
            encryptPdfObject(ctx, 7, 0, originalDict),
          )) as PdfDict;

          // Strings & hex strings must actually be encrypted (changed)
          expect((encryptedDictObj.entries.get("Title") as PdfString).value).not.toBe(
            "Confidential Report",
          );
          expect((encryptedDictObj.entries.get("RawHex") as PdfHexString).bytes).not.toEqual(
            new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
          );
          // /Encrypt entry must NOT be encrypted
          expect(encryptedDictObj.entries.get("Encrypt")).toBe(ctx.encryptDict);
          // Non-string primitives remain unchanged
          expect(encryptedDictObj.entries.get("Count")).toEqual(pdfNumber(42));
          expect(encryptedDictObj.entries.get("Type")).toEqual(pdfName("Catalog"));

          const decryptedDictObj = (await Effect.runPromise(
            decryptPdfObject(authCtx, 7, 0, encryptedDictObj),
          )) as PdfDict;

          expect(decryptedDictObj.entries.get("Title")).toEqual(pdfString("Confidential Report"));
          expect(decryptedDictObj.entries.get("Unicode")).toEqual(pdfString("Hello 世界 📄"));
          expect(decryptedDictObj.entries.get("RawHex")).toEqual(
            pdfHexString(new Uint8Array([0xde, 0xad, 0xbe, 0xef])),
          );
          expect(decryptedDictObj.entries.get("Nested")).toEqual(
            originalDict.entries.get("Nested"),
          );

          // Stream round-trip
          const payload = encoder.encode("BT /F1 12 Tf 72 720 Td (Secret text) Tj ET");
          const originalStream = pdfStream(
            pdfDict([
              ["Length", pdfNumber(payload.byteLength)],
              ["Note", pdfString("stream-note")],
            ]),
            payload,
          );

          const encryptedStream = (await Effect.runPromise(
            encryptPdfObject(ctx, 12, 0, originalStream),
          )) as PdfStream;
          expect(encryptedStream.data).not.toEqual(payload);
          expect(encryptedStream.dict.entries.get("Length")).toEqual(
            pdfNumber(encryptedStream.data.byteLength),
          );

          const decryptedStream = (await Effect.runPromise(
            decryptPdfObject(authCtx, 12, 0, encryptedStream),
          )) as PdfStream;
          expect(decryptedStream.data).toEqual(payload);
          expect(decryptedStream.dict.entries.get("Note")).toEqual(pdfString("stream-note"));
          expect(decryptedStream.dict.entries.get("Length")).toEqual(pdfNumber(payload.byteLength));
        });
      });
    }

    it("defaults algorithm to AES-256 (V=5, R=6)", async () => {
      const ctx = await Effect.runPromise(createSecurityContext({ userPassword: "abc" }, fileId));
      expect(ctx.algorithm).toBe("AES-256");
      expect(ctx.version).toBe(5);
      expect(ctx.revision).toBe(6);
      expect(ctx.fileKey.byteLength).toBe(32);
    });

    it("skips /Metadata streams when encryptMetadata is false (AES-128 and AES-256) and always skips /XRef streams", async () => {
      for (const algorithm of ["AES-128", "AES-256"] as const) {
        const ctx = await Effect.runPromise(
          createSecurityContext(
            {
              algorithm,
              userPassword: "meta",
              encryptMetadata: false,
            },
            fileId,
          ),
        );
        expect(ctx.encryptMetadata).toBe(false);

        const authCtx = await Effect.runPromise(
          authenticateEncryptDict(ctx.encryptDict, fileId, "meta"),
        );
        expect(authCtx.encryptMetadata).toBe(false);
        expect(authCtx.fileKey).toEqual(ctx.fileKey);

        const xml = encoder.encode("<x:xmpmeta>plain metadata</x:xmpmeta>");
        const metaStream = pdfStream(
          pdfDict([
            ["Type", pdfName("Metadata")],
            ["Subtype", pdfName("XML")],
            ["Length", pdfNumber(xml.byteLength)],
          ]),
          xml,
        );
        const encMeta = (await Effect.runPromise(
          encryptPdfObject(ctx, 5, 0, metaStream),
        )) as PdfStream;
        expect(encMeta.data).toEqual(xml);

        const xrefBytes = new Uint8Array([1, 0, 10, 0]);
        const xrefStream = pdfStream(
          pdfDict([
            ["Type", pdfName("XRef")],
            ["Length", pdfNumber(xrefBytes.byteLength)],
          ]),
          xrefBytes,
        );
        const encXref = (await Effect.runPromise(
          encryptPdfObject(ctx, 6, 0, xrefStream),
        )) as PdfStream;
        expect(encXref.data).toEqual(xrefBytes);
      }
    });

    it("detects tampered /P in R=6 via /Perms verification", async () => {
      const ctx = await Effect.runPromise(
        createSecurityContext({ algorithm: "AES-256", userPassword: "pw" }, fileId),
      );
      const tamperedEntries = new Map(ctx.encryptDict.entries);
      tamperedEntries.set("P", pdfNumber(-3904));
      const tamperedDict: PdfDict = { _tag: "PdfDict", entries: tamperedEntries };

      const err = await Effect.runPromise(
        Effect.flip(authenticateEncryptDict(tamperedDict, fileId, "pw")),
      );
      expect(err).toBeInstanceOf(PdfEncryptedError);
      expect(err.message).toContain("/Perms");
    });

    it("produces deterministic output when PdfCrypto.layer overrides randomBytes", async () => {
      const runOnce = () =>
        Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const ctx = yield* createSecurityContext(
                { algorithm: "AES-256", userPassword: "det", ownerPassword: "own" },
                fileId,
              );
              const ct = yield* encryptBytes(ctx, 3, 0, encoder.encode("deterministic payload"));
              const pt = yield* decryptBytes(ctx, 3, 0, ct);
              return { fileKey: ctx.fileKey, ct, pt };
            }),
            PdfCrypto.layer({ randomBytes: makeDeterministicRandom(7) }),
          ),
        );

      const first = await runOnce();
      const second = await runOnce();
      expect(first.fileKey).toEqual(second.fileKey);
      expect(first.ct).toEqual(second.ct);
      expect(first.pt).toEqual(encoder.encode("deterministic payload"));
    });

    it("authenticates V=5 / R=5 (legacy AES-256) encrypt dictionaries", async () => {
      const userPwd = encoder.encode("r5-user");
      const ownerPwd = encoder.encode("r5-owner");
      const fileKey = fromHex("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff");
      const uValSalt = fromHex("1111111111111111");
      const uKeySalt = fromHex("2222222222222222");
      const oValSalt = fromHex("3333333333333333");
      const oKeySalt = fromHex("4444444444444444");
      const zeroIv = new Uint8Array(16);

      const encryptDict = await Effect.runPromise(
        Effect.gen(function* () {
          const crypto = yield* getCrypto;
          const concat = (...arrs: ReadonlyArray<Uint8Array>): Uint8Array => {
            const total = arrs.reduce((acc, a) => acc + a.byteLength, 0);
            const out = new Uint8Array(total);
            let off = 0;
            for (const a of arrs) {
              out.set(a, off);
              off += a.byteLength;
            }
            return out;
          };

          const uHash = yield* crypto.sha256(concat(userPwd, uValSalt));
          const u = concat(uHash, uValSalt, uKeySalt);
          const ueKey = yield* crypto.sha256(concat(userPwd, uKeySalt));
          const ue = yield* crypto.aesCbcEncrypt(ueKey, zeroIv, fileKey, false);

          const oHash = yield* crypto.sha256(concat(ownerPwd, oValSalt, u));
          const o = concat(oHash, oValSalt, oKeySalt);
          const oeKey = yield* crypto.sha256(concat(ownerPwd, oKeySalt, u));
          const oe = yield* crypto.aesCbcEncrypt(oeKey, zeroIv, fileKey, false);

          return pdfDict([
            ["Filter", pdfName("Standard")],
            ["V", pdfNumber(5)],
            ["R", pdfNumber(5)],
            ["Length", pdfNumber(256)],
            ["P", pdfNumber(-4)],
            ["U", pdfHexString(u)],
            ["UE", pdfHexString(ue)],
            ["O", pdfHexString(o)],
            ["OE", pdfHexString(oe)],
          ]);
        }),
      );

      const authUser = await Effect.runPromise(
        authenticateEncryptDict(encryptDict, fileId, "r5-user"),
      );
      expect(authUser.revision).toBe(5);
      expect(authUser.fileKey).toEqual(fileKey);

      const authOwner = await Effect.runPromise(
        authenticateEncryptDict(encryptDict, fileId, "r5-owner"),
      );
      expect(authOwner.fileKey).toEqual(fileKey);
    });
  });

  describe("browser bundle safety", () => {
    const NODE_BUILTIN_PATTERN =
      /["']node:(fs|path|os|crypto|stream|zlib|buffer|http|https|net|tls|child_process|worker_threads|url|util)["']/;

    for (const file of ["src/Crypto.ts", "src/Security.ts"]) {
      it(`bundles ${file} for platform: browser with zero Node built-ins or warnings`, async () => {
        const warnings: Array<string> = [];
        const bundle = await rolldown({
          input: path.resolve(file),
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
          const nodeInputs = chunk.moduleIds.filter((i) => i.startsWith("node:"));
          expect(nodeInputs).toEqual([]);
          const nodeImports = chunk.imports.filter((i) => i.startsWith("node:"));
          expect(nodeImports).toEqual([]);

          expect(chunk.code).not.toMatch(NODE_BUILTIN_PATTERN);
          expect(chunk.code).not.toMatch(/\bBuffer\./);
        } finally {
          await bundle.close();
        }
      });
    }
  });
});
