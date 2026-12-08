import { Effect, Function as Fn, Pipeable } from "effect";
import { formatNumber, toFillOperator, toStrokeOperator, type PdfColor } from "./Color.js";
import { PdfParseError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import * as Font from "./Font.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfName,
  isPdfRef,
  pdfArray,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  type PdfDict,
  type PdfObject,
  type PdfRef,
} from "./Object.js";

const textEncoder = new TextEncoder();

export const KAPPA = 0.5522847498;

export const TypeId: unique symbol = Symbol.for("effect-pdf/ContentStream");
export type TypeId = typeof TypeId;

export interface ExtGStateSpec {
  readonly name: string;
  readonly ca?: number | undefined;
  readonly CA?: number | undefined;
}

export interface FontResourceSpec {
  readonly resourceName: string;
  readonly ref: PdfRef;
}

export interface ContentStream extends Pipeable.Pipeable {
  readonly [TypeId]: TypeId;
  readonly operators: ReadonlyArray<string>;
  readonly extGStates: ReadonlyArray<ExtGStateSpec>;
  readonly fonts: ReadonlyArray<FontResourceSpec>;
}

export const LineCap = {
  Butt: 0,
  Round: 1,
  ProjectingSquare: 2,
} as const;

export type LineCap = (typeof LineCap)[keyof typeof LineCap];

export const LineJoin = {
  Miter: 0,
  Round: 1,
  Bevel: 2,
} as const;

export type LineJoin = (typeof LineJoin)[keyof typeof LineJoin];

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface ShapeStyleOptions {
  readonly color?: PdfColor | undefined;
  readonly borderColor?: PdfColor | undefined;
  readonly borderWidth?: number | undefined;
  readonly opacity?: number | undefined;
  readonly borderOpacity?: number | undefined;
  readonly rotate?: number | undefined;
  readonly borderDashArray?: ReadonlyArray<number> | undefined;
  readonly borderDashPhase?: number | undefined;
  readonly borderLineCap?: LineCap | undefined;
  readonly borderLineJoin?: LineJoin | undefined;
}

export interface DrawRectangleOptions extends ShapeStyleOptions {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DrawLineOptions {
  readonly start: Point;
  readonly end: Point;
  readonly color?: PdfColor | undefined;
  readonly borderColor?: PdfColor | undefined;
  readonly thickness?: number | undefined;
  readonly borderWidth?: number | undefined;
  readonly opacity?: number | undefined;
  readonly borderOpacity?: number | undefined;
  readonly dashArray?: ReadonlyArray<number> | undefined;
  readonly dashPhase?: number | undefined;
  readonly lineCap?: LineCap | undefined;
}

export interface DrawCircleOptions extends ShapeStyleOptions {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

export interface DrawEllipseOptions extends ShapeStyleOptions {
  readonly x: number;
  readonly y: number;
  readonly xRadius: number;
  readonly yRadius: number;
}

export interface DrawSvgPathOptions extends ShapeStyleOptions {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly scale?: number | undefined;
  readonly flipY?: boolean | undefined;
  readonly fillRule?: "nonzero" | "evenodd" | undefined;
}

export interface DrawImageOptions {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly opacity?: number | undefined;
  readonly rotate?: number | undefined;
}

export interface DrawTextOptions {
  readonly x: number;
  readonly y: number;
  readonly font: Font.PdfFont;
  readonly size: number;
  readonly color?: PdfColor | undefined;
  readonly opacity?: number | undefined;
  readonly rotate?: number | undefined;
  readonly maxWidth?: number | undefined;
  readonly lineHeight?: number | undefined;
}

const ContentStreamProto: Pipeable.Pipeable = {
  pipe() {
    return Pipeable.pipeArguments(this, arguments);
  },
};

const makeContentStream = (
  operators: ReadonlyArray<string>,
  extGStates: ReadonlyArray<ExtGStateSpec>,
  fonts: ReadonlyArray<FontResourceSpec> = [],
): ContentStream =>
  Object.assign(Object.create(ContentStreamProto) as Pipeable.Pipeable, {
    [TypeId]: TypeId as TypeId,
    operators,
    extGStates,
    fonts,
  });

export const isContentStream = (value: unknown): value is ContentStream =>
  typeof value === "object" && value !== null && TypeId in value;

const EMPTY_STREAM = makeContentStream([], [], []);

export const empty = (): ContentStream => EMPTY_STREAM;

export const create = (): ContentStream => EMPTY_STREAM;

const pushOperator = (self: ContentStream, operator: string): ContentStream =>
  makeContentStream([...self.operators, operator], self.extGStates, self.fonts);

const clamp01 = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
};

const stripLeadingSlash = (name: string): string => (name.startsWith("/") ? name.slice(1) : name);

const escapePdfLiteral = (text: string): string => {
  let out = "(";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const code = text.charCodeAt(i);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === "(") {
      out += "\\(";
    } else if (ch === ")") {
      out += "\\)";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code === 0x09) {
      out += "\\t";
    } else {
      out += ch;
    }
  }
  out += ")";
  return out;
};

