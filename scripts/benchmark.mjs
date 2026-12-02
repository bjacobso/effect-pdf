import { performance } from "node:perf_hooks";
import { Effect } from "effect";
import { Codec, Color, Document, Draw, Font, Page } from "../dist/index.js";

const CHECK_MODE = process.argv.includes("--check");

const WARMUP_ITERATIONS = 3;
const TIMED_ITERATIONS = 15;

/**
 * Deterministic 256 KiB payload with moderate entropy (~3x-5x flate compression ratio)
 * so it exercises realistic PDF stream compression without tripping maxInflationRatio.
 */
const buildPayload256K = () => {
  const size = 256 * 1024;
  const data = new Uint8Array(size);
  let state = 0x12345678;
  for (let i = 0; i < size; i++) {
    // Mix structured pattern with LCG pseudo-randomness
    if ((i & 3) === 0) {
      data[i] = 0x20 + (i % 64);
    } else {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      data[i] = (state >>> 24) & 0xff;
    }
  }
  return data;
};

const createAndSave10Pages = () =>
  Effect.gen(function* () {
    let doc = yield* Document.create({
      pages: [],
      metadata: {
        title: "effect-pdf 10-page benchmark",
        author: "effect-pdf",
      },
    });
    const [helvetica, docWithFont] = yield* Font.embedStandardFont(doc, "Helvetica");
    doc = docWithFont;

    for (let i = 0; i < 10; i++) {
      doc = Document.addPage(doc, Document.LETTER_PAGE);
      doc = yield* Page.addPageResource(doc, i, "Font", helvetica.resourceName, helvetica.ref);

      const stream = Draw.empty().pipe(
        Draw.drawRectangle({
          x: 48,
          y: 680,
          width: 516,
          height: 64,
          color: Color.rgb(0.92, 0.95, 0.99),
          borderColor: Color.rgb(0.15, 0.35, 0.65),
          borderWidth: 1.5,
        }),
        Draw.beginText,
        Draw.setFillColor(Color.Colors.Black),
        Draw.setFont(helvetica.resourceName, 18),
        Draw.moveText(64, 706),
        Draw.showText(`Benchmark Page ${i + 1} of 10`),
        Draw.setFont(helvetica.resourceName, 11),
        Draw.moveText(0, -48),
        Draw.showText("Effect-native PDF 1.7 document creation and serialization."),
        Draw.endText,
      );

      doc = yield* Draw.applyToPage(doc, i, stream);
    }

    return yield* Document.save(doc);
  });

const drawComplexVectorShapes = () =>
  Effect.gen(function* () {
    const doc0 = yield* Document.create({
      pages: [Document.LETTER_PAGE],
      metadata: { title: "Vector benchmark" },
    });

    let stream = Draw.empty();
    for (let i = 0; i < 50; i++) {
      const col = i % 5;
      const row = Math.floor(i / 5);
      const x = 40 + col * 108;
      const y = 700 - row * 66;
      const opacity = 0.25 + (i % 5) * 0.15;

      stream = stream.pipe(
        Draw.drawRectangle({
          x,
          y,
          width: 44,
          height: 28,
          color: Color.rgb((i % 10) / 10, 0.45, 0.75),
          borderColor: Color.Colors.Black,
          borderWidth: 0.75,
          opacity,
          borderOpacity: 0.85,
        }),
        Draw.drawCircle({
          x: x + 68,
          y: y + 14,
          radius: 12,
          color: Color.rgb(0.85, (i % 7) / 7, 0.25),
          borderColor: Color.gray(0.2),
          borderWidth: 0.5,
          opacity,
        }),
        Draw.drawSvgPath("M 0 0 L 18 0 L 9 16 Z", {
          x: x + 84,
          y: y + 6,
          color: Color.rgb(0.2, 0.7, 0.4),
          borderColor: Color.Colors.Black,
          borderWidth: 0.5,
          opacity,
        }),
      );
    }

    const doc1 = yield* Draw.applyToPage(doc0, 0, stream);
    return yield* Document.save(doc1);
  });

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

const runBenchmark = async (name, budgetMs, fn) => {
  for (let i = 0; i < WARMUP_ITERATIONS; i++) {
    await fn();
  }

  const samples = [];
  for (let i = 0; i < TIMED_ITERATIONS; i++) {
    const start = performance.now();
    await fn();
    samples.push(performance.now() - start);
  }

  const medianMs = median(samples);
  const opsPerSec = medianMs > 0 ? 1000 / medianMs : Number.POSITIVE_INFINITY;
  const passed = medianMs <= budgetMs;

  return { name, medianMs, opsPerSec, budgetMs, passed };
};

const main = async () => {
  const samplePdfBytes = await Effect.runPromise(createAndSave10Pages());
  const payload256k = buildPayload256K();

  const workloads = [
    {
      name: "create-save-10p",
      budgetMs: 350,
      run: () => Effect.runPromise(createAndSave10Pages()),
    },
    {
      name: "load-roundtrip-10p",
      budgetMs: 350,
      run: () =>
        Effect.runPromise(
          Document.load(samplePdfBytes).pipe(Effect.flatMap((doc) => Document.save(doc))),
        ),
    },
    {
      name: "flate-roundtrip-256k",
      budgetMs: 300,
      run: () =>
        Effect.runPromise(
          Codec.flateEncode(payload256k).pipe(Effect.flatMap((encoded) => Codec.flateDecode(encoded))),
        ),
    },
    {
      name: "draw-vector-shapes",
      budgetMs: 350,
      run: () => Effect.runPromise(drawComplexVectorShapes()),
    },
  ];

  const results = [];
  for (const workload of workloads) {
    results.push(await runBenchmark(workload.name, workload.budgetMs, workload.run));
  }

  console.log("");
  console.log("| Benchmark | Median (ms) | Ops/sec | Budget (ms) | Status |");
  console.log("| :--- | ---: | ---: | ---: | :---: |");
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    console.log(
      `| ${r.name} | ${r.medianMs.toFixed(2)} | ${r.opsPerSec.toFixed(1)} | ${r.budgetMs.toFixed(0)} | ${status} |`,
    );
  }
  console.log("");

  if (CHECK_MODE) {
    const failures = results.filter((r) => !r.passed);
    if (failures.length > 0) {
      for (const f of failures) {
        console.error(
          `Benchmark regression: ${f.name} median ${f.medianMs.toFixed(2)}ms exceeded budget ${f.budgetMs}ms`,
        );
      }
      process.exit(1);
    }
    console.log(`All ${results.length} benchmarks passed regression budgets.`);
  }
};

await main();
