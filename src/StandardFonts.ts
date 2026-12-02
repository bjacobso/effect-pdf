import { Effect } from "effect";
import { PdfFontError } from "./Diagnostic.js";

export type StandardFontName =
  | "Helvetica"
  | "Helvetica-Bold"
  | "Helvetica-Oblique"
  | "Helvetica-BoldOblique"
  | "Times-Roman"
  | "Times-Bold"
  | "Times-Italic"
  | "Times-BoldItalic"
  | "Courier"
  | "Courier-Bold"
  | "Courier-Oblique"
  | "Courier-BoldOblique"
  | "Symbol"
  | "ZapfDingbats";

export const STANDARD_FONT_NAMES: readonly StandardFontName[] = [
  "Helvetica",
  "Helvetica-Bold",
  "Helvetica-Oblique",
  "Helvetica-BoldOblique",
  "Times-Roman",
  "Times-Bold",
  "Times-Italic",
  "Times-BoldItalic",
  "Courier",
  "Courier-Bold",
  "Courier-Oblique",
  "Courier-BoldOblique",
  "Symbol",
  "ZapfDingbats",
] as const;

const STANDARD_FONT_NAME_SET = new Set<string>(STANDARD_FONT_NAMES);

export const isStandardFontName = (name: string): name is StandardFontName =>
  STANDARD_FONT_NAME_SET.has(name);

export interface StandardFontMetrics {
  readonly name: StandardFontName;
  readonly ascent: number;
  readonly descent: number;
  readonly capHeight: number;
  readonly xHeight: number;
  readonly lineHeight: number;
  readonly bbox: readonly [number, number, number, number];
  readonly isSymbolic: boolean;
  /** AFM glyph widths in 1000-unit em space for byte codes 32..255 (index = code - 32). */
  readonly widths: ReadonlyArray<number>;
}

const COURIER_WIDTHS: ReadonlyArray<number> = Array.from({ length: 224 }, () => 600);

// Adobe AFM character widths (1000-unit em space) for WinAnsi codepoints 32..255
const HELVETICA_WIDTHS: ReadonlyArray<number> = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
  611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
  222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 0,
  556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 222, 222, 333,
  333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 500, 278, 333, 556, 556, 556, 556, 260,
  556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333,
  365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278,
  278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

const HELVETICA_BOLD_WIDTHS: ReadonlyArray<number> = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
  556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667,
  611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
  667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556,
  278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584, 0,
  556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0, 0, 278, 278, 500,
  500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 556, 278, 333, 556, 556, 556, 556, 280,
  556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333,
  365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278,
  278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611,
  611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

const TIMES_ROMAN_WIDTHS: ReadonlyArray<number> = [
  250, 333, 408, 500, 500, 833, 778, 180, 333, 333, 500, 564, 250, 333, 250, 278, 500, 500, 500,
  500, 500, 500, 500, 500, 500, 500, 278, 278, 564, 564, 564, 444, 921, 722, 667, 667, 722, 611,
  556, 722, 722, 333, 389, 722, 611, 889, 722, 722, 556, 722, 667, 556, 611, 722, 722, 944, 722,
  722, 611, 333, 278, 333, 469, 500, 333, 444, 500, 444, 500, 444, 333, 500, 500, 278, 278, 500,
  278, 778, 500, 500, 500, 500, 333, 389, 278, 500, 500, 722, 500, 500, 444, 480, 200, 480, 541, 0,
  500, 0, 333, 500, 444, 1000, 500, 500, 333, 1000, 556, 333, 889, 0, 611, 0, 0, 333, 333, 444, 444,
  350, 500, 1000, 333, 980, 389, 333, 722, 0, 444, 500, 250, 333, 500, 500, 500, 500, 200, 500, 333,
  760, 276, 500, 564, 333, 760, 333, 400, 564, 300, 300, 333, 500, 453, 250, 333, 300, 310, 500,
  750, 750, 750, 444, 722, 722, 722, 722, 722, 722, 889, 667, 611, 611, 611, 611, 333, 333, 333,
  333, 722, 722, 722, 722, 722, 722, 722, 564, 722, 722, 722, 722, 722, 722, 556, 500, 444, 444,
  444, 444, 444, 444, 667, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 500, 500, 500, 500,
  500, 500, 564, 500, 500, 500, 500, 500, 500, 500, 500,
];

