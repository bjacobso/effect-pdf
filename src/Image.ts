import { Effect } from "effect";
import * as Codec from "./Codec.js";
import { PdfCompressionError, PdfImageError, PdfLimitError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import type { PdfDocument } from "./Document.js";
import {
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  type PdfObject,
  type PdfRef,
} from "./Object.js";

export type ImageColorSpace = "DeviceGray" | "DeviceRGB" | "DeviceCMYK";
export type ImageFormat = "jpeg" | "png";

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface PdfImage {
  readonly ref: PdfRef;
  readonly smaskRef?: PdfRef | undefined;
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
  readonly colorSpace: ImageColorSpace;
  readonly format: ImageFormat;
  readonly hasAlpha: boolean;
  readonly scale: (factor: number) => ImageDimensions;
  readonly scaleToFit: (maxWidth: number, maxHeight: number) => ImageDimensions;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const makePdfImage = (init: {
  readonly ref: PdfRef;
  readonly smaskRef?: PdfRef | undefined;
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
  readonly colorSpace: ImageColorSpace;
  readonly format: ImageFormat;
  readonly hasAlpha: boolean;
}): PdfImage => ({
  ref: init.ref,
  smaskRef: init.smaskRef,
  width: init.width,
  height: init.height,
  bitsPerComponent: init.bitsPerComponent,
  colorSpace: init.colorSpace,
  format: init.format,
  hasAlpha: init.hasAlpha,
  scale: (factor: number): ImageDimensions => ({
    width: init.width * factor,
    height: init.height * factor,
  }),
  scaleToFit: (maxWidth: number, maxHeight: number): ImageDimensions => {
    if (init.width <= 0 || init.height <= 0 || maxWidth <= 0 || maxHeight <= 0) {
      return { width: 0, height: 0 };
    }
    const ratio = Math.min(maxWidth / init.width, maxHeight / init.height);
    return {
      width: init.width * ratio,
      height: init.height * ratio,
    };
  },
});

const readUint16BE = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)) >>> 0;

const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  ((((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)) >>>
    0) as number;

const isJpegSignature = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;

const isPngSignature = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < PNG_SIGNATURE.byteLength) {
    return false;
  }
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return false;
    }
  }
  return true;
};

interface JpegMetadata {
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
  readonly colorSpace: ImageColorSpace;
  readonly adobeCmykTransform: boolean;
}

const isSofMarker = (marker: number): boolean =>
  marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3;

const isStandaloneMarker = (marker: number): boolean =>
  marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8);

const hasAdobeApp14Header = (
  bytes: Uint8Array,
  payloadStart: number,
  payloadLen: number,
): boolean =>
  payloadLen >= 12 &&
  bytes[payloadStart] === 0x41 && // 'A'
  bytes[payloadStart + 1] === 0x64 && // 'd'
  bytes[payloadStart + 2] === 0x6f && // 'o'
  bytes[payloadStart + 3] === 0x62 && // 'b'
  bytes[payloadStart + 4] === 0x65; // 'e'

