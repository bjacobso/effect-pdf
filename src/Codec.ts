import { Effect } from "effect";
import { PdfCompressionError, PdfLimitError } from "./Diagnostic.js";
import { isPdfNumber, type PdfDict } from "./Object.js";

export interface CodecLimits {
  readonly maxDecompressedBytes?: number | undefined;
  readonly maxInflationRatio?: number | undefined;
}

export const DEFAULT_MAX_DECOMPRESSED_BYTES = 100 * 1024 * 1024;
export const DEFAULT_MAX_INFLATION_RATIO = 100;

const STREAM_CHUNK_SIZE = 65_536;

interface ResolvedLimits {
  readonly maxDecompressedBytes: number;
  readonly maxInflationRatio: number;
}

const resolveLimits = (limits?: CodecLimits): ResolvedLimits => ({
  maxDecompressedBytes: limits?.maxDecompressedBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES,
  maxInflationRatio: limits?.maxInflationRatio ?? DEFAULT_MAX_INFLATION_RATIO,
});

const checkDecompressionLimits = (
  totalBytes: number,
  inputLength: number,
  limits: ResolvedLimits,
): PdfLimitError | undefined => {
  if (totalBytes > limits.maxDecompressedBytes) {
    return new PdfLimitError({
      message: `Decompressed size ${totalBytes} bytes exceeds limit of ${limits.maxDecompressedBytes} bytes`,
      limit: "maxDecompressedBytes",
      actual: totalBytes,
      max: limits.maxDecompressedBytes,
    });
  }
  if (inputLength > 0 && totalBytes > 0) {
    const ratio = totalBytes / inputLength;
    if (ratio > limits.maxInflationRatio) {
      return new PdfLimitError({
        message: `Decompression inflation ratio ${ratio.toFixed(2)} exceeds limit of ${limits.maxInflationRatio}`,
        limit: "maxInflationRatio",
        actual: ratio,
        max: limits.maxInflationRatio,
      });
    }
  }
  return undefined;
};

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, totalLength: number): Uint8Array => {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

const createChunkedSource = (data: Uint8Array): ReadableStream<Uint8Array<ArrayBuffer>> => {
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK_SIZE, data.byteLength);
      const slice = new Uint8Array(end - offset);
      slice.set(data.subarray(offset, end));
      offset = end;
      controller.enqueue(slice);
    },
  });
};

const hasValidZlibHeader = (data: Uint8Array): boolean => {
  if (data.byteLength < 2) {
    return false;
  }
  const cmf = data[0] ?? 0;
  const flg = data[1] ?? 0;
  const cm = cmf & 0x0f;
  const cinfo = cmf >> 4;
  return cm === 8 && cinfo <= 7 && ((cmf << 8) | flg) % 31 === 0;
};

const isPdfWhitespace = (byte: number): boolean =>
  byte === 0x00 ||
  byte === 0x09 ||
  byte === 0x0a ||
  byte === 0x0c ||
  byte === 0x0d ||
  byte === 0x20;

const hexDigitValue = (byte: number): number => {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  return -1;
};

const HEX_CHARS = new Uint8Array([
  0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46,
]);

const runWebDecompression = (
  data: Uint8Array,
  format: "deflate" | "deflate-raw",
  limits: ResolvedLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> =>
  Effect.tryPromise({
    try: async () => {
      const source = createChunkedSource(data);
      const stream = source.pipeThrough(new DecompressionStream(format));
      const reader = stream.getReader();
      const chunks: Array<Uint8Array> = [];
      let totalBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value.byteLength === 0) {
            continue;
          }
          totalBytes += value.byteLength;
          const limitErr = checkDecompressionLimits(totalBytes, data.byteLength, limits);
          if (limitErr !== undefined) {
            await reader.cancel().catch(() => undefined);
            throw limitErr;
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }

      return concatChunks(chunks, totalBytes);
    },
    catch: (error): PdfCompressionError | PdfLimitError => {
      if (error instanceof PdfLimitError) {
        return error;
      }
      return new PdfCompressionError({
        message: `Flate decompression (${format}) failed: ${error instanceof Error ? error.message : String(error)}`,
        filter: "FlateDecode",
        cause: error,
      });
    },
  });