const TIMES_BOLD_WIDTHS: ReadonlyArray<number> = [
  250, 333, 555, 500, 500, 1000, 833, 278, 333, 333, 500, 570, 250, 333, 250, 278, 500, 500, 500,
  500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500, 930, 722, 667, 722, 722, 667,
  611, 778, 778, 389, 500, 778, 667, 944, 722, 778, 611, 778, 722, 556, 667, 722, 722, 1000, 722,
  722, 667, 333, 278, 333, 581, 500, 333, 500, 556, 444, 556, 444, 333, 500, 556, 278, 333, 556,
  278, 833, 556, 500, 556, 556, 444, 389, 333, 556, 500, 722, 500, 500, 444, 394, 220, 394, 520, 0,
  500, 0, 333, 500, 500, 1000, 500, 500, 333, 1000, 556, 333, 1000, 0, 667, 0, 0, 333, 333, 500,
  500, 350, 500, 1000, 333, 1000, 389, 333, 722, 0, 444, 500, 250, 333, 500, 500, 500, 500, 220,
  500, 333, 747, 300, 500, 570, 333, 747, 333, 400, 570, 300, 300, 333, 556, 540, 250, 333, 300,
  330, 500, 750, 750, 750, 500, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 389,
  389, 389, 389, 722, 722, 778, 778, 778, 778, 778, 570, 778, 722, 722, 722, 722, 722, 611, 556,
  500, 500, 500, 500, 500, 500, 722, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 556, 500,
  500, 500, 500, 500, 570, 500, 556, 556, 556, 556, 500, 556, 500,
];

const TIMES_ITALIC_WIDTHS: ReadonlyArray<number> = [
  250, 333, 420, 500, 500, 833, 778, 214, 333, 333, 500, 675, 250, 333, 250, 278, 500, 500, 500,
  500, 500, 500, 500, 500, 500, 500, 333, 333, 675, 675, 675, 500, 920, 611, 611, 667, 722, 611,
  611, 722, 722, 333, 444, 667, 556, 833, 667, 722, 611, 722, 611, 500, 556, 722, 611, 833, 611,
  556, 556, 389, 278, 389, 422, 500, 333, 500, 500, 444, 500, 444, 278, 500, 500, 278, 278, 444,
  278, 722, 500, 500, 500, 500, 389, 389, 278, 500, 444, 667, 444, 444, 389, 400, 275, 400, 541, 0,
  500, 0, 333, 500, 556, 889, 500, 500, 333, 1000, 500, 333, 944, 0, 556, 0, 0, 333, 333, 556, 556,
  350, 500, 889, 333, 980, 389, 333, 667, 0, 389, 444, 250, 389, 500, 500, 500, 500, 275, 500, 333,
  760, 276, 500, 675, 333, 760, 333, 400, 675, 300, 300, 333, 500, 523, 250, 333, 300, 310, 500,
  750, 750, 750, 500, 611, 611, 611, 611, 611, 611, 889, 667, 611, 611, 611, 611, 333, 333, 333,
  333, 722, 667, 722, 722, 722, 722, 722, 675, 722, 722, 722, 722, 722, 556, 611, 500, 500, 500,
  500, 500, 500, 500, 667, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 500, 500, 500, 500,
  500, 500, 675, 500, 500, 500, 500, 500, 444, 500, 444,
];