const isEncodedHexString = (value: string): boolean =>
  value.length >= 2 &&
  value.startsWith("<") &&
  value.endsWith(">") &&
  /^[0-9a-fA-F\s]*$/.test(value.slice(1, -1));

const isEncodedLiteralString = (value: string): boolean => {
  if (value.length < 2 || !value.startsWith("(") || !value.endsWith(")")) {
    return false;
  }
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < value.length - 1) {
        return false;
      }
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
};

const registerExtGState = (
  self: ContentStream,
  spec: { readonly ca?: number | undefined; readonly CA?: number | undefined },
): ContentStream => {
  const existing = self.extGStates.find((gs) => gs.ca === spec.ca && gs.CA === spec.CA);
  if (existing !== undefined) {
    return pushOperator(self, `/${existing.name} gs`);
  }
  const name = `GS${self.extGStates.length + 1}`;
  const entry: ExtGStateSpec = {
    name,
    ...(spec.ca !== undefined ? { ca: spec.ca } : {}),
    ...(spec.CA !== undefined ? { CA: spec.CA } : {}),
  };
  return makeContentStream(
    [...self.operators, `/${name} gs`],
    [...self.extGStates, entry],
    self.fonts,
  );
};

const registerFont = (self: ContentStream, font: Font.PdfFont): ContentStream => {
  const resourceName = stripLeadingSlash(font.resourceName);
  if (self.fonts.some((entry) => entry.resourceName === resourceName)) {
    return self;
  }
  return makeContentStream(self.operators, self.extGStates, [
    ...self.fonts,
    { resourceName, ref: font.ref },
  ]);
};

// ---------------------------------------------------------------------------
// Graphics state
// ---------------------------------------------------------------------------

export const saveState = (self: ContentStream): ContentStream => pushOperator(self, "q");

export const restoreState = (self: ContentStream): ContentStream => pushOperator(self, "Q");

export const withState: {
  (fn: (stream: ContentStream) => ContentStream): (self: ContentStream) => ContentStream;
  (self: ContentStream, fn: (stream: ContentStream) => ContentStream): ContentStream;
} = Fn.dual(2, (self: ContentStream, fn: (stream: ContentStream) => ContentStream): ContentStream =>
  restoreState(fn(saveState(self))),
);

// ---------------------------------------------------------------------------
// Transforms
// ---------------------------------------------------------------------------

export const concatMatrix: {
  (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): (self: ContentStream) => ContentStream;
  (
    self: ContentStream,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): ContentStream;
} = Fn.dual(
  7,
  (
    self: ContentStream,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): ContentStream =>
    pushOperator(
      self,
      `${formatNumber(a)} ${formatNumber(b)} ${formatNumber(c)} ${formatNumber(d)} ${formatNumber(e)} ${formatNumber(f)} cm`,
    ),
);

export const translate: {
  (tx: number, ty: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, tx: number, ty: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, tx: number, ty: number): ContentStream =>
  concatMatrix(self, 1, 0, 0, 1, tx, ty),
);

export const scale: {
  (sx: number, sy: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, sx: number, sy: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, sx: number, sy: number): ContentStream =>
  concatMatrix(self, sx, 0, 0, sy, 0, 0),
);

export const rotate: {
  (angleRadians: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, angleRadians: number): ContentStream;
} = Fn.dual(2, (self: ContentStream, angleRadians: number): ContentStream => {
  const cos = Math.cos(angleRadians);
  const sin = Math.sin(angleRadians);
  return concatMatrix(self, cos, sin, -sin, cos, 0, 0);
});

export const rotateDegrees: {
  (degrees: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, degrees: number): ContentStream;
} = Fn.dual(2, (self: ContentStream, degrees: number): ContentStream =>
  rotate(self, (degrees * Math.PI) / 180),
);

export const skew: {
  (xRadians: number, yRadians: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, xRadians: number, yRadians: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, xRadians: number, yRadians: number): ContentStream =>
  concatMatrix(self, 1, Math.tan(xRadians), Math.tan(yRadians), 1, 0, 0),
);

// ---------------------------------------------------------------------------
// Line styling
// ---------------------------------------------------------------------------

export const setLineWidth: {
  (width: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, width: number): ContentStream;
} = Fn.dual(2, (self: ContentStream, width: number): ContentStream =>
  pushOperator(self, `${formatNumber(width)} w`),
);

export const setLineCap: {
  (cap: LineCap): (self: ContentStream) => ContentStream;
  (self: ContentStream, cap: LineCap): ContentStream;
} = Fn.dual(2, (self: ContentStream, cap: LineCap): ContentStream =>
  pushOperator(self, `${formatNumber(cap)} J`),
);

export const setLineJoin: {
  (join: LineJoin): (self: ContentStream) => ContentStream;
  (self: ContentStream, join: LineJoin): ContentStream;
} = Fn.dual(2, (self: ContentStream, join: LineJoin): ContentStream =>
  pushOperator(self, `${formatNumber(join)} j`),
);

export const setMiterLimit: {
  (limit: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, limit: number): ContentStream;
} = Fn.dual(2, (self: ContentStream, limit: number): ContentStream =>
  pushOperator(self, `${formatNumber(limit)} M`),
);

