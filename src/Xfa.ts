import { Effect, Function as Fn } from "effect";
import * as Codec from "./Codec.js";
import { type PdfCompressionError, PdfFormError, type PdfLimitError } from "./Diagnostic.js";
import * as Document from "./Document.js";
import {
  isPdfArray,
  isPdfDict,
  isPdfHexString,
  isPdfName,
  isPdfNull,
  isPdfRef,
  isPdfStream,
  isPdfString,
  pdfDict,
  pdfName,
  pdfNumber,
  pdfStream,
  type PdfDict,
  type PdfObject,
  type PdfRef,
  type PdfStream,
} from "./Object.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

const SINGLE_STREAM_PACKET_NAME = "xdp";

// ---------------------------------------------------------------------------
// Public Types
// ---------------------------------------------------------------------------

/**
 * A decoded XFA XML packet extracted from a PDF's `/AcroForm /XFA` entry.
 */
export interface XfaPacket {
  readonly name: string;
  readonly ref: PdfRef;
  readonly xml: string;
}

// ---------------------------------------------------------------------------
// Internal PDF Helpers
// ---------------------------------------------------------------------------

const decodePdfTextString = (obj: PdfObject | undefined): string | undefined => {
  if (obj === undefined) {
    return undefined;
  }
  if (isPdfString(obj)) {
    const raw = obj.value;
    if (raw.length >= 2 && raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) {
      let decoded = "";
      for (let i = 2; i + 1 < raw.length; i += 2) {
        decoded += String.fromCharCode((raw.charCodeAt(i) << 8) | raw.charCodeAt(i + 1));
      }
      return decoded;
    }
    return raw;
  }
  if (isPdfHexString(obj)) {
    const bytes = obj.bytes;
    if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
      let decoded = "";
      for (let i = 2; i + 1 < bytes.byteLength; i += 2) {
        decoded += String.fromCharCode(((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0));
      }
      return decoded;
    }
    let decoded = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      decoded += String.fromCharCode(bytes[i] ?? 0);
    }
    return decoded;
  }
  return undefined;
};

/**
 * Resolves a reference chain and returns both the final indirect ref (if indirect)
 * and the resolved PDF object.
 */
const resolveWithRef = (
  doc: Document.PdfDocument,
  obj: PdfObject | undefined,
): { readonly ref: PdfRef | undefined; readonly value: PdfObject | undefined } => {
  let current = obj;
  let lastRef: PdfRef | undefined;
  const seen = new Set<number>();
  while (current !== undefined && isPdfRef(current)) {
    if (seen.has(current.objectNumber)) {
      return { ref: undefined, value: undefined };
    }
    seen.add(current.objectNumber);
    lastRef = current;
    current = Document.getObject(doc, current);
  }
  return { ref: lastRef, value: current };
};

const getAcroForm = (
  doc: Document.PdfDocument,
): { readonly ref: PdfRef | undefined; readonly dict: PdfDict } | undefined => {
  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return undefined;
  }
  const { ref, value } = resolveWithRef(doc, catalog.entries.get("AcroForm"));
  if (value === undefined || !isPdfDict(value)) {
    return undefined;
  }
  return { ref, dict: value };
};

const extractStreamFilters = (
  doc: Document.PdfDocument,
  dict: PdfDict,
): {
  readonly filters: ReadonlyArray<string>;
  readonly decodeParms: ReadonlyArray<PdfDict | undefined>;
} => {
  const filterObj = Document.resolve(doc, dict.entries.get("Filter"));
  const filters: Array<string> = [];
  if (filterObj !== undefined) {
    if (isPdfName(filterObj)) {
      filters.push(filterObj.value);
    } else if (isPdfArray(filterObj)) {
      for (const item of filterObj.items) {
        const resolvedItem = Document.resolve(doc, item);
        if (resolvedItem !== undefined && isPdfName(resolvedItem)) {
          filters.push(resolvedItem.value);
        }
      }
    }
  }

  const parmsObj = Document.resolve(doc, dict.entries.get("DecodeParms") ?? dict.entries.get("DP"));
  const decodeParms: Array<PdfDict | undefined> = [];
  if (parmsObj !== undefined) {
    if (isPdfDict(parmsObj)) {
      decodeParms.push(parmsObj);
    } else if (isPdfArray(parmsObj)) {
      for (const item of parmsObj.items) {
        const resolvedItem = Document.resolve(doc, item);
        if (resolvedItem !== undefined && isPdfDict(resolvedItem)) {
          decodeParms.push(resolvedItem);
        } else if (resolvedItem === undefined || isPdfNull(resolvedItem)) {
          decodeParms.push(undefined);
        }
      }
    }
  }

  return { filters, decodeParms };
};