const parseJpegMetadata = (bytes: Uint8Array): Effect.Effect<JpegMetadata, PdfImageError> =>
  Effect.suspend(() => {
    if (!isJpegSignature(bytes) || bytes.byteLength < 4) {
      return Effect.fail(
        new PdfImageError({
          message: "Invalid JPEG header: expected SOI marker (FF D8)",
          format: "jpeg",
        }),
      );
    }

    let offset = 2;
    let sofFound = false;
    let width = 0;
    let height = 0;
    let bitsPerComponent = 0;
    let colorSpace: ImageColorSpace = "DeviceRGB";
    let hasAdobeApp14 = false;

    while (offset < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        return Effect.fail(
          new PdfImageError({
            message: `Invalid JPEG marker prefix at offset ${offset}`,
            format: "jpeg",
          }),
        );
      }

      while (offset < bytes.byteLength && bytes[offset] === 0xff) {
        offset++;
      }

      if (offset >= bytes.byteLength) {
        return Effect.fail(
          new PdfImageError({
            message: "Truncated JPEG marker at end of data",
            format: "jpeg",
          }),
        );
      }

      const marker = bytes[offset++] ?? 0;

      if (marker === 0x00) {
        return Effect.fail(
          new PdfImageError({
            message: `Unexpected stuffed zero marker at offset ${offset - 1}`,
            format: "jpeg",
          }),
        );
      }

      if (marker === 0xd9 || marker === 0xda) {
        // EOI or SOS (Start of Scan): frame headers precede scan data
        break;
      }

      if (isStandaloneMarker(marker)) {
        continue;
      }

      if (offset + 2 > bytes.byteLength) {
        return Effect.fail(
          new PdfImageError({
            message: `Truncated JPEG segment length for marker 0x${marker.toString(16)}`,
            format: "jpeg",
          }),
        );
      }

      const segmentLength = readUint16BE(bytes, offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
        return Effect.fail(
          new PdfImageError({
            message: `Invalid JPEG segment length ${segmentLength} for marker 0x${marker.toString(16)}`,
            format: "jpeg",
          }),
        );
      }

      const payloadStart = offset + 2;
      const payloadLen = segmentLength - 2;

      if (marker === 0xee && hasAdobeApp14Header(bytes, payloadStart, payloadLen)) {
        hasAdobeApp14 = true;
      } else if (isSofMarker(marker)) {
        if (payloadLen < 6) {
          return Effect.fail(
            new PdfImageError({
              message: "Truncated JPEG SOF segment",
              format: "jpeg",
            }),
          );
        }
        bitsPerComponent = bytes[payloadStart] ?? 0;
        height = readUint16BE(bytes, payloadStart + 1);
        width = readUint16BE(bytes, payloadStart + 3);
        const componentCount = bytes[payloadStart + 5] ?? 0;

        if (width <= 0 || height <= 0 || bitsPerComponent <= 0) {
          return Effect.fail(
            new PdfImageError({
              message: `Invalid JPEG dimensions or precision: ${width}x${height} @ ${bitsPerComponent}bpc`,
              format: "jpeg",
            }),
          );
        }

        if (componentCount === 1) {
          colorSpace = "DeviceGray";
        } else if (componentCount === 3) {
          colorSpace = "DeviceRGB";
        } else if (componentCount === 4) {
          colorSpace = "DeviceCMYK";
        } else {
          return Effect.fail(
            new PdfImageError({
              message: `Unsupported JPEG component count: ${componentCount}`,
              format: "jpeg",
            }),
          );
        }
        sofFound = true;
      }

      offset += segmentLength;
    }

    if (!sofFound) {
      return Effect.fail(
        new PdfImageError({
          message: "JPEG image is missing a Start of Frame (SOF) marker",
          format: "jpeg",
        }),
      );
    }

    return Effect.succeed({
      width,
      height,
      bitsPerComponent,
      colorSpace,
      adobeCmykTransform: colorSpace === "DeviceCMYK" && hasAdobeApp14,
    });
  });

export const embedJpeg = (
  doc: PdfDocument,
  bytes: Uint8Array,
): Effect.Effect<readonly [PdfImage, PdfDocument], PdfImageError> =>
  Effect.gen(function* () {
    const meta = yield* parseJpegMetadata(bytes);

    const dictEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("XObject")],
      ["Subtype", pdfName("Image")],
      ["Width", pdfNumber(meta.width)],
      ["Height", pdfNumber(meta.height)],
      ["ColorSpace", pdfName(meta.colorSpace)],
      ["BitsPerComponent", pdfNumber(meta.bitsPerComponent)],
      ["Filter", pdfName("DCTDecode")],
      ["Length", pdfNumber(bytes.byteLength)],
    ];

    if (meta.adobeCmykTransform) {
      dictEntries.push([
        "Decode",
        pdfArray([
          pdfNumber(1),
          pdfNumber(0),
          pdfNumber(1),
          pdfNumber(0),
          pdfNumber(1),
          pdfNumber(0),
          pdfNumber(1),
          pdfNumber(0),
        ]),
      ]);
    }

    const [ref, nextDoc] = Document.allocateObject(doc, pdfStream(pdfDict(dictEntries), bytes));
    const image = makePdfImage({
      ref,
      width: meta.width,
      height: meta.height,
      bitsPerComponent: meta.bitsPerComponent,
      colorSpace: meta.colorSpace,
      format: "jpeg",
      hasAlpha: false,
    });

    return [image, nextDoc] as const;
  });