export const flateEncode = (data: Uint8Array): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.tryPromise({
    try: async () => {
      const source = createChunkedSource(data);
      const stream = source.pipeThrough(new CompressionStream("deflate"));
      const reader = stream.getReader();
      const chunks: Array<Uint8Array> = [];
      let totalBytes = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value.byteLength > 0) {
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        }
      } finally {
        reader.releaseLock();
      }

      return concatChunks(chunks, totalBytes);
    },
    catch: (error) =>
      new PdfCompressionError({
        message: `Flate compression failed: ${error instanceof Error ? error.message : String(error)}`,
        filter: "FlateDecode",
        cause: error,
      }),
  });

export const flateDecode = (
  data: Uint8Array,
  limits?: CodecLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> => {
  if (data.byteLength === 0) {
    return Effect.succeed(new Uint8Array(0));
  }
  const resolved = resolveLimits(limits);
  return runWebDecompression(data, "deflate", resolved).pipe(
    Effect.catchTag("PdfCompressionError", (zlibError) => {
      if (hasValidZlibHeader(data)) {
        return Effect.fail(zlibError);
      }
      return runWebDecompression(data, "deflate-raw", resolved).pipe(
        Effect.catchTag("PdfCompressionError", () => Effect.fail(zlibError)),
      );
    }),
  );
};

export const asciiHexEncode = (data: Uint8Array): Effect.Effect<Uint8Array> =>
  Effect.sync(() => {
    const out = new Uint8Array(data.byteLength * 2 + 1);
    let pos = 0;
    for (let i = 0; i < data.byteLength; i++) {
      const b = data[i] ?? 0;
      out[pos++] = HEX_CHARS[b >> 4] ?? 0x30;
      out[pos++] = HEX_CHARS[b & 0x0f] ?? 0x30;
    }
    out[pos] = 0x3e; // '>'
    return out;
  });

export const asciiHexDecode = (data: Uint8Array): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.suspend(() => {
    const out: Array<number> = [];
    let highNibble = -1;

    for (let i = 0; i < data.byteLength; i++) {
      const byte = data[i] ?? 0;
      if (byte === 0x3e) {
        // '>' EOD marker
        break;
      }
      if (isPdfWhitespace(byte)) {
        continue;
      }
      const nibble = hexDigitValue(byte);
      if (nibble < 0) {
        return Effect.fail(
          new PdfCompressionError({
            message: `Invalid ASCIIHexDecode byte 0x${byte.toString(16).padStart(2, "0")} at offset ${i}`,
            filter: "ASCIIHexDecode",
          }),
        );
      }
      if (highNibble < 0) {
        highNibble = nibble;
      } else {
        out.push((highNibble << 4) | nibble);
        highNibble = -1;
      }
    }

    if (highNibble >= 0) {
      out.push(highNibble << 4);
    }

    return Effect.succeed(Uint8Array.from(out));
  });

export const ascii85Encode = (data: Uint8Array): Effect.Effect<Uint8Array> =>
  Effect.sync(() => {
    const out: Array<number> = [];
    const digits = new Uint8Array(5);
    let i = 0;

    while (i + 4 <= data.byteLength) {
      const b0 = data[i] ?? 0;
      const b1 = data[i + 1] ?? 0;
      const b2 = data[i + 2] ?? 0;
      const b3 = data[i + 3] ?? 0;
      i += 4;

      if (b0 === 0 && b1 === 0 && b2 === 0 && b3 === 0) {
        out.push(0x7a); // 'z'
        continue;
      }

      let value = (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0) as number;
      for (let j = 4; j >= 0; j--) {
        digits[j] = (value % 85) + 33;
        value = Math.floor(value / 85);
      }
      for (let j = 0; j < 5; j++) {
        out.push(digits[j] ?? 33);
      }
    }

    const rem = data.byteLength - i;
    if (rem > 0) {
      const b0 = data[i] ?? 0;
      const b1 = rem > 1 ? (data[i + 1] ?? 0) : 0;
      const b2 = rem > 2 ? (data[i + 2] ?? 0) : 0;
      let value = (((b0 << 24) | (b1 << 16) | (b2 << 8)) >>> 0) as number;
      for (let j = 4; j >= 0; j--) {
        digits[j] = (value % 85) + 33;
        value = Math.floor(value / 85);
      }
      for (let j = 0; j < rem + 1; j++) {
        out.push(digits[j] ?? 33);
      }
    }

    out.push(0x7e, 0x3e); // '~>'
    return Uint8Array.from(out);
  });

export const ascii85Decode = (data: Uint8Array): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.suspend(() => {
    const out: Array<number> = [];
    const tuple = new Uint8Array(5);
    let count = 0;

    for (let i = 0; i < data.byteLength; i++) {
      const byte = data[i] ?? 0;
      if (isPdfWhitespace(byte)) {
        continue;
      }
      if (byte === 0x7e) {
        // '~>' EOD marker
        const next = data[i + 1];
        if (next !== 0x3e) {
          return Effect.fail(
            new PdfCompressionError({
              message: `Invalid ASCII85Decode EOD sequence at offset ${i}: expected '>' after '~'`,
              filter: "ASCII85Decode",
            }),
          );
        }
        break;
      }
      if (byte === 0x7a) {
        // 'z' shorthand for four 0x00 bytes
        if (count !== 0) {
          return Effect.fail(
            new PdfCompressionError({
              message: `Unexpected 'z' inside partial ASCII85Decode tuple at offset ${i}`,
              filter: "ASCII85Decode",
            }),
          );
        }
        out.push(0, 0, 0, 0);
        continue;
      }
      if (byte < 0x21 || byte > 0x75) {
        return Effect.fail(
          new PdfCompressionError({
            message: `Invalid ASCII85Decode byte 0x${byte.toString(16).padStart(2, "0")} at offset ${i}`,
            filter: "ASCII85Decode",
          }),
        );
      }

      tuple[count++] = byte - 0x21;
      if (count === 5) {
        const value =
          ((((tuple[0] ?? 0) * 85 + (tuple[1] ?? 0)) * 85 + (tuple[2] ?? 0)) * 85 +
            (tuple[3] ?? 0)) *
            85 +
          (tuple[4] ?? 0);
        if (value > 0xffffffff) {
          return Effect.fail(
            new PdfCompressionError({
              message: `ASCII85Decode tuple overflow at offset ${i}`,
              filter: "ASCII85Decode",
            }),
          );
        }
        out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
        count = 0;
      }
    }

    if (count === 1) {
      return Effect.fail(
        new PdfCompressionError({
          message: "Invalid ASCII85Decode trailing single character",
          filter: "ASCII85Decode",
        }),
      );
    }

    if (count > 1) {
      for (let j = count; j < 5; j++) {
        tuple[j] = 84; // 'u'
      }
      const value =
        ((((tuple[0] ?? 0) * 85 + (tuple[1] ?? 0)) * 85 + (tuple[2] ?? 0)) * 85 + (tuple[3] ?? 0)) *
          85 +
        (tuple[4] ?? 0);
      if (value > 0xffffffff) {
        return Effect.fail(
          new PdfCompressionError({
            message: "ASCII85Decode final partial tuple overflow",
            filter: "ASCII85Decode",
          }),
        );
      }
      const emitCount = count - 1;
      if (emitCount >= 1) out.push((value >>> 24) & 0xff);
      if (emitCount >= 2) out.push((value >>> 16) & 0xff);
      if (emitCount >= 3) out.push((value >>> 8) & 0xff);
    }

    return Effect.succeed(Uint8Array.from(out));
  });

export const runLengthEncode = (data: Uint8Array): Effect.Effect<Uint8Array> =>
  Effect.sync(() => {
    const out: Array<number> = [];
    let i = 0;

    while (i < data.byteLength) {
      // Check for a run of identical bytes (at least 2)
      let runLen = 1;
      const first = data[i] ?? 0;
      while (i + runLen < data.byteLength && runLen < 128 && data[i + runLen] === first) {
        runLen++;
      }

      if (runLen >= 2) {
        out.push(257 - runLen, first);
        i += runLen;
      } else {
        // Literal run until we hit a repeat of >= 2 or max 128 bytes
        const start = i;
        let litLen = 0;
        while (i < data.byteLength && litLen < 128) {
          if (i + 1 < data.byteLength && data[i] === data[i + 1]) {
            break;
          }
          i++;
          litLen++;
        }
        out.push(litLen - 1);
        for (let j = start; j < start + litLen; j++) {
          out.push(data[j] ?? 0);
        }
      }
    }

    out.push(128); // EOD
    return Uint8Array.from(out);
  });

export const runLengthDecode = (
  data: Uint8Array,
  limits?: CodecLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> =>
  Effect.suspend((): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> => {
    const resolved = resolveLimits(limits);
    const chunks: Array<Uint8Array> = [];
    let totalBytes = 0;
    let i = 0;

    while (i < data.byteLength) {
      const lengthByte = data[i++] ?? 0;
      if (lengthByte === 128) {
        break;
      }
      if (lengthByte < 128) {
        const count = lengthByte + 1;
        if (i + count > data.byteLength) {
          return Effect.fail(
            new PdfCompressionError({
              message: `Truncated RunLengthDecode literal run at offset ${i - 1}: expected ${count} bytes`,
              filter: "RunLengthDecode",
            }),
          );
        }
        totalBytes += count;
        const limitErr = checkDecompressionLimits(totalBytes, data.byteLength, resolved);
        if (limitErr !== undefined) {
          return Effect.fail(limitErr);
        }
        chunks.push(data.subarray(i, i + count));
        i += count;
      } else {
        const count = 257 - lengthByte;
        if (i >= data.byteLength) {
          return Effect.fail(
            new PdfCompressionError({
              message: `Truncated RunLengthDecode repeat run at offset ${i - 1}`,
              filter: "RunLengthDecode",
            }),
          );
        }
        const repeatByte = data[i++] ?? 0;
        totalBytes += count;
        const limitErr = checkDecompressionLimits(totalBytes, data.byteLength, resolved);
        if (limitErr !== undefined) {
          return Effect.fail(limitErr);
        }
        const run = new Uint8Array(count);
        run.fill(repeatByte);
        chunks.push(run);
      }
    }

    return Effect.succeed(concatChunks(chunks, totalBytes));
  });

const LZW_CLEAR_CODE = 256;
const LZW_EOD_CODE = 257;
const LZW_MAX_TABLE_SIZE = 4096;

export const lzwDecode = (
  data: Uint8Array,
  earlyChange = 1,
  limits?: CodecLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> =>
  Effect.suspend((): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> => {
    if (earlyChange !== 0 && earlyChange !== 1) {
      return Effect.fail(
        new PdfCompressionError({
          message: `Invalid LZWDecode EarlyChange value: ${earlyChange} (expected 0 or 1)`,
          filter: "LZWDecode",
        }),
      );
    }

    if (data.byteLength === 0) {
      return Effect.succeed(new Uint8Array(0));
    }

    const resolved = resolveLimits(limits);
    const prefix = new Int32Array(LZW_MAX_TABLE_SIZE);
    const suffix = new Uint8Array(LZW_MAX_TABLE_SIZE);
    const lengths = new Int32Array(LZW_MAX_TABLE_SIZE);
    const firstBytes = new Uint8Array(LZW_MAX_TABLE_SIZE);
    const scratch = new Uint8Array(LZW_MAX_TABLE_SIZE);

    for (let i = 0; i < 256; i++) {
      prefix[i] = -1;
      suffix[i] = i;
      lengths[i] = 1;
      firstBytes[i] = i;
    }

    let nextCode = 258;
    let codeSize = 9;
    let prevCode = -1;

    let bytePos = 0;
    let bitBuffer = 0;
    let bitsInBuffer = 0;

    const readCode = (width: number): number => {
      while (bitsInBuffer < width) {
        if (bytePos >= data.byteLength) {
          return -1;
        }
        bitBuffer = (bitBuffer << 8) | (data[bytePos++] ?? 0);
        bitsInBuffer += 8;
      }
      bitsInBuffer -= width;
      return (bitBuffer >>> bitsInBuffer) & ((1 << width) - 1);
    };

    const chunks: Array<Uint8Array> = [];
    let currentChunk = new Uint8Array(
      Math.max(0, Math.min(STREAM_CHUNK_SIZE, resolved.maxDecompressedBytes)),
    );
    let chunkPos = 0;
    let totalBytes = 0;

    const flushChunk = (): void => {
      if (chunkPos > 0) {
        chunks.push(currentChunk.subarray(0, chunkPos));
        currentChunk = new Uint8Array(
          Math.min(STREAM_CHUNK_SIZE, Math.max(1, resolved.maxDecompressedBytes - totalBytes)),
        );
        chunkPos = 0;
      }
    };

    const emitBytes = (src: Uint8Array, start: number, len: number): void => {
      let srcOffset = start;
      let remaining = len;
      while (remaining > 0) {
        const space = currentChunk.byteLength - chunkPos;
        if (space === 0) {
          flushChunk();
          continue;
        }
        const toCopy = Math.min(space, remaining);
        currentChunk.set(src.subarray(srcOffset, srcOffset + toCopy), chunkPos);
        chunkPos += toCopy;
        srcOffset += toCopy;
        remaining -= toCopy;
      }
    };

    const writeEntryToScratch = (code: number): number => {
      const len = lengths[code] ?? 0;
      let idx = len - 1;
      let cur = code;
      while (cur >= 0 && idx >= 0) {
        scratch[idx--] = suffix[cur] ?? 0;
        cur = prefix[cur] ?? -1;
      }
      return len;
    };

    while (true) {
      const code = readCode(codeSize);
      if (code < 0 || code === LZW_EOD_CODE) {
        break;
      }

      if (code === LZW_CLEAR_CODE) {
        nextCode = 258;
        codeSize = 9;
        prevCode = -1;
        continue;
      }

      if (prevCode === -1) {
        if (code >= 256) {
          return Effect.fail(
            new PdfCompressionError({
              message: `Invalid initial LZWDecode code ${code} (expected literal 0..255)`,
              filter: "LZWDecode",
            }),
          );
        }
        totalBytes += 1;
        const limitErr = checkDecompressionLimits(totalBytes, data.byteLength, resolved);
        if (limitErr !== undefined) {
          return Effect.fail(limitErr);
        }
        scratch[0] = code;
        emitBytes(scratch, 0, 1);
        prevCode = code;
        continue;
      }

      let firstByte: number;
      if (code < nextCode) {
        const seqLen = lengths[code] ?? 0;
        totalBytes += seqLen;
        const limitErr = checkDecompressionLimits(totalBytes, data.byteLength, resolved);
        if (limitErr !== undefined) {
          return Effect.fail(limitErr);
        }
        writeEntryToScratch(code);
        emitBytes(scratch, 0, seqLen);
        firstByte = firstBytes[code] ?? 0;
      } else if (code === nextCode) {
        const prevLen = lengths[prevCode] ?? 0;
        const seqLen = prevLen + 1;
        totalBytes += seqLen;
        const limitErr = checkDecompressionLimits(totalBytes, data.byteLength, resolved);
        if (limitErr !== undefined) {
          return Effect.fail(limitErr);
        }
        firstByte = firstBytes[prevCode] ?? 0;
        writeEntryToScratch(prevCode);
        scratch[prevLen] = firstByte;
        emitBytes(scratch, 0, seqLen);
      } else {
        return Effect.fail(
          new PdfCompressionError({
            message: `Invalid LZWDecode code ${code} (table size ${nextCode})`,
            filter: "LZWDecode",
          }),
        );
      }

      if (nextCode < LZW_MAX_TABLE_SIZE) {
        prefix[nextCode] = prevCode;
        suffix[nextCode] = firstByte;
        lengths[nextCode] = (lengths[prevCode] ?? 0) + 1;
        firstBytes[nextCode] = firstBytes[prevCode] ?? 0;
        nextCode++;

        const threshold = (1 << codeSize) - earlyChange;
        if (nextCode === threshold && codeSize < 12) {
          codeSize++;
        }
      }

      prevCode = code;
    }

    if (chunkPos > 0) {
      chunks.push(currentChunk.subarray(0, chunkPos));
    }

    return Effect.succeed(concatChunks(chunks, totalBytes));
  });

const getDictInt = (dict: PdfDict | undefined, key: string, defaultValue: number): number => {
  const entry = dict?.entries.get(key);
  if (entry !== undefined && isPdfNumber(entry)) {
    return Math.trunc(entry.value);
  }
  return defaultValue;
};

const paethPredictor = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
};

const applyTiffPredictor2 = (
  data: Uint8Array,
  columns: number,
  colors: number,
  bitsPerComponent: number,
): Effect.Effect<Uint8Array, PdfCompressionError> => {
  if (data.byteLength === 0) {
    return Effect.succeed(new Uint8Array(0));
  }

  const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);
  if (data.byteLength % rowBytes !== 0) {
    return Effect.fail(
      new PdfCompressionError({
        message: `TIFF predictor data length ${data.byteLength} is not a multiple of row size ${rowBytes}`,
        filter: "Predictor",
      }),
    );
  }

  const rowCount = data.byteLength / rowBytes;
  const out = new Uint8Array(data.byteLength);

  if (bitsPerComponent === 8) {
    for (let r = 0; r < rowCount; r++) {
      const rowStart = r * rowBytes;
      for (let c = 0; c < colors && c < rowBytes; c++) {
        out[rowStart + c] = data[rowStart + c] ?? 0;
      }
      for (let x = colors; x < rowBytes; x++) {
        out[rowStart + x] = ((data[rowStart + x] ?? 0) + (out[rowStart + x - colors] ?? 0)) & 0xff;
      }
    }
    return Effect.succeed(out);
  }

  if (bitsPerComponent === 16) {
    const pixelBytes = colors * 2;
    for (let r = 0; r < rowCount; r++) {
      const rowStart = r * rowBytes;
      for (let b = 0; b < pixelBytes && b < rowBytes; b++) {
        out[rowStart + b] = data[rowStart + b] ?? 0;
      }
      for (let x = pixelBytes; x + 1 < rowBytes; x += 2) {
        const cur = ((data[rowStart + x] ?? 0) << 8) | (data[rowStart + x + 1] ?? 0);
        const prev =
          ((out[rowStart + x - pixelBytes] ?? 0) << 8) | (out[rowStart + x - pixelBytes + 1] ?? 0);
        const sum = (cur + prev) & 0xffff;
        out[rowStart + x] = (sum >> 8) & 0xff;
        out[rowStart + x + 1] = sum & 0xff;
      }
    }
    return Effect.succeed(out);
  }

  // 1, 2, or 4 bits per component
  const mask = (1 << bitsPerComponent) - 1;
  const samplesPerRow = columns * colors;
  const prevComp = new Uint8Array(colors);

  for (let r = 0; r < rowCount; r++) {
    const rowStart = r * rowBytes;
    prevComp.fill(0);
    let inBitPos = 0;
    let outBitPos = 0;

    for (let s = 0; s < samplesPerRow; s++) {
      const inByteIdx = rowStart + (inBitPos >> 3);
      const inShift = 8 - bitsPerComponent - (inBitPos & 7);
      const diff = ((data[inByteIdx] ?? 0) >>> inShift) & mask;
      inBitPos += bitsPerComponent;

      const compIdx = s % colors;
      const val = (diff + (prevComp[compIdx] ?? 0)) & mask;
      prevComp[compIdx] = val;

      const outByteIdx = rowStart + (outBitPos >> 3);
      const outShift = 8 - bitsPerComponent - (outBitPos & 7);
      out[outByteIdx] = (out[outByteIdx] ?? 0) | (val << outShift);
      outBitPos += bitsPerComponent;
    }
  }

  return Effect.succeed(out);
};

const applyPngPredictor = (
  data: Uint8Array,
  columns: number,
  colors: number,
  bitsPerComponent: number,
): Effect.Effect<Uint8Array, PdfCompressionError> => {
  if (data.byteLength === 0) {
    return Effect.succeed(new Uint8Array(0));
  }

  const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);
  const encodedRowBytes = rowBytes + 1;
  if (data.byteLength % encodedRowBytes !== 0) {
    return Effect.fail(
      new PdfCompressionError({
        message: `PNG predictor data length ${data.byteLength} is not a multiple of encoded row size ${encodedRowBytes}`,
        filter: "Predictor",
      }),
    );
  }

  const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));
  const rowCount = data.byteLength / encodedRowBytes;
  const out = new Uint8Array(rowCount * rowBytes);

  for (let r = 0; r < rowCount; r++) {
    const inRowStart = r * encodedRowBytes;
    const outRowStart = r * rowBytes;
    const filterType = data[inRowStart] ?? 0;

    switch (filterType) {
      case 0: {
        // None
        out.set(data.subarray(inRowStart + 1, inRowStart + 1 + rowBytes), outRowStart);
        break;
      }
      case 1: {
        // Sub
        for (let x = 0; x < rowBytes; x++) {
          const raw = data[inRowStart + 1 + x] ?? 0;
          const left = x >= bytesPerPixel ? (out[outRowStart + x - bytesPerPixel] ?? 0) : 0;
          out[outRowStart + x] = (raw + left) & 0xff;
        }
        break;
      }
      case 2: {
        // Up
        for (let x = 0; x < rowBytes; x++) {
          const raw = data[inRowStart + 1 + x] ?? 0;
          const up = r > 0 ? (out[outRowStart - rowBytes + x] ?? 0) : 0;
          out[outRowStart + x] = (raw + up) & 0xff;
        }
        break;
      }
      case 3: {
        // Average
        for (let x = 0; x < rowBytes; x++) {
          const raw = data[inRowStart + 1 + x] ?? 0;
          const left = x >= bytesPerPixel ? (out[outRowStart + x - bytesPerPixel] ?? 0) : 0;
          const up = r > 0 ? (out[outRowStart - rowBytes + x] ?? 0) : 0;
          out[outRowStart + x] = (raw + ((left + up) >>> 1)) & 0xff;
        }
        break;
      }
      case 4: {
        // Paeth
        for (let x = 0; x < rowBytes; x++) {
          const raw = data[inRowStart + 1 + x] ?? 0;
          const left = x >= bytesPerPixel ? (out[outRowStart + x - bytesPerPixel] ?? 0) : 0;
          const up = r > 0 ? (out[outRowStart - rowBytes + x] ?? 0) : 0;
          const upLeft =
            r > 0 && x >= bytesPerPixel
              ? (out[outRowStart - rowBytes + x - bytesPerPixel] ?? 0)
              : 0;
          out[outRowStart + x] = (raw + paethPredictor(left, up, upLeft)) & 0xff;
        }
        break;
      }
      default: {
        return Effect.fail(
          new PdfCompressionError({
            message: `Unknown PNG predictor filter type ${filterType} at row ${r}`,
            filter: "Predictor",
          }),
        );
      }
    }
  }

  return Effect.succeed(out);
};