const decodeStreamXml = (
  doc: Document.PdfDocument,
  stream: PdfStream,
): Effect.Effect<string, PdfCompressionError | PdfLimitError> =>
  Effect.gen(function* () {
    const { filters, decodeParms } = extractStreamFilters(doc, stream.dict);
    const bytes =
      filters.length === 0
        ? stream.data
        : yield* Codec.decodeFilterChain(stream.data, filters, decodeParms);
    return textDecoder.decode(bytes);
  });

interface PacketEntry {
  readonly name: string;
  readonly ref: PdfRef;
  readonly stream: PdfStream;
}

const collectPacketEntries = (
  doc: Document.PdfDocument,
): Effect.Effect<ReadonlyArray<PacketEntry>, PdfFormError> =>
  Effect.suspend(() => {
    const acroForm = getAcroForm(doc);
    if (acroForm === undefined) {
      return Effect.succeed([]);
    }
    const xfaRaw = acroForm.dict.entries.get("XFA");
    if (xfaRaw === undefined) {
      return Effect.succeed([]);
    }

    const { ref: xfaRef, value: xfaObj } = resolveWithRef(doc, xfaRaw);
    if (xfaObj === undefined || isPdfNull(xfaObj)) {
      return Effect.succeed([]);
    }

    if (isPdfStream(xfaObj)) {
      if (xfaRef === undefined) {
        return Effect.fail(
          new PdfFormError({
            message: "XFA stream must be an indirect object reference",
          }),
        );
      }
      return Effect.succeed([
        {
          name: SINGLE_STREAM_PACKET_NAME,
          ref: xfaRef,
          stream: xfaObj,
        },
      ]);
    }

    if (isPdfArray(xfaObj)) {
      if (xfaObj.items.length % 2 !== 0) {
        return Effect.fail(
          new PdfFormError({
            message: `Invalid /XFA array length ${xfaObj.items.length}: expected [name, streamRef, ...] pairs`,
          }),
        );
      }

      const entries: Array<PacketEntry> = [];
      for (let i = 0; i < xfaObj.items.length; i += 2) {
        const nameObj = Document.resolve(doc, xfaObj.items[i]);
        const name = decodePdfTextString(nameObj);
        if (name === undefined) {
          return Effect.fail(
            new PdfFormError({
              message: `Invalid /XFA packet name at array index ${i}: expected PDF string`,
            }),
          );
        }

        const { ref: streamRef, value: streamObj } = resolveWithRef(doc, xfaObj.items[i + 1]);
        if (streamRef === undefined || streamObj === undefined || !isPdfStream(streamObj)) {
          return Effect.fail(
            new PdfFormError({
              message: `Invalid /XFA packet "${name}" at array index ${i + 1}: expected indirect stream reference`,
              fieldName: name,
            }),
          );
        }

        entries.push({ name, ref: streamRef, stream: streamObj });
      }
      return Effect.succeed(entries);
    }

    return Effect.fail(
      new PdfFormError({
        message: `Unsupported /XFA entry type "${xfaObj._tag}": expected stream or array`,
      }),
    );
  });

// ---------------------------------------------------------------------------
// Detection & Hybrid Stripping
// ---------------------------------------------------------------------------

/**
 * Returns `true` if the document's catalog `/AcroForm` contains a non-null `/XFA` entry.
 */
export const hasXfa = (doc: Document.PdfDocument): boolean => {
  const acroForm = getAcroForm(doc);
  if (acroForm === undefined) {
    return false;
  }
  const xfa = Document.resolve(doc, acroForm.dict.entries.get("XFA"));
  return xfa !== undefined && !isPdfNull(xfa);
};

/**
 * Returns `true` if the document has `/XFA` and its `/AcroForm /Fields` array is missing or empty.
 */
export const isXfaOnly = (doc: Document.PdfDocument): boolean => {
  if (!hasXfa(doc)) {
    return false;
  }
  const acroForm = getAcroForm(doc);
  if (acroForm === undefined) {
    return false;
  }
  const fields = Document.resolve(doc, acroForm.dict.entries.get("Fields"));
  if (fields === undefined || isPdfNull(fields)) {
    return true;
  }
  return isPdfArray(fields) && fields.items.length === 0;
};

