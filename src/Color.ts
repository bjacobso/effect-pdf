import { Effect } from "effect";
import { PdfParseError } from "./Diagnostic.js";

export interface RgbColor {
  readonly _tag: "Rgb";
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

export interface CmykColor {
  readonly _tag: "Cmyk";
  readonly c: number;
  readonly m: number;
  readonly y: number;
  readonly k: number;
}

export interface GrayColor {
  readonly _tag: "Gray";
  readonly gray: number;
}

export type PdfColor = RgbColor | CmykColor | GrayColor;

const clamp01 = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
};

export const formatNumber = (value: number): string => {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-10) {
    return "0";
  }
  if (Number.isInteger(value) && Math.abs(value) < 1e20) {
    return String(value);
  }
  const fixed = value.toFixed(6);
  if (!fixed.includes(".")) {
    return fixed;
  }
  const trimmed = fixed.replace(/\.?0+$/, "");
  return trimmed === "-0" || trimmed === "" ? "0" : trimmed;
};

export const rgb = (r: number, g: number, b: number): RgbColor => ({
  _tag: "Rgb",
  r: clamp01(r),
  g: clamp01(g),
  b: clamp01(b),
});

export const cmyk = (c: number, m: number, y: number, k: number): CmykColor => ({
  _tag: "Cmyk",
  c: clamp01(c),
  m: clamp01(m),
  y: clamp01(y),
  k: clamp01(k),
});

export const gray = (value: number): GrayColor => ({
  _tag: "Gray",
  gray: clamp01(value),
});

export const isRgbColor = (color: PdfColor): color is RgbColor => color._tag === "Rgb";

export const isCmykColor = (color: PdfColor): color is CmykColor => color._tag === "Cmyk";

export const isGrayColor = (color: PdfColor): color is GrayColor => color._tag === "Gray";

export const isPdfColor = (value: unknown): value is PdfColor =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  ((value as { _tag: unknown })._tag === "Rgb" ||
    (value as { _tag: unknown })._tag === "Cmyk" ||
    (value as { _tag: unknown })._tag === "Gray");

const HEX_PATTERN = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export const fromHex = (hex: string): Effect.Effect<RgbColor, PdfParseError> => {
  const match = HEX_PATTERN.exec(hex.trim());
  if (match === null) {
    return Effect.fail(
      new PdfParseError({
        message: `Invalid hex color "${hex}": expected #RGB or #RRGGBB`,
      }),
    );
  }

  const digits = match[1]!;
  if (digits.length === 3) {
    const r = Number.parseInt(digits[0]! + digits[0]!, 16) / 255;
    const g = Number.parseInt(digits[1]! + digits[1]!, 16) / 255;
    const b = Number.parseInt(digits[2]! + digits[2]!, 16) / 255;
    return Effect.succeed(rgb(r, g, b));
  }

  const r = Number.parseInt(digits.slice(0, 2), 16) / 255;
  const g = Number.parseInt(digits.slice(2, 4), 16) / 255;
  const b = Number.parseInt(digits.slice(4, 6), 16) / 255;
  return Effect.succeed(rgb(r, g, b));
};

export const Colors = {
  Black: rgb(0, 0, 0),
  White: rgb(1, 1, 1),
  Red: rgb(1, 0, 0),
  Green: rgb(0, 0.501961, 0),
  Lime: rgb(0, 1, 0),
  Blue: rgb(0, 0, 1),
  Yellow: rgb(1, 1, 0),
  Cyan: rgb(0, 1, 1),
  Magenta: rgb(1, 0, 1),
  Gray: rgb(0.501961, 0.501961, 0.501961),
  LightGray: rgb(0.827451, 0.827451, 0.827451),
  DarkGray: rgb(0.25098, 0.25098, 0.25098),
  Orange: rgb(1, 0.647059, 0),
  Purple: rgb(0.501961, 0, 0.501961),
  Navy: rgb(0, 0, 0.501961),
  Teal: rgb(0, 0.501961, 0.501961),
} as const satisfies Record<string, RgbColor>;

export const toFillOperator = (color: PdfColor): string => {
  switch (color._tag) {
    case "Rgb":
      return `${formatNumber(color.r)} ${formatNumber(color.g)} ${formatNumber(color.b)} rg`;
    case "Cmyk":
      return `${formatNumber(color.c)} ${formatNumber(color.m)} ${formatNumber(color.y)} ${formatNumber(color.k)} k`;
    case "Gray":
      return `${formatNumber(color.gray)} g`;
  }
};

export const toStrokeOperator = (color: PdfColor): string => {
  switch (color._tag) {
    case "Rgb":
      return `${formatNumber(color.r)} ${formatNumber(color.g)} ${formatNumber(color.b)} RG`;
    case "Cmyk":
      return `${formatNumber(color.c)} ${formatNumber(color.m)} ${formatNumber(color.y)} ${formatNumber(color.k)} K`;
    case "Gray":
      return `${formatNumber(color.gray)} G`;
  }
};
