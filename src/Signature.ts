import { Clock, Context, Effect, Layer, Option } from "effect";
import * as Asn1 from "./Asn1.js";
import {
  PdfCompressionError,
  PdfEncryptedError,
  PdfLimitError,
  PdfParseError,
  PdfSignatureError,
} from "./Diagnostic.js";
import * as Limits from "./Limits.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfHexString,
  isPdfName,
  isPdfNumber,
  isPdfRef,
  isPdfString,
  pdfArray,
  pdfDict,
  pdfHexString,
  pdfName,
  pdfNumber,
  pdfRef,
  pdfString,
  type PdfDict,
  type PdfObject,
  type PdfRef,
} from "./Object.js";
import * as Parser from "./Parser.js";
import * as Writer from "./Writer.js";

const textEncoder = new TextEncoder();
const HEX_CHARS = "0123456789ABCDEF";
const DEFAULT_PLACEHOLDER_BYTES = 8192;
const BYTERANGE_PLACEHOLDER_NUM = 9_999_999_999;

export type SignatureDigestAlgorithm = "SHA-256" | "SHA-384" | "SHA-512";
export type SignatureAlgorithm = "RSASSA-PKCS1-v1_5" | "ECDSA";
export type SignatureSubFilter = "adbe.pkcs7.detached" | "ETSI.CAdES.detached";

export { PdfSignatureError };

export interface PdfSignerService {
  readonly sign: (payload: Uint8Array) => Effect.Effect<Uint8Array, PdfSignatureError>;
  readonly certificateDer: Uint8Array;
  readonly certificateChain?: ReadonlyArray<Uint8Array> | undefined;
  readonly digestAlgorithm: SignatureDigestAlgorithm;
  readonly signatureAlgorithm: SignatureAlgorithm;
}

export class PdfSigner extends Context.Service<PdfSigner, PdfSignerService>()(
  "effect-pdf/PdfSigner",
) {
  static readonly layer = (service: PdfSignerService): Layer.Layer<PdfSigner> =>
    Layer.succeed(PdfSigner, service);
}

export interface WebCryptoSignerOptions {
  readonly privateKey: CryptoKey;
  readonly certificateDer: Uint8Array;
  readonly certificateChain?: ReadonlyArray<Uint8Array> | undefined;
  readonly digestAlgorithm?: SignatureDigestAlgorithm | undefined;
  readonly signatureAlgorithm?: SignatureAlgorithm | undefined;
}

export interface VerifySignaturePayloadOptions {
  readonly payload: Uint8Array;
  readonly signature: Uint8Array;
  readonly publicKeySpkiDer: Uint8Array;
  readonly digestAlgorithm: string;
  readonly signatureAlgorithm: string;
}

export interface PdfSignatureVerifierService {
  readonly verify: (
    opts: VerifySignaturePayloadOptions,
  ) => Effect.Effect<boolean, PdfSignatureError>;
}

const toBufferSource = (bytes: Uint8Array): BufferSource => new Uint8Array(bytes);

const getSubtleCrypto = (): Effect.Effect<SubtleCrypto, PdfSignatureError> => {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) {
    return Effect.fail(
      new PdfSignatureError({
        message: "Web Crypto API (crypto.subtle) is not available in this runtime",
      }),
    );
  }
  return Effect.succeed(subtle);
};

const computeDigest = (
  algorithm: string,
  data: Uint8Array,
): Effect.Effect<Uint8Array, PdfSignatureError> =>
  Effect.flatMap(getSubtleCrypto(), (subtle) =>
    Effect.tryPromise({
      try: async () => new Uint8Array(await subtle.digest(algorithm, toBufferSource(data))),
      catch: (cause) =>
        new PdfSignatureError({
          message: `Digest computation (${algorithm}) failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    }),
  );

const detectEcCurveFromSpki = (
  spkiDer: Uint8Array,
): { readonly namedCurve: "P-256" | "P-384" | "P-521"; readonly componentLength: number } => {
  const spki = Asn1.decodeDer(spkiDer);
  const algSeq = spki.children?.[0];
  const paramNode = algSeq?.children?.[1];
  if (paramNode === undefined || paramNode.tag !== Asn1.ASN1_TAG_OID) {
    throw new Error("Missing EC named curve OID in SubjectPublicKeyInfo");
  }
  const curveOid = Asn1.decodeOid(paramNode.content);
  switch (curveOid) {
    case Asn1.OID.PRIME256V1:
      return { namedCurve: "P-256", componentLength: 32 };
    case Asn1.OID.SECP384R1:
      return { namedCurve: "P-384", componentLength: 48 };
    case Asn1.OID.SECP521R1:
      return { namedCurve: "P-521", componentLength: 66 };
    default:
      throw new Error(`Unsupported EC curve OID: ${curveOid}`);
  }
};

export const makeWebCryptoSigner = (options: WebCryptoSignerOptions): PdfSignerService => {
  const digestAlgorithm: SignatureDigestAlgorithm = options.digestAlgorithm ?? "SHA-256";
  const detectedAlg = options.privateKey.algorithm.name;
  const signatureAlgorithm: SignatureAlgorithm =
    options.signatureAlgorithm ?? (detectedAlg === "ECDSA" ? "ECDSA" : "RSASSA-PKCS1-v1_5");

  return {
    certificateDer: new Uint8Array(options.certificateDer),
    certificateChain: options.certificateChain?.map((cert) => new Uint8Array(cert)),
    digestAlgorithm,
    signatureAlgorithm,
    sign: (payload) =>
      Effect.flatMap(getSubtleCrypto(), (subtle) =>
        Effect.tryPromise({
          try: async () => {
            const sigBuffer =
              signatureAlgorithm === "ECDSA"
                ? await subtle.sign(
                    { name: "ECDSA", hash: { name: digestAlgorithm } },
                    options.privateKey,
                    toBufferSource(payload),
                  )
                : await subtle.sign(
                    { name: "RSASSA-PKCS1-v1_5" },
                    options.privateKey,
                    toBufferSource(payload),
                  );
            return new Uint8Array(sigBuffer);
          },
          catch: (cause) =>
            new PdfSignatureError({
              message: `Web Crypto signing failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        }),
      ),
  };
};

