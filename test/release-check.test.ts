import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effect } from "effect";
import { PDFDocument } from "pdf-lib";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import { Color, Document, Draw, Font, Page } from "../src/index.js";

interface ExportEntry {
  readonly types?: string;
  readonly import?: string;
}

interface PackageJson {
  readonly exports: Record<string, string | ExportEntry>;
}

const NODE_BUILTIN_PATTERN =
  /["']node:(fs|path|os|crypto|stream|zlib|buffer|http|https|net|tls|child_process|worker_threads|url|util)["']/;

const readPackageJson = async (): Promise<PackageJson> => {
  const raw = await fs.readFile(path.resolve("package.json"), "utf8");
  return JSON.parse(raw) as PackageJson;
};

describe("release checks", () => {
  it("verifies every package.json export points to existing built dist/*.js and dist/*.d.ts files", async () => {
    const pkg = await readPackageJson();
    const entries = Object.entries(pkg.exports);
    expect(entries.length).toBeGreaterThan(0);

    for (const [subpath, target] of entries) {
      if (subpath === "./package.json") {
        continue;
      }
      expect(typeof target).toBe("object");
      const entry = target as ExportEntry;

      expect(entry.import).toBeDefined();
      expect(entry.types).toBeDefined();
      expect(entry.import).toMatch(/^\.\/dist\/.*\.js$/);
      expect(entry.types).toMatch(/^\.\/dist\/.*\.d\.ts$/);

      const jsPath = path.resolve(entry.import!);
      const dtsPath = path.resolve(entry.types!);

      const [jsStat, dtsStat] = await Promise.all([fs.stat(jsPath), fs.stat(dtsPath)]);
      expect(jsStat.isFile()).toBe(true);
      expect(jsStat.size).toBeGreaterThan(0);
      expect(dtsStat.isFile()).toBe(true);
      expect(dtsStat.size).toBeGreaterThan(0);
    }
  });

  it("bundles every browser-safe public entrypoint with rolldown (platform: browser) with zero Node built-ins or warnings", async () => {
    const pkg = await readPackageJson();
    const browserExports = Object.entries(pkg.exports).filter(
      ([subpath]) => subpath !== "./node" && subpath !== "./package.json",
    );
    expect(browserExports.length).toBeGreaterThan(0);

    const browserSubpaths = browserExports.map(([subpath]) => subpath);
    for (const required of ["./Crypto", "./Security", "./Asn1", "./Signature", "./Xfa"]) {
      expect(browserSubpaths, `missing browser-safe export ${required}`).toContain(required);
    }

    for (const [subpath, target] of browserExports) {
      const entry = target as ExportEntry;
      const entryFile = path.resolve(entry.import!);

      const warnings: Array<string> = [];
      const bundle = await rolldown({
        input: entryFile,
        platform: "browser",
        external: [/^effect(\/.*)?$/, /^pdfjs-dist(\/.*)?$/],
        onwarn: (warning) => {
          warnings.push(warning.message);
        },
      });
      try {
        const { output } = await bundle.generate({ format: "esm" });
        expect(warnings, `rolldown warnings for ${subpath}`).toEqual([]);
        const chunks = output.filter((item) => item.type === "chunk");
        expect(chunks).toHaveLength(1);

        const chunk = chunks[0]!;
        const nodeModuleIds = chunk.moduleIds.filter((id) => id.startsWith("node:"));
        expect(nodeModuleIds, `Node built-in inputs for ${subpath}`).toEqual([]);
        const nodeImports = chunk.imports.filter((imp) => imp.startsWith("node:"));
        expect(nodeImports, `Node built-in imports for ${subpath}`).toEqual([]);

        expect(chunk.code, `Node built-in reference in bundle for ${subpath}`).not.toMatch(
          NODE_BUILTIN_PATTERN,
        );
        expect(chunk.code, `Buffer usage in bundle for ${subpath}`).not.toMatch(/\bBuffer\./);
      } finally {
        await bundle.close();
      }
    }
  });

  it("executes a realistic README quickstart workflow end-to-end and validates with pdf-lib", async () => {
    const pdfBytes = await Effect.runPromise(
      Effect.gen(function* () {
        const doc0 = yield* Document.create({
          pages: [],
          metadata: {
            title: "Hello Effect PDF",
            author: "effect-pdf",
            subject: "Release Quickstart Verification",
          },
        });

        const doc1 = Document.addPage(doc0, Document.LETTER_PAGE);
        const [helvetica, doc2] = yield* Font.embedStandardFont(doc1, "Helvetica");
        const doc3 = yield* Page.addPageResource(
          doc2,
          0,
          "Font",
          helvetica.resourceName,
          helvetica.ref,
        );

        const content = Draw.empty().pipe(
          Draw.drawRectangle({
            x: 48,
            y: 660,
            width: 516,
            height: 84,
            color: Color.rgb(0.95, 0.97, 1),
            borderColor: Color.rgb(0.1, 0.3, 0.6),
            borderWidth: 1.5,
          }),
          Draw.drawCircle({
            x: 530,
            y: 702,
            radius: 18,
            color: Color.rgb(0.2, 0.65, 0.4),
            opacity: 0.85,
          }),
          Draw.beginText,
          Draw.setFillColor(Color.Colors.Black),
          Draw.setFont(helvetica.resourceName, 20),
          Draw.moveText(64, 706),
          Draw.showText("Hello Effect PDF"),
          Draw.setFont(helvetica.resourceName, 12),
          Draw.moveText(0, -24),
          Draw.showText("Created with Document, Page, Font, Draw, and Color."),
          Draw.endText,
        );

        const doc4 = yield* Draw.applyToPage(doc3, 0, content);
        return yield* Document.save(doc4);
      }),
    );

    expect(pdfBytes.byteLength).toBeGreaterThan(200);
    expect(new TextDecoder().decode(pdfBytes.subarray(0, 8))).toBe("%PDF-1.7");

    // Round-trip through effect-pdf's own loader
    const reloaded = await Effect.runPromise(Document.load(pdfBytes));
    expect(reloaded.pages).toHaveLength(1);
    expect(reloaded.pages[0]).toEqual(Document.LETTER_PAGE);
    expect(reloaded.metadata.title).toBe("Hello Effect PDF");
    expect(reloaded.metadata.author).toBe("effect-pdf");
    expect(reloaded.metadata.subject).toBe("Release Quickstart Verification");

    // Cross-verify with pdf-lib oracle
    const oracleDoc = await PDFDocument.load(pdfBytes);
    expect(oracleDoc.getPageCount()).toBe(1);
    expect(oracleDoc.getTitle()).toBe("Hello Effect PDF");
    expect(oracleDoc.getAuthor()).toBe("effect-pdf");
    expect(oracleDoc.getSubject()).toBe("Release Quickstart Verification");
    expect(oracleDoc.getPage(0).getSize()).toEqual({ width: 612, height: 792 });
  });
});
