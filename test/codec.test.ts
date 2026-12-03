import * as path from "node:path";
import { Effect } from "effect";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import {
  applyPredictor,
  ascii85Decode,
  ascii85Encode,
  asciiHexDecode,
  asciiHexEncode,
  decodeFilter,
  decodeFilterChain,
  flateDecode,
  flateEncode,
  lzwDecode,
  runLengthDecode,
  runLengthEncode,
} from "../src/Codec.js";
import { pdfDict, pdfNumber } from "../src/Object.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Minimal MSB-first PDF LZW encoder for test fixtures (supports EarlyChange 0 and 1). */
const lzwEncodeForTest = (input: Uint8Array, earlyChange: 0 | 1 = 1): Uint8Array => {
  const bytes: Array<number> = [];
  let bitBuf = 0;
  let bitsInBuf = 0;

  const writeCode = (code: number, width: number): void => {
    bitBuf = (bitBuf << width) | code;
    bitsInBuf += width;
    while (bitsInBuf >= 8) {
      bitsInBuf -= 8;
      bytes.push((bitBuf >>> bitsInBuf) & 0xff);
    }
  };

  let table = new Map<string, number>();
  const resetTable = (): void => {
    table = new Map<string, number>();
    for (let i = 0; i < 256; i++) {
      table.set(String.fromCharCode(i), i);
    }
  };

  resetTable();
  let nextCode = 258;
  let codeSize = 9;

  writeCode(256, codeSize); // Clear table

  let current = "";
  for (let i = 0; i < input.byteLength; i++) {
    const ch = String.fromCharCode(input[i] ?? 0);
    const combined = current + ch;
    if (table.has(combined)) {
      current = combined;
    } else {
      const code = table.get(current);
      if (code !== undefined) {
        writeCode(code, codeSize);
      }
      if (nextCode < 4096) {
        table.set(combined, nextCode++);
        const threshold = (1 << codeSize) - earlyChange;
        if (nextCode > threshold && codeSize < 12) {
          codeSize++;
        }
      } else {
        writeCode(256, codeSize);
        resetTable();
        nextCode = 258;
        codeSize = 9;
      }
      current = ch;
    }
  }

  if (current.length > 0) {
    const code = table.get(current);
    if (code !== undefined) {
      writeCode(code, codeSize);
    }
  }

  writeCode(257, codeSize); // EOD
  if (bitsInBuf > 0) {
    bytes.push((bitBuf << (8 - bitsInBuf)) & 0xff);
  }
  return Uint8Array.from(bytes);
};

const rawDeflateForTest = async (data: Uint8Array): Promise<Uint8Array> => {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const stream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  }).pipeThrough(new CompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
};