interface ParsedPng {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly palette?: Uint8Array | undefined;
  readonly trns?: Uint8Array | undefined;
  readonly idat: Uint8Array;
}

const isValidPngColorAndDepth = (colorType: number, bitDepth: number): boolean => {
  switch (colorType) {
    case 0:
      return (
        bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16
      );
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
};

const pngChannelCount = (colorType: number): number => {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      return 0;
  }
};

const parsePngChunks = (bytes: Uint8Array): Effect.Effect<ParsedPng, PdfImageError> =>
  Effect.suspend(() => {
    if (!isPngSignature(bytes)) {
      return Effect.fail(
        new PdfImageError({
          message: "Invalid PNG signature",
          format: "png",
        }),
      );
    }

    let offset = PNG_SIGNATURE.byteLength;
    let hasIhdr = false;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let palette: Uint8Array | undefined;
    let trns: Uint8Array | undefined;
    const idatChunks: Array<Uint8Array> = [];
    let totalIdatLength = 0;

    while (offset < bytes.byteLength) {
      if (offset + 12 > bytes.byteLength) {
        return Effect.fail(
          new PdfImageError({
            message: `Truncated PNG chunk header at offset ${offset}`,
            format: "png",
          }),
        );
      }

      const length = readUint32BE(bytes, offset);
      if (length > 0x7fffffff || offset + 12 + length > bytes.byteLength) {
        return Effect.fail(
          new PdfImageError({
            message: `Truncated PNG chunk data at offset ${offset} (declared length ${length})`,
            format: "png",
          }),
        );
      }

      const type = String.fromCharCode(
        bytes[offset + 4] ?? 0,
        bytes[offset + 5] ?? 0,
        bytes[offset + 6] ?? 0,
        bytes[offset + 7] ?? 0,
      );
      const dataStart = offset + 8;
      const chunkData = bytes.subarray(dataStart, dataStart + length);
      offset += 12 + length;

      if (type === "IHDR") {
        if (hasIhdr || length !== 13) {
          return Effect.fail(
            new PdfImageError({
              message: "Invalid or duplicate PNG IHDR chunk",
              format: "png",
            }),
          );
        }
        width = readUint32BE(chunkData, 0);
        height = readUint32BE(chunkData, 4);
        bitDepth = chunkData[8] ?? 0;
        colorType = chunkData[9] ?? 0;
        const compressionMethod = chunkData[10] ?? 0;
        const filterMethod = chunkData[11] ?? 0;
        const interlaceMethod = chunkData[12] ?? 0;

        if (width <= 0 || height <= 0) {
          return Effect.fail(
            new PdfImageError({
              message: `Invalid PNG dimensions: ${width}x${height}`,
              format: "png",
            }),
          );
        }
        if (compressionMethod !== 0 || filterMethod !== 0) {
          return Effect.fail(
            new PdfImageError({
              message: `Unsupported PNG compression (${compressionMethod}) or filter (${filterMethod}) method`,
              format: "png",
            }),
          );
        }
        if (interlaceMethod !== 0) {
          return Effect.fail(
            new PdfImageError({
              message: `Interlaced PNG images (method ${interlaceMethod}) are not supported`,
              format: "png",
            }),
          );
        }
        if (!isValidPngColorAndDepth(colorType, bitDepth)) {
          return Effect.fail(
            new PdfImageError({
              message: `Invalid PNG colorType (${colorType}) and bitDepth (${bitDepth}) combination`,
              format: "png",
            }),
          );
        }
        hasIhdr = true;
      } else if (type === "PLTE") {
        if (length === 0 || length % 3 !== 0 || length > 768) {
          return Effect.fail(
            new PdfImageError({
              message: `Invalid PNG PLTE chunk length: ${length}`,
              format: "png",
            }),
          );
        }
        palette = chunkData;
      } else if (type === "tRNS") {
        trns = chunkData;
      } else if (type === "IDAT") {
        idatChunks.push(chunkData);
        totalIdatLength += length;
      } else if (type === "IEND") {
        break;
      }
    }

    if (!hasIhdr) {
      return Effect.fail(
        new PdfImageError({
          message: "PNG image is missing an IHDR chunk",
          format: "png",
        }),
      );
    }

    if (colorType === 3 && palette === undefined) {
      return Effect.fail(
        new PdfImageError({
          message: "Indexed PNG image is missing a PLTE palette chunk",
          format: "png",
        }),
      );
    }

    if (totalIdatLength === 0) {
      return Effect.fail(
        new PdfImageError({
          message: "PNG image is missing IDAT image data",
          format: "png",
        }),
      );
    }

    const idat = new Uint8Array(totalIdatLength);
    let pos = 0;
    for (const chunk of idatChunks) {
      idat.set(chunk, pos);
      pos += chunk.byteLength;
    }

    return Effect.succeed({
      width,
      height,
      bitDepth,
      colorType,
      palette,
      trns,
      idat,
    });
  });

