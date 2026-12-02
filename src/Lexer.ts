import { Effect } from "effect";
import { PdfParseError } from "./Diagnostic.js";

export type PdfToken =
  | { readonly _tag: "DictStart"; readonly offset: number; readonly endOffset: number }
  | { readonly _tag: "DictEnd"; readonly offset: number; readonly endOffset: number }
  | { readonly _tag: "ArrayStart"; readonly offset: number; readonly endOffset: number }
  | { readonly _tag: "ArrayEnd"; readonly offset: number; readonly endOffset: number }
  | {
      readonly _tag: "Name";
      readonly value: string;
      readonly offset: number;
      readonly endOffset: number;
    }
  | {
      readonly _tag: "LiteralString";
      readonly value: string;
      readonly offset: number;
      readonly endOffset: number;
    }
  | {
      readonly _tag: "HexString";
      readonly bytes: Uint8Array;
      readonly offset: number;
      readonly endOffset: number;
    }
  | {
      readonly _tag: "Number";
      readonly value: number;
      readonly isInteger: boolean;
      readonly offset: number;
      readonly endOffset: number;
    }
  | {
      readonly _tag: "Boolean";
      readonly value: boolean;
      readonly offset: number;
      readonly endOffset: number;
    }
  | { readonly _tag: "Null"; readonly offset: number; readonly endOffset: number }
  | {
      readonly _tag: "Keyword";
      readonly value: string;
      readonly offset: number;
      readonly endOffset: number;
    }
  | { readonly _tag: "Eof"; readonly offset: number; readonly endOffset: number };

const textDecoderUtf8 = new TextDecoder("utf-8", { fatal: true });

// ISO 32000-1 Table 1: White-space characters
export const isWhitespace = (byte: number): boolean =>
  byte === 0x00 ||
  byte === 0x09 ||
  byte === 0x0a ||
  byte === 0x0c ||
  byte === 0x0d ||
  byte === 0x20;

// ISO 32000-1 Table 2: Delimiter characters
export const isDelimiter = (byte: number): boolean =>
  byte === 0x28 || // (
  byte === 0x29 || // )
  byte === 0x3c || // <
  byte === 0x3e || // >
  byte === 0x5b || // [
  byte === 0x5d || // ]
  byte === 0x7b || // {
  byte === 0x7d || // }
  byte === 0x2f || // /
  byte === 0x25; // %

const isRegular = (byte: number): boolean => !isWhitespace(byte) && !isDelimiter(byte);

const hexValue = (byte: number): number => {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30; // 0-9
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10; // A-F
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10; // a-f
  return -1;
};

const isOctalDigit = (byte: number): boolean => byte >= 0x30 && byte <= 0x37;

const bytesToLatin1 = (bytes: ReadonlyArray<number>): string => {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
};

const decodeNameBytes = (bytes: ReadonlyArray<number>): string => {
  const arr = new Uint8Array(bytes);
  try {
    return textDecoderUtf8.decode(arr);
  } catch {
    return bytesToLatin1(bytes);
  }
};

const parseNumberToken = (
  raw: string,
): { readonly value: number; readonly isInteger: boolean } | undefined => {
  if (raw.length === 0) return undefined;
  let i = 0;
  if (raw[0] === "+" || raw[0] === "-") {
    i = 1;
  }
  if (i >= raw.length) return undefined;

  let hasDot = false;
  let digitCount = 0;
  for (; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch >= 0x30 && ch <= 0x39) {
      digitCount++;
    } else if (ch === 0x2e && !hasDot) {
      hasDot = true;
    } else {
      return undefined;
    }
  }
  if (digitCount === 0) return undefined;

  const value = Number(raw);
  if (!Number.isFinite(value)) return undefined;
  return { value, isInteger: !hasDot };
};

export class Lexer {
  readonly bytes: Uint8Array;
  private pos: number;

  constructor(bytes: Uint8Array, offset = 0) {
    this.bytes = bytes;
    this.pos = Math.max(0, Math.min(offset, bytes.byteLength));
  }

  get offset(): number {
    return this.pos;
  }

  get length(): number {
    return this.bytes.byteLength;
  }

  seek(offset: number): void {
    this.pos = Math.max(0, Math.min(offset, this.bytes.byteLength));
  }

  skipWhitespaceAndComments(): void {
    const len = this.bytes.byteLength;
    while (this.pos < len) {
      const b = this.bytes[this.pos]!;
      if (isWhitespace(b)) {
        this.pos++;
      } else if (b === 0x25) {
        // % comment until CR, LF, or EOF
        this.pos++;
        while (this.pos < len) {
          const cb = this.bytes[this.pos]!;
          if (cb === 0x0a || cb === 0x0d) {
            break;
          }
          this.pos++;
        }
      } else {
        break;
      }
    }
  }