describe("Flate codec", () => {
  it("round-trips empty, text, binary, and multi-chunk data", async () => {
    const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const large = new Uint8Array(150_000);
    let seed = 0x12345678;
    for (let i = 0; i < large.byteLength; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      large[i] = seed & 0xff;
    }

    const cases = [new Uint8Array(0), enc.encode("Hello, PDF FlateDecode!"), allBytes, large];

    for (const input of cases) {
      const roundTripped = await Effect.runPromise(
        flateEncode(input).pipe(Effect.flatMap((compressed) => flateDecode(compressed))),
      );
      expect(roundTripped).toEqual(input);
    }
  });

  it("handles empty 0-byte compressed input gracefully", async () => {
    const decoded = await Effect.runPromise(flateDecode(new Uint8Array(0)));
    expect(decoded).toEqual(new Uint8Array(0));
  });

  it("falls back to raw deflate when zlib header is absent", async () => {
    const payload = enc.encode("Raw deflate stream without zlib wrapper");
    const rawCompressed = await rawDeflateForTest(payload);
    const decoded = await Effect.runPromise(flateDecode(rawCompressed));
    expect(decoded).toEqual(payload);
  });

  it("fails with PdfCompressionError on malformed input", async () => {
    const err = await Effect.runPromise(
      Effect.flip(flateDecode(new Uint8Array([0xff, 0xfe, 0xfd, 0x01, 0x02]))),
    );
    expect(err._tag).toBe("PdfCompressionError");
    if (err._tag === "PdfCompressionError") {
      expect(err.filter).toBe("FlateDecode");
    }
  });

  it("fails with PdfCompressionError on valid zlib header with corrupt body", async () => {
    // 0x78 0x9c is a valid zlib header, followed by garbage
    const err = await Effect.runPromise(
      Effect.flip(flateDecode(new Uint8Array([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff]))),
    );
    expect(err._tag).toBe("PdfCompressionError");
  });

  it("rejects zip-bomb exceeding maxDecompressedBytes with PdfLimitError", async () => {
    const oneMiB = new Uint8Array(1024 * 1024); // 1 MiB of zeros compresses to ~1 KiB
    const compressed = await Effect.runPromise(flateEncode(oneMiB));
    expect(compressed.byteLength).toBeLessThan(2048);

    const err = await Effect.runPromise(
      Effect.flip(
        flateDecode(compressed, {
          maxDecompressedBytes: 64 * 1024,
          maxInflationRatio: 10_000,
        }),
      ),
    );
    expect(err._tag).toBe("PdfLimitError");
    if (err._tag === "PdfLimitError") {
      expect(err.limit).toBe("maxDecompressedBytes");
      expect(err.max).toBe(64 * 1024);
      expect(err.actual).toBeGreaterThan(64 * 1024);
    }
  });

  it("rejects zip-bomb exceeding maxInflationRatio with PdfLimitError", async () => {
    const oneMiB = new Uint8Array(1024 * 1024);
    const compressed = await Effect.runPromise(flateEncode(oneMiB));

    const err = await Effect.runPromise(
      Effect.flip(
        flateDecode(compressed, {
          maxDecompressedBytes: 10 * 1024 * 1024,
          maxInflationRatio: 50,
        }),
      ),
    );
    expect(err._tag).toBe("PdfLimitError");
    if (err._tag === "PdfLimitError") {
      expect(err.limit).toBe("maxInflationRatio");
      expect(err.max).toBe(50);
      expect(err.actual).toBeGreaterThan(50);
    }
  });
});

describe("ASCIIHex codec", () => {
  it("round-trips empty and binary data", async () => {
    for (const input of [new Uint8Array(0), new Uint8Array([0x00, 0x0f, 0x4a, 0xde, 0xad, 0xff])]) {
      const encoded = await Effect.runPromise(asciiHexEncode(input));
      expect(encoded[encoded.byteLength - 1]).toBe(0x3e); // '>'
      const decoded = await Effect.runPromise(asciiHexDecode(encoded));
      expect(decoded).toEqual(input);
    }
  });

  it("ignores PDF whitespace, handles lowercase, odd trailing nibble, and EOD marker", async () => {
    const encoded = enc.encode(" 4a\t\n5b\r\f 7 > ignored garbage !!!");
    const decoded = await Effect.runPromise(asciiHexDecode(encoded));
    expect(decoded).toEqual(new Uint8Array([0x4a, 0x5b, 0x70]));
  });

  it("fails with PdfCompressionError on invalid hex characters", async () => {
    const err = await Effect.runPromise(Effect.flip(asciiHexDecode(enc.encode("4A5G>"))));
    expect(err._tag).toBe("PdfCompressionError");
    expect(err.filter).toBe("ASCIIHexDecode");
  });
});

