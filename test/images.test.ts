import { Effect, Result } from "effect";
import { PDFDict, PDFDocument, PDFName, PDFRef, PDFStream } from "pdf-lib";
import { describe, expect, it } from "vitest";
import * as Codec from "../src/Codec.js";
import * as Document from "../src/Document.js";
import * as Image from "../src/Image.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfNumber,
  isPdfRef,
  isPdfStream,
  pdfDict,
  pdfNumber,
  pdfStream,
} from "../src/Object.js";

const textEncoder = new TextEncoder();

// --- Synthetic JPEG builders ---

const concatBytes = (...parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  let total = 0;
  for (const part of parts) {
    total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
};

const jpegSegment = (marker: number, payload: Uint8Array): Uint8Array => {
  const len = payload.byteLength + 2;
  const out = new Uint8Array(2 + len);
  out[0] = 0xff;
  out[1] = marker;
  out[2] = (len >> 8) & 0xff;
  out[3] = len & 0xff;
  out.set(payload, 4);
  return out;
};

const buildSyntheticJpeg = (options: {
  readonly width: number;
  readonly height: number;
  readonly components: number;
  readonly precision?: number;
  readonly sofMarker?: number;
  readonly includeApp0?: boolean;
  readonly includeAdobeApp14?: boolean;
  readonly includeComment?: boolean;
}): Uint8Array => {
  const parts: Array<Uint8Array> = [new Uint8Array([0xff, 0xd8])]; // SOI

  if (options.includeApp0 ?? true) {
    // Minimal JFIF APP0
    parts.push(
      jpegSegment(
        0xe0,
        new Uint8Array([
          0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
        ]),
      ),
    );
  }

  if (options.includeComment) {
    parts.push(jpegSegment(0xfe, textEncoder.encode("synthetic test jpeg")));
  }

  if (options.includeAdobeApp14) {
    // "Adobe" + version(2) + flags0(2) + flags1(2) + transform(1) = 12 bytes
    parts.push(
      jpegSegment(
        0xee,
        new Uint8Array([0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x02]),
      ),
    );
  }

  // Minimal SOF segment: precision(1), height(2), width(2), components(1), component specs(3 * components)
  const precision = options.precision ?? 8;
  const sofPayload = new Uint8Array(6 + options.components * 3);
  sofPayload[0] = precision;
  sofPayload[1] = (options.height >> 8) & 0xff;
  sofPayload[2] = options.height & 0xff;
  sofPayload[3] = (options.width >> 8) & 0xff;
  sofPayload[4] = options.width & 0xff;
  sofPayload[5] = options.components;
  for (let i = 0; i < options.components; i++) {
    sofPayload[6 + i * 3] = i + 1; // component ID
    sofPayload[6 + i * 3 + 1] = 0x11; // sampling factors
    sofPayload[6 + i * 3 + 2] = 0; // quantization table
  }
  parts.push(jpegSegment(options.sofMarker ?? 0xc0, sofPayload));

  // Minimal SOS + dummy scan data + EOI
  const sosPayload = new Uint8Array(1 + options.components * 2 + 3);
  sosPayload[0] = options.components;
  for (let i = 0; i < options.components; i++) {
    sosPayload[1 + i * 2] = i + 1;
    sosPayload[1 + i * 2 + 1] = 0x00;
  }
  sosPayload[1 + options.components * 2 + 1] = 63;
  parts.push(jpegSegment(0xda, sosPayload));
  parts.push(new Uint8Array([0x00, 0x3f, 0xff, 0xd9])); // scan payload + EOI

  return concatBytes(...parts);
};

// --- Synthetic PNG builders ---

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = (CRC32_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

const writeUint32BE = (buf: Uint8Array, offset: number, value: number): void => {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
};

const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.byteLength);
  writeUint32BE(out, 0, data.byteLength);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.byteLength));
  writeUint32BE(out, 8 + data.byteLength, crc);
  return out;
};

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
};

