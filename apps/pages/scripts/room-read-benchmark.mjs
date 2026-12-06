// Run from apps/pages:
// TSX_TSCONFIG_PATH=tsconfig.runtime.json node --expose-gc --import tsx scripts/room-read-benchmark.mjs
import { Session } from "node:inspector/promises";
import * as A from "@automerge/automerge";
import { RoomReadProjection } from "../model/room-read-projection.ts";
import { projectReadContent } from "../model/read-content.ts";
import { richFromSource } from "../model/richtext-test-support.mjs";

const doc = A.change(A.from({ page_id: "benchmark", title: "Read benchmark", blocks: {} }), (d) => {
  for (let i = 0; i < 20; i++) {
    const id = `b${i}`;
    d.blocks[id] = {
      position: new A.RawString(`a${String(i).padStart(3, "0")}`),
      markdown: `# Section ${i}\n\n${"Paragraph with **formatting** and text. ".repeat(100)}\n\n- One\n- Two`,
    };
    richFromSource(d, id);
  }
});
const cache = new RoomReadProjection();
// Warm the engine and module initialization before measuring retained cache memory.
projectReadContent(doc);
globalThis.gc?.();
const inspector = new Session();
inspector.connect();
await inspector.post("Profiler.enable");
async function sample(label, fn, iterations = 1) {
  await inspector.post("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  const ms = (performance.now() - start) / iterations;
  const coverage = await inspector.post("Profiler.takePreciseCoverage");
  await inspector.post("Profiler.stopPreciseCoverage");
  const counts = {};
  for (const script of coverage.result) {
    if (!/\/model\/(native-read|wordgard-doc)\.ts$/.test(script.url)) continue;
    for (const f of script.functions) {
      if (["nativeReadSpans", "decode"].includes(f.functionName))
        counts[f.functionName] = (counts[f.functionName] ?? 0) + f.ranges[0].count / iterations;
    }
  }
  console.log(JSON.stringify({ label, iterations, ms, callsPerRead: counts }));
}
await sample("cold", () => projectReadContent(doc, {}, { projection: cache.read(doc) }));
globalThis.gc?.();
console.log(
  JSON.stringify({
    representationBytes: cache.read(doc).bytes,
    blocks: 20,
  }),
);
await sample("warm", () => projectReadContent(doc, {}, { projection: cache.read(doc) }), 50);
let changed;
await sample("write-and-invalidate", () => {
  changed = A.change(doc, (d) => A.splice(d, ["blocks", "b0", "richText"], 2, 0, "new "));
  cache.invalidate();
});
await sample("first-read-after-write", () =>
  projectReadContent(changed, {}, { projection: cache.read(changed) }),
);
inspector.disconnect();
// Average several retained versions after warming the profiler/JIT so one
// GC's unrelated allocations do not dominate a small projection's heap delta.
cache.invalidate();
globalThis.gc?.();
const heapBefore = process.memoryUsage().heapUsed;
const retained = Array.from({ length: 10 }, () => new RoomReadProjection().read(doc));
globalThis.gc?.();
console.log(
  JSON.stringify({
    retainedHeapBytesPerProjection: (process.memoryUsage().heapUsed - heapBefore) / retained.length,
    samples: retained.length,
  }),
);