export const setDashPattern: {
  (array: ReadonlyArray<number>, phase?: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, array: ReadonlyArray<number>, phase?: number): ContentStream;
} = Fn.dual(
  (args) => isContentStream(args[0]),
  (self: ContentStream, array: ReadonlyArray<number>, phase = 0): ContentStream =>
    pushOperator(self, `[${array.map(formatNumber).join(" ")}] ${formatNumber(phase)} d`),
);

// ---------------------------------------------------------------------------
// Colors & opacity
// ---------------------------------------------------------------------------

export const setFillColor: {
  (color: PdfColor): (self: ContentStream) => ContentStream;
  (self: ContentStream, color: PdfColor): ContentStream;
} = Fn.dual(2, (self: ContentStream, color: PdfColor): ContentStream =>
  pushOperator(self, toFillOperator(color)),
);

export const setStrokeColor: {
  (color: PdfColor): (self: ContentStream) => ContentStream;
  (self: ContentStream, color: PdfColor): ContentStream;
} = Fn.dual(2, (self: ContentStream, color: PdfColor): ContentStream =>
  pushOperator(self, toStrokeOperator(color)),
);

export const setOpacity: {
  (fillAlpha: number, strokeAlpha?: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, fillAlpha: number, strokeAlpha?: number): ContentStream;
} = Fn.dual(
  (args) => isContentStream(args[0]),
  (self: ContentStream, fillAlpha: number, strokeAlpha?: number): ContentStream => {
    const ca = clamp01(fillAlpha);
    const CA = clamp01(strokeAlpha ?? fillAlpha);
    return registerExtGState(self, { ca, CA });
  },
);

export const setFillOpacity: {
  (alpha: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, alpha: number): ContentStream;
} = Fn.dual(2, (self: ContentStream, alpha: number): ContentStream =>
  registerExtGState(self, { ca: clamp01(alpha) }),
);

export const setStrokeOpacity: {
  (alpha: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, alpha: number): ContentStream;
} = Fn.dual(2, (self: ContentStream, alpha: number): ContentStream =>
  registerExtGState(self, { CA: clamp01(alpha) }),
);

// ---------------------------------------------------------------------------
// Path primitives
// ---------------------------------------------------------------------------

export const moveTo: {
  (x: number, y: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, x: number, y: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, x: number, y: number): ContentStream =>
  pushOperator(self, `${formatNumber(x)} ${formatNumber(y)} m`),
);

export const lineTo: {
  (x: number, y: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, x: number, y: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, x: number, y: number): ContentStream =>
  pushOperator(self, `${formatNumber(x)} ${formatNumber(y)} l`),
);

export const curveTo: {
  (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
  ): (self: ContentStream) => ContentStream;
  (
    self: ContentStream,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
  ): ContentStream;
} = Fn.dual(
  7,
  (
    self: ContentStream,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    x3: number,
    y3: number,
  ): ContentStream =>
    pushOperator(
      self,
      `${formatNumber(x1)} ${formatNumber(y1)} ${formatNumber(x2)} ${formatNumber(y2)} ${formatNumber(x3)} ${formatNumber(y3)} c`,
    ),
);

export const curveToV: {
  (x2: number, y2: number, x3: number, y3: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, x2: number, y2: number, x3: number, y3: number): ContentStream;
} = Fn.dual(
  5,
  (self: ContentStream, x2: number, y2: number, x3: number, y3: number): ContentStream =>
    pushOperator(
      self,
      `${formatNumber(x2)} ${formatNumber(y2)} ${formatNumber(x3)} ${formatNumber(y3)} v`,
    ),
);

export const curveToY: {
  (x1: number, y1: number, x3: number, y3: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, x1: number, y1: number, x3: number, y3: number): ContentStream;
} = Fn.dual(
  5,
  (self: ContentStream, x1: number, y1: number, x3: number, y3: number): ContentStream =>
    pushOperator(
      self,
      `${formatNumber(x1)} ${formatNumber(y1)} ${formatNumber(x3)} ${formatNumber(y3)} y`,
    ),
);

export const closePath = (self: ContentStream): ContentStream => pushOperator(self, "h");

export const rect: {
  (x: number, y: number, width: number, height: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, x: number, y: number, width: number, height: number): ContentStream;
} = Fn.dual(
  5,
  (self: ContentStream, x: number, y: number, width: number, height: number): ContentStream =>
    pushOperator(
      self,
      `${formatNumber(x)} ${formatNumber(y)} ${formatNumber(width)} ${formatNumber(height)} re`,
    ),
);

export const fill = (self: ContentStream): ContentStream => pushOperator(self, "f");

export const fillEvenOdd = (self: ContentStream): ContentStream => pushOperator(self, "f*");

export const stroke = (self: ContentStream): ContentStream => pushOperator(self, "S");

export const closeAndStroke = (self: ContentStream): ContentStream => pushOperator(self, "s");

export const fillAndStroke = (self: ContentStream): ContentStream => pushOperator(self, "B");

export const clip = (self: ContentStream): ContentStream => pushOperator(self, "W n");