export const applyPredictor = (
  data: Uint8Array,
  decodeParms?: PdfDict,
): Effect.Effect<Uint8Array, PdfCompressionError> =>
  Effect.suspend(() => {
    const predictor = getDictInt(decodeParms, "Predictor", 1);
    if (predictor === 1) {
      return Effect.succeed(data);
    }

    const columns = getDictInt(decodeParms, "Columns", 1);
    const colors = getDictInt(decodeParms, "Colors", 1);
    const bitsPerComponent = getDictInt(decodeParms, "BitsPerComponent", 8);

    if (columns < 1 || colors < 1) {
      return Effect.fail(
        new PdfCompressionError({
          message: `Invalid predictor dimensions: Columns=${columns}, Colors=${colors}`,
          filter: "Predictor",
        }),
      );
    }

    if (
      bitsPerComponent !== 1 &&
      bitsPerComponent !== 2 &&
      bitsPerComponent !== 4 &&
      bitsPerComponent !== 8 &&
      bitsPerComponent !== 16
    ) {
      return Effect.fail(
        new PdfCompressionError({
          message: `Invalid predictor BitsPerComponent: ${bitsPerComponent}`,
          filter: "Predictor",
        }),
      );
    }

    if (predictor === 2) {
      return applyTiffPredictor2(data, columns, colors, bitsPerComponent);
    }

    if (predictor >= 10 && predictor <= 15) {
      return applyPngPredictor(data, columns, colors, bitsPerComponent);
    }

    return Effect.fail(
      new PdfCompressionError({
        message: `Unsupported PDF predictor: ${predictor}`,
        filter: "Predictor",
      }),
    );
  });