describe("ASCII85 codec", () => {
  it("round-trips lengths 0..9 and zero-tuple shorthand", async () => {
    const cases = [
      new Uint8Array(0),
      new Uint8Array([0x41]),
      new Uint8Array([0x41, 0x42]),
      new Uint8Array([0x41, 0x42, 0x43]),
      new Uint8Array([0x41, 0x42, 0x43, 0x44]),
      new Uint8Array([0, 0, 0, 0]),
      new Uint8Array([0, 0, 0, 0, 1, 2, 3]),
      enc.encode("Man is distinguished, not only by his reason"),
    ];

    for (const input of cases) {
      const encoded = await Effect.runPromise(ascii85Encode(input));
      if (input.byteLength === 4 && input.every((b) => b === 0)) {
        expect(dec.decode(encoded)).toBe("z~>");
      }
      const decoded = await Effect.runPromise(ascii85Decode(encoded));
      expect(decoded).toEqual(input);
    }
  });

  it("decodes known ASCII85 vectors with whitespace and z shorthand", async () => {
    const decoded = await Effect.runPromise(ascii85Decode(enc.encode("9j qo^\n z ~>\x00garbage")));
    expect(decoded).toEqual(new Uint8Array([0x4d, 0x61, 0x6e, 0x20, 0, 0, 0, 0]));
  });

  it("fails with PdfCompressionError on malformed inputs", async () => {
    const badInputs = [
      "abz~>", // z inside partial tuple
      "a~>", // single trailing character
      "9jqo^~!", // '~' not followed by '>'
      "uuuuu~>", // 32-bit overflow
      "9jqo^v~>", // byte > 'u'
    ];
    for (const bad of badInputs) {
      const err = await Effect.runPromise(Effect.flip(ascii85Decode(enc.encode(bad))));
      expect(err._tag).toBe("PdfCompressionError");
      expect(err.filter).toBe("ASCII85Decode");
    }
  });
});

describe("RunLength codec", () => {
  it("round-trips empty, literals, repeats, and runs longer than 128 bytes", async () => {
    const longRepeat = new Uint8Array(300).fill(0x42);
    const mixed = new Uint8Array([1, 2, 3, 4, 5, 5, 5, 5, 5, 6, 7, 8, 9, 9, 10, 11, 11, 11, 12]);

    for (const input of [new Uint8Array(0), enc.encode("abcdef"), longRepeat, mixed]) {
      const encoded = await Effect.runPromise(runLengthEncode(input));
      expect(encoded[encoded.byteLength - 1]).toBe(128);
      const decoded = await Effect.runPromise(runLengthDecode(encoded));
      expect(decoded).toEqual(input);
    }
  });

  it("fails with PdfCompressionError on truncated runs", async () => {
    // Literal count 5 (6 bytes expected), only 2 provided
    const errLit = await Effect.runPromise(
      Effect.flip(runLengthDecode(new Uint8Array([5, 0x41, 0x42]))),
    );
    expect(errLit._tag).toBe("PdfCompressionError");

    // Repeat marker without value byte
    const errRep = await Effect.runPromise(Effect.flip(runLengthDecode(new Uint8Array([250]))));
    expect(errRep._tag).toBe("PdfCompressionError");
  });

  it("enforces CodecLimits on RunLengthDecode", async () => {
    // 10 repeated blocks of 128 bytes = 1280 bytes from 21 bytes (ratio ~61)
    const encoded = await Effect.runPromise(runLengthEncode(new Uint8Array(1280).fill(0xaa)));

    const errBytes = await Effect.runPromise(
      Effect.flip(runLengthDecode(encoded, { maxDecompressedBytes: 500 })),
    );
    expect(errBytes._tag).toBe("PdfLimitError");

    const errRatio = await Effect.runPromise(
      Effect.flip(runLengthDecode(encoded, { maxInflationRatio: 10 })),
    );
    expect(errRatio._tag).toBe("PdfLimitError");
  });
});