const TIMES_BOLD_ITALIC_WIDTHS: ReadonlyArray<number> = [
  250, 389, 555, 500, 500, 833, 778, 278, 333, 333, 500, 570, 250, 333, 250, 278, 500, 500, 500,
  500, 500, 500, 500, 500, 500, 500, 333, 333, 570, 570, 570, 500, 832, 667, 667, 667, 722, 667,
  667, 722, 778, 389, 500, 667, 611, 889, 722, 722, 611, 722, 667, 556, 611, 722, 667, 889, 667,
  611, 611, 333, 278, 333, 570, 500, 333, 500, 500, 444, 500, 444, 333, 500, 556, 278, 278, 500,
  278, 778, 556, 500, 500, 500, 389, 389, 278, 556, 444, 667, 500, 444, 389, 348, 220, 348, 570, 0,
  500, 0, 333, 500, 500, 1000, 500, 500, 333, 1000, 556, 333, 944, 0, 611, 0, 0, 333, 333, 500, 500,
  350, 500, 1000, 333, 1000, 389, 333, 722, 0, 389, 444, 250, 389, 500, 500, 500, 500, 220, 500,
  333, 747, 266, 500, 606, 333, 747, 333, 400, 570, 300, 300, 333, 576, 500, 250, 333, 300, 300,
  500, 750, 750, 750, 500, 667, 667, 667, 667, 667, 667, 944, 667, 667, 667, 667, 667, 389, 389,
  389, 389, 722, 722, 722, 722, 722, 722, 722, 570, 722, 722, 722, 722, 722, 611, 611, 500, 500,
  500, 500, 500, 500, 500, 722, 444, 444, 444, 444, 444, 278, 278, 278, 278, 500, 556, 500, 500,
  500, 500, 500, 570, 500, 556, 556, 556, 556, 444, 500, 444,
];

const SYMBOL_WIDTHS: ReadonlyArray<number> = [
  250, 333, 713, 500, 549, 833, 778, 439, 333, 333, 500, 549, 250, 549, 250, 278, 500, 500, 500,
  500, 500, 500, 500, 500, 500, 500, 278, 278, 549, 549, 549, 444, 549, 722, 667, 722, 612, 611,
  763, 603, 722, 333, 631, 722, 686, 889, 722, 722, 768, 741, 556, 592, 611, 690, 439, 768, 645,
  795, 611, 333, 863, 333, 658, 500, 500, 631, 549, 549, 494, 439, 521, 411, 603, 329, 603, 549,
  549, 576, 521, 549, 549, 521, 549, 603, 439, 576, 713, 686, 493, 686, 494, 480, 200, 480, 549, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  750, 620, 247, 549, 167, 713, 500, 753, 753, 753, 753, 1042, 987, 603, 987, 603, 400, 549, 411,
  549, 549, 713, 494, 460, 549, 549, 549, 549, 1000, 603, 1000, 658, 823, 686, 795, 987, 768, 768,
  823, 768, 768, 713, 713, 713, 713, 713, 713, 713, 768, 713, 790, 790, 890, 823, 549, 250, 713,
  603, 603, 1042, 987, 603, 987, 603, 494, 329, 790, 790, 786, 713, 384, 384, 384, 384, 384, 384,
  494, 494, 494, 494, 0, 329, 274, 686, 686, 686, 384, 384, 384, 384, 384, 384, 494, 494, 494, 0,
];

const ZAPF_DINGBATS_WIDTHS: ReadonlyArray<number> = [
  278, 974, 961, 974, 980, 719, 789, 790, 791, 690, 960, 939, 549, 855, 911, 933, 911, 945, 974,
  755, 846, 762, 761, 571, 677, 763, 760, 759, 754, 494, 552, 537, 577, 692, 786, 788, 788, 790,
  793, 794, 816, 823, 789, 841, 823, 833, 816, 831, 923, 744, 723, 749, 790, 792, 695, 776, 768,
  792, 759, 707, 708, 682, 701, 826, 815, 789, 789, 707, 687, 696, 689, 786, 787, 713, 791, 785,
  791, 873, 761, 762, 762, 759, 759, 892, 892, 788, 784, 438, 138, 277, 415, 392, 392, 668, 668, 0,
  390, 390, 317, 317, 276, 276, 509, 509, 410, 410, 234, 234, 334, 334, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 732, 544, 544, 910, 667, 760, 760, 776, 595, 694, 626, 788, 788,
  788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788,
  788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788, 788,
  894, 838, 1016, 458, 748, 924, 748, 918, 927, 928, 928, 834, 873, 828, 924, 924, 917, 930, 931,
  463, 883, 836, 836, 867, 867, 696, 696, 874, 0, 874, 760, 946, 771, 865, 771, 888, 967, 888, 831,
  873, 927, 970, 918, 0,
];