const paethPredictor = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
};

const unfilterPngScanlines = (
  raw: Uint8Array,
  width: number,
  height: number,
  channels: number,
  bitDepth: number,
): Effect.Effect<Uint8Array, PdfImageError> =>
  Effect.suspend(() => {
    const bitsPerPixel = channels * bitDepth;
    const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
    const bytesPerPixel = Math.max(1, Math.ceil(bitsPerPixel / 8));
    const encodedRowBytes = rowBytes + 1;
    const expectedLength = height * encodedRowBytes;

    if (raw.byteLength !== expectedLength) {
      return Effect.fail(
        new PdfImageError({
          message: `Decompressed PNG data length ${raw.byteLength} does not match expected ${expectedLength} bytes`,
          format: "png",
        }),
      );
    }

    const out = new Uint8Array(height * rowBytes);

    for (let r = 0; r < height; r++) {
      const inRowStart = r * encodedRowBytes;
      const outRowStart = r * rowBytes;
      const filterType = raw[inRowStart] ?? 0;

      switch (filterType) {
        case 0: {
          out.set(raw.subarray(inRowStart + 1, inRowStart + 1 + rowBytes), outRowStart);
          break;
        }
        case 1: {
          for (let x = 0; x < rowBytes; x++) {
            const val = raw[inRowStart + 1 + x] ?? 0;
            const left = x >= bytesPerPixel ? (out[outRowStart + x - bytesPerPixel] ?? 0) : 0;
            out[outRowStart + x] = (val + left) & 0xff;
          }
          break;
        }
        case 2: {
          for (let x = 0; x < rowBytes; x++) {
            const val = raw[inRowStart + 1 + x] ?? 0;
            const up = r > 0 ? (out[outRowStart - rowBytes + x] ?? 0) : 0;
            out[outRowStart + x] = (val + up) & 0xff;
          }
          break;
        }
        case 3: {
          for (let x = 0; x < rowBytes; x++) {
            const val = raw[inRowStart + 1 + x] ?? 0;
            const left = x >= bytesPerPixel ? (out[outRowStart + x - bytesPerPixel] ?? 0) : 0;
            const up = r > 0 ? (out[outRowStart - rowBytes + x] ?? 0) : 0;
            out[outRowStart + x] = (val + ((left + up) >>> 1)) & 0xff;
          }
          break;
        }
        case 4: {
          for (let x = 0; x < rowBytes; x++) {
            const val = raw[inRowStart + 1 + x] ?? 0;
            const left = x >= bytesPerPixel ? (out[outRowStart + x - bytesPerPixel] ?? 0) : 0;
            const up = r > 0 ? (out[outRowStart - rowBytes + x] ?? 0) : 0;
            const upLeft =
              r > 0 && x >= bytesPerPixel
                ? (out[outRowStart - rowBytes + x - bytesPerPixel] ?? 0)
                : 0;
            out[outRowStart + x] = (val + paethPredictor(left, up, upLeft)) & 0xff;
          }
          break;
        }
        default: {
          return Effect.fail(
            new PdfImageError({
              message: `Unknown PNG scanline filter type ${filterType} at row ${r}`,
              format: "png",
            }),
          );
        }
      }
    }

    return Effect.succeed(out);
  });