describe("LZW codec", () => {
  it("decodes the PDF 1.7 specification LZW example", async () => {
    // PDF 1.7 §7.4.4.2 example: 80 0B 60 50 22 0C 0C 85 01 -> [45, 45, 45, 45, 45, 65, 45, 45, 45, 66]
    const specEncoded = new Uint8Array([0x80, 0x0b, 0x60, 0x50, 0x22, 0x0c, 0x0c, 0x85, 0x01]);
    const decoded = await Effect.runPromise(lzwDecode(specEncoded));
    expect(decoded).toEqual(new Uint8Array([45, 45, 45, 45, 45, 65, 45, 45, 45, 66]));
  });

  it("handles KwKwK special case and EarlyChange 0 and 1 across 9->10 bit width increase", async () => {
    // Generate enough distinct patterns to exceed 511 dictionary entries
    const payload = new Uint8Array(2500);
    for (let i = 0; i < payload.byteLength; i++) {
      payload[i] = ((i * 7) ^ (i >> 2)) & 0xff;
    }

    for (const earlyChange of [1, 0] as const) {
      const encoded = lzwEncodeForTest(payload, earlyChange);
      const decoded = await Effect.runPromise(lzwDecode(encoded, earlyChange));
      expect(decoded).toEqual(payload);
    }

    // KwKwK pattern
    const kwkwk = enc.encode("ABABABABABABABABABA");
    const decodedKw = await Effect.runPromise(lzwDecode(lzwEncodeForTest(kwkwk, 1), 1));
    expect(decodedKw).toEqual(kwkwk);
  });

  it("fails with PdfCompressionError on malformed LZW input", async () => {
    const badEarly = await Effect.runPromise(Effect.flip(lzwDecode(new Uint8Array([0x80]), 2)));
    expect(badEarly._tag).toBe("PdfCompressionError");

    // 9-bit code 300 as first code (0b100101100 -> 0x96, 0x00)
    const badInitial = await Effect.runPromise(
      Effect.flip(lzwDecode(new Uint8Array([0x96, 0x00]))),
    );
    expect(badInitial._tag).toBe("PdfCompressionError");
  });

  it("enforces CodecLimits on LZWDecode", async () => {
    const zeros = new Uint8Array(32_768);
    const encoded = lzwEncodeForTest(zeros, 1);

    const errBytes = await Effect.runPromise(
      Effect.flip(lzwDecode(encoded, 1, { maxDecompressedBytes: 1024, maxInflationRatio: 10_000 })),
    );
    expect(errBytes._tag).toBe("PdfLimitError");

    const errRatio = await Effect.runPromise(
      Effect.flip(lzwDecode(encoded, 1, { maxDecompressedBytes: 1_000_000, maxInflationRatio: 5 })),
    );
    expect(errRatio._tag).toBe("PdfLimitError");
  });
});

describe("Predictors", () => {
  it("passes through unchanged for Predictor 1", async () => {
    const raw = new Uint8Array([1, 2, 3, 4]);
    const out = await Effect.runPromise(applyPredictor(raw, pdfDict({ Predictor: pdfNumber(1) })));
    expect(out).toEqual(raw);
  });

  it("decodes TIFF Predictor 2 (8-bit RGB, 16-bit, and 4-bit)", async () => {
    // 8-bit RGB: 3 columns, 3 colors -> 9 bytes per row
    // Original: [10, 20, 30, 15, 25, 35, 10, 20, 40]
    // Diff:     [10, 20, 30,  5,  5,  5, 251, 251, 5]
    const diffRgb = new Uint8Array([10, 20, 30, 5, 5, 5, 251, 251, 5]);
    const outRgb = await Effect.runPromise(
      applyPredictor(
        diffRgb,
        pdfDict({
          Predictor: pdfNumber(2),
          Columns: pdfNumber(3),
          Colors: pdfNumber(3),
          BitsPerComponent: pdfNumber(8),
        }),
      ),
    );
    expect(outRgb).toEqual(new Uint8Array([10, 20, 30, 15, 25, 35, 10, 20, 40]));

    // 4-bit grayscale: 4 columns -> 2 bytes per row
    // Original nibbles: 2, 5, 9, 1 -> bytes [0x25, 0x91]
    // Diffs mod 16:     2, 3, 4, 8 -> bytes [0x23, 0x48]
    const out4 = await Effect.runPromise(
      applyPredictor(
        new Uint8Array([0x23, 0x48]),
        pdfDict({
          Predictor: pdfNumber(2),
          Columns: pdfNumber(4),
          Colors: pdfNumber(1),
          BitsPerComponent: pdfNumber(4),
        }),
      ),
    );
    expect(out4).toEqual(new Uint8Array([0x25, 0x91]));
  });

  it("decodes PNG predictors None, Sub, Up, Average, and Paeth", async () => {
    // 4 columns, 1 color, 8 bpc -> rowBytes = 4, encodedRowBytes = 5
    // Row 0 (None = 0):    [10, 20, 30, 40]
    // Row 1 (Sub = 1):     raw [5, 5, 5, 5] -> [5, 10, 15, 20]
    // Row 2 (Up = 2):      raw [1, 2, 3, 4] -> [6, 12, 18, 24]
    // Row 3 (Average = 3): raw [0, 0, 0, 0]
    //   x=0: (0 + floor((0+6)/2)) = 3
    //   x=1: (0 + floor((3+12)/2)) = 7
    //   x=2: (0 + floor((7+18)/2)) = 12
    //   x=3: (0 + floor((12+24)/2)) = 18
    // Row 4 (Paeth = 4):   raw [1, 1, 1, 1]
    //   x=0: a=0, b=3, c=0 -> paeth=3 -> 4
    //   x=1: a=4, b=7, c=3 -> p=8, pa=4, pb=1, pc=5 -> b=7 -> 8
    //   x=2: a=8, b=12, c=7 -> p=13, pa=5, pb=1, pc=6 -> b=12 -> 13
    //   x=3: a=13, b=18, c=12 -> p=19, pa=6, pb=1, pc=7 -> b=18 -> 19
    const encoded = new Uint8Array([
      0, 10, 20, 30, 40, 1, 5, 5, 5, 5, 2, 1, 2, 3, 4, 3, 0, 0, 0, 0, 4, 1, 1, 1, 1,
    ]);

    const decoded = await Effect.runPromise(
      applyPredictor(
        encoded,
        pdfDict({
          Predictor: pdfNumber(15),
          Columns: pdfNumber(4),
          Colors: pdfNumber(1),
          BitsPerComponent: pdfNumber(8),
        }),
      ),
    );

    expect(decoded).toEqual(
      new Uint8Array([10, 20, 30, 40, 5, 10, 15, 20, 6, 12, 18, 24, 3, 7, 12, 18, 4, 8, 13, 19]),
    );
  });

  it("fails with PdfCompressionError on invalid predictor parameters or filter byte", async () => {
    const badPred = await Effect.runPromise(
      Effect.flip(applyPredictor(new Uint8Array([1, 2]), pdfDict({ Predictor: pdfNumber(99) }))),
    );
    expect(badPred._tag).toBe("PdfCompressionError");

    const badRowFilter = await Effect.runPromise(
      Effect.flip(
        applyPredictor(
          new Uint8Array([9, 1, 2]),
          pdfDict({ Predictor: pdfNumber(12), Columns: pdfNumber(2) }),
        ),
      ),
    );
    expect(badRowFilter._tag).toBe("PdfCompressionError");
  });
});