export const endPath = (self: ContentStream): ContentStream => pushOperator(self, "n");

// ---------------------------------------------------------------------------
// High-level shape helpers
// ---------------------------------------------------------------------------

const applyShapeStyle = (
  stream: ContentStream,
  opts: ShapeStyleOptions,
  hasFill: boolean,
  hasStroke: boolean,
): ContentStream => {
  let s = stream;
  if (opts.color !== undefined) {
    s = setFillColor(s, opts.color);
  }
  if (opts.borderColor !== undefined) {
    s = setStrokeColor(s, opts.borderColor);
  }
  if (hasStroke) {
    s = setLineWidth(s, opts.borderWidth ?? 1);
    if (opts.borderLineCap !== undefined) {
      s = setLineCap(s, opts.borderLineCap);
    }
    if (opts.borderLineJoin !== undefined) {
      s = setLineJoin(s, opts.borderLineJoin);
    }
    if (opts.borderDashArray !== undefined) {
      s = setDashPattern(s, opts.borderDashArray, opts.borderDashPhase ?? 0);
    }
  }
  if (opts.opacity !== undefined && opts.borderOpacity !== undefined) {
    s = setOpacity(s, opts.opacity, opts.borderOpacity);
  } else if (opts.opacity !== undefined) {
    s = hasFill ? setFillOpacity(s, opts.opacity) : setOpacity(s, opts.opacity);
  } else if (opts.borderOpacity !== undefined) {
    s = setStrokeOpacity(s, opts.borderOpacity);
  }
  return s;
};

const paintClosedPath = (
  stream: ContentStream,
  hasFill: boolean,
  hasStroke: boolean,
  fillRule: "nonzero" | "evenodd" = "nonzero",
): ContentStream => {
  if (hasFill && hasStroke) {
    return fillRule === "evenodd" ? pushOperator(stream, "B*") : fillAndStroke(stream);
  }
  if (hasStroke) {
    return stroke(stream);
  }
  return fillRule === "evenodd" ? fillEvenOdd(stream) : fill(stream);
};

export const drawRectangle: {
  (opts: DrawRectangleOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, opts: DrawRectangleOptions): ContentStream;
} = Fn.dual(2, (self: ContentStream, opts: DrawRectangleOptions): ContentStream => {
  const hasStroke =
    opts.borderColor !== undefined || (opts.borderWidth !== undefined && opts.borderWidth > 0);
  const hasFill = opts.color !== undefined || !hasStroke;

  return withState(self, (s) => {
    let next = applyShapeStyle(s, opts, hasFill, hasStroke);
    if (opts.rotate !== undefined && opts.rotate !== 0) {
      next = translate(next, opts.x, opts.y);
      next = rotate(next, opts.rotate);
      next = rect(next, 0, 0, opts.width, opts.height);
    } else {
      next = rect(next, opts.x, opts.y, opts.width, opts.height);
    }
    return paintClosedPath(next, hasFill, hasStroke);
  });
});

export const drawLine: {
  (opts: DrawLineOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, opts: DrawLineOptions): ContentStream;
} = Fn.dual(2, (self: ContentStream, opts: DrawLineOptions): ContentStream =>
  withState(self, (s) => {
    let next = s;
    const strokeColor = opts.color ?? opts.borderColor;
    if (strokeColor !== undefined) {
      next = setStrokeColor(next, strokeColor);
    }
    next = setLineWidth(next, opts.thickness ?? opts.borderWidth ?? 1);
    if (opts.lineCap !== undefined) {
      next = setLineCap(next, opts.lineCap);
    }
    if (opts.dashArray !== undefined) {
      next = setDashPattern(next, opts.dashArray, opts.dashPhase ?? 0);
    }
    const alpha = opts.borderOpacity ?? opts.opacity;
    if (alpha !== undefined) {
      next = setStrokeOpacity(next, alpha);
    }
    next = moveTo(next, opts.start.x, opts.start.y);
    next = lineTo(next, opts.end.x, opts.end.y);
    return stroke(next);
  }),
);

export const drawEllipse: {
  (opts: DrawEllipseOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, opts: DrawEllipseOptions): ContentStream;
} = Fn.dual(2, (self: ContentStream, opts: DrawEllipseOptions): ContentStream => {
  const hasStroke =
    opts.borderColor !== undefined || (opts.borderWidth !== undefined && opts.borderWidth > 0);
  const hasFill = opts.color !== undefined || !hasStroke;
  const rx = opts.xRadius;
  const ry = opts.yRadius;
  const ox = rx * KAPPA;
  const oy = ry * KAPPA;

  return withState(self, (s) => {
    let next = applyShapeStyle(s, opts, hasFill, hasStroke);
    let cx = opts.x;
    let cy = opts.y;
    if (opts.rotate !== undefined && opts.rotate !== 0) {
      next = translate(next, opts.x, opts.y);
      next = rotate(next, opts.rotate);
      cx = 0;
      cy = 0;
    }
    next = moveTo(next, cx + rx, cy);
    next = curveTo(next, cx + rx, cy + oy, cx + ox, cy + ry, cx, cy + ry);
    next = curveTo(next, cx - ox, cy + ry, cx - rx, cy + oy, cx - rx, cy);
    next = curveTo(next, cx - rx, cy - oy, cx - ox, cy - ry, cx, cy - ry);
    next = curveTo(next, cx + ox, cy - ry, cx + rx, cy - oy, cx + rx, cy);
    next = closePath(next);
    return paintClosedPath(next, hasFill, hasStroke);
  });
});