const filterPngRows = (
  unfiltered: Uint8Array,
  rowBytes: number,
  height: number,
  bpp: number,
  filterTypes: ReadonlyArray<number>,
): Uint8Array => {
  const out = new Uint8Array(height * (rowBytes + 1));
  for (let r = 0; r < height; r++) {
    const filterType = filterTypes[r % filterTypes.length] ?? 0;
    const inStart = r * rowBytes;
    const outStart = r * (rowBytes + 1);
    out[outStart] = filterType;

    for (let x = 0; x < rowBytes; x++) {
      const cur = unfiltered[inStart + x] ?? 0;
      const left = x >= bpp ? (unfiltered[inStart + x - bpp] ?? 0) : 0;
      const up = r > 0 ? (unfiltered[inStart - rowBytes + x] ?? 0) : 0;
      const upLeft = r > 0 && x >= bpp ? (unfiltered[inStart - rowBytes + x - bpp] ?? 0) : 0;

      let encoded: number;
      switch (filterType) {
        case 0:
          encoded = cur;
          break;
        case 1:
          encoded = (cur - left) & 0xff;
          break;
        case 2:
          encoded = (cur - up) & 0xff;
          break;
        case 3:
          encoded = (cur - ((left + up) >>> 1)) & 0xff;
          break;
        case 4:
          encoded = (cur - paeth(left, up, upLeft)) & 0xff;
          break;
        default:
          encoded = cur;
      }
      out[outStart + 1 + x] = encoded;
    }
  }
  return out;
};

const buildSyntheticPng = async (options: {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace?: number;
  readonly palette?: Uint8Array;
  readonly trns?: Uint8Array;
  readonly rawScanlines: Uint8Array;
  readonly splitIdatAt?: number;
}): Promise<Uint8Array> => {
  const ihdr = new Uint8Array(13);
  writeUint32BE(ihdr, 0, options.width);
  writeUint32BE(ihdr, 4, options.height);
  ihdr[8] = options.bitDepth;
  ihdr[9] = options.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = options.interlace ?? 0;

  const compressed = await Effect.runPromise(Codec.flateEncode(options.rawScanlines));

  const chunks: Array<Uint8Array> = [PNG_SIG, pngChunk("IHDR", ihdr)];
  if (options.palette !== undefined) {
    chunks.push(pngChunk("PLTE", options.palette));
  }
  if (options.trns !== undefined) {
    chunks.push(pngChunk("tRNS", options.trns));
  }
  if (
    options.splitIdatAt !== undefined &&
    options.splitIdatAt > 0 &&
    options.splitIdatAt < compressed.byteLength
  ) {
    chunks.push(pngChunk("IDAT", compressed.subarray(0, options.splitIdatAt)));
    chunks.push(pngChunk("IDAT", compressed.subarray(options.splitIdatAt)));
  } else {
    chunks.push(pngChunk("IDAT", compressed));
  }
  chunks.push(pngChunk("IEND", new Uint8Array(0)));

  return concatBytes(...chunks);
};

// --- Tests ---