describe("decodeFilter and decodeFilterChain", () => {
  it("decodes multi-filter chains and supports filter abbreviations with DecodeParms", async () => {
    // Original XRefStm-like 2 rows of 3 bytes: [1, 0, 15], [1, 0, 30]
    // PNG Up encoded: [2, 1, 0, 15, 2, 0, 0, 15]
    const pngUp = new Uint8Array([2, 1, 0, 15, 2, 0, 0, 15]);
    const flated = await Effect.runPromise(flateEncode(pngUp));
    const a85 = await Effect.runPromise(ascii85Encode(flated));

    const parms = pdfDict({ Predictor: pdfNumber(12), Columns: pdfNumber(3) });
    const decoded = await Effect.runPromise(
      decodeFilterChain(a85, ["/A85", "Fl"], [undefined, parms]),
    );
    expect(decoded).toEqual(new Uint8Array([1, 0, 15, 1, 0, 30]));
  });

  it("fails with PdfCompressionError for unsupported filters", async () => {
    const err = await Effect.runPromise(
      Effect.flip(decodeFilter("DCTDecode", new Uint8Array([1, 2, 3]))),
    );
    expect(err._tag).toBe("PdfCompressionError");
    if (err._tag === "PdfCompressionError") {
      expect(err.filter).toBe("DCTDecode");
    }
  });
});

describe("browser bundle safety", () => {
  it("bundles src/Codec.ts for browser with zero Node built-ins", async () => {
    const warnings: Array<string> = [];
    const bundle = await rolldown({
      input: path.resolve("src/Codec.ts"),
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
      expect(chunk.moduleIds.some((i) => i.startsWith("node:"))).toBe(false);
      expect(chunk.imports.some((i) => i.startsWith("node:"))).toBe(false);
      expect(chunk.code).not.toMatch(/node:(fs|path|os|crypto|stream|zlib|buffer)/);
      expect(chunk.code).not.toMatch(/\bBuffer\./);
    } finally {
      await bundle.close();
    }
  });
});