export const drawCircle: {
  (opts: DrawCircleOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, opts: DrawCircleOptions): ContentStream;
} = Fn.dual(2, (self: ContentStream, opts: DrawCircleOptions): ContentStream =>
  drawEllipse(self, {
    ...opts,
    xRadius: opts.radius,
    yRadius: opts.radius,
  }),
);

// ---------------------------------------------------------------------------
// SVG path parser and emitter
// ---------------------------------------------------------------------------

const SVG_TOKEN_REGEX = /([MmLlHhVvCcSsQqTtZz])|([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/g;

const emitSvgPathCommands = (stream: ContentStream, pathData: string): ContentStream => {
  const tokens: Array<string> = [];
  for (const match of pathData.matchAll(SVG_TOKEN_REGEX)) {
    const token = match[1] ?? match[2];
    if (token !== undefined) {
      tokens.push(token);
    }
  }

  let s = stream;
  let i = 0;
  let cmd = "";
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  let lastControlX = 0;
  let lastControlY = 0;
  let lastCmd = "";

  const isCommand = (token: string | undefined): boolean =>
    token !== undefined && /^[MmLlHhVvCcSsQqTtZz]$/.test(token);

  const hasMoreNumbers = (): boolean => i < tokens.length && !isCommand(tokens[i]);

  const readNumber = (): number => {
    const raw = tokens[i];
    i += 1;
    return raw !== undefined ? Number.parseFloat(raw) : 0;
  };

  while (i < tokens.length) {
    if (isCommand(tokens[i])) {
      cmd = tokens[i]!;
      i += 1;
    } else if (cmd === "") {
      break;
    }

    switch (cmd) {
      case "M":
      case "m": {
        let first = true;
        while (hasMoreNumbers()) {
          const x = readNumber();
          const y = readNumber();
          const nx = cmd === "m" ? cx + x : x;
          const ny = cmd === "m" ? cy + y : y;
          if (first) {
            s = moveTo(s, nx, ny);
            startX = nx;
            startY = ny;
            first = false;
            lastCmd = cmd;
          } else {
            s = lineTo(s, nx, ny);
            lastCmd = cmd === "m" ? "l" : "L";
          }
          cx = nx;
          cy = ny;
        }
        break;
      }

      case "L":
      case "l": {
        while (hasMoreNumbers()) {
          const x = readNumber();
          const y = readNumber();
          const nx = cmd === "l" ? cx + x : x;
          const ny = cmd === "l" ? cy + y : y;
          s = lineTo(s, nx, ny);
          cx = nx;
          cy = ny;
          lastCmd = cmd;
        }
        break;
      }

      case "H":
      case "h": {
        while (hasMoreNumbers()) {
          const x = readNumber();
          const nx = cmd === "h" ? cx + x : x;
          s = lineTo(s, nx, cy);
          cx = nx;
          lastCmd = cmd;
        }
        break;
      }

      case "V":
      case "v": {
        while (hasMoreNumbers()) {
          const y = readNumber();
          const ny = cmd === "v" ? cy + y : y;
          s = lineTo(s, cx, ny);
          cy = ny;
          lastCmd = cmd;
        }
        break;
      }

      case "C":
      case "c": {
        while (hasMoreNumbers()) {
          const x1 = readNumber();
          const y1 = readNumber();
          const x2 = readNumber();
          const y2 = readNumber();
          const x = readNumber();
          const y = readNumber();
          const isRel = cmd === "c";
          const ax1 = isRel ? cx + x1 : x1;
          const ay1 = isRel ? cy + y1 : y1;
          const ax2 = isRel ? cx + x2 : x2;
          const ay2 = isRel ? cy + y2 : y2;
          const ax = isRel ? cx + x : x;
          const ay = isRel ? cy + y : y;
          s = curveTo(s, ax1, ay1, ax2, ay2, ax, ay);
          lastControlX = ax2;
          lastControlY = ay2;
          cx = ax;
          cy = ay;
          lastCmd = cmd;
        }
        break;
      }

      case "S":
      case "s": {
        while (hasMoreNumbers()) {
          const x2 = readNumber();
          const y2 = readNumber();
          const x = readNumber();
          const y = readNumber();
          const isRel = cmd === "s";
          const hasPrevCubic =
            lastCmd === "C" || lastCmd === "c" || lastCmd === "S" || lastCmd === "s";
          const ax1 = hasPrevCubic ? 2 * cx - lastControlX : cx;
          const ay1 = hasPrevCubic ? 2 * cy - lastControlY : cy;
          const ax2 = isRel ? cx + x2 : x2;
          const ay2 = isRel ? cy + y2 : y2;
          const ax = isRel ? cx + x : x;
          const ay = isRel ? cy + y : y;
          s = curveTo(s, ax1, ay1, ax2, ay2, ax, ay);
          lastControlX = ax2;
          lastControlY = ay2;
          cx = ax;
          cy = ay;
          lastCmd = cmd;
        }
        break;
      }

      case "Q":
      case "q": {
        while (hasMoreNumbers()) {
          const x1 = readNumber();
          const y1 = readNumber();
          const x = readNumber();
          const y = readNumber();
          const isRel = cmd === "q";
          const qx = isRel ? cx + x1 : x1;
          const qy = isRel ? cy + y1 : y1;
          const ax = isRel ? cx + x : x;
          const ay = isRel ? cy + y : y;
          const cp1x = cx + (2 / 3) * (qx - cx);
          const cp1y = cy + (2 / 3) * (qy - cy);
          const cp2x = ax + (2 / 3) * (qx - ax);
          const cp2y = ay + (2 / 3) * (qy - ay);
          s = curveTo(s, cp1x, cp1y, cp2x, cp2y, ax, ay);
          lastControlX = qx;
          lastControlY = qy;
          cx = ax;
          cy = ay;
          lastCmd = cmd;
        }
        break;
      }

      case "T":
      case "t": {
        while (hasMoreNumbers()) {
          const x = readNumber();
          const y = readNumber();
          const isRel = cmd === "t";
          const hasPrevQuad =
            lastCmd === "Q" || lastCmd === "q" || lastCmd === "T" || lastCmd === "t";
          const qx = hasPrevQuad ? 2 * cx - lastControlX : cx;
          const qy = hasPrevQuad ? 2 * cy - lastControlY : cy;
          const ax = isRel ? cx + x : x;
          const ay = isRel ? cy + y : y;
          const cp1x = cx + (2 / 3) * (qx - cx);
          const cp1y = cy + (2 / 3) * (qy - cy);
          const cp2x = ax + (2 / 3) * (qx - ax);
          const cp2y = ay + (2 / 3) * (qy - ay);
          s = curveTo(s, cp1x, cp1y, cp2x, cp2y, ax, ay);
          lastControlX = qx;
          lastControlY = qy;
          cx = ax;
          cy = ay;
          lastCmd = cmd;
        }
        break;
      }

      case "Z":
      case "z": {
        s = closePath(s);
        cx = startX;
        cy = startY;
        lastCmd = cmd;
        cmd = "";
        break;
      }

      default:
        break;
    }
  }

  return s;
};

export const drawSvgPath: {
  (pathData: string, opts?: DrawSvgPathOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, pathData: string, opts?: DrawSvgPathOptions): ContentStream;
} = Fn.dual(
  (args) => isContentStream(args[0]),
  (self: ContentStream, pathData: string, opts: DrawSvgPathOptions = {}): ContentStream => {
    const hasStroke =
      opts.borderColor !== undefined || (opts.borderWidth !== undefined && opts.borderWidth > 0);
    const hasFill = opts.color !== undefined || !hasStroke;

    return withState(self, (s) => {
      let next = applyShapeStyle(s, opts, hasFill, hasStroke);
      if ((opts.x !== undefined && opts.x !== 0) || (opts.y !== undefined && opts.y !== 0)) {
        next = translate(next, opts.x ?? 0, opts.y ?? 0);
      }
      if (opts.rotate !== undefined && opts.rotate !== 0) {
        next = rotate(next, opts.rotate);
      }
      const sx = opts.scale ?? 1;
      const sy = opts.flipY ? -sx : sx;
      if (sx !== 1 || sy !== 1) {
        next = scale(next, sx, sy);
      }
      next = emitSvgPathCommands(next, pathData);
      return paintClosedPath(next, hasFill, hasStroke, opts.fillRule ?? "nonzero");
    });
  },
);

// ---------------------------------------------------------------------------
// Text & XObject helpers
// ---------------------------------------------------------------------------

export const beginText = (self: ContentStream): ContentStream => pushOperator(self, "BT");

export const endText = (self: ContentStream): ContentStream => pushOperator(self, "ET");

export const setFont: {
  (resourceName: string, size: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, resourceName: string, size: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, resourceName: string, size: number): ContentStream =>
  pushOperator(self, `/${stripLeadingSlash(resourceName)} ${formatNumber(size)} Tf`),
);

export const setTextMatrix: {
  (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): (self: ContentStream) => ContentStream;
  (
    self: ContentStream,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): ContentStream;
} = Fn.dual(
  7,
  (
    self: ContentStream,
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): ContentStream =>
    pushOperator(
      self,
      `${formatNumber(a)} ${formatNumber(b)} ${formatNumber(c)} ${formatNumber(d)} ${formatNumber(e)} ${formatNumber(f)} Tm`,
    ),
);

export const moveText: {
  (tx: number, ty: number): (self: ContentStream) => ContentStream;
  (self: ContentStream, tx: number, ty: number): ContentStream;
} = Fn.dual(3, (self: ContentStream, tx: number, ty: number): ContentStream =>
  pushOperator(self, `${formatNumber(tx)} ${formatNumber(ty)} Td`),
);

export const showText: {
  (encodedStringOrHex: string): (self: ContentStream) => ContentStream;
  (self: ContentStream, encodedStringOrHex: string): ContentStream;
} = Fn.dual(2, (self: ContentStream, encodedStringOrHex: string): ContentStream => {
  const operand =
    isEncodedHexString(encodedStringOrHex) || isEncodedLiteralString(encodedStringOrHex)
      ? encodedStringOrHex
      : escapePdfLiteral(encodedStringOrHex);
  return pushOperator(self, `${operand} Tj`);
});

export const drawText: {
  (text: string, options: DrawTextOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, text: string, options: DrawTextOptions): ContentStream;
} = Fn.dual(3, (self: ContentStream, text: string, options: DrawTextOptions): ContentStream => {
  const lines =
    options.maxWidth !== undefined
      ? Font.wrapText(options.font, text, options.size, options.maxWidth)
      : text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const lineHeight = options.lineHeight ?? options.size * 1.2;
  const hasRotation = options.rotate !== undefined && options.rotate !== 0;

  return withState(registerFont(self, options.font), (s) => {
    let next = s;
    if (options.color !== undefined) {
      next = setFillColor(next, options.color);
    }
    if (options.opacity !== undefined) {
      next = setFillOpacity(next, options.opacity);
    }
    if (hasRotation) {
      next = translate(next, options.x, options.y);
      next = rotateDegrees(next, options.rotate!);
    }
    next = beginText(next);
    next = setFont(next, options.font.resourceName, options.size);
    if (!hasRotation) {
      next = moveText(next, options.x, options.y);
    }
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        next = moveText(next, 0, -lineHeight);
      }
      const line = lines[i]!;
      if (line.length > 0) {
        next = showText(next, `<${options.font.encodeTextHex(line)}>`);
      }
    }
    return endText(next);
  });
});

