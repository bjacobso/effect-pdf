import * as fs from "node:fs/promises";
import { Data, Effect } from "effect";

export class PdfNodeFsError extends Data.TaggedError("PdfNodeFsError")<{
  readonly operation: "read" | "write";
  readonly path: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const readPdfFile = (path: string): Effect.Effect<Uint8Array, PdfNodeFsError> =>
  Effect.tryPromise({
    try: async () => {
      const buffer = await fs.readFile(path);
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    },
    catch: (cause) =>
      new PdfNodeFsError({
        operation: "read",
        path,
        message: `Failed to read PDF file at "${path}"`,
        cause,
      }),
  });

export const writePdfFile = (
  path: string,
  bytes: Uint8Array,
): Effect.Effect<void, PdfNodeFsError> =>
  Effect.tryPromise({
    try: () => fs.writeFile(path, bytes),
    catch: (cause) =>
      new PdfNodeFsError({
        operation: "write",
        path,
        message: `Failed to write PDF file at "${path}"`,
        cause,
      }),
  });