describe("Image embedding", () => {
  describe("JPEG embedding", () => {
    it("embeds a minimal RGB JPEG and extracts dimensions and XObject properties", async () => {
      const jpegBytes = buildSyntheticJpeg({
        width: 320,
        height: 240,
        components: 3,
        includeComment: true,
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedJpeg(initial, jpegBytes);
        }),
      );

      expect(image.width).toBe(320);
      expect(image.height).toBe(240);
      expect(image.bitsPerComponent).toBe(8);
      expect(image.colorSpace).toBe("DeviceRGB");
      expect(image.format).toBe("jpeg");
      expect(image.hasAlpha).toBe(false);
      expect(image.smaskRef).toBeUndefined();

      const obj = Document.getObject(doc, image.ref);
      expect(obj !== undefined && isPdfStream(obj)).toBe(true);
      if (obj !== undefined && isPdfStream(obj)) {
        expect(obj.data).toEqual(jpegBytes);
        const type = obj.dict.entries.get("Type");
        const subtype = obj.dict.entries.get("Subtype");
        const filter = obj.dict.entries.get("Filter");
        const colorSpace = obj.dict.entries.get("ColorSpace");
        const width = obj.dict.entries.get("Width");
        const height = obj.dict.entries.get("Height");
        const bpc = obj.dict.entries.get("BitsPerComponent");

        expect(type !== undefined && isPdfName(type) ? type.value : undefined).toBe("XObject");
        expect(subtype !== undefined && isPdfName(subtype) ? subtype.value : undefined).toBe(
          "Image",
        );
        expect(filter !== undefined && isPdfName(filter) ? filter.value : undefined).toBe(
          "DCTDecode",
        );
        expect(
          colorSpace !== undefined && isPdfName(colorSpace) ? colorSpace.value : undefined,
        ).toBe("DeviceRGB");
        expect(width !== undefined && isPdfNumber(width) ? width.value : undefined).toBe(320);
        expect(height !== undefined && isPdfNumber(height) ? height.value : undefined).toBe(240);
        expect(bpc !== undefined && isPdfNumber(bpc) ? bpc.value : undefined).toBe(8);
        expect(obj.dict.entries.get("Decode")).toBeUndefined();
      }
    });

    it("embeds a Grayscale JPEG (SOF2 progressive) as DeviceGray", async () => {
      const jpegBytes = buildSyntheticJpeg({
        width: 64,
        height: 48,
        components: 1,
        sofMarker: 0xc2,
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedJpeg(initial, jpegBytes);
        }),
      );

      expect(image.width).toBe(64);
      expect(image.height).toBe(48);
      expect(image.colorSpace).toBe("DeviceGray");

      const obj = Document.getObject(doc, image.ref);
      expect(obj !== undefined && isPdfStream(obj)).toBe(true);
      if (obj !== undefined && isPdfStream(obj)) {
        const cs = obj.dict.entries.get("ColorSpace");
        expect(cs !== undefined && isPdfName(cs) ? cs.value : undefined).toBe("DeviceGray");
      }
    });

    it("adds inverted /Decode array for Adobe APP14 CMYK JPEGs", async () => {
      const jpegBytes = buildSyntheticJpeg({
        width: 100,
        height: 50,
        components: 4,
        includeAdobeApp14: true,
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedJpeg(initial, jpegBytes);
        }),
      );

      expect(image.colorSpace).toBe("DeviceCMYK");
      const obj = Document.getObject(doc, image.ref);
      expect(obj !== undefined && isPdfStream(obj)).toBe(true);
      if (obj !== undefined && isPdfStream(obj)) {
        const decode = obj.dict.entries.get("Decode");
        expect(decode !== undefined && isPdfArray(decode)).toBe(true);
        if (decode !== undefined && isPdfArray(decode)) {
          expect(decode.items.map((item) => (isPdfNumber(item) ? item.value : -1))).toEqual([
            1, 0, 1, 0, 1, 0, 1, 0,
          ]);
        }
      }
    });
  });

  describe("PNG embedding", () => {
    it("embeds an 8-bit RGB PNG without SMask", async () => {
      // 2x2 RGB pixels
      const pixels = new Uint8Array([
        255,
        0,
        0,
        0,
        255,
        0, // row 0
        0,
        0,
        255,
        255,
        255,
        0, // row 1
      ]);
      const rawScanlines = filterPngRows(pixels, 6, 2, 3, [0]);
      const pngBytes = await buildSyntheticPng({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType: 2,
        rawScanlines,
        splitIdatAt: 5, // also test multi-IDAT concatenation
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedPng(initial, pngBytes);
        }),
      );

      expect(image.width).toBe(2);
      expect(image.height).toBe(2);
      expect(image.bitsPerComponent).toBe(8);
      expect(image.colorSpace).toBe("DeviceRGB");
      expect(image.format).toBe("png");
      expect(image.hasAlpha).toBe(false);
      expect(image.smaskRef).toBeUndefined();

      const obj = Document.getObject(doc, image.ref);
      expect(obj !== undefined && isPdfStream(obj)).toBe(true);
      if (obj !== undefined && isPdfStream(obj)) {
        expect(obj.dict.entries.get("SMask")).toBeUndefined();
        const decoded = await Effect.runPromise(Codec.flateDecode(obj.data));
        expect(decoded).toEqual(pixels);
      }
    });

    it("embeds an 8-bit RGBA PNG with a grayscale /SMask stream", async () => {
      // 2x2 RGBA pixels
      const rgba = new Uint8Array([
        255,
        10,
        20,
        255,
        30,
        40,
        50,
        128, // row 0
        60,
        70,
        80,
        64,
        90,
        100,
        110,
        0, // row 1
      ]);
      const expectedRgb = new Uint8Array([255, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110]);
      const expectedAlpha = new Uint8Array([255, 128, 64, 0]);

      const rawScanlines = filterPngRows(rgba, 8, 2, 4, [0]);
      const pngBytes = await buildSyntheticPng({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType: 6,
        rawScanlines,
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedPng(initial, pngBytes);
        }),
      );

      expect(image.colorSpace).toBe("DeviceRGB");
      expect(image.hasAlpha).toBe(true);
      expect(image.smaskRef).toBeDefined();

      const imgObj = Document.getObject(doc, image.ref);
      expect(imgObj !== undefined && isPdfStream(imgObj)).toBe(true);
      if (imgObj !== undefined && isPdfStream(imgObj)) {
        const smaskEntry = imgObj.dict.entries.get("SMask");
        expect(smaskEntry !== undefined && isPdfRef(smaskEntry)).toBe(true);
        if (smaskEntry !== undefined && isPdfRef(smaskEntry)) {
          expect(smaskEntry).toEqual(image.smaskRef);
        }
        const decodedColor = await Effect.runPromise(Codec.flateDecode(imgObj.data));
        expect(decodedColor).toEqual(expectedRgb);
      }

      const smaskObj =
        image.smaskRef !== undefined ? Document.getObject(doc, image.smaskRef) : undefined;
      expect(smaskObj !== undefined && isPdfStream(smaskObj)).toBe(true);
      if (smaskObj !== undefined && isPdfStream(smaskObj)) {
        const cs = smaskObj.dict.entries.get("ColorSpace");
        expect(cs !== undefined && isPdfName(cs) ? cs.value : undefined).toBe("DeviceGray");
        const decodedAlpha = await Effect.runPromise(Codec.flateDecode(smaskObj.data));
        expect(decodedAlpha).toEqual(expectedAlpha);
      }
    });

    it("embeds Grayscale PNGs (8-bit, 4-bit, 1-bit, and 16-bit) normalized to 8-bit DeviceGray", async () => {
      // 8-bit grayscale 2x2
      const gray8 = new Uint8Array([10, 100, 200, 250]);
      const png8 = await buildSyntheticPng({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType: 0,
        rawScanlines: filterPngRows(gray8, 2, 2, 1, [0]),
      });

      // 4-bit grayscale 2x1: samples [0, 15] -> byte 0x0f -> scaled [0, 255]
      const gray4 = new Uint8Array([0x0f]);
      const png4 = await buildSyntheticPng({
        width: 2,
        height: 1,
        bitDepth: 4,
        colorType: 0,
        rawScanlines: filterPngRows(gray4, 1, 1, 1, [0]),
      });

      // 1-bit grayscale 2x1: samples [1, 0] -> byte 0x80 -> scaled [255, 0]
      const gray1 = new Uint8Array([0x80]);
      const png1 = await buildSyntheticPng({
        width: 2,
        height: 1,
        bitDepth: 1,
        colorType: 0,
        rawScanlines: filterPngRows(gray1, 1, 1, 1, [0]),
      });

      // 16-bit grayscale 2x1: [0x1234, 0xabcd] -> high bytes [0x12, 0xab]
      const gray16 = new Uint8Array([0x12, 0x34, 0xab, 0xcd]);
      const png16 = await buildSyntheticPng({
        width: 2,
        height: 1,
        bitDepth: 16,
        colorType: 0,
        rawScanlines: filterPngRows(gray16, 4, 1, 2, [0]),
      });

      const doc = await Effect.runPromise(Document.create());

      const [img8, doc1] = await Effect.runPromise(Image.embedPng(doc, png8));
      expect(img8.colorSpace).toBe("DeviceGray");
      expect(img8.hasAlpha).toBe(false);
      const s8 = Document.getObject(doc1, img8.ref);
      if (s8 !== undefined && isPdfStream(s8)) {
        expect(await Effect.runPromise(Codec.flateDecode(s8.data))).toEqual(gray8);
      }

      const [img4, doc2] = await Effect.runPromise(Image.embedPng(doc1, png4));
      const s4 = Document.getObject(doc2, img4.ref);
      if (s4 !== undefined && isPdfStream(s4)) {
        expect(await Effect.runPromise(Codec.flateDecode(s4.data))).toEqual(
          new Uint8Array([0, 255]),
        );
      }

      const [img1, doc3] = await Effect.runPromise(Image.embedPng(doc2, png1));
      const s1 = Document.getObject(doc3, img1.ref);
      if (s1 !== undefined && isPdfStream(s1)) {
        expect(await Effect.runPromise(Codec.flateDecode(s1.data))).toEqual(
          new Uint8Array([255, 0]),
        );
      }

      const [img16, doc4] = await Effect.runPromise(Image.embedPng(doc3, png16));
      const s16 = Document.getObject(doc4, img16.ref);
      if (s16 !== undefined && isPdfStream(s16)) {
        expect(await Effect.runPromise(Codec.flateDecode(s16.data))).toEqual(
          new Uint8Array([0x12, 0xab]),
        );
      }
    });

    it("embeds Grayscale+Alpha PNG with /SMask", async () => {
      // 2x1 Grayscale+Alpha
      const ga = new Uint8Array([50, 200, 180, 40]);
      const pngBytes = await buildSyntheticPng({
        width: 2,
        height: 1,
        bitDepth: 8,
        colorType: 4,
        rawScanlines: filterPngRows(ga, 4, 1, 2, [0]),
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedPng(initial, pngBytes);
        }),
      );

      expect(image.colorSpace).toBe("DeviceGray");
      expect(image.hasAlpha).toBe(true);
      expect(image.smaskRef).toBeDefined();

      const imgObj = Document.getObject(doc, image.ref);
      const smaskObj =
        image.smaskRef !== undefined ? Document.getObject(doc, image.smaskRef) : undefined;
      expect(imgObj !== undefined && isPdfStream(imgObj)).toBe(true);
      expect(smaskObj !== undefined && isPdfStream(smaskObj)).toBe(true);
      if (
        imgObj !== undefined &&
        isPdfStream(imgObj) &&
        smaskObj !== undefined &&
        isPdfStream(smaskObj)
      ) {
        expect(await Effect.runPromise(Codec.flateDecode(imgObj.data))).toEqual(
          new Uint8Array([50, 180]),
        );
        expect(await Effect.runPromise(Codec.flateDecode(smaskObj.data))).toEqual(
          new Uint8Array([200, 40]),
        );
      }
    });

    it("embeds Indexed PLTE + tRNS PNG expanded to RGB with /SMask", async () => {
      // 3-entry palette: red, green, blue
      const palette = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255]);
      // tRNS for first two entries; entry 2 defaults to 255 (opaque)
      const trns = new Uint8Array([0, 128]);
      // 3x1 indexed pixels: [0, 1, 2]
      const indices = new Uint8Array([0, 1, 2]);
      const pngBytes = await buildSyntheticPng({
        width: 3,
        height: 1,
        bitDepth: 8,
        colorType: 3,
        palette,
        trns,
        rawScanlines: filterPngRows(indices, 3, 1, 1, [0]),
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedPng(initial, pngBytes);
        }),
      );

      expect(image.colorSpace).toBe("DeviceRGB");
      expect(image.hasAlpha).toBe(true);
      expect(image.smaskRef).toBeDefined();

      const imgObj = Document.getObject(doc, image.ref);
      const smaskObj =
        image.smaskRef !== undefined ? Document.getObject(doc, image.smaskRef) : undefined;
      if (
        imgObj !== undefined &&
        isPdfStream(imgObj) &&
        smaskObj !== undefined &&
        isPdfStream(smaskObj)
      ) {
        expect(await Effect.runPromise(Codec.flateDecode(imgObj.data))).toEqual(
          new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255]),
        );
        expect(await Effect.runPromise(Codec.flateDecode(smaskObj.data))).toEqual(
          new Uint8Array([0, 128, 255]),
        );
      }
    });

    it("correctly unfilters PNG scanlines with Sub, Up, Average, and Paeth filters", async () => {
      // 4x4 RGB image with varied gradients so all filter types exercise non-trivial predictions
      const width = 4;
      const height = 4;
      const pixels = new Uint8Array(width * height * 3);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 3;
          pixels[idx] = (x * 53 + y * 29 + 17) & 0xff;
          pixels[idx + 1] = (x * 97 + y * 41 + 3) & 0xff;
          pixels[idx + 2] = (x * 13 + y * 83 + 200) & 0xff;
        }
      }

      // Row 0: Sub (1), Row 1: Up (2), Row 2: Average (3), Row 3: Paeth (4)
      const rawScanlines = filterPngRows(pixels, width * 3, height, 3, [1, 2, 3, 4]);
      const pngBytes = await buildSyntheticPng({
        width,
        height,
        bitDepth: 8,
        colorType: 2,
        rawScanlines,
      });

      const [image, doc] = await Effect.runPromise(
        Effect.gen(function* () {
          const initial = yield* Document.create();
          return yield* Image.embedPng(initial, pngBytes);
        }),
      );

      const obj = Document.getObject(doc, image.ref);
      expect(obj !== undefined && isPdfStream(obj)).toBe(true);
      if (obj !== undefined && isPdfStream(obj)) {
        const decoded = await Effect.runPromise(Codec.flateDecode(obj.data));
        expect(decoded).toEqual(pixels);
      }
    });
  });

  describe("embedImage auto-detection and error handling", () => {
    it("auto-detects JPEG and PNG bytes", async () => {
      const jpegBytes = buildSyntheticJpeg({ width: 16, height: 12, components: 3 });
      const pngBytes = await buildSyntheticPng({
        width: 2,
        height: 1,
        bitDepth: 8,
        colorType: 2,
        rawScanlines: filterPngRows(new Uint8Array([1, 2, 3, 4, 5, 6]), 6, 1, 3, [0]),
      });

      const [jpgImg, pngImg] = await Effect.runPromise(
        Effect.gen(function* () {
          const doc0 = yield* Document.create();
          const [j, doc1] = yield* Image.embedImage(doc0, jpegBytes);
          const [p] = yield* Image.embedImage(doc1, pngBytes);
          return [j, p] as const;
        }),
      );

      expect(jpgImg.format).toBe("jpeg");
      expect(jpgImg.width).toBe(16);
      expect(pngImg.format).toBe("png");
      expect(pngImg.width).toBe(2);
    });

    it("fails with PdfImageError on malformed JPEG, malformed PNG, interlaced PNG, and unknown formats", async () => {
      const doc = await Effect.runPromise(Document.create());

      const badUnknown = await Effect.runPromise(
        Effect.result(Image.embedImage(doc, new Uint8Array([0x00, 0x01, 0x02, 0x03]))),
      );
      expect(Result.isFailure(badUnknown)).toBe(true);
      if (Result.isFailure(badUnknown)) {
        expect(badUnknown.failure._tag).toBe("PdfImageError");
      }

      // Truncated JPEG (SOI only, missing SOF)
      const truncatedJpeg = await Effect.runPromise(
        Effect.result(Image.embedJpeg(doc, new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))),
      );
      expect(Result.isFailure(truncatedJpeg)).toBe(true);
      if (Result.isFailure(truncatedJpeg)) {
        expect(truncatedJpeg.failure._tag).toBe("PdfImageError");
        expect(truncatedJpeg.failure.format).toBe("jpeg");
      }

      // Malformed JPEG segment length
      const badSegJpeg = await Effect.runPromise(
        Effect.result(Image.embedJpeg(doc, new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0xff]))),
      );
      expect(Result.isFailure(badSegJpeg)).toBe(true);
      if (Result.isFailure(badSegJpeg)) {
        expect(badSegJpeg.failure._tag).toBe("PdfImageError");
        expect(badSegJpeg.failure.format).toBe("jpeg");
      }

      // Interlaced Adam7 PNG
      const interlacedPng = await buildSyntheticPng({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType: 2,
        interlace: 1,
        rawScanlines: new Uint8Array(14),
      });
      const interlacedResult = await Effect.runPromise(
        Effect.result(Image.embedPng(doc, interlacedPng)),
      );
      expect(Result.isFailure(interlacedResult)).toBe(true);
      if (Result.isFailure(interlacedResult)) {
        expect(interlacedResult.failure._tag).toBe("PdfImageError");
        if (interlacedResult.failure._tag === "PdfImageError") {
          expect(interlacedResult.failure.format).toBe("png");
        }
      }

      // Truncated PNG signature
      const badPng = await Effect.runPromise(
        Effect.result(Image.embedPng(doc, new Uint8Array([0x89, 0x50, 0x4e, 0x47]))),
      );
      expect(Result.isFailure(badPng)).toBe(true);
      if (Result.isFailure(badPng)) {
        expect(badPng.failure._tag).toBe("PdfImageError");
        if (badPng.failure._tag === "PdfImageError") {
          expect(badPng.failure.format).toBe("png");
        }
      }
    });
  });

  describe("scale and scaleToFit helpers", () => {
    it("scales image dimensions proportionally", async () => {
      const jpegBytes = buildSyntheticJpeg({ width: 200, height: 100, components: 3 });
      const [image] = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Document.create();
          return yield* Image.embedJpeg(doc, jpegBytes);
        }),
      );

      expect(image.scale(0.5)).toEqual({ width: 100, height: 50 });
      expect(image.scale(2)).toEqual({ width: 400, height: 200 });
      expect(image.scaleToFit(100, 100)).toEqual({ width: 100, height: 50 });
      expect(image.scaleToFit(400, 150)).toEqual({ width: 300, height: 150 });
      expect(image.scaleToFit(0, 100)).toEqual({ width: 0, height: 0 });
    });
  });

  describe("PDF save and pdf-lib interoperability", () => {
    it("saves a PDF with embedded JPEG + RGBA PNG drawn via Do operators and loads cleanly in pdf-lib", async () => {
      const jpegBytes = buildSyntheticJpeg({ width: 40, height: 20, components: 3 });
      const rgba = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 64, 255, 255, 0, 0]);
      const pngBytes = await buildSyntheticPng({
        width: 2,
        height: 2,
        bitDepth: 8,
        colorType: 6,
        rawScanlines: filterPngRows(rgba, 8, 2, 4, [0]),
      });

      const savedPdfBytes = await Effect.runPromise(
        Effect.gen(function* () {
          let doc = yield* Document.create({ pages: [{ width: 400, height: 300 }] });
          const [jpgImg, doc1] = yield* Image.embedImage(doc, jpegBytes);
          const [pngImg, doc2] = yield* Image.embedImage(doc1, pngBytes);
          doc = doc2;

          // Attach content stream and XObject resources to page 0 (object 4 in freshly created doc with Info)
          const catalog = Document.getCatalog(doc);
          const pagesObj = Document.resolve(doc, catalog?.entries.get("Pages"));
          const kidsObj =
            pagesObj !== undefined && isPdfDict(pagesObj)
              ? Document.resolve(doc, pagesObj.entries.get("Kids"))
              : undefined;
          const firstPageRef =
            kidsObj !== undefined && isPdfArray(kidsObj) ? kidsObj.items[0] : undefined;
          const firstPageDict =
            firstPageRef !== undefined ? Document.resolve(doc, firstPageRef) : undefined;

          if (
            firstPageRef === undefined ||
            !isPdfRef(firstPageRef) ||
            firstPageDict === undefined ||
            !isPdfDict(firstPageDict)
          ) {
            throw new Error("Expected first page dictionary");
          }

          const contentBytes = textEncoder.encode(
            "q 40 0 0 20 20 200 cm /Im0 Do Q\nq 50 0 0 50 100 100 cm /Im1 Do Q\n",
          );
          const [contentsRef, docWithContents] = Document.allocateObject(
            doc,
            pdfStream(pdfDict([["Length", pdfNumber(contentBytes.byteLength)]]), contentBytes),
          );

          const pageEntries = new Map(firstPageDict.entries);
          pageEntries.set(
            "Resources",
            pdfDict([
              [
                "XObject",
                pdfDict([
                  ["Im0", jpgImg.ref],
                  ["Im1", pngImg.ref],
                ]),
              ],
            ]),
          );
          pageEntries.set("Contents", contentsRef);
          const finalDoc = Document.setObject(docWithContents, firstPageRef, pdfDict(pageEntries));

          return yield* Document.save(finalDoc);
        }),
      );

      // Verify pdf-lib loads it cleanly and sees the page and XObjects
      const pdfLibDoc = await PDFDocument.load(savedPdfBytes);
      expect(pdfLibDoc.getPageCount()).toBe(1);

      const page = pdfLibDoc.getPage(0);
      expect(page.getSize()).toEqual({ width: 400, height: 300 });

      const resources = page.node.Resources();
      expect(resources).toBeDefined();
      const xObjects = resources?.lookup(PDFName.of("XObject"));
      expect(xObjects).toBeInstanceOf(PDFDict);

      // Verify Im0 (JPEG) and Im1 (PNG with SMask) exist as streams in pdf-lib context
      const xObjectsDict = xObjects as PDFDict;
      const im0Ref = xObjectsDict.get(PDFName.of("Im0"));
      const im1Ref = xObjectsDict.get(PDFName.of("Im1"));
      expect(im0Ref).toBeInstanceOf(PDFRef);
      expect(im1Ref).toBeInstanceOf(PDFRef);

      const im0Stream = pdfLibDoc.context.lookup(im0Ref as PDFRef);
      const im1Stream = pdfLibDoc.context.lookup(im1Ref as PDFRef);
      expect(im0Stream).toBeInstanceOf(PDFStream);
      expect(im1Stream).toBeInstanceOf(PDFStream);

      const smaskRef = (im1Stream as PDFStream).dict.get(PDFName.of("SMask"));
      expect(smaskRef).toBeInstanceOf(PDFRef);
      const smaskStream = pdfLibDoc.context.lookup(smaskRef as PDFRef);
      expect(smaskStream).toBeInstanceOf(PDFStream);

      // Also verify effect-pdf Document.load can round-trip it
      const reloaded = await Effect.runPromise(Document.load(savedPdfBytes));
      expect(reloaded.pages).toEqual([{ width: 400, height: 300 }]);
    });
  });
});
