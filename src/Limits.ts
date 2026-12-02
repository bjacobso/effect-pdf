import { Context, Effect, Function as Fn, Layer, Option } from "effect";
import { PdfLimitError } from "./Diagnostic.js";

export interface PdfLimits {
  readonly maxBytes: number;
  readonly maxObjects: number;
  readonly maxDepth: number;
  readonly maxDecompressedBytes: number;
  readonly maxPages: number;
  readonly maxInflationRatio: number;
}

export type PdfLimitName = keyof PdfLimits;

export const DEFAULT_PDF_LIMITS: PdfLimits = {
  maxBytes: 50 * 1024 * 1024,
  maxObjects: 100_000,
  maxDepth: 64,
  maxDecompressedBytes: 100 * 1024 * 1024,
  maxPages: 10_000,
  maxInflationRatio: 100,
};

export const resolveLimits = (overrides?: Partial<PdfLimits>): PdfLimits => ({
  maxBytes: overrides?.maxBytes ?? DEFAULT_PDF_LIMITS.maxBytes,
  maxObjects: overrides?.maxObjects ?? DEFAULT_PDF_LIMITS.maxObjects,
  maxDepth: overrides?.maxDepth ?? DEFAULT_PDF_LIMITS.maxDepth,
  maxDecompressedBytes: overrides?.maxDecompressedBytes ?? DEFAULT_PDF_LIMITS.maxDecompressedBytes,
  maxPages: overrides?.maxPages ?? DEFAULT_PDF_LIMITS.maxPages,
  maxInflationRatio: overrides?.maxInflationRatio ?? DEFAULT_PDF_LIMITS.maxInflationRatio,
});

export class PdfLimitsService extends Context.Service<PdfLimitsService, PdfLimits>()(
  "effect-pdf/PdfLimitsService",
) {
  static readonly Default: Layer.Layer<PdfLimitsService> = Layer.succeed(
    PdfLimitsService,
    DEFAULT_PDF_LIMITS,
  );

  static readonly layer = (overrides: Partial<PdfLimits>): Layer.Layer<PdfLimitsService> =>
    Layer.succeed(PdfLimitsService, resolveLimits(overrides));
}

export const getLimits = (overrides?: Partial<PdfLimits>): Effect.Effect<PdfLimits> =>
  Effect.serviceOption(PdfLimitsService).pipe(
    Effect.map((option) => {
      const base = Option.getOrElse(option, () => DEFAULT_PDF_LIMITS);
      if (overrides === undefined) {
        return base;
      }
      return {
        maxBytes: overrides.maxBytes ?? base.maxBytes,
        maxObjects: overrides.maxObjects ?? base.maxObjects,
        maxDepth: overrides.maxDepth ?? base.maxDepth,
        maxDecompressedBytes: overrides.maxDecompressedBytes ?? base.maxDecompressedBytes,
        maxPages: overrides.maxPages ?? base.maxPages,
        maxInflationRatio: overrides.maxInflationRatio ?? base.maxInflationRatio,
      };
    }),
  );

export const withLimits: {
  (
    overrides: Partial<PdfLimits>,
  ): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, PdfLimitsService>>;
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: Partial<PdfLimits>,
  ): Effect.Effect<A, E, Exclude<R, PdfLimitsService>>;
} = Fn.dual(
  2,
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: Partial<PdfLimits>,
  ): Effect.Effect<A, E, Exclude<R, PdfLimitsService>> =>
    Effect.flatMap(getLimits(overrides), (limits) =>
      Effect.provideService(self, PdfLimitsService, limits),
    ),
);

const checkNumericLimit = (
  limit: PdfLimitName,
  actual: number,
  max: number,
): Effect.Effect<void, PdfLimitError> =>
  actual > max
    ? Effect.fail(
        new PdfLimitError({
          message: `PDF ${limit} limit exceeded: ${actual} > ${max}`,
          limit,
          actual,
          max,
        }),
      )
    : Effect.void;

export const checkMaxBytes = (
  actual: number,
  limits: PdfLimits | number = DEFAULT_PDF_LIMITS,
): Effect.Effect<void, PdfLimitError> =>
  checkNumericLimit("maxBytes", actual, typeof limits === "number" ? limits : limits.maxBytes);

export const checkMaxObjects = (
  actual: number,
  limits: PdfLimits | number = DEFAULT_PDF_LIMITS,
): Effect.Effect<void, PdfLimitError> =>
  checkNumericLimit("maxObjects", actual, typeof limits === "number" ? limits : limits.maxObjects);

export const checkMaxDepth = (
  actual: number,
  limits: PdfLimits | number = DEFAULT_PDF_LIMITS,
): Effect.Effect<void, PdfLimitError> =>
  checkNumericLimit("maxDepth", actual, typeof limits === "number" ? limits : limits.maxDepth);

export const checkMaxDecompressedBytes = (
  actual: number,
  limits: PdfLimits | number = DEFAULT_PDF_LIMITS,
): Effect.Effect<void, PdfLimitError> =>
  checkNumericLimit(
    "maxDecompressedBytes",
    actual,
    typeof limits === "number" ? limits : limits.maxDecompressedBytes,
  );

export const checkMaxPages = (
  actual: number,
  limits: PdfLimits | number = DEFAULT_PDF_LIMITS,
): Effect.Effect<void, PdfLimitError> =>
  checkNumericLimit("maxPages", actual, typeof limits === "number" ? limits : limits.maxPages);

export const checkInflationRatio = (
  compressedSize: number,
  decompressedSize: number,
  limits: PdfLimits | number = DEFAULT_PDF_LIMITS,
): Effect.Effect<void, PdfLimitError> => {
  const max = typeof limits === "number" ? limits : limits.maxInflationRatio;
  if (compressedSize <= 0) {
    if (decompressedSize <= 0) {
      return Effect.void;
    }
    return checkNumericLimit("maxInflationRatio", Number.POSITIVE_INFINITY, max);
  }
  const ratio = decompressedSize / compressedSize;
  return checkNumericLimit("maxInflationRatio", ratio, max);
};
