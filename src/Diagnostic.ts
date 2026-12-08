import { Data } from "effect";

export class PdfParseError extends Data.TaggedError("PdfParseError")<{
  readonly message: string;
  readonly offset?: number | undefined;
  readonly objectNumber?: number | undefined;
  readonly generation?: number | undefined;
  readonly cause?: unknown;
}> {}

export class PdfEncryptedError extends Data.TaggedError("PdfEncryptedError")<{
  readonly message: string;
  readonly filter?: string | undefined;
  readonly version?: number | undefined;
  readonly revision?: number | undefined;
}> {}

export class PdfCompressionError extends Data.TaggedError("PdfCompressionError")<{
  readonly message: string;
  readonly filter?: string | undefined;
  readonly cause?: unknown;
}> {}

export class PdfFontError extends Data.TaggedError("PdfFontError")<{
  readonly message: string;
  readonly fontName?: string | undefined;
  readonly cause?: unknown;
}> {}

export class PdfImageError extends Data.TaggedError("PdfImageError")<{
  readonly message: string;
  readonly format?: string | undefined;
  readonly cause?: unknown;
}> {}

export class PdfFormError extends Data.TaggedError("PdfFormError")<{
  readonly message: string;
  readonly fieldName?: string | undefined;
  readonly cause?: unknown;
}> {}

export class PdfLimitError extends Data.TaggedError("PdfLimitError")<{
  readonly message: string;
  readonly limit: string;
  readonly actual: number;
  readonly max: number;
}> {}

export class PdfSignatureError extends Data.TaggedError("PdfSignatureError")<{
  readonly message: string;
  readonly fieldName?: string | undefined;
  readonly reason?: string | undefined;
  readonly cause?: unknown;
}> {}

export class PdfRenderError extends Data.TaggedError("PdfRenderError")<{
  readonly message: string;
  readonly pageIndex?: number | undefined;
  readonly cause?: unknown;
}> {}

export type PdfError =
  | PdfParseError
  | PdfEncryptedError
  | PdfCompressionError
  | PdfFontError
  | PdfImageError
  | PdfFormError
  | PdfLimitError
  | PdfSignatureError
  | PdfRenderError;