/**
 * Removes `/XFA` from the document's `/AcroForm` dictionary so PDF viewers render
 * updated AcroForm `/V` values on hybrid AcroForm + XFA PDFs.
 *
 * Returns the document unchanged if no `/XFA` entry is present.
 */
export const stripXfa = (doc: Document.PdfDocument): Document.PdfDocument => {
  const acroForm = getAcroForm(doc);
  if (acroForm === undefined || !acroForm.dict.entries.has("XFA")) {
    return doc;
  }

  const nextAcroEntries = new Map(acroForm.dict.entries);
  nextAcroEntries.delete("XFA");
  const nextAcroDict = pdfDict(nextAcroEntries);

  if (acroForm.ref !== undefined) {
    return Document.setObject(doc, acroForm.ref, nextAcroDict);
  }

  const catalog = Document.getCatalog(doc);
  if (catalog === undefined) {
    return doc;
  }
  const nextCatalogEntries = new Map(catalog.entries);
  nextCatalogEntries.set("AcroForm", nextAcroDict);
  return Document.setObject(doc, doc.catalogRef, pdfDict(nextCatalogEntries));
};

// ---------------------------------------------------------------------------
// Packet Access
// ---------------------------------------------------------------------------

/**
 * Extracts and decodes all XFA XML packets from the document.
 *
 * Supports both multi-packet `/XFA` arrays (`[name, streamRef, ...]`) and single-stream
 * `/XFA` entries (returned as a single packet named `"xdp"`). Returns an empty array
 * if the document has no `/XFA` entry.
 */
export const getXfaPackets = (
  doc: Document.PdfDocument,
): Effect.Effect<ReadonlyArray<XfaPacket>, PdfFormError | PdfCompressionError | PdfLimitError> =>
  Effect.gen(function* () {
    const entries = yield* collectPacketEntries(doc);
    const packets: Array<XfaPacket> = [];
    for (const entry of entries) {
      const xml = yield* decodeStreamXml(doc, entry.stream);
      packets.push({
        name: entry.name,
        ref: entry.ref,
        xml,
      });
    }
    return packets;
  });

/**
 * Extracts and decodes a single XFA packet by name (e.g. `"datasets"`, `"template"`, `"xdp"`).
 * Fails with `PdfFormError` if the document has no `/XFA` entry or no packet with that name.
 */
export const getXfaPacket: {
  (
    name: string,
  ): (
    doc: Document.PdfDocument,
  ) => Effect.Effect<XfaPacket, PdfFormError | PdfCompressionError | PdfLimitError>;
  (
    doc: Document.PdfDocument,
    name: string,
  ): Effect.Effect<XfaPacket, PdfFormError | PdfCompressionError | PdfLimitError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    name: string,
  ): Effect.Effect<XfaPacket, PdfFormError | PdfCompressionError | PdfLimitError> =>
    Effect.gen(function* () {
      const entries = yield* collectPacketEntries(doc);
      const match = entries.find((entry) => entry.name === name);
      if (match === undefined) {
        return yield* Effect.fail(
          new PdfFormError({
            message: `XFA packet "${name}" not found`,
            fieldName: name,
          }),
        );
      }
      const xml = yield* decodeStreamXml(doc, match.stream);
      return {
        name: match.name,
        ref: match.ref,
        xml,
      };
    }),
);

/**
 * Replaces the XML content of a named XFA packet, UTF-8 encoding and Flate-compressing
 * the stream cleanly in place. Fails with `PdfFormError` if the packet does not exist.
 */