const normalizeFilterName = (name: string): string => (name.startsWith("/") ? name.slice(1) : name);

export const decodeFilter = (
  name: string,
  data: Uint8Array,
  decodeParms?: PdfDict,
  limits?: CodecLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> => {
  const normalized = normalizeFilterName(name);
  switch (normalized) {
    case "FlateDecode":
    case "Fl":
      return flateDecode(data, limits).pipe(
        Effect.flatMap((decoded) =>
          decodeParms !== undefined
            ? applyPredictor(decoded, decodeParms)
            : Effect.succeed(decoded),
        ),
      );
    case "ASCIIHexDecode":
    case "AHx":
      return asciiHexDecode(data);
    case "ASCII85Decode":
    case "A85":
      return ascii85Decode(data);
    case "RunLengthDecode":
    case "RL":
      return runLengthDecode(data, limits);
    case "LZWDecode":
    case "LZW": {
      const earlyChange = getDictInt(decodeParms, "EarlyChange", 1);
      return lzwDecode(data, earlyChange, limits).pipe(
        Effect.flatMap((decoded) =>
          decodeParms !== undefined
            ? applyPredictor(decoded, decodeParms)
            : Effect.succeed(decoded),
        ),
      );
    }
    default:
      return Effect.fail(
        new PdfCompressionError({
          message: `Unsupported PDF filter: ${normalized}`,
          filter: normalized,
        }),
      );
  }
};

export const decodeFilterChain = (
  data: Uint8Array,
  filters: ReadonlyArray<string>,
  decodeParms?: ReadonlyArray<PdfDict | undefined>,
  limits?: CodecLimits,
): Effect.Effect<Uint8Array, PdfCompressionError | PdfLimitError> =>
  Effect.gen(function* () {
    let current = data;
    for (let i = 0; i < filters.length; i++) {
      const filterName = filters[i];
      if (filterName === undefined) {
        continue;
      }
      current = yield* decodeFilter(filterName, current, decodeParms?.[i], limits);
    }
    return current;
  });