export const webCryptoVerifier: PdfSignatureVerifierService = {
  verify: (opts) =>
    Effect.flatMap(getSubtleCrypto(), (subtle) =>
      Effect.tryPromise({
        try: async () => {
          if (opts.signatureAlgorithm === "RSASSA-PKCS1-v1_5") {
            const key = await subtle.importKey(
              "spki",
              toBufferSource(opts.publicKeySpkiDer),
              { name: "RSASSA-PKCS1-v1_5", hash: { name: opts.digestAlgorithm } },
              false,
              ["verify"],
            );
            return subtle.verify(
              { name: "RSASSA-PKCS1-v1_5" },
              key,
              toBufferSource(opts.signature),
              toBufferSource(opts.payload),
            );
          }
          if (opts.signatureAlgorithm === "ECDSA") {
            const { namedCurve, componentLength } = detectEcCurveFromSpki(opts.publicKeySpkiDer);
            const key = await subtle.importKey(
              "spki",
              toBufferSource(opts.publicKeySpkiDer),
              { name: "ECDSA", namedCurve },
              false,
              ["verify"],
            );
            const rawSig =
              opts.signature.byteLength > 0 && opts.signature[0] === Asn1.ASN1_TAG_SEQUENCE
                ? Asn1.ecdsaDerToRaw(opts.signature, componentLength)
                : opts.signature;
            return subtle.verify(
              { name: "ECDSA", hash: { name: opts.digestAlgorithm } },
              key,
              toBufferSource(rawSig),
              toBufferSource(opts.payload),
            );
          }
          throw new Error(`Unsupported signature algorithm: ${opts.signatureAlgorithm}`);
        },
        catch: (cause) =>
          new PdfSignatureError({
            message: `Web Crypto signature verification failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      }),
    ),
};

export class PdfSignatureVerifier extends Context.Service<
  PdfSignatureVerifier,
  PdfSignatureVerifierService
>()("effect-pdf/PdfSignatureVerifier") {
  static readonly WebCrypto: Layer.Layer<PdfSignatureVerifier> = Layer.succeed(
    PdfSignatureVerifier,
    webCryptoVerifier,
  );

  static readonly Default: Layer.Layer<PdfSignatureVerifier> = PdfSignatureVerifier.WebCrypto;

  static readonly layer = (
    service: PdfSignatureVerifierService,
  ): Layer.Layer<PdfSignatureVerifier> => Layer.succeed(PdfSignatureVerifier, service);
}

const digestAlgorithmToOid = (algorithm: SignatureDigestAlgorithm): string => {
  switch (algorithm) {
    case "SHA-256":
      return Asn1.OID.SHA256;
    case "SHA-384":
      return Asn1.OID.SHA384;
    case "SHA-512":
      return Asn1.OID.SHA512;
  }
};

const oidToDigestAlgorithm = (oid: string): SignatureDigestAlgorithm | undefined => {
  switch (oid) {
    case Asn1.OID.SHA256:
      return "SHA-256";
    case Asn1.OID.SHA384:
      return "SHA-384";
    case Asn1.OID.SHA512:
      return "SHA-512";
    default:
      return undefined;
  }
};

const signatureAlgorithmIdentifierNode = (
  signatureAlgorithm: SignatureAlgorithm,
  digestAlgorithm: SignatureDigestAlgorithm,
): Asn1.DerNode => {
  if (signatureAlgorithm === "ECDSA") {
    const oid =
      digestAlgorithm === "SHA-384"
        ? Asn1.OID.ECDSA_WITH_SHA384
        : digestAlgorithm === "SHA-512"
          ? Asn1.OID.ECDSA_WITH_SHA512
          : Asn1.OID.ECDSA_WITH_SHA256;
    return Asn1.derSequence([Asn1.derOid(oid)]);
  }
  return Asn1.derSequence([Asn1.derOid(Asn1.OID.RSA_ENCRYPTION), Asn1.derNull()]);
};

const oidToSignatureAlgorithm = (oid: string): SignatureAlgorithm | undefined => {
  switch (oid) {
    case Asn1.OID.RSA_ENCRYPTION:
    case Asn1.OID.SHA256_WITH_RSA:
    case Asn1.OID.SHA384_WITH_RSA:
    case Asn1.OID.SHA512_WITH_RSA:
      return "RSASSA-PKCS1-v1_5";
    case Asn1.OID.EC_PUBLIC_KEY:
    case Asn1.OID.ECDSA_WITH_SHA256:
    case Asn1.OID.ECDSA_WITH_SHA384:
    case Asn1.OID.ECDSA_WITH_SHA512:
      return "ECDSA";
    default:
      return undefined;
  }
};

const isDerEcdsaSignature = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 6 || bytes[0] !== Asn1.ASN1_TAG_SEQUENCE) {
    return false;
  }
  try {
    const decoded = Asn1.decodeDerAt(bytes, 0);
    return (
      decoded.nextOffset === bytes.byteLength &&
      decoded.node.tag === Asn1.ASN1_TAG_SEQUENCE &&
      decoded.node.children?.length === 2 &&
      decoded.node.children[0]!.tag === Asn1.ASN1_TAG_INTEGER &&
      decoded.node.children[1]!.tag === Asn1.ASN1_TAG_INTEGER
    );
  } catch {
    return false;
  }
};

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
};

const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
};

export interface BuildCmsOptions {
  readonly digest: Uint8Array;
  readonly signer: PdfSignerService;
  readonly signingTime: Date;
  readonly subFilter?: SignatureSubFilter | undefined;
}

export const buildCmsSignedData = (
  options: BuildCmsOptions,
): Effect.Effect<Uint8Array, PdfSignatureError> =>
  Effect.gen(function* () {
    const { digest, signer, signingTime } = options;
    const subFilter = options.subFilter ?? "adbe.pkcs7.detached";

    const parsedCert = yield* Effect.try({
      try: () => Asn1.parseX509Certificate(signer.certificateDer),
      catch: (cause) =>
        new PdfSignatureError({
          message: `Failed to parse signer X.509 certificate: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });

    const digestAlgNode = Asn1.derSequence([
      Asn1.derOid(digestAlgorithmToOid(signer.digestAlgorithm)),
      Asn1.derNull(),
    ]);

    const attrs: Array<Asn1.DerNode> = [
      Asn1.derSequence([
        Asn1.derOid(Asn1.OID.CONTENT_TYPE),
        Asn1.derSet([Asn1.derOid(Asn1.OID.CMS_DATA)]),
      ]),
      Asn1.derSequence([
        Asn1.derOid(Asn1.OID.SIGNING_TIME),
        Asn1.derSet([Asn1.derTime(signingTime)]),
      ]),
      Asn1.derSequence([
        Asn1.derOid(Asn1.OID.MESSAGE_DIGEST),
        Asn1.derSet([Asn1.derOctetString(digest)]),
      ]),
    ];

    if (subFilter === "ETSI.CAdES.detached") {
      // RFC 5035 ESSCertIDv2 (default SHA-256 hashAlgorithm omitted per RFC 5035 §4)
      const certHash = yield* computeDigest("SHA-256", signer.certificateDer);
      attrs.push(
        Asn1.derSequence([
          Asn1.derOid(Asn1.OID.SIGNING_CERTIFICATE_V2),
          Asn1.derSet([
            Asn1.derSequence([
              Asn1.derSequence([Asn1.derSequence([Asn1.derOctetString(certHash)])]),
            ]),
          ]),
        ]),
      );
    }

    // RFC 5652 §5.4: DER-sorted SET OF Attribute (tag 0x31) is what gets signed
    const signedAttrsSet = Asn1.derSet(attrs);
    const signedAttrsSetDer = Asn1.encodeDer(signedAttrsSet);

    const rawSignature = yield* signer.sign(signedAttrsSetDer);
    let cmsSignatureBytes = rawSignature;
    if (
      signer.signatureAlgorithm === "ECDSA" &&
      !isDerEcdsaSignature(rawSignature) &&
      (rawSignature.byteLength === 64 ||
        rawSignature.byteLength === 96 ||
        rawSignature.byteLength === 132)
    ) {
      cmsSignatureBytes = yield* Effect.try({
        try: () => Asn1.ecdsaRawToDer(rawSignature),
        catch: (cause) =>
          new PdfSignatureError({
            message: `Failed to convert ECDSA signature to DER: ${cause instanceof Error ? cause.message : String(cause)}`,
            cause,
          }),
      });
    }

    // Store signedAttrs as [0] IMPLICIT (0xa0) with the exact sorted children
    const signedAttrsImplicit = Asn1.derContext(0, signedAttrsSet.children ?? []);

    const issuerNode = yield* Effect.try({
      try: () => Asn1.decodeDer(parsedCert.issuerDer),
      catch: (cause) =>
        new PdfSignatureError({
          message: `Failed to decode certificate issuer: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });

    const signerInfo = Asn1.derSequence([
      Asn1.derInteger(1), // version 1 (IssuerAndSerialNumber)
      Asn1.derSequence([issuerNode, Asn1.derInteger(parsedCert.serialNumber)]),
      digestAlgNode,
      signedAttrsImplicit,
      signatureAlgorithmIdentifierNode(signer.signatureAlgorithm, signer.digestAlgorithm),
      Asn1.derOctetString(cmsSignatureBytes),
    ]);

    const certNodes = yield* Effect.try({
      try: () => {
        const allCerts = [signer.certificateDer, ...(signer.certificateChain ?? [])];
        return allCerts.map((certDer) => Asn1.decodeDer(certDer));
      },
      catch: (cause) =>
        new PdfSignatureError({
          message: `Failed to decode certificate chain: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });

    const signedData = Asn1.derSequence([
      Asn1.derInteger(1), // version 1
      Asn1.derSet([digestAlgNode]),
      Asn1.derSequence([Asn1.derOid(Asn1.OID.CMS_DATA)]), // detached encapContentInfo
      Asn1.derContext(0, certNodes), // [0] IMPLICIT certificates
      Asn1.derSet([signerInfo]),
    ]);

    const contentInfo = Asn1.derSequence([
      Asn1.derOid(Asn1.OID.CMS_SIGNED_DATA),
      Asn1.derContext(0, [signedData]),
    ]);

    return Asn1.encodeDer(contentInfo);
  });

export interface ParsedCmsSignedData {
  readonly digestAlgorithm: SignatureDigestAlgorithm;
  readonly signatureAlgorithm: SignatureAlgorithm;
  readonly signature: Uint8Array;
  readonly signedAttrsSetDer?: Uint8Array | undefined;
  readonly messageDigest?: Uint8Array | undefined;
  readonly signingTime?: Date | undefined;
  readonly certificates: ReadonlyArray<Asn1.X509Certificate>;
  readonly signerCertificate: Asn1.X509Certificate;
}

const parseCmsSignedDataRaw = (cmsDer: Uint8Array): ParsedCmsSignedData => {
  const { node: contentInfo } = Asn1.decodeDerAt(cmsDer, 0);
  if (
    contentInfo.tag !== Asn1.ASN1_TAG_SEQUENCE ||
    contentInfo.children === undefined ||
    contentInfo.children.length < 2
  ) {
    throw new Error("Invalid CMS ContentInfo: expected SEQUENCE");
  }

  const contentTypeNode = contentInfo.children[0]!;
  if (
    contentTypeNode.tag !== Asn1.ASN1_TAG_OID ||
    Asn1.decodeOid(contentTypeNode.content) !== Asn1.OID.CMS_SIGNED_DATA
  ) {
    throw new Error("CMS ContentInfo is not SignedData (1.2.840.113549.1.7.2)");
  }

  const explicitContent = contentInfo.children[1]!;
  if (
    explicitContent.tag !== Asn1.asn1ContextConstructedTag(0) ||
    explicitContent.children === undefined ||
    explicitContent.children.length === 0
  ) {
    throw new Error("Invalid CMS SignedData wrapper");
  }

  const signedData = explicitContent.children[0]!;
  if (
    signedData.tag !== Asn1.ASN1_TAG_SEQUENCE ||
    signedData.children === undefined ||
    signedData.children.length < 4
  ) {
    throw new Error("Invalid CMS SignedData structure");
  }

  // SignedData fields: version, digestAlgorithms, encapContentInfo, [0] certs?, [1] crls?, signerInfos
  const certificates: Array<Asn1.X509Certificate> = [];
  let signerInfosNode: Asn1.DerNode | undefined;

  for (let i = 3; i < signedData.children.length; i++) {
    const child = signedData.children[i]!;
    if (child.tag === Asn1.asn1ContextConstructedTag(0) && child.children !== undefined) {
      for (const certNode of child.children) {
        const certBytes = certNode.raw ?? Asn1.encodeDer(certNode);
        certificates.push(Asn1.parseX509Certificate(certBytes));
      }
    } else if (child.tag === Asn1.ASN1_TAG_SET) {
      signerInfosNode = child;
    }
  }

  if (
    signerInfosNode === undefined ||
    signerInfosNode.children === undefined ||
    signerInfosNode.children.length === 0
  ) {
    throw new Error("CMS SignedData contains no SignerInfo entries");
  }

  const signerInfo = signerInfosNode.children[0]!;
  if (
    signerInfo.tag !== Asn1.ASN1_TAG_SEQUENCE ||
    signerInfo.children === undefined ||
    signerInfo.children.length < 5
  ) {
    throw new Error("Invalid CMS SignerInfo structure");
  }

  const sidNode = signerInfo.children[1]!;
  const digestAlgSeq = signerInfo.children[2]!;
  if (
    digestAlgSeq.tag !== Asn1.ASN1_TAG_SEQUENCE ||
    digestAlgSeq.children === undefined ||
    digestAlgSeq.children.length === 0 ||
    digestAlgSeq.children[0]!.tag !== Asn1.ASN1_TAG_OID
  ) {
    throw new Error("Invalid CMS SignerInfo digestAlgorithm");
  }

  const digestAlgOid = Asn1.decodeOid(digestAlgSeq.children[0]!.content);
  const digestAlgorithm = oidToDigestAlgorithm(digestAlgOid);
  if (digestAlgorithm === undefined) {
    throw new Error(`Unsupported CMS digest algorithm OID: ${digestAlgOid}`);
  }

  let idx = 3;
  let signedAttrsSetDer: Uint8Array | undefined;
  let messageDigest: Uint8Array | undefined;
  let signingTime: Date | undefined;

  const maybeSignedAttrs = signerInfo.children[idx];
  if (
    maybeSignedAttrs !== undefined &&
    maybeSignedAttrs.tag === Asn1.asn1ContextConstructedTag(0)
  ) {
    // Re-tag [0] IMPLICIT content as SET (0x31) preserving exact signed byte order
    const lenBytes = Asn1.encodeDerLength(maybeSignedAttrs.content.byteLength);
    const retagged = new Uint8Array(1 + lenBytes.byteLength + maybeSignedAttrs.content.byteLength);
    retagged[0] = Asn1.ASN1_TAG_SET;
    retagged.set(lenBytes, 1);
    retagged.set(maybeSignedAttrs.content, 1 + lenBytes.byteLength);
    signedAttrsSetDer = retagged;

    for (const attr of maybeSignedAttrs.children ?? []) {
      if (
        attr.tag !== Asn1.ASN1_TAG_SEQUENCE ||
        attr.children === undefined ||
        attr.children.length < 2
      ) {
        continue;
      }
      const attrOidNode = attr.children[0]!;
      const attrValuesSet = attr.children[1]!;
      if (
        attrOidNode.tag !== Asn1.ASN1_TAG_OID ||
        attrValuesSet.children === undefined ||
        attrValuesSet.children.length === 0
      ) {
        continue;
      }
      const attrOid = Asn1.decodeOid(attrOidNode.content);
      const firstVal = attrValuesSet.children[0]!;
      if (attrOid === Asn1.OID.MESSAGE_DIGEST && firstVal.tag === Asn1.ASN1_TAG_OCTET_STRING) {
        messageDigest = new Uint8Array(firstVal.content);
      } else if (
        attrOid === Asn1.OID.SIGNING_TIME &&
        (firstVal.tag === Asn1.ASN1_TAG_UTC_TIME || firstVal.tag === Asn1.ASN1_TAG_GENERALIZED_TIME)
      ) {
        signingTime = Asn1.decodeAsn1Time(firstVal);
      }
    }
    idx += 1;
  }

  const sigAlgSeq = signerInfo.children[idx];
  const sigOctet = signerInfo.children[idx + 1];
  if (
    sigAlgSeq === undefined ||
    sigAlgSeq.tag !== Asn1.ASN1_TAG_SEQUENCE ||
    sigAlgSeq.children === undefined ||
    sigAlgSeq.children.length === 0 ||
    sigAlgSeq.children[0]!.tag !== Asn1.ASN1_TAG_OID
  ) {
    throw new Error("Invalid CMS SignerInfo signatureAlgorithm");
  }
  if (sigOctet === undefined || sigOctet.tag !== Asn1.ASN1_TAG_OCTET_STRING) {
    throw new Error("Invalid CMS SignerInfo signature OCTET STRING");
  }

  const sigAlgOid = Asn1.decodeOid(sigAlgSeq.children[0]!.content);
  const signatureAlgorithm = oidToSignatureAlgorithm(sigAlgOid);
  if (signatureAlgorithm === undefined) {
    throw new Error(`Unsupported CMS signature algorithm OID: ${sigAlgOid}`);
  }

  // Match SignerIdentifier (IssuerAndSerialNumber) against embedded certificates
  let signerCertificate: Asn1.X509Certificate | undefined;
  if (
    sidNode.tag === Asn1.ASN1_TAG_SEQUENCE &&
    sidNode.children !== undefined &&
    sidNode.children.length >= 2
  ) {
    const sidIssuerDer = sidNode.children[0]!.raw ?? Asn1.encodeDer(sidNode.children[0]!);
    const sidSerial = Asn1.decodeIntegerBytes(sidNode.children[1]!);
    signerCertificate = certificates.find(
      (cert) =>
        bytesEqual(cert.issuerDer, sidIssuerDer) && bytesEqual(cert.serialNumber, sidSerial),
    );
  }
  if (signerCertificate === undefined) {
    signerCertificate = certificates[0];
  }
  if (signerCertificate === undefined) {
    throw new Error("No signer certificate found in CMS SignedData");
  }

  return {
    digestAlgorithm,
    signatureAlgorithm,
    signature: new Uint8Array(sigOctet.content),
    signedAttrsSetDer,
    messageDigest,
    signingTime,
    certificates,
    signerCertificate,
  };
};

export const parseCmsSignedData = (
  cmsDer: Uint8Array,
): Effect.Effect<ParsedCmsSignedData, PdfSignatureError> =>
  Effect.try({
    try: () => parseCmsSignedDataRaw(cmsDer),
    catch: (cause) =>
      new PdfSignatureError({
        message: `Failed to parse CMS SignedData: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });

const pad2 = (n: number): string => String(n).padStart(2, "0");

const formatPdfDate = (date: Date): string =>
  `D:${String(date.getUTCFullYear()).padStart(4, "0")}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`;

const parsePdfDate = (raw: string): Date | undefined => {
  const match = /^D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:Z|([+-])(\d{2})'?(\d{2})'?)?/.exec(
    raw,
  );
  if (match === null) {
    return undefined;
  }
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10) - 1;
  const day = Number.parseInt(match[3]!, 10);
  const hour = Number.parseInt(match[4]!, 10);
  const minute = Number.parseInt(match[5]!, 10);
  const second = Number.parseInt(match[6]!, 10);
  let utcMs = Date.UTC(year, month, day, hour, minute, second);
  if (match[7] !== undefined && match[8] !== undefined && match[9] !== undefined) {
    const sign = match[7] === "+" ? -1 : 1;
    const offsetMins = Number.parseInt(match[8], 10) * 60 + Number.parseInt(match[9], 10);
    utcMs += sign * offsetMins * 60 * 1000;
  }
  return new Date(utcMs);
};

const findPageRefs = (parsed: Parser.ParsedPdf, catalogDict: PdfDict): ReadonlyArray<PdfRef> => {
  const pagesRefOrObj = catalogDict.entries.get("Pages");
  const refs: Array<PdfRef> = [];
  const visited = new Set<number>();

  const walk = (nodeOrRef: PdfObject | undefined): void => {
    if (nodeOrRef === undefined) {
      return;
    }
    let currentRef: PdfRef | undefined;
    if (isPdfRef(nodeOrRef)) {
      if (visited.has(nodeOrRef.objectNumber)) {
        return;
      }
      visited.add(nodeOrRef.objectNumber);
      currentRef = nodeOrRef;
    }
    const resolved = parsed.resolve(nodeOrRef);
    if (resolved === undefined || !isPdfDict(resolved)) {
      return;
    }
    const typeObj = parsed.resolve(resolved.entries.get("Type"));
    if (typeObj !== undefined && isPdfName(typeObj) && typeObj.value === "Page") {
      if (currentRef !== undefined) {
        refs.push(currentRef);
      }
      return;
    }
    const kidsObj = parsed.resolve(resolved.entries.get("Kids"));
    if (kidsObj !== undefined && isPdfArray(kidsObj)) {
      for (const kid of kidsObj.items) {
        walk(kid);
      }
    }
  };

  walk(pagesRefOrObj);
  return refs;
};

const indexOfSubarray = (haystack: Uint8Array, needle: Uint8Array, fromIndex = 0): number => {
  if (needle.byteLength === 0 || needle.byteLength > haystack.byteLength - fromIndex) {
    return -1;
  }
  const limit = haystack.byteLength - needle.byteLength;
  const first = needle[0]!;
  for (let i = Math.max(0, fromIndex); i <= limit; i++) {
    if (haystack[i] !== first) {
      continue;
    }
    let matched = true;
    for (let j = 1; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return i;
    }
  }
  return -1;
};

const writeUppercaseHex = (target: Uint8Array, offset: number, bytes: Uint8Array): void => {
  let pos = offset;
  for (const b of bytes) {
    target[pos] = HEX_CHARS.charCodeAt((b >> 4) & 0x0f);
    target[pos + 1] = HEX_CHARS.charCodeAt(b & 0x0f);
    pos += 2;
  }
};

export interface SignPdfOptions {
  readonly signer?: PdfSignerService | undefined;
  readonly fieldName?: string | undefined;
  readonly reason?: string | undefined;
  readonly location?: string | undefined;
  readonly contactInfo?: string | undefined;
  readonly name?: string | undefined;
  readonly subFilter?: SignatureSubFilter | undefined;
  readonly placeholderBytes?: number | undefined;
  readonly pageIndex?: number | undefined;
  readonly rect?: readonly [number, number, number, number] | undefined;
  readonly limits?: Partial<Limits.PdfLimits> | undefined;
}

export type SignPdfError =
  | PdfSignatureError
  | PdfParseError
  | PdfCompressionError
  | PdfLimitError
  | PdfEncryptedError;

const signPdfImpl = (
  pdfBytes: Uint8Array,
  options?: SignPdfOptions,
): Effect.Effect<Uint8Array, SignPdfError, PdfSigner> =>
  Effect.gen(function* () {
    let signer = options?.signer;
    if (signer === undefined) {
      const serviceOpt = yield* Effect.serviceOption(PdfSigner);
      if (Option.isNone(serviceOpt)) {
        return yield* Effect.fail(
          new PdfSignatureError({
            message:
              "No PdfSigner provided. Supply options.signer or provide PdfSigner via Effect.provide(PdfSigner.layer(...)).",
          }),
        );
      }
      signer = serviceOpt.value;
    }

    const limits = yield* Limits.getLimits(options?.limits);
    const parsed = yield* Parser.parsePdf(pdfBytes, { limits });

    const rootEntry = parsed.trailer.entries.get("Root");
    if (rootEntry === undefined || !isPdfRef(rootEntry)) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: "PDF trailer is missing an indirect /Root catalog reference",
        }),
      );
    }
    const catalogObj = parsed.resolve(rootEntry);
    if (catalogObj === undefined || !isPdfDict(catalogObj)) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: "PDF /Root catalog could not be resolved to a dictionary",
        }),
      );
    }

    const placeholderBytes = options?.placeholderBytes ?? DEFAULT_PLACEHOLDER_BYTES;
    if (!Number.isInteger(placeholderBytes) || placeholderBytes < 128) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: `placeholderBytes must be an integer >= 128, got ${placeholderBytes}`,
        }),
      );
    }

    const subFilter: SignatureSubFilter = options?.subFilter ?? "adbe.pkcs7.detached";

    // Determine highest object number across objects, xrefEntries, and trailer /Size
    let maxObjNum = 0;
    for (const objNum of parsed.objects.keys()) {
      if (objNum > maxObjNum) {
        maxObjNum = objNum;
      }
    }
    for (const objNum of parsed.xrefEntries.keys()) {
      if (objNum > maxObjNum) {
        maxObjNum = objNum;
      }
    }
    const trailerSizeObj = parsed.trailer.entries.get("Size");
    if (trailerSizeObj !== undefined && isPdfNumber(trailerSizeObj)) {
      maxObjNum = Math.max(maxObjNum, Math.floor(trailerSizeObj.value) - 1);
    }

    const sigValueObjNum = maxObjNum + 1;
    const sigFieldObjNum = maxObjNum + 2;
    const newSize = maxObjNum + 3;
    const sigValueRef = pdfRef(sigValueObjNum, 0);
    const sigFieldRef = pdfRef(sigFieldObjNum, 0);

    // Resolve existing AcroForm & existing field names
    const existingAcroFormEntry = catalogObj.entries.get("AcroForm");
    const existingAcroFormRef =
      existingAcroFormEntry !== undefined && isPdfRef(existingAcroFormEntry)
        ? existingAcroFormEntry
        : undefined;
    const existingAcroFormResolved = parsed.resolve(existingAcroFormEntry);
    const existingAcroFormDict =
      existingAcroFormResolved !== undefined && isPdfDict(existingAcroFormResolved)
        ? existingAcroFormResolved
        : undefined;

    const existingFieldItems: Array<PdfObject> = [];
    const existingFieldNames = new Set<string>();
    if (existingAcroFormDict !== undefined) {
      const fieldsResolved = parsed.resolve(existingAcroFormDict.entries.get("Fields"));
      if (fieldsResolved !== undefined && isPdfArray(fieldsResolved)) {
        for (const item of fieldsResolved.items) {
          existingFieldItems.push(item);
          const resolvedField = parsed.resolve(item);
          if (resolvedField !== undefined && isPdfDict(resolvedField)) {
            const tObj = parsed.resolve(resolvedField.entries.get("T"));
            if (tObj !== undefined && isPdfString(tObj)) {
              existingFieldNames.add(tObj.value);
            }
          }
        }
      }
    }

    let fieldName = options?.fieldName;
    if (fieldName === undefined) {
      let counter = 1;
      while (existingFieldNames.has(`Signature${counter}`)) {
        counter += 1;
      }
      fieldName = `Signature${counter}`;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const signingTime = new Date(nowMs);

    const parsedCert = yield* Effect.try({
      try: () => Asn1.parseX509Certificate(signer.certificateDer),
      catch: (cause) =>
        new PdfSignatureError({
          message: `Failed to parse signer certificate: ${cause instanceof Error ? cause.message : String(cause)}`,
          fieldName,
          cause,
        }),
    });

    const sigDictEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("Sig")],
      ["Filter", pdfName("Adobe.PPKLite")],
      ["SubFilter", pdfName(subFilter)],
      [
        "ByteRange",
        pdfArray([
          pdfNumber(0),
          pdfNumber(BYTERANGE_PLACEHOLDER_NUM),
          pdfNumber(BYTERANGE_PLACEHOLDER_NUM),
          pdfNumber(BYTERANGE_PLACEHOLDER_NUM),
        ]),
      ],
      ["Contents", pdfHexString(new Uint8Array(placeholderBytes))],
      ["M", pdfString(formatPdfDate(signingTime))],
    ];

    const signerName = options?.name ?? parsedCert.commonName;
    if (signerName !== undefined) {
      sigDictEntries.push(["Name", pdfString(signerName)]);
    }
    if (options?.reason !== undefined) {
      sigDictEntries.push(["Reason", pdfString(options.reason)]);
    }
    if (options?.location !== undefined) {
      sigDictEntries.push(["Location", pdfString(options.location)]);
    }
    if (options?.contactInfo !== undefined) {
      sigDictEntries.push(["ContactInfo", pdfString(options.contactInfo)]);
    }

    const sigValueDict = pdfDict(sigDictEntries);

    // Resolve target page for the widget annotation
    const pageRefs = findPageRefs(parsed, catalogObj);
    const pageIndex = options?.pageIndex ?? 0;
    const targetPageRef = pageRefs[pageIndex];

    const rect = options?.rect ?? [0, 0, 0, 0];
    const sigFieldEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("Annot")],
      ["Subtype", pdfName("Widget")],
      ["FT", pdfName("Sig")],
      ["T", pdfString(fieldName)],
      ["V", sigValueRef],
      ["Rect", pdfArray(rect.map((n) => pdfNumber(n)))],
      ["F", pdfNumber(132)],
    ];
    if (targetPageRef !== undefined) {
      sigFieldEntries.push(["P", targetPageRef]);
    }
    const sigFieldDict = pdfDict(sigFieldEntries);

    const updatedObjects: Array<Writer.IndirectObject> = [
      { objectNumber: sigValueObjNum, generation: 0, object: sigValueDict },
      { objectNumber: sigFieldObjNum, generation: 0, object: sigFieldDict },
    ];

    // Update target page /Annots if present
    if (targetPageRef !== undefined) {
      const pageObj = parsed.resolve(targetPageRef);
      if (pageObj !== undefined && isPdfDict(pageObj)) {
        const pageEntries = new Map<string, PdfObject>(pageObj.entries);
        const existingAnnots = parsed.resolve(pageObj.entries.get("Annots"));
        const annotItems =
          existingAnnots !== undefined && isPdfArray(existingAnnots)
            ? [...existingAnnots.items, sigFieldRef]
            : [sigFieldRef];
        pageEntries.set("Annots", pdfArray(annotItems));
        updatedObjects.push({
          objectNumber: targetPageRef.objectNumber,
          generation: targetPageRef.generation,
          object: pdfDict(pageEntries),
        });
      }
    }

    // Update AcroForm & Catalog
    const acroFormEntries = new Map<string, PdfObject>(existingAcroFormDict?.entries ?? []);
    acroFormEntries.set("Fields", pdfArray([...existingFieldItems, sigFieldRef]));
    acroFormEntries.set("SigFlags", pdfNumber(3));
    const updatedAcroFormDict = pdfDict(acroFormEntries);

    if (existingAcroFormRef !== undefined) {
      updatedObjects.push({
        objectNumber: existingAcroFormRef.objectNumber,
        generation: existingAcroFormRef.generation,
        object: updatedAcroFormDict,
      });
    } else {
      const catalogEntries = new Map<string, PdfObject>(catalogObj.entries);
      catalogEntries.set("AcroForm", updatedAcroFormDict);
      updatedObjects.push({
        objectNumber: rootEntry.objectNumber,
        generation: rootEntry.generation,
        object: pdfDict(catalogEntries),
      });
    }

    // Preserve trailer /Info and /ID if present
    const infoEntry = parsed.trailer.entries.get("Info");
    const infoRef = infoEntry !== undefined && isPdfRef(infoEntry) ? infoEntry : undefined;

    let idPair: readonly [Uint8Array, Uint8Array] | undefined;
    const idEntry = parsed.resolve(parsed.trailer.entries.get("ID"));
    if (idEntry !== undefined && isPdfArray(idEntry) && idEntry.items.length >= 2) {
      const id0 = idEntry.items[0]!;
      const id1 = idEntry.items[1]!;
      if (isPdfHexString(id0) && isPdfHexString(id1)) {
        idPair = [id0.bytes, id1.bytes];
      }
    }

    const incrementalPdf = yield* Writer.writeIncrementalUpdate(
      pdfBytes,
      parsed.startXref,
      updatedObjects,
      {
        rootRef: rootEntry,
        size: newSize,
        infoRef,
        id: idPair,
      },
    );

    const output = new Uint8Array(incrementalPdf);
    const searchStart = pdfBytes.byteLength;

    // Locate placeholder /ByteRange and /Contents in the newly appended incremental section
    const byteRangeArrayPlaceholder = `[0 ${BYTERANGE_PLACEHOLDER_NUM} ${BYTERANGE_PLACEHOLDER_NUM} ${BYTERANGE_PLACEHOLDER_NUM}]`;
    const byteRangeNeedle = textEncoder.encode(`/ByteRange ${byteRangeArrayPlaceholder}`);
    const byteRangeKeyOffset = indexOfSubarray(output, byteRangeNeedle, searchStart);
    if (byteRangeKeyOffset === -1) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: "Failed to locate /ByteRange placeholder in incremental update",
          fieldName,
        }),
      );
    }
    const byteRangeArrayOffset = byteRangeKeyOffset + "/ByteRange ".length;

    const contentsPrefix = textEncoder.encode(`/Contents <${"0".repeat(32)}`);
    const contentsKeyOffset = indexOfSubarray(output, contentsPrefix, byteRangeKeyOffset);
    if (contentsKeyOffset === -1) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: "Failed to locate /Contents placeholder in incremental update",
          fieldName,
        }),
      );
    }
    const contentsLtOffset = contentsKeyOffset + "/Contents ".length;
    const contentsHexLen = placeholderBytes * 2;
    const contentsGtOffset = contentsLtOffset + 1 + contentsHexLen;

    if (
      contentsGtOffset >= output.byteLength ||
      output[contentsLtOffset] !== 0x3c ||
      output[contentsGtOffset] !== 0x3e
    ) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: "Corrupted /Contents placeholder bounds in incremental update",
          fieldName,
        }),
      );
    }

    // Patch /ByteRange in-place while preserving exact byte length
    const range0Len = contentsLtOffset;
    const range1Start = contentsGtOffset + 1;
    const range1Len = output.byteLength - range1Start;

    const actualByteRangeCore = `[0 ${range0Len} ${range1Start} ${range1Len}`;
    if (actualByteRangeCore.length + 1 > byteRangeArrayPlaceholder.length) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: "Actual /ByteRange exceeds reserved placeholder width",
          fieldName,
        }),
      );
    }
    const padSpaces = " ".repeat(byteRangeArrayPlaceholder.length - actualByteRangeCore.length - 1);
    const patchedByteRange = textEncoder.encode(`${actualByteRangeCore}${padSpaces}]`);
    output.set(patchedByteRange, byteRangeArrayOffset);

    // Compute digest over the two signed byte ranges
    const signedBytes = concatBytes(
      output.subarray(0, range0Len),
      output.subarray(range1Start, range1Start + range1Len),
    );
    const digest = yield* computeDigest(signer.digestAlgorithm, signedBytes);

    // Build CMS SignedData DER
    const cmsDer = yield* buildCmsSignedData({
      digest,
      signer,
      signingTime,
      subFilter,
    });

    if (cmsDer.byteLength > placeholderBytes) {
      return yield* Effect.fail(
        new PdfSignatureError({
          message: `CMS SignedData (${cmsDer.byteLength} bytes) exceeds placeholderBytes (${placeholderBytes}). Increase options.placeholderBytes.`,
          fieldName,
        }),
      );
    }

    // Write uppercase hex into /Contents <...> slot (trailing '0' padding preserved)
    writeUppercaseHex(output, contentsLtOffset + 1, cmsDer);

    return output;
  });

export function signPdf(
  pdfBytes: Uint8Array,
  options: SignPdfOptions & { readonly signer: PdfSignerService },
): Effect.Effect<Uint8Array, SignPdfError>;
export function signPdf(
  pdfBytes: Uint8Array,
  options?: SignPdfOptions,
): Effect.Effect<Uint8Array, SignPdfError, PdfSigner>;
export function signPdf(
  pdfBytes: Uint8Array,
  options?: SignPdfOptions,
): Effect.Effect<Uint8Array, SignPdfError, PdfSigner> {
  return signPdfImpl(pdfBytes, options);
}

export interface VerifySignaturesOptions {
  readonly verifier?: PdfSignatureVerifierService | undefined;
  readonly limits?: Partial<Limits.PdfLimits> | undefined;
}

export interface SignatureVerificationResult {
  readonly fieldName?: string | undefined;
  readonly valid: boolean;
  readonly integrityValid: boolean;
  readonly signatureValid: boolean;
  readonly coversWholeDocument: boolean;
  readonly signerCommonName?: string | undefined;
  readonly reason?: string | undefined;
  readonly location?: string | undefined;
  readonly contactInfo?: string | undefined;
  readonly signingTime?: Date | undefined;
  readonly subFilter?: string | undefined;
  readonly byteRange: readonly [number, number, number, number];
  readonly error?: string | undefined;
}

const extractContentsBytes = (obj: PdfObject | undefined): Uint8Array | undefined => {
  if (obj === undefined) {
    return undefined;
  }
  if (isPdfHexString(obj)) {
    return obj.bytes;
  }
  if (isPdfString(obj)) {
    const out = new Uint8Array(obj.value.length);
    for (let i = 0; i < obj.value.length; i++) {
      out[i] = obj.value.charCodeAt(i) & 0xff;
    }
    return out;
  }
  return undefined;
};

const extractByteRange = (
  obj: PdfObject | undefined,
): readonly [number, number, number, number] | undefined => {
  if (obj === undefined || !isPdfArray(obj) || obj.items.length !== 4) {
    return undefined;
  }
  const nums: Array<number> = [];
  for (const item of obj.items) {
    if (!isPdfNumber(item) || !Number.isInteger(item.value) || item.value < 0) {
      return undefined;
    }
    nums.push(item.value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
};

const verifySingleSignature = (
  pdfBytes: Uint8Array,
  sigDict: PdfDict,
  fieldName: string | undefined,
  parsed: Parser.ParsedPdf,
  verifier: PdfSignatureVerifierService,
): Effect.Effect<SignatureVerificationResult> =>
  Effect.gen(function* () {
    const subFilterObj = parsed.resolve(sigDict.entries.get("SubFilter"));
    const subFilter =
      subFilterObj !== undefined && isPdfName(subFilterObj) ? subFilterObj.value : undefined;

    const reasonObj = parsed.resolve(sigDict.entries.get("Reason"));
    const reason = reasonObj !== undefined && isPdfString(reasonObj) ? reasonObj.value : undefined;

    const locationObj = parsed.resolve(sigDict.entries.get("Location"));
    const location =
      locationObj !== undefined && isPdfString(locationObj) ? locationObj.value : undefined;

    const contactInfoObj = parsed.resolve(sigDict.entries.get("ContactInfo"));
    const contactInfo =
      contactInfoObj !== undefined && isPdfString(contactInfoObj)
        ? contactInfoObj.value
        : undefined;

    const nameObj = parsed.resolve(sigDict.entries.get("Name"));
    const dictName = nameObj !== undefined && isPdfString(nameObj) ? nameObj.value : undefined;

    const mObj = parsed.resolve(sigDict.entries.get("M"));
    const dictSigningTime =
      mObj !== undefined && isPdfString(mObj) ? parsePdfDate(mObj.value) : undefined;

    const byteRange = extractByteRange(parsed.resolve(sigDict.entries.get("ByteRange")));
    if (byteRange === undefined) {
      return {
        fieldName,
        valid: false,
        integrityValid: false,
        signatureValid: false,
        coversWholeDocument: false,
        signerCommonName: dictName,
        reason,
        location,
        contactInfo,
        signingTime: dictSigningTime,
        subFilter,
        byteRange: [0, 0, 0, 0] as const,
        error: "Missing or invalid /ByteRange in signature dictionary",
      };
    }

    const [b0, b1, b2, b3] = byteRange;
    const inBounds =
      b0 + b1 <= pdfBytes.byteLength && b2 >= b0 + b1 && b2 + b3 <= pdfBytes.byteLength;
    const coversWholeDocument = inBounds && b0 === 0 && b2 + b3 === pdfBytes.byteLength;

    if (!inBounds) {
      return {
        fieldName,
        valid: false,
        integrityValid: false,
        signatureValid: false,
        coversWholeDocument: false,
        signerCommonName: dictName,
        reason,
        location,
        contactInfo,
        signingTime: dictSigningTime,
        subFilter,
        byteRange,
        error: "Signature /ByteRange is out of bounds for the PDF byte length",
      };
    }

    const contentsBytes = extractContentsBytes(parsed.resolve(sigDict.entries.get("Contents")));
    if (contentsBytes === undefined || contentsBytes.byteLength === 0) {
      return {
        fieldName,
        valid: false,
        integrityValid: false,
        signatureValid: false,
        coversWholeDocument,
        signerCommonName: dictName,
        reason,
        location,
        contactInfo,
        signingTime: dictSigningTime,
        subFilter,
        byteRange,
        error: "Missing or empty /Contents in signature dictionary",
      };
    }

    const cmsResult = yield* Effect.result(parseCmsSignedData(contentsBytes));

    if (cmsResult._tag === "Failure") {
      return {
        fieldName,
        valid: false,
        integrityValid: false,
        signatureValid: false,
        coversWholeDocument,
        signerCommonName: dictName,
        reason,
        location,
        contactInfo,
        signingTime: dictSigningTime,
        subFilter,
        byteRange,
        error: cmsResult.failure.message,
      };
    }

    const cms = cmsResult.success;
    const signerCommonName = cms.signerCertificate.commonName ?? dictName;
    const signingTime = cms.signingTime ?? dictSigningTime;

    const signedBytes = concatBytes(pdfBytes.subarray(b0, b0 + b1), pdfBytes.subarray(b2, b2 + b3));

    const digestResult = yield* Effect.result(computeDigest(cms.digestAlgorithm, signedBytes));
    if (digestResult._tag === "Failure") {
      return {
        fieldName,
        valid: false,
        integrityValid: false,
        signatureValid: false,
        coversWholeDocument,
        signerCommonName,
        reason,
        location,
        contactInfo,
        signingTime,
        subFilter,
        byteRange,
        error: digestResult.failure.message,
      };
    }
    const computedDigest = digestResult.success;

    const integrityValid =
      cms.signedAttrsSetDer !== undefined
        ? cms.messageDigest !== undefined && bytesEqual(computedDigest, cms.messageDigest)
        : true;

    const verifyPayload = cms.signedAttrsSetDer ?? signedBytes;
    const sigVerifyResult = yield* Effect.result(
      verifier.verify({
        payload: verifyPayload,
        signature: cms.signature,
        publicKeySpkiDer: cms.signerCertificate.subjectPublicKeyInfoDer,
        digestAlgorithm: cms.digestAlgorithm,
        signatureAlgorithm: cms.signatureAlgorithm,
      }),
    );

    if (sigVerifyResult._tag === "Failure") {
      return {
        fieldName,
        valid: false,
        integrityValid,
        signatureValid: false,
        coversWholeDocument,
        signerCommonName,
        reason,
        location,
        contactInfo,
        signingTime,
        subFilter,
        byteRange,
        error: sigVerifyResult.failure.message,
      };
    }

    const signatureValid = sigVerifyResult.success;
    const valid = integrityValid && signatureValid && coversWholeDocument;

    let error: string | undefined;
    if (!integrityValid) {
      error = "Document digest does not match CMS messageDigest (document was modified)";
    } else if (!signatureValid) {
      error = "Cryptographic signature verification failed";
    } else if (!coversWholeDocument) {
      error = "Signature ByteRange does not cover the entire PDF document";
    }

    return {
      fieldName,
      valid,
      integrityValid,
      signatureValid,
      coversWholeDocument,
      signerCommonName,
      reason,
      location,
      contactInfo,
      signingTime,
      subFilter,
      byteRange,
      error,
    };
  });

export const verifySignatures = (
  pdfBytes: Uint8Array,
  options?: VerifySignaturesOptions,
): Effect.Effect<ReadonlyArray<SignatureVerificationResult>, SignPdfError> =>
  Effect.gen(function* () {
    const limits = yield* Limits.getLimits(options?.limits);
    const parsed = yield* Parser.parsePdf(pdfBytes, { limits });

    let verifier = options?.verifier;
    if (verifier === undefined) {
      const verifierOpt = yield* Effect.serviceOption(PdfSignatureVerifier);
      verifier = Option.getOrElse(verifierOpt, () => webCryptoVerifier);
    }

    // Map signature value object numbers -> fieldName from /FT /Sig fields
    const fieldNameBySigObjNum = new Map<number, string>();
    const inlineSigs: Array<{ readonly fieldName?: string | undefined; readonly dict: PdfDict }> =
      [];

    for (const obj of parsed.objects.values()) {
      if (!isPdfDict(obj)) {
        continue;
      }
      const ftObj = parsed.resolve(obj.entries.get("FT"));
      if (ftObj === undefined || !isPdfName(ftObj) || ftObj.value !== "Sig") {
        continue;
      }
      const tObj = parsed.resolve(obj.entries.get("T"));
      const fieldName = tObj !== undefined && isPdfString(tObj) ? tObj.value : undefined;
      const vEntry = obj.entries.get("V");
      if (vEntry === undefined) {
        continue;
      }
      if (isPdfRef(vEntry)) {
        if (fieldName !== undefined) {
          fieldNameBySigObjNum.set(vEntry.objectNumber, fieldName);
        }
      } else if (isPdfDict(vEntry)) {
        const typeObj = parsed.resolve(vEntry.entries.get("Type"));
        if (typeObj !== undefined && isPdfName(typeObj) && typeObj.value === "Sig") {
          inlineSigs.push({ fieldName, dict: vEntry });
        }
      }
    }

    // Collect all indirect /Type /Sig dictionaries
    const sigEntries: Array<{ readonly fieldName?: string | undefined; readonly dict: PdfDict }> =
      [];
    for (const [objNum, obj] of parsed.objects.entries()) {
      if (!isPdfDict(obj)) {
        continue;
      }
      const typeObj = parsed.resolve(obj.entries.get("Type"));
      if (typeObj !== undefined && isPdfName(typeObj) && typeObj.value === "Sig") {
        sigEntries.push({
          fieldName: fieldNameBySigObjNum.get(objNum),
          dict: obj,
        });
      }
    }
    for (const inline of inlineSigs) {
      sigEntries.push(inline);
    }

    const results: Array<SignatureVerificationResult> = [];
    for (const entry of sigEntries) {
      const result = yield* verifySingleSignature(
        pdfBytes,
        entry.dict,
        entry.fieldName,
        parsed,
        verifier,
      );
      results.push(result);
    }

    return results;
  });