export const setXfaPacket: {
  (
    name: string,
    xml: string,
  ): (
    doc: Document.PdfDocument,
  ) => Effect.Effect<Document.PdfDocument, PdfFormError | PdfCompressionError>;
  (
    doc: Document.PdfDocument,
    name: string,
    xml: string,
  ): Effect.Effect<Document.PdfDocument, PdfFormError | PdfCompressionError>;
} = Fn.dual(
  3,
  (
    doc: Document.PdfDocument,
    name: string,
    xml: string,
  ): Effect.Effect<Document.PdfDocument, PdfFormError | PdfCompressionError> =>
    Effect.gen(function* () {
      const entries = yield* collectPacketEntries(doc);
      const match = entries.find((entry) => entry.name === name);
      if (match === undefined) {
        return yield* Effect.fail(
          new PdfFormError({
            message: `XFA packet "${name}" not found`,
            fieldName: name,
          }),
        );
      }

      const rawBytes = textEncoder.encode(xml);
      const compressed = yield* Codec.flateEncode(rawBytes);

      const nextDictEntries = new Map(match.stream.dict.entries);
      nextDictEntries.delete("DecodeParms");
      nextDictEntries.delete("DP");
      nextDictEntries.delete("DL");
      nextDictEntries.set("Filter", pdfName("FlateDecode"));
      nextDictEntries.set("Length", pdfNumber(compressed.byteLength));

      const nextStream = pdfStream(pdfDict(nextDictEntries), compressed);
      return Document.setObject(doc, match.ref, nextStream);
    }),
);

// ---------------------------------------------------------------------------
// Pure-TS XML Parser & Editor for <xfa:data>
// ---------------------------------------------------------------------------

interface XmlElementNode {
  readonly name: string;
  readonly openStart: number;
  readonly openEnd: number;
  readonly tagEndBeforeSlash: number;
  closeStart: number;
  closeEnd: number;
  readonly selfClosing: boolean;
  readonly children: Array<XmlElementNode>;
  readonly textParts: Array<string>;
}

const isXmlWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

const isXmlNameStartChar = (code: number): boolean =>
  (code >= 0x41 && code <= 0x5a) || // A-Z
  (code >= 0x61 && code <= 0x7a) || // a-z
  code === 0x5f || // _
  code === 0x3a || // :
  code >= 0x80;

const isXmlNameChar = (code: number): boolean =>
  isXmlNameStartChar(code) ||
  (code >= 0x30 && code <= 0x39) || // 0-9
  code === 0x2d || // -
  code === 0x2e; // .

const localName = (qualifiedName: string): string => {
  const colonIdx = qualifiedName.indexOf(":");
  return colonIdx >= 0 ? qualifiedName.slice(colonIdx + 1) : qualifiedName;
};

const unescapeXml = (text: string): string =>
  text.replace(
    /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      if (dec !== undefined) {
        const cp = Number.parseInt(dec, 10);
        return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
      }
      switch (named) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        default:
          return match;
      }
    },
  );