export const STANDARD_FONT_METRICS: Readonly<Record<StandardFontName, StandardFontMetrics>> = {
  Helvetica: {
    name: "Helvetica",
    ascent: 718,
    descent: -207,
    capHeight: 718,
    xHeight: 523,
    lineHeight: 925,
    bbox: [-166, -225, 1000, 931],
    isSymbolic: false,
    widths: HELVETICA_WIDTHS,
  },
  "Helvetica-Bold": {
    name: "Helvetica-Bold",
    ascent: 718,
    descent: -207,
    capHeight: 718,
    xHeight: 532,
    lineHeight: 925,
    bbox: [-170, -228, 1003, 962],
    isSymbolic: false,
    widths: HELVETICA_BOLD_WIDTHS,
  },
  "Helvetica-Oblique": {
    name: "Helvetica-Oblique",
    ascent: 718,
    descent: -207,
    capHeight: 718,
    xHeight: 523,
    lineHeight: 925,
    bbox: [-170, -225, 1116, 931],
    isSymbolic: false,
    widths: HELVETICA_WIDTHS,
  },
  "Helvetica-BoldOblique": {
    name: "Helvetica-BoldOblique",
    ascent: 718,
    descent: -207,
    capHeight: 718,
    xHeight: 532,
    lineHeight: 925,
    bbox: [-174, -228, 1114, 962],
    isSymbolic: false,
    widths: HELVETICA_BOLD_WIDTHS,
  },
  "Times-Roman": {
    name: "Times-Roman",
    ascent: 683,
    descent: -217,
    capHeight: 662,
    xHeight: 450,
    lineHeight: 900,
    bbox: [-168, -218, 1000, 898],
    isSymbolic: false,
    widths: TIMES_ROMAN_WIDTHS,
  },
  "Times-Bold": {
    name: "Times-Bold",
    ascent: 683,
    descent: -217,
    capHeight: 676,
    xHeight: 461,
    lineHeight: 900,
    bbox: [-168, -218, 1000, 935],
    isSymbolic: false,
    widths: TIMES_BOLD_WIDTHS,
  },
  "Times-Italic": {
    name: "Times-Italic",
    ascent: 683,
    descent: -217,
    capHeight: 653,
    xHeight: 441,
    lineHeight: 900,
    bbox: [-169, -217, 1010, 883],
    isSymbolic: false,
    widths: TIMES_ITALIC_WIDTHS,
  },
  "Times-BoldItalic": {
    name: "Times-BoldItalic",
    ascent: 683,
    descent: -217,
    capHeight: 669,
    xHeight: 462,
    lineHeight: 900,
    bbox: [-200, -218, 996, 921],
    isSymbolic: false,
    widths: TIMES_BOLD_ITALIC_WIDTHS,
  },
  Courier: {
    name: "Courier",
    ascent: 629,
    descent: -157,
    capHeight: 562,
    xHeight: 426,
    lineHeight: 786,
    bbox: [-23, -250, 715, 805],
    isSymbolic: false,
    widths: COURIER_WIDTHS,
  },
  "Courier-Bold": {
    name: "Courier-Bold",
    ascent: 629,
    descent: -157,
    capHeight: 562,
    xHeight: 439,
    lineHeight: 786,
    bbox: [-113, -250, 749, 801],
    isSymbolic: false,
    widths: COURIER_WIDTHS,
  },
  "Courier-Oblique": {
    name: "Courier-Oblique",
    ascent: 629,
    descent: -157,
    capHeight: 562,
    xHeight: 426,
    lineHeight: 786,
    bbox: [-27, -250, 849, 805],
    isSymbolic: false,
    widths: COURIER_WIDTHS,
  },
  "Courier-BoldOblique": {
    name: "Courier-BoldOblique",
    ascent: 629,
    descent: -157,
    capHeight: 562,
    xHeight: 439,
    lineHeight: 786,
    bbox: [-57, -250, 869, 801],
    isSymbolic: false,
    widths: COURIER_WIDTHS,
  },
  Symbol: {
    name: "Symbol",
    ascent: 1010,
    descent: -293,
    capHeight: 673,
    xHeight: 494,
    lineHeight: 1303,
    bbox: [-180, -293, 1090, 1010],
    isSymbolic: true,
    widths: SYMBOL_WIDTHS,
  },
  ZapfDingbats: {
    name: "ZapfDingbats",
    ascent: 820,
    descent: -143,
    capHeight: 820,
    xHeight: 549,
    lineHeight: 963,
    bbox: [-1, -143, 981, 820],
    isSymbolic: true,
    widths: ZAPF_DINGBATS_WIDTHS,
  },
};

