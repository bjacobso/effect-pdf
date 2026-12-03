---
"effect-pdf": patch
---

Use `effect/crypto` (`Digest` incl. MD5, `Cipher`, `SecureRandom`) in `PdfCrypto` and honor Effect's `FileSystem` service in `readPdfFile`/`writePdfFile` when provided.