export const drawXObject: {
  (resourceName: string): (self: ContentStream) => ContentStream;
  (self: ContentStream, resourceName: string): ContentStream;
} = Fn.dual(2, (self: ContentStream, resourceName: string): ContentStream =>
  pushOperator(self, `/${stripLeadingSlash(resourceName)} Do`),
);

export const drawImage: {
  (resourceName: string, opts: DrawImageOptions): (self: ContentStream) => ContentStream;
  (self: ContentStream, resourceName: string, opts: DrawImageOptions): ContentStream;
} = Fn.dual(3, (self: ContentStream, resourceName: string, opts: DrawImageOptions): ContentStream =>
  withState(self, (s) => {
    let next = s;
    if (opts.opacity !== undefined) {
      next = setFillOpacity(next, opts.opacity);
    }
    if (opts.rotate !== undefined && opts.rotate !== 0) {
      next = translate(next, opts.x, opts.y);
      next = rotate(next, opts.rotate);
      next = scale(next, opts.width, opts.height);
    } else {
      next = concatMatrix(next, opts.width, 0, 0, opts.height, opts.x, opts.y);
    }
    return drawXObject(next, resourceName);
  }),
);

// ---------------------------------------------------------------------------
// Serialization & Document application
// ---------------------------------------------------------------------------