export const getStandardFontMetrics = (name: StandardFontName): StandardFontMetrics =>
  STANDARD_FONT_METRICS[name];

export const getStandardCharWidth = (name: StandardFontName, byteCode: number): number => {
  if (byteCode < 32 || byteCode > 255) {
    return 0;
  }
  return STANDARD_FONT_METRICS[name].widths[byteCode - 32] ?? 0;
};

/** Unicode code points mapped to Windows-1252 / PDF WinAnsiEncoding (0x80..0x9F). */
const UNICODE_TO_WINANSI_EXTRA = new Map<number, number>([
  [0x20ac, 0x80], // € Euro sign
  [0x201a, 0x82], // ‚ Single low-9 quotation mark
  [0x0192, 0x83], // ƒ Latin small letter f with hook
  [0x201e, 0x84], // „ Double low-9 quotation mark
  [0x2026, 0x85], // … Horizontal ellipsis
  [0x2020, 0x86], // † Dagger
  [0x2021, 0x87], // ‡ Double dagger
  [0x02c6, 0x88], // ˆ Modifier letter circumflex accent
  [0x2030, 0x89], // ‰ Per mille sign
  [0x0160, 0x8a], // Š Latin capital letter S with caron
  [0x2039, 0x8b], // ‹ Single left-pointing angle quotation mark
  [0x0152, 0x8c], // Œ Latin capital ligature OE
  [0x017d, 0x8e], // Ž Latin capital letter Z with caron
  [0x2018, 0x91], // ‘ Left single quotation mark
  [0x2019, 0x92], // ’ Right single quotation mark
  [0x201c, 0x93], // “ Left double quotation mark
  [0x201d, 0x94], // ” Right double quotation mark
  [0x2022, 0x95], // • Bullet
  [0x2013, 0x96], // – En dash
  [0x2014, 0x97], // — Em dash
  [0x02dc, 0x98], // ˜ Small tilde
  [0x2122, 0x99], // ™ Trade mark sign
  [0x0161, 0x9a], // š Latin small letter s with caron
  [0x203a, 0x9b], // › Single right-pointing angle quotation mark
  [0x0153, 0x9c], // œ Latin small ligature oe
  [0x017e, 0x9e], // ž Latin small letter z with caron
  [0x0178, 0x9f], // Ÿ Latin capital letter Y with diaeresis
]);

const FALLBACK_BYTE = 0x3f; // '?'

export const mapUnicodeToWinAnsi = (codePoint: number): number | undefined => {
  if (codePoint >= 0x20 && codePoint <= 0x7e) {
    return codePoint;
  }
  if (codePoint >= 0xa0 && codePoint <= 0xff) {
    return codePoint;
  }
  return UNICODE_TO_WINANSI_EXTRA.get(codePoint);
};

/**
 * Encodes a Unicode string into PDF WinAnsiEncoding (Windows-1252) bytes.
 * Unmappable code points fall back safely to '?' (0x3F).
 */
export const encodeWinAnsi = (text: string): Uint8Array => {
  const bytes: Array<number> = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) {
      continue;
    }
    const mapped = mapUnicodeToWinAnsi(cp);
    bytes.push(mapped ?? FALLBACK_BYTE);
  }
  return Uint8Array.from(bytes);
};

/**
 * Strictly encodes a Unicode string into PDF WinAnsiEncoding (Windows-1252) bytes,
 * failing with PdfFontError if any character cannot be represented in WinAnsi.
 */
export const encodeWinAnsiStrict = (
  text: string,
  fontName?: string,
): Effect.Effect<Uint8Array, PdfFontError> =>
  Effect.suspend(() => {
    const bytes: Array<number> = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) {
        continue;
      }
      const mapped = mapUnicodeToWinAnsi(cp);
      if (mapped === undefined) {
        return Effect.fail(
          new PdfFontError({
            message: `Character U+${cp.toString(16).toUpperCase().padStart(4, "0")} ('${ch}') cannot be encoded in WinAnsiEncoding`,
            fontName,
          }),
        );
      }
      bytes.push(mapped);
    }
    return Effect.succeed(Uint8Array.from(bytes));
  });