const escapeXmlText = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const parseXml = (xml: string): Effect.Effect<ReadonlyArray<XmlElementNode>, PdfFormError> =>
  Effect.suspend(() => {
    const len = xml.length;
    let pos = 0;
    const stack: Array<XmlElementNode> = [];
    const roots: Array<XmlElementNode> = [];

    const fail = (message: string): Effect.Effect<never, PdfFormError> =>
      Effect.fail(new PdfFormError({ message: `Malformed XFA XML at offset ${pos}: ${message}` }));

    const skipWhitespace = (): void => {
      while (pos < len && isXmlWhitespace(xml.charCodeAt(pos))) {
        pos++;
      }
    };

    const readName = (): string | undefined => {
      if (pos >= len || !isXmlNameStartChar(xml.charCodeAt(pos))) {
        return undefined;
      }
      const start = pos;
      pos++;
      while (pos < len && isXmlNameChar(xml.charCodeAt(pos))) {
        pos++;
      }
      return xml.slice(start, pos);
    };

    while (pos < len) {
      const lt = xml.indexOf("<", pos);
      if (lt === -1) {
        const trailing = xml.slice(pos);
        const top = stack[stack.length - 1];
        if (top !== undefined) {
          top.textParts.push(unescapeXml(trailing));
        } else if (trailing.trim().length > 0) {
          return fail("unexpected text outside root element");
        }
        break;
      }

      if (lt > pos) {
        const text = xml.slice(pos, lt);
        const top = stack[stack.length - 1];
        if (top !== undefined) {
          top.textParts.push(unescapeXml(text));
        } else if (text.trim().length > 0) {
          return fail("unexpected text outside root element");
        }
        pos = lt;
      }

      // Now xml[pos] === '<'
      if (xml.startsWith("<!--", pos)) {
        const end = xml.indexOf("-->", pos + 4);
        if (end === -1) {
          return fail("unterminated XML comment");
        }
        pos = end + 3;
        continue;
      }

      if (xml.startsWith("<![CDATA[", pos)) {
        const end = xml.indexOf("]]>", pos + 9);
        if (end === -1) {
          return fail("unterminated CDATA section");
        }
        const top = stack[stack.length - 1];
        if (top === undefined) {
          return fail("CDATA section outside root element");
        }
        top.textParts.push(xml.slice(pos + 9, end));
        pos = end + 3;
        continue;
      }

      if (xml.startsWith("<?", pos)) {
        const end = xml.indexOf("?>", pos + 2);
        if (end === -1) {
          return fail("unterminated processing instruction");
        }
        pos = end + 2;
        continue;
      }

      if (xml.startsWith("<!", pos)) {
        // DOCTYPE or other markup declaration
        pos += 2;
        let bracketDepth = 0;
        let quote = 0;
        let closed = false;
        while (pos < len) {
          const ch = xml.charCodeAt(pos);
          if (quote !== 0) {
            if (ch === quote) {
              quote = 0;
            }
          } else if (ch === 0x22 || ch === 0x27) {
            quote = ch;
          } else if (ch === 0x5b) {
            bracketDepth++;
          } else if (ch === 0x5d) {
            bracketDepth = Math.max(0, bracketDepth - 1);
          } else if (ch === 0x3e && bracketDepth === 0) {
            pos++;
            closed = true;
            break;
          }
          pos++;
        }
        if (!closed) {
          return fail("unterminated XML declaration");
        }
        continue;
      }

      if (xml.startsWith("</", pos)) {
        const closeStart = pos;
        pos += 2;
        const name = readName();
        if (name === undefined) {
          return fail("expected closing tag name");
        }
        skipWhitespace();
        if (pos >= len || xml.charCodeAt(pos) !== 0x3e) {
          return fail(`expected '>' to close </${name}>`);
        }
        pos++;

        const open = stack.pop();
        if (open === undefined) {
          return fail(`unexpected closing tag </${name}>`);
        }
        if (open.name !== name) {
          return fail(`mismatched closing tag </${name}>, expected </${open.name}>`);
        }
        open.closeStart = closeStart;
        open.closeEnd = pos;
        continue;
      }

      // Opening or self-closing tag
      const openStart = pos;
      pos++; // skip '<'
      const name = readName();
      if (name === undefined) {
        return fail("expected element tag name");
      }

      let selfClosing = false;
      let tagEndBeforeSlash = -1;
      let tagClosed = false;

      while (pos < len) {
        const beforeWs = pos;
        skipWhitespace();
        if (pos >= len) {
          return fail(`unterminated opening tag <${name}>`);
        }
        const ch = xml.charCodeAt(pos);
        if (ch === 0x3e) {
          // '>'
          tagEndBeforeSlash = pos;
          pos++;
          tagClosed = true;
          break;
        }
        if (ch === 0x2f) {
          // '/>'
          if (pos + 1 >= len || xml.charCodeAt(pos + 1) !== 0x3e) {
            return fail(`expected '/>' in tag <${name}>`);
          }
          tagEndBeforeSlash = pos;
          pos += 2;
          selfClosing = true;
          tagClosed = true;
          break;
        }

        // Must have whitespace before an attribute
        if (pos === beforeWs) {
          return fail(`expected whitespace before attribute in <${name}>`);
        }

        const attrName = readName();
        if (attrName === undefined) {
          return fail(`invalid attribute name in <${name}>`);
        }
        skipWhitespace();
        if (pos >= len || xml.charCodeAt(pos) !== 0x3d) {
          return fail(`expected '=' after attribute "${attrName}" in <${name}>`);
        }
        pos++;
        skipWhitespace();
        if (pos >= len) {
          return fail(`expected quoted value for attribute "${attrName}" in <${name}>`);
        }
        const quote = xml.charCodeAt(pos);
        if (quote !== 0x22 && quote !== 0x27) {
          return fail(`expected quote for attribute "${attrName}" in <${name}>`);
        }
        pos++;
        const closeQuote = xml.indexOf(String.fromCharCode(quote), pos);
        if (closeQuote === -1) {
          return fail(`unterminated attribute value for "${attrName}" in <${name}>`);
        }
        pos = closeQuote + 1;
      }

      if (!tagClosed) {
        return fail(`unterminated opening tag <${name}>`);
      }

      const node: XmlElementNode = {
        name,
        openStart,
        openEnd: pos,
        tagEndBeforeSlash,
        closeStart: pos,
        closeEnd: pos,
        selfClosing,
        children: [],
        textParts: [],
      };

      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        parent.children.push(node);
      } else {
        roots.push(node);
      }

      if (!selfClosing) {
        stack.push(node);
      }
    }

    if (stack.length > 0) {
      const unclosed = stack[stack.length - 1]!;
      return fail(`unclosed tag <${unclosed.name}>`);
    }

    if (roots.length === 0) {
      return fail("empty XML document");
    }

    return Effect.succeed(roots);
  });

