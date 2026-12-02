---
"effect-pdf": minor
---

Release `0.2.0` of `effect-pdf` — adding pluggable Effect crypto services, PDF encryption/decryption, PAdES/PKCS#7/CMS digital signatures, XFA inspection/stripping/data XML APIs, and expanded AcroForm widget/appearance support.

### Highlights

- **Pluggable Effect Crypto Services (`effect-pdf/Crypto` & `effect-pdf/node`):** Introduced `PdfCrypto` with browser-safe `WebCrypto` (WebCrypto API + pure-TS fallbacks) and `NodeCryptoLive` (`node:crypto`), alongside `PdfSigner`, `PdfSignatureVerifier`, and `Clock`-aware signing timestamps.
- **PDF Encryption & Decryption (`effect-pdf/Security`):** Full encryption and decryption support for RC4-40, RC4-128, AES-128, and AES-256 (R5/R6), `ignoreEncryption` loading mode, and automatic transparent decryption of owner-only encrypted documents.
- **PAdES / PKCS#7 / CMS Digital Signatures (`effect-pdf/Asn1` & `effect-pdf/Signature`):** Added `signPdf`, `verifySignatures`, `SignatureField` inspection, and `removeUsageRights` backed by pure-TS ASN.1 DER encoding/decoding.
- **XFA Forms (`effect-pdf/Xfa`):** Added XFA detection, `stripXfa` to remove XFA payloads while preserving AcroForm fields, and `<xfa:data>` XML read/write helpers.
- **AcroForm & `Effect.Schema` Enhancements (`effect-pdf/Form` & `effect-pdf/Schema`):** Added full widget metadata, read-only/removal/multi-widget/appearance APIs, and automatic `/AP /N` appearance stream wiring in `Schema.fillForm`.