export const toString = (stream: ContentStream): string => stream.operators.join("\n");

export const toBytes = (stream: ContentStream): Uint8Array => textEncoder.encode(toString(stream));

export const getExtGStates = (stream: ContentStream): ReadonlyArray<ExtGStateSpec> =>
  stream.extGStates;

const collectPageRefs = (doc: Document.PdfDocument): ReadonlyArray<PdfRef> => {
  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return [];
  }
  const refs: Array<PdfRef> = [];
  const visited = new Set<number>();

  const walk = (nodeOrRef: PdfObject | undefined): void => {
    if (nodeOrRef === undefined) {
      return;
    }
    if (isPdfRef(nodeOrRef)) {
      if (visited.has(nodeOrRef.objectNumber)) {
        return;
      }
      visited.add(nodeOrRef.objectNumber);
    }
    const resolved = Document.resolve(doc, nodeOrRef);
    if (resolved === undefined || !isPdfDict(resolved)) {
      return;
    }
    const typeObj = Document.resolve(doc, resolved.entries.get("Type"));
    const nodeType = typeObj !== undefined && isPdfName(typeObj) ? typeObj.value : undefined;
    if (nodeType === "Page") {
      if (isPdfRef(nodeOrRef)) {
        refs.push(nodeOrRef);
      }
      return;
    }
    const kidsObj = Document.resolve(doc, resolved.entries.get("Kids"));
    if (kidsObj !== undefined && isPdfArray(kidsObj)) {
      for (const kid of kidsObj.items) {
        walk(kid);
      }
    }
  };

  walk(catalog.entries.get("Pages"));
  return refs;
};

