import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { PdfLimitError } from "../src/Diagnostic.js";
import {
  DEFAULT_PDF_LIMITS,
  PdfLimitsService,
  checkInflationRatio,
  checkMaxBytes,
  checkMaxDecompressedBytes,
  checkMaxDepth,
  checkMaxObjects,
  checkMaxPages,
  getLimits,
  resolveLimits,
  withLimits,
} from "../src/Limits.js";

describe("Limits", () => {
  describe("defaults and resolution", () => {
    it("defines expected default PDF limits", () => {
      expect(DEFAULT_PDF_LIMITS).toEqual({
        maxBytes: 50 * 1024 * 1024,
        maxObjects: 100_000,
        maxDepth: 64,
        maxDecompressedBytes: 100 * 1024 * 1024,
        maxPages: 10_000,
        maxInflationRatio: 100,
      });
    });

    it("resolves defaults when no overrides are given", () => {
      expect(resolveLimits()).toEqual(DEFAULT_PDF_LIMITS);
      expect(resolveLimits({})).toEqual(DEFAULT_PDF_LIMITS);
    });

    it("merges partial overrides onto defaults", () => {
      expect(resolveLimits({ maxBytes: 1024, maxPages: 25 })).toEqual({
        ...DEFAULT_PDF_LIMITS,
        maxBytes: 1024,
        maxPages: 25,
      });
    });

    it("supports overriding all fields", () => {
      const custom = {
        maxBytes: 1,
        maxObjects: 2,
        maxDepth: 3,
        maxDecompressedBytes: 4,
        maxPages: 5,
        maxInflationRatio: 6,
      };
      expect(resolveLimits(custom)).toEqual(custom);
    });
  });

  describe("PdfLimitsService, getLimits, and withLimits", () => {
    it("falls back to DEFAULT_PDF_LIMITS when PdfLimitsService is not provided", async () => {
      const limits = await Effect.runPromise(getLimits());
      expect(limits).toEqual(DEFAULT_PDF_LIMITS);
    });

    it("provides DEFAULT_PDF_LIMITS via PdfLimitsService.Default", async () => {
      const limits = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            return yield* PdfLimitsService;
          }),
          PdfLimitsService.Default,
        ),
      );
      expect(limits).toEqual(DEFAULT_PDF_LIMITS);
    });

    it("provides overridden limits via PdfLimitsService.layer", async () => {
      const limits = await Effect.runPromise(
        Effect.provide(getLimits(), PdfLimitsService.layer({ maxDepth: 16, maxPages: 50 })),
      );
      expect(limits).toEqual({
        ...DEFAULT_PDF_LIMITS,
        maxDepth: 16,
        maxPages: 50,
      });
    });

    it("merges per-call overrides in getLimits on top of service limits", async () => {
      const limits = await Effect.runPromise(
        Effect.provide(
          getLimits({ maxPages: 12 }),
          PdfLimitsService.layer({ maxBytes: 4096, maxPages: 50 }),
        ),
      );
      expect(limits).toEqual({
        ...DEFAULT_PDF_LIMITS,
        maxBytes: 4096,
        maxPages: 12,
      });
    });

    it("supports pipeable and data-first withLimits", async () => {
      const piped = await Effect.runPromise(
        Effect.gen(function* () {
          return yield* PdfLimitsService;
        }).pipe(withLimits({ maxObjects: 500 })),
      );
      expect(piped).toEqual({
        ...DEFAULT_PDF_LIMITS,
        maxObjects: 500,
      });

      const dataFirst = await Effect.runPromise(
        withLimits(getLimits(), { maxDecompressedBytes: 8192 }),
      );
      expect(dataFirst).toEqual({
        ...DEFAULT_PDF_LIMITS,
        maxDecompressedBytes: 8192,
      });
    });

    it("preserves outer layer limits when nested withLimits overrides a subset", async () => {
      const limits = await Effect.runPromise(
        Effect.provide(
          getLimits().pipe(withLimits({ maxInflationRatio: 20 })),
          PdfLimitsService.layer({ maxBytes: 2048 }),
        ),
      );
      expect(limits).toEqual({
        ...DEFAULT_PDF_LIMITS,
        maxBytes: 2048,
        maxInflationRatio: 20,
      });
    });
  });

  describe("numeric limit checks", () => {
    const cases = [
      {
        name: "maxBytes",
        check: checkMaxBytes,
        defaultMax: DEFAULT_PDF_LIMITS.maxBytes,
        customMax: 1024,
      },
      {
        name: "maxObjects",
        check: checkMaxObjects,
        defaultMax: DEFAULT_PDF_LIMITS.maxObjects,
        customMax: 50,
      },
      {
        name: "maxDepth",
        check: checkMaxDepth,
        defaultMax: DEFAULT_PDF_LIMITS.maxDepth,
        customMax: 16,
      },
      {
        name: "maxDecompressedBytes",
        check: checkMaxDecompressedBytes,
        defaultMax: DEFAULT_PDF_LIMITS.maxDecompressedBytes,
        customMax: 4096,
      },
      {
        name: "maxPages",
        check: checkMaxPages,
        defaultMax: DEFAULT_PDF_LIMITS.maxPages,
        customMax: 10,
      },
    ] as const;

    for (const { name, check, defaultMax, customMax } of cases) {
      it(`${name}: passes at 0 and at default max, fails at default max + 1`, async () => {
        await expect(Effect.runPromise(check(0))).resolves.toBeUndefined();
        await expect(Effect.runPromise(check(defaultMax))).resolves.toBeUndefined();

        const error = await Effect.runPromise(Effect.flip(check(defaultMax + 1)));
        expect(error).toBeInstanceOf(PdfLimitError);
        expect(error._tag).toBe("PdfLimitError");
        expect(error.limit).toBe(name);
        expect(error.actual).toBe(defaultMax + 1);
        expect(error.max).toBe(defaultMax);
      });

      it(`${name}: respects custom PdfLimits object and numeric max`, async () => {
        const customLimits = resolveLimits({ [name]: customMax });

        await expect(Effect.runPromise(check(customMax, customLimits))).resolves.toBeUndefined();
        await expect(Effect.runPromise(check(customMax, customMax))).resolves.toBeUndefined();

        const errFromLimits = await Effect.runPromise(
          Effect.flip(check(customMax + 1, customLimits)),
        );
        expect(errFromLimits.limit).toBe(name);
        expect(errFromLimits.actual).toBe(customMax + 1);
        expect(errFromLimits.max).toBe(customMax);

        const errFromNumber = await Effect.runPromise(Effect.flip(check(customMax + 1, customMax)));
        expect(errFromNumber.limit).toBe(name);
        expect(errFromNumber.actual).toBe(customMax + 1);
        expect(errFromNumber.max).toBe(customMax);
      });
    }
  });

  describe("checkInflationRatio", () => {
    it("passes when inflation ratio is below or equal to max", async () => {
      await expect(Effect.runPromise(checkInflationRatio(100, 500))).resolves.toBeUndefined();
      await expect(
        Effect.runPromise(checkInflationRatio(10, 10 * DEFAULT_PDF_LIMITS.maxInflationRatio)),
      ).resolves.toBeUndefined();
      await expect(Effect.runPromise(checkInflationRatio(10, 250, 25))).resolves.toBeUndefined();
      await expect(
        Effect.runPromise(checkInflationRatio(10, 250, resolveLimits({ maxInflationRatio: 25 }))),
      ).resolves.toBeUndefined();
    });

    it("fails with PdfLimitError when inflation ratio exceeds max", async () => {
      const error = await Effect.runPromise(
        Effect.flip(checkInflationRatio(10, 10 * DEFAULT_PDF_LIMITS.maxInflationRatio + 1)),
      );
      expect(error).toBeInstanceOf(PdfLimitError);
      expect(error._tag).toBe("PdfLimitError");
      expect(error.limit).toBe("maxInflationRatio");
      expect(error.actual).toBe(100.1);
      expect(error.max).toBe(DEFAULT_PDF_LIMITS.maxInflationRatio);

      const customError = await Effect.runPromise(Effect.flip(checkInflationRatio(4, 101, 25)));
      expect(customError.limit).toBe("maxInflationRatio");
      expect(customError.actual).toBe(25.25);
      expect(customError.max).toBe(25);
    });

    it("handles compressedSize === 0 edge cases", async () => {
      await expect(Effect.runPromise(checkInflationRatio(0, 0))).resolves.toBeUndefined();

      const error = await Effect.runPromise(Effect.flip(checkInflationRatio(0, 1)));
      expect(error).toBeInstanceOf(PdfLimitError);
      expect(error._tag).toBe("PdfLimitError");
      expect(error.limit).toBe("maxInflationRatio");
      expect(error.actual).toBe(Number.POSITIVE_INFINITY);
      expect(error.max).toBe(DEFAULT_PDF_LIMITS.maxInflationRatio);

      const customError = await Effect.runPromise(
        Effect.flip(checkInflationRatio(0, 10, resolveLimits({ maxInflationRatio: 50 }))),
      );
      expect(customError.limit).toBe("maxInflationRatio");
      expect(customError.actual).toBe(Number.POSITIVE_INFINITY);
      expect(customError.max).toBe(50);
    });
  });
});