const readPackedSample = (
  data: Uint8Array,
  rowStart: number,
  sampleIndex: number,
  bitDepth: number,
): number => {
  const bitOffset = sampleIndex * bitDepth;
  const byteIndex = rowStart + (bitOffset >> 3);
  const shift = 8 - bitDepth - (bitOffset & 7);
  const mask = (1 << bitDepth) - 1;
  return ((data[byteIndex] ?? 0) >>> shift) & mask;
};

const scaleGraySampleTo8Bit = (sample: number, bitDepth: number): number => {
  switch (bitDepth) {
    case 1:
      return sample * 255;
    case 2:
      return sample * 85;
    case 4:
      return sample * 17;
    case 8:
      return sample;
    case 16:
      return sample >>> 8;
    default:
      return sample & 0xff;
  }
};

interface DecodedPngPixels {
  readonly colorSpace: "DeviceGray" | "DeviceRGB";
  readonly colorBytes: Uint8Array;
  readonly alphaBytes?: Uint8Array | undefined;
}

const decodePngPixels = (
  scanlines: Uint8Array,
  png: ParsedPng,
): Effect.Effect<DecodedPngPixels, PdfImageError> =>
  Effect.suspend((): Effect.Effect<DecodedPngPixels, PdfImageError> => {
    const { width, height, bitDepth, colorType, palette, trns } = png;
    const channels = pngChannelCount(colorType);
    const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
    const pixelCount = width * height;

    if (colorType === 0) {
      // Grayscale
      const colorBytes = new Uint8Array(pixelCount);
      const hasTrns = trns !== undefined && trns.byteLength >= 2;
      const trnsGray = hasTrns ? readUint16BE(trns, 0) : -1;
      const alphaBytes = hasTrns ? new Uint8Array(pixelCount) : undefined;

      for (let r = 0; r < height; r++) {
        const rowStart = r * rowBytes;
        const rowPixelOffset = r * width;
        for (let x = 0; x < width; x++) {
          let rawSample: number;
          if (bitDepth === 8) {
            rawSample = scanlines[rowStart + x] ?? 0;
          } else if (bitDepth === 16) {
            rawSample = readUint16BE(scanlines, rowStart + x * 2);
          } else {
            rawSample = readPackedSample(scanlines, rowStart, x, bitDepth);
          }
          const pixelIdx = rowPixelOffset + x;
          colorBytes[pixelIdx] = scaleGraySampleTo8Bit(rawSample, bitDepth);
          if (alphaBytes !== undefined) {
            alphaBytes[pixelIdx] = rawSample === trnsGray ? 0 : 255;
          }
        }
      }

      return Effect.succeed({
        colorSpace: "DeviceGray",
        colorBytes,
        alphaBytes,
      });
    }

    if (colorType === 2) {
      // RGB
      const colorBytes = new Uint8Array(pixelCount * 3);
      const hasTrns = trns !== undefined && trns.byteLength >= 6;
      const trnsR = hasTrns ? readUint16BE(trns, 0) : -1;
      const trnsG = hasTrns ? readUint16BE(trns, 2) : -1;
      const trnsB = hasTrns ? readUint16BE(trns, 4) : -1;
      const alphaBytes = hasTrns ? new Uint8Array(pixelCount) : undefined;

      for (let r = 0; r < height; r++) {
        const rowStart = r * rowBytes;
        const rowPixelOffset = r * width;
        for (let x = 0; x < width; x++) {
          const pixelIdx = rowPixelOffset + x;
          const dst = pixelIdx * 3;
          if (bitDepth === 8) {
            const src = rowStart + x * 3;
            const red = scanlines[src] ?? 0;
            const green = scanlines[src + 1] ?? 0;
            const blue = scanlines[src + 2] ?? 0;
            colorBytes[dst] = red;
            colorBytes[dst + 1] = green;
            colorBytes[dst + 2] = blue;
            if (alphaBytes !== undefined) {
              alphaBytes[pixelIdx] = red === trnsR && green === trnsG && blue === trnsB ? 0 : 255;
            }
          } else {
            const src = rowStart + x * 6;
            const red16 = readUint16BE(scanlines, src);
            const green16 = readUint16BE(scanlines, src + 2);
            const blue16 = readUint16BE(scanlines, src + 4);
            colorBytes[dst] = red16 >>> 8;
            colorBytes[dst + 1] = green16 >>> 8;
            colorBytes[dst + 2] = blue16 >>> 8;
            if (alphaBytes !== undefined) {
              alphaBytes[pixelIdx] =
                red16 === trnsR && green16 === trnsG && blue16 === trnsB ? 0 : 255;
            }
          }
        }
      }

      return Effect.succeed({
        colorSpace: "DeviceRGB",
        colorBytes,
        alphaBytes,
      });
    }

    if (colorType === 3) {
      // Indexed / Palette -> expanded to RGB + optional tRNS alpha
      const plte = palette!;
      const paletteCount = Math.floor(plte.byteLength / 3);
      const colorBytes = new Uint8Array(pixelCount * 3);
      const hasAlpha = trns !== undefined && trns.byteLength > 0;
      const alphaBytes = hasAlpha ? new Uint8Array(pixelCount) : undefined;

      for (let r = 0; r < height; r++) {
        const rowStart = r * rowBytes;
        const rowPixelOffset = r * width;
        for (let x = 0; x < width; x++) {
          const index =
            bitDepth === 8
              ? (scanlines[rowStart + x] ?? 0)
              : readPackedSample(scanlines, rowStart, x, bitDepth);
          if (index >= paletteCount) {
            return Effect.fail(
              new PdfImageError({
                message: `PNG palette index ${index} exceeds palette size ${paletteCount}`,
                format: "png",
              }),
            );
          }
          const pixelIdx = rowPixelOffset + x;
          const dst = pixelIdx * 3;
          const palOffset = index * 3;
          colorBytes[dst] = plte[palOffset] ?? 0;
          colorBytes[dst + 1] = plte[palOffset + 1] ?? 0;
          colorBytes[dst + 2] = plte[palOffset + 2] ?? 0;
          if (alphaBytes !== undefined && trns !== undefined) {
            alphaBytes[pixelIdx] = index < trns.byteLength ? (trns[index] ?? 255) : 255;
          }
        }
      }

      return Effect.succeed({
        colorSpace: "DeviceRGB",
        colorBytes,
        alphaBytes,
      });
    }

    if (colorType === 4) {
      // Grayscale + Alpha
      const colorBytes = new Uint8Array(pixelCount);
      const alphaBytes = new Uint8Array(pixelCount);

      for (let r = 0; r < height; r++) {
        const rowStart = r * rowBytes;
        const rowPixelOffset = r * width;
        for (let x = 0; x < width; x++) {
          const pixelIdx = rowPixelOffset + x;
          if (bitDepth === 8) {
            const src = rowStart + x * 2;
            colorBytes[pixelIdx] = scanlines[src] ?? 0;
            alphaBytes[pixelIdx] = scanlines[src + 1] ?? 0;
          } else {
            const src = rowStart + x * 4;
            colorBytes[pixelIdx] = scanlines[src] ?? 0;
            alphaBytes[pixelIdx] = scanlines[src + 2] ?? 0;
          }
        }
      }

      return Effect.succeed({
        colorSpace: "DeviceGray",
        colorBytes,
        alphaBytes,
      });
    }

    // colorType === 6 (RGBA)
    const colorBytes = new Uint8Array(pixelCount * 3);
    const alphaBytes = new Uint8Array(pixelCount);

    for (let r = 0; r < height; r++) {
      const rowStart = r * rowBytes;
      const rowPixelOffset = r * width;
      for (let x = 0; x < width; x++) {
        const pixelIdx = rowPixelOffset + x;
        const dst = pixelIdx * 3;
        if (bitDepth === 8) {
          const src = rowStart + x * 4;
          colorBytes[dst] = scanlines[src] ?? 0;
          colorBytes[dst + 1] = scanlines[src + 1] ?? 0;
          colorBytes[dst + 2] = scanlines[src + 2] ?? 0;
          alphaBytes[pixelIdx] = scanlines[src + 3] ?? 0;
        } else {
          const src = rowStart + x * 8;
          colorBytes[dst] = scanlines[src] ?? 0;
          colorBytes[dst + 1] = scanlines[src + 2] ?? 0;
          colorBytes[dst + 2] = scanlines[src + 4] ?? 0;
          alphaBytes[pixelIdx] = scanlines[src + 6] ?? 0;
        }
      }
    }

    return Effect.succeed({
      colorSpace: "DeviceRGB",
      colorBytes,
      alphaBytes,
    });
  });