export const applyToPage: {
  (
    pageIndex: number,
    stream: ContentStream,
  ): (doc: Document.PdfDocument) => Effect.Effect<Document.PdfDocument, PdfParseError>;
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    stream: ContentStream,
  ): Effect.Effect<Document.PdfDocument, PdfParseError>;
} = Fn.dual(
  (args) => Document.isPdfDocument(args[0]),
  (
    doc: Document.PdfDocument,
    pageIndex: number,
    stream: ContentStream,
  ): Effect.Effect<Document.PdfDocument, PdfParseError> =>
    Effect.gen(function* () {
      if (!Number.isInteger(pageIndex) || pageIndex < 0) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Invalid page index ${pageIndex}: expected a non-negative integer`,
          }),
        );
      }

      const pageRefs = collectPageRefs(doc);
      const pageRef = pageRefs[pageIndex];
      if (pageRef === undefined) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Page index ${pageIndex} out of bounds (document has ${pageRefs.length} pages)`,
          }),
        );
      }

      const pageObj = Document.resolve(doc, pageRef);
      if (pageObj === undefined || !isPdfDict(pageObj)) {
        return yield* Effect.fail(
          new PdfParseError({
            message: `Page object ${pageRef.objectNumber} is missing or not a dictionary`,
            objectNumber: pageRef.objectNumber,
          }),
        );
      }

      let currentDoc = doc;
      const updatedPageEntries = new Map<string, PdfObject>(pageObj.entries);

      // Register /ExtGState and /Font entries in /Resources and remap colliding ExtGState names.
      const remappedNames = new Map<string, string>();
      if (stream.extGStates.length > 0 || stream.fonts.length > 0) {
        const existingResourcesObj = Document.resolve(currentDoc, pageObj.entries.get("Resources"));
        const resourcesEntries = new Map<string, PdfObject>(
          existingResourcesObj !== undefined && isPdfDict(existingResourcesObj)
            ? existingResourcesObj.entries
            : [],
        );

        if (stream.extGStates.length > 0) {
          const existingExtGStateObj = Document.resolve(
            currentDoc,
            resourcesEntries.get("ExtGState"),
          );
          const extGStateEntries = new Map<string, PdfObject>(
            existingExtGStateObj !== undefined && isPdfDict(existingExtGStateObj)
              ? existingExtGStateObj.entries
              : [],
          );

          let nextGsIndex = extGStateEntries.size + 1;
          for (const gs of stream.extGStates) {
            let targetName = gs.name;
            if (extGStateEntries.has(targetName)) {
              while (extGStateEntries.has(`GS${nextGsIndex}`)) {
                nextGsIndex += 1;
              }
              targetName = `GS${nextGsIndex}`;
              nextGsIndex += 1;
              remappedNames.set(gs.name, targetName);
            }

            const gsDictEntries: Array<readonly [string, PdfObject]> = [
              ["Type", pdfName("ExtGState")],
            ];
            if (gs.ca !== undefined) {
              gsDictEntries.push(["ca", pdfNumber(gs.ca)]);
            }
            if (gs.CA !== undefined) {
              gsDictEntries.push(["CA", pdfNumber(gs.CA)]);
            }

            const [gsRef, nextDoc] = Document.allocateObject(currentDoc, pdfDict(gsDictEntries));
            currentDoc = nextDoc;
            extGStateEntries.set(targetName, gsRef);
          }

          resourcesEntries.set("ExtGState", pdfDict(extGStateEntries));
        }

        if (stream.fonts.length > 0) {
          const existingFontsObj = Document.resolve(currentDoc, resourcesEntries.get("Font"));
          const fontEntries = new Map<string, PdfObject>(
            existingFontsObj !== undefined && isPdfDict(existingFontsObj)
              ? existingFontsObj.entries
              : [],
          );

          for (const font of stream.fonts) {
            if (!fontEntries.has(font.resourceName)) {
              fontEntries.set(font.resourceName, font.ref);
            }
          }

          resourcesEntries.set("Font", pdfDict(fontEntries));
        }

        updatedPageEntries.set("Resources", pdfDict(resourcesEntries));
      }

      const finalOperators =
        remappedNames.size === 0
          ? stream.operators
          : stream.operators.map((op) => {
              if (!op.endsWith(" gs") || !op.startsWith("/")) {
                return op;
              }
              const oldName = op.slice(1, -3);
              const mapped = remappedNames.get(oldName);
              return mapped !== undefined ? `/${mapped} gs` : op;
            });

      const contentBytes = textEncoder.encode(finalOperators.join("\n"));
      const contentStreamObj = pdfStream(
        pdfDict([["Length", pdfNumber(contentBytes.byteLength)]]),
        contentBytes,
      );
      const [contentRef, docWithStream] = Document.allocateObject(currentDoc, contentStreamObj);
      currentDoc = docWithStream;

      const existingContents = pageObj.entries.get("Contents");
      if (existingContents === undefined) {
        updatedPageEntries.set("Contents", contentRef);
      } else {
        const resolvedContents = Document.resolve(currentDoc, existingContents);
        if (resolvedContents !== undefined && isPdfArray(resolvedContents)) {
          updatedPageEntries.set("Contents", pdfArray([...resolvedContents.items, contentRef]));
        } else {
          updatedPageEntries.set("Contents", pdfArray([existingContents, contentRef]));
        }
      }

      const updatedPageDict: PdfDict = pdfDict(updatedPageEntries);
      return Document.setObject(currentDoc, pageRef, updatedPageDict);
    }),
);