const findXfaDataNode = (
  nodes: ReadonlyArray<XmlElementNode>,
  parent?: XmlElementNode,
): XmlElementNode | undefined => {
  for (const node of nodes) {
    if (
      node.name === "xfa:data" ||
      (localName(node.name) === "data" &&
        parent !== undefined &&
        localName(parent.name) === "datasets")
    ) {
      return node;
    }
    const found = findXfaDataNode(node.children, node);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
};

interface XfaLeafElement {
  readonly qualifiedPath: string;
  readonly leafName: string;
  readonly value: string;
  readonly node: XmlElementNode;
}

const collectLeafElements = (dataNode: XmlElementNode): ReadonlyArray<XfaLeafElement> => {
  const leaves: Array<XfaLeafElement> = [];

  const walk = (node: XmlElementNode, prefix: string): void => {
    const qualifiedPath = prefix.length > 0 ? `${prefix}.${node.name}` : node.name;
    if (node.children.length === 0) {
      leaves.push({
        qualifiedPath,
        leafName: node.name,
        value: node.textParts.join(""),
        node,
      });
      return;
    }
    for (const child of node.children) {
      walk(child, qualifiedPath);
    }
  };

  for (const child of dataNode.children) {
    walk(child, "");
  }

  return leaves;
};

const findDatasetsPacket = (
  doc: Document.PdfDocument,
): Effect.Effect<XfaPacket, PdfFormError | PdfCompressionError | PdfLimitError> =>
  Effect.gen(function* () {
    const packets = yield* getXfaPackets(doc);
    if (packets.length === 0) {
      return yield* Effect.fail(
        new PdfFormError({
          message: "Document does not contain an /XFA form",
        }),
      );
    }

    const explicitDatasets = packets.find((packet) => packet.name === "datasets");
    if (explicitDatasets !== undefined) {
      return explicitDatasets;
    }

    if (packets.length === 1) {
      return packets[0]!;
    }

    const containingData = packets.find(
      (packet) => packet.xml.includes("<xfa:data") || packet.xml.includes("<xfa:datasets"),
    );
    if (containingData !== undefined) {
      return containingData;
    }

    return yield* Effect.fail(
      new PdfFormError({
        message: "XFA document does not contain a datasets packet",
      }),
    );
  });

// ---------------------------------------------------------------------------
// Public <xfa:data> Read & Write
// ---------------------------------------------------------------------------

/**
 * Reads leaf element values from the XFA `<xfa:data>` section (from the `datasets` packet
 * in multi-packet `/XFA` arrays, or from `<xfa:datasets>/<xfa:data>` in single-stream `/XFA`).
 *
 * Path convention:
 * - Every leaf element inside `<xfa:data>` is keyed by its dot-qualified path starting from
 *   the direct child of `<xfa:data>` (e.g. `"form1.address.city"`).
 * - Additionally, if a leaf element's tag name (e.g. `"city"`) is unique across all leaves in
 *   `<xfa:data>` and does not collide with any qualified path, it is also exposed under its
 *   short leaf name (e.g. `"city"`).
 * - XML entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`, `&#...;`, `&#x...;`) and
 *   CDATA sections are decoded to plain strings.
 */
export const readXfaData = (
  doc: Document.PdfDocument,
): Effect.Effect<Record<string, string>, PdfFormError | PdfCompressionError | PdfLimitError> =>
  Effect.gen(function* () {
    const packet = yield* findDatasetsPacket(doc);
    const roots = yield* parseXml(packet.xml);
    const dataNode = findXfaDataNode(roots);
    if (dataNode === undefined) {
      return yield* Effect.fail(
        new PdfFormError({
          message: `XFA packet "${packet.name}" does not contain an <xfa:data> section`,
        }),
      );
    }

    const leaves = collectLeafElements(dataNode);
    const leafNameCounts = new Map<string, number>();
    for (const leaf of leaves) {
      leafNameCounts.set(leaf.leafName, (leafNameCounts.get(leaf.leafName) ?? 0) + 1);
    }

    const result: Record<string, string> = {};
    for (const leaf of leaves) {
      if (!(leaf.qualifiedPath in result)) {
        result[leaf.qualifiedPath] = leaf.value;
      }
    }
    for (const leaf of leaves) {
      if (leafNameCounts.get(leaf.leafName) === 1 && !(leaf.leafName in result)) {
        result[leaf.leafName] = leaf.value;
      }
    }

    return result;
  });

/**
 * Updates matching leaf elements inside the XFA `<xfa:data>` section, XML-escaping values
 * safely while preserving all surrounding packets, attributes, namespaces, and formatting.
 *
 * Matching rules:
 * - Keys in `values` are matched first by exact dot-qualified path (e.g. `"form1.firstName"`),
 *   and otherwise by unique leaf element name (e.g. `"firstName"`).
 * - If both a qualified path and a unique leaf name refer to the same element, the qualified
 *   path takes precedence.
 * - Fails with `PdfFormError` if the document has no `/XFA`, no `<xfa:data>` section, or
 *   malformed XML.
 */
export const fillXfaData: {
  (
    values: Record<string, string | number | boolean>,
  ): (
    doc: Document.PdfDocument,
  ) => Effect.Effect<Document.PdfDocument, PdfFormError | PdfCompressionError | PdfLimitError>;
  (
    doc: Document.PdfDocument,
    values: Record<string, string | number | boolean>,
  ): Effect.Effect<Document.PdfDocument, PdfFormError | PdfCompressionError | PdfLimitError>;
} = Fn.dual(
  2,
  (
    doc: Document.PdfDocument,
    values: Record<string, string | number | boolean>,
  ): Effect.Effect<Document.PdfDocument, PdfFormError | PdfCompressionError | PdfLimitError> =>
    Effect.gen(function* () {
      const packet = yield* findDatasetsPacket(doc);
      const roots = yield* parseXml(packet.xml);
      const dataNode = findXfaDataNode(roots);
      if (dataNode === undefined) {
        return yield* Effect.fail(
          new PdfFormError({
            message: `XFA packet "${packet.name}" does not contain an <xfa:data> section`,
          }),
        );
      }

      const leaves = collectLeafElements(dataNode);
      const leafNameCounts = new Map<string, number>();
      for (const leaf of leaves) {
        leafNameCounts.set(leaf.leafName, (leafNameCounts.get(leaf.leafName) ?? 0) + 1);
      }

      const replacements: Array<{
        readonly start: number;
        readonly end: number;
        readonly replacement: string;
      }> = [];

      for (const leaf of leaves) {
        let matchedValue: string | number | boolean | undefined;
        if (Object.prototype.hasOwnProperty.call(values, leaf.qualifiedPath)) {
          matchedValue = values[leaf.qualifiedPath];
        } else if (
          leafNameCounts.get(leaf.leafName) === 1 &&
          Object.prototype.hasOwnProperty.call(values, leaf.leafName)
        ) {
          matchedValue = values[leaf.leafName];
        }

        if (matchedValue === undefined) {
          continue;
        }

        const escaped = escapeXmlText(String(matchedValue));
        if (leaf.node.selfClosing) {
          const openPrefix = packet.xml
            .slice(leaf.node.openStart, leaf.node.tagEndBeforeSlash)
            .trimEnd();
          replacements.push({
            start: leaf.node.openStart,
            end: leaf.node.openEnd,
            replacement: `${openPrefix}>${escaped}</${leaf.node.name}>`,
          });
        } else {
          replacements.push({
            start: leaf.node.openEnd,
            end: leaf.node.closeStart,
            replacement: escaped,
          });
        }
      }

      if (replacements.length === 0) {
        return doc;
      }

      // Apply splices from right to left so earlier offsets remain valid
      replacements.sort((a, b) => b.start - a.start);
      let updatedXml = packet.xml;
      for (const edit of replacements) {
        updatedXml =
          updatedXml.slice(0, edit.start) + edit.replacement + updatedXml.slice(edit.end);
      }

      return yield* setXfaPacket(doc, packet.name, updatedXml);
    }),
);