export const embedPng = (
  doc: PdfDocument,
  bytes: Uint8Array,
): Effect.Effect<
  readonly [PdfImage, PdfDocument],
  PdfImageError | PdfCompressionError | PdfLimitError
> =>
  Effect.gen(function* () {
    const parsed = yield* parsePngChunks(bytes);
    const decompressed = yield* Codec.flateDecode(parsed.idat);
    const channels = pngChannelCount(parsed.colorType);
    const scanlines = yield* unfilterPngScanlines(
      decompressed,
      parsed.width,
      parsed.height,
      channels,
      parsed.bitDepth,
    );
    const decoded = yield* decodePngPixels(scanlines, parsed);

    const compressedColor = yield* Codec.flateEncode(decoded.colorBytes);

    let currentDoc = doc;
    let smaskRef: PdfRef | undefined;

    if (decoded.alphaBytes !== undefined) {
      const compressedAlpha = yield* Codec.flateEncode(decoded.alphaBytes);
      const smaskDict = pdfDict([
        ["Type", pdfName("XObject")],
        ["Subtype", pdfName("Image")],
        ["Width", pdfNumber(parsed.width)],
        ["Height", pdfNumber(parsed.height)],
        ["ColorSpace", pdfName("DeviceGray")],
        ["BitsPerComponent", pdfNumber(8)],
        ["Filter", pdfName("FlateDecode")],
        ["Length", pdfNumber(compressedAlpha.byteLength)],
      ]);
      const [allocatedSmaskRef, docWithSmask] = Document.allocateObject(
        currentDoc,
        pdfStream(smaskDict, compressedAlpha),
      );
      smaskRef = allocatedSmaskRef;
      currentDoc = docWithSmask;
    }

    const imageEntries: Array<readonly [string, PdfObject]> = [
      ["Type", pdfName("XObject")],
      ["Subtype", pdfName("Image")],
      ["Width", pdfNumber(parsed.width)],
      ["Height", pdfNumber(parsed.height)],
      ["ColorSpace", pdfName(decoded.colorSpace)],
      ["BitsPerComponent", pdfNumber(8)],
      ["Filter", pdfName("FlateDecode")],
      ["Length", pdfNumber(compressedColor.byteLength)],
    ];

    if (smaskRef !== undefined) {
      imageEntries.push(["SMask", smaskRef]);
    }

    const [ref, nextDoc] = Document.allocateObject(
      currentDoc,
      pdfStream(pdfDict(imageEntries), compressedColor),
    );

    const image = makePdfImage({
      ref,
      smaskRef,
      width: parsed.width,
      height: parsed.height,
      bitsPerComponent: 8,
      colorSpace: decoded.colorSpace,
      format: "png",
      hasAlpha: smaskRef !== undefined,
    });

    return [image, nextDoc] as const;
  });

export const embedImage = (
  doc: PdfDocument,
  bytes: Uint8Array,
): Effect.Effect<
  readonly [PdfImage, PdfDocument],
  PdfImageError | PdfCompressionError | PdfLimitError
> => {
  if (isJpegSignature(bytes)) {
    return embedJpeg(doc, bytes);
  }
  if (isPngSignature(bytes)) {
    return embedPng(doc, bytes);
  }
  return Effect.fail(
    new PdfImageError({
      message: "Unsupported or unrecognized image format (expected JPEG or PNG)",
    }),
  );
};