  peekToken(): Effect.Effect<PdfToken, PdfParseError> {
    const saved = this.pos;
    return this.nextToken().pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          this.pos = saved;
        }),
      ),
      Effect.tapError(() =>
        Effect.sync(() => {
          this.pos = saved;
        }),
      ),
    );
  }

  nextToken(): Effect.Effect<PdfToken, PdfParseError> {
    return Effect.suspend(() => {
      this.skipWhitespaceAndComments();
      const len = this.bytes.byteLength;
      if (this.pos >= len) {
        return Effect.succeed<PdfToken>({
          _tag: "Eof",
          offset: this.pos,
          endOffset: this.pos,
        });
      }

      const start = this.pos;
      const b = this.bytes[start]!;

      // Array delimiters
      if (b === 0x5b) {
        this.pos++;
        return Effect.succeed<PdfToken>({
          _tag: "ArrayStart",
          offset: start,
          endOffset: this.pos,
        });
      }
      if (b === 0x5d) {
        this.pos++;
        return Effect.succeed<PdfToken>({
          _tag: "ArrayEnd",
          offset: start,
          endOffset: this.pos,
        });
      }

      // DictStart or HexString
      if (b === 0x3c) {
        if (start + 1 < len && this.bytes[start + 1] === 0x3c) {
          this.pos += 2;
          return Effect.succeed<PdfToken>({
            _tag: "DictStart",
            offset: start,
            endOffset: this.pos,
          });
        }
        return this.readHexString();
      }

      // DictEnd or unexpected '>'
      if (b === 0x3e) {
        if (start + 1 < len && this.bytes[start + 1] === 0x3e) {
          this.pos += 2;
          return Effect.succeed<PdfToken>({
            _tag: "DictEnd",
            offset: start,
            endOffset: this.pos,
          });
        }
        return Effect.fail(
          new PdfParseError({
            message: "Unexpected '>' delimiter",
            offset: start,
          }),
        );
      }

      // LiteralString
      if (b === 0x28) {
        return this.readLiteralString();
      }

      // Unexpected ')'
      if (b === 0x29) {
        return Effect.fail(
          new PdfParseError({
            message: "Unexpected ')' delimiter",
            offset: start,
          }),
        );
      }

      // Name
      if (b === 0x2f) {
        return this.readName();
      }

      // Unexpected braces '{' or '}'
      if (b === 0x7b || b === 0x7d) {
        return Effect.fail(
          new PdfParseError({
            message: `Unexpected '${String.fromCharCode(b)}' delimiter`,
            offset: start,
          }),
        );
      }

      // Regular token: number, boolean, null, or keyword
      return this.readRegularToken();
    });
  }

  private readName(): Effect.Effect<PdfToken, PdfParseError> {
    const start = this.pos;
    this.pos++; // skip '/'
    const len = this.bytes.byteLength;
    const out: Array<number> = [];

    while (this.pos < len) {
      const b = this.bytes[this.pos]!;
      if (!isRegular(b)) {
        break;
      }
      if (b === 0x23) {
        // '#' hex escape
        if (this.pos + 2 >= len) {
          return Effect.fail(
            new PdfParseError({
              message: "Incomplete '#' hex escape in PDF name",
              offset: this.pos,
            }),
          );
        }
        const hi = hexValue(this.bytes[this.pos + 1]!);
        const lo = hexValue(this.bytes[this.pos + 2]!);
        if (hi < 0 || lo < 0) {
          return Effect.fail(
            new PdfParseError({
              message: "Invalid '#' hex escape in PDF name",
              offset: this.pos,
            }),
          );
        }
        const code = (hi << 4) | lo;
        if (code === 0) {
          return Effect.fail(
            new PdfParseError({
              message: "Null byte (#00) is not allowed in PDF name",
              offset: this.pos,
            }),
          );
        }
        out.push(code);
        this.pos += 3;
      } else {
        out.push(b);
        this.pos++;
      }
    }

    return Effect.succeed<PdfToken>({
      _tag: "Name",
      value: decodeNameBytes(out),
      offset: start,
      endOffset: this.pos,
    });
  }

  private readLiteralString(): Effect.Effect<PdfToken, PdfParseError> {
    const start = this.pos;
    this.pos++; // skip '('
    const len = this.bytes.byteLength;
    const out: Array<number> = [];
    let depth = 1;

    while (this.pos < len && depth > 0) {
      const b = this.bytes[this.pos]!;
      if (b === 0x5c) {
        // Backslash escape
        this.pos++;
        if (this.pos >= len) {
          return Effect.fail(
            new PdfParseError({
              message: "Unterminated escape sequence in literal string",
              offset: start,
            }),
          );
        }
        const esc = this.bytes[this.pos]!;
        if (esc === 0x6e) {
          // \n
          out.push(0x0a);
          this.pos++;
        } else if (esc === 0x72) {
          // \r
          out.push(0x0d);
          this.pos++;
        } else if (esc === 0x74) {
          // \t
          out.push(0x09);
          this.pos++;
        } else if (esc === 0x62) {
          // \b
          out.push(0x08);
          this.pos++;
        } else if (esc === 0x66) {
          // \f
          out.push(0x0c);
          this.pos++;
        } else if (esc === 0x28 || esc === 0x29 || esc === 0x5c) {
          // \( \) \\
          out.push(esc);
          this.pos++;
        } else if (esc === 0x0d) {
          // Line continuation: \CR or \CRLF
          this.pos++;
          if (this.pos < len && this.bytes[this.pos] === 0x0a) {
            this.pos++;
          }
        } else if (esc === 0x0a) {
          // Line continuation: \LF
          this.pos++;
        } else if (isOctalDigit(esc)) {
          // Octal \ddd (1 to 3 digits)
          let val = esc - 0x30;
          this.pos++;
          if (this.pos < len && isOctalDigit(this.bytes[this.pos]!)) {
            val = (val << 3) | (this.bytes[this.pos]! - 0x30);
            this.pos++;
            if (this.pos < len && isOctalDigit(this.bytes[this.pos]!)) {
              val = (val << 3) | (this.bytes[this.pos]! - 0x30);
              this.pos++;
            }
          }
          out.push(val & 0xff);
        } else {
          // ISO 32000-1 §7.3.4.2: reverse solidus ignored for unrecognized escapes
          out.push(esc);
          this.pos++;
        }
      } else if (b === 0x28) {
        // '('
        depth++;
        out.push(b);
        this.pos++;
      } else if (b === 0x29) {
        // ')'
        depth--;
        this.pos++;
        if (depth > 0) {
          out.push(b);
        }
      } else if (b === 0x0d) {
        // ISO 32000-1 §7.3.4.2: unescaped CR or CRLF normalized to LF
        out.push(0x0a);
        this.pos++;
        if (this.pos < len && this.bytes[this.pos] === 0x0a) {
          this.pos++;
        }
      } else {
        out.push(b);
        this.pos++;
      }
    }

    if (depth !== 0) {
      return Effect.fail(
        new PdfParseError({
          message: "Unterminated literal string",
          offset: start,
        }),
      );
    }

    return Effect.succeed<PdfToken>({
      _tag: "LiteralString",
      value: bytesToLatin1(out),
      offset: start,
      endOffset: this.pos,
    });
  }

  private readHexString(): Effect.Effect<PdfToken, PdfParseError> {
    const start = this.pos;
    this.pos++; // skip '<'
    const len = this.bytes.byteLength;
    const out: Array<number> = [];
    let highNibble = -1;

    while (this.pos < len) {
      const b = this.bytes[this.pos]!;
      if (b === 0x3e) {
        // '>'
        this.pos++;
        if (highNibble >= 0) {
          out.push(highNibble << 4);
        }
        return Effect.succeed<PdfToken>({
          _tag: "HexString",
          bytes: new Uint8Array(out),
          offset: start,
          endOffset: this.pos,
        });
      }
      if (isWhitespace(b)) {
        this.pos++;
        continue;
      }
      const nibble = hexValue(b);
      if (nibble < 0) {
        return Effect.fail(
          new PdfParseError({
            message: `Invalid hex digit 0x${b.toString(16)} in hex string`,
            offset: this.pos,
          }),
        );
      }
      if (highNibble < 0) {
        highNibble = nibble;
      } else {
        out.push((highNibble << 4) | nibble);
        highNibble = -1;
      }
      this.pos++;
    }

    return Effect.fail(
      new PdfParseError({
        message: "Unterminated hex string",
        offset: start,
      }),
    );
  }

  private readRegularToken(): Effect.Effect<PdfToken, PdfParseError> {
    const start = this.pos;
    const len = this.bytes.byteLength;
    let raw = "";
    while (this.pos < len) {
      const b = this.bytes[this.pos]!;
      if (!isRegular(b)) {
        break;
      }
      raw += String.fromCharCode(b);
      this.pos++;
    }

    if (raw === "true") {
      return Effect.succeed<PdfToken>({
        _tag: "Boolean",
        value: true,
        offset: start,
        endOffset: this.pos,
      });
    }
    if (raw === "false") {
      return Effect.succeed<PdfToken>({
        _tag: "Boolean",
        value: false,
        offset: start,
        endOffset: this.pos,
      });
    }
    if (raw === "null") {
      return Effect.succeed<PdfToken>({
        _tag: "Null",
        offset: start,
        endOffset: this.pos,
      });
    }

    const num = parseNumberToken(raw);
    if (num !== undefined) {
      return Effect.succeed<PdfToken>({
        _tag: "Number",
        value: num.value,
        isInteger: num.isInteger,
        offset: start,
        endOffset: this.pos,
      });
    }

    return Effect.succeed<PdfToken>({
      _tag: "Keyword",
      value: raw,
      offset: start,
      endOffset: this.pos,
    });
  }
}

export const tokenize = (
  bytes: Uint8Array,
): Effect.Effect<ReadonlyArray<PdfToken>, PdfParseError> =>
  Effect.gen(function* () {
    const lexer = new Lexer(bytes);
    const tokens: Array<PdfToken> = [];
    while (true) {
      const token = yield* lexer.nextToken();
      if (token._tag === "Eof") {
        break;
      }
      tokens.push(token);
    }
    return tokens;
  });
