// What a keyed source costs per single-cell edit, on a running local server
// (`pnpm run dev`):
//
//   PAGES_PORT=9924 node scripts/source-rows-benchmark.mjs
//   PAGES_PORT=9924 ROWS=1683 EDITS=1000 node scripts/source-rows-benchmark.mjs
//
// It measures the write's round trip over the first and the last 100 edits,
// and the file each edit stores and a second reader downloads (as sent, and
// as gzip would send it). Every edit stores one whole file and nothing is
// collected, so the bytes stored are the edits times that file's size.
import { gzipSync } from "node:zlib";
import { request } from "@playwright/test";
import { csvOf, evalRows } from "./source-rows-fixture.mjs";

const EDITS = Number(process.env.EDITS || 100);
const SIZES = (process.env.ROWS || "336,1683,10000").split(",").map(Number);
const origin = `http://localhost:${process.env.PAGES_PORT || 9894}`;
const context = await request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
const begin = await context.get("/api/auth/login", { maxRedirects: 0 });
const authorize = new URL(begin.headers().location);
if (!authorize.pathname.startsWith("/dev/oidc/")) throw Error(`${origin} is not a local server`);
authorize.searchParams.set("login_hint", "dev@localhost");
await context.get(authorize.href);
const nonce = () => crypto.randomUUID();
const answer = async (response) => {
  if (!response.ok()) throw Error(`HTTP ${response.status()}: ${await response.text()}`);
  return response.json();
};
const tool = async (operation, args) =>
  answer(await context.post("/api/tools", { data: { operation, arguments: args } }));
const at = (values, q) => [...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))];
const kib = (bytes) => Math.round(bytes / 1024);

const results = [];
for (const count of SIZES) {
  const rows = evalRows(count);
  const { page_id } = await tool("create_page", { title: `${count} rows`, nonce: nonce() });
  const { asset_id } = await answer(
    await context.post(`/api/pages/${page_id}/assets`, {
      headers: { "Content-Type": "text/csv" },
      data: Buffer.from(csvOf(rows)),
    }),
  );
  const { revision } = await tool("read_page", { page_id });
  const edit = (operation) =>
    tool("edit_page", { page_id, revision, nonce: nonce(), operations: [operation] });
  await edit({ op: "set_source", source_id: "runs", asset_id, key: "run_id" });
  const writes = [];
  const reads = [];
  let bytes = 0;
  let zipped = 0;
  const samples = 10;
  for (let n = 0; n < EDITS; n++) {
    const row = { run_id: rows[(n * 37) % count].run_id, notes: `Edit ${n}` };
    const started = performance.now();
    await edit({ op: "patch_rows", source_id: "runs", rows: [row] });
    writes.push(performance.now() - started);
    if (n % (EDITS / samples)) continue;
    const { source } = await tool("read_page", { page_id, source_id: "runs", rows: { limit: 1 } });
    const fetched = performance.now();
    const file = await (
      await context.get(`/api/pages/${page_id}/assets/${source.asset_id}`)
    ).body();
    reads.push(performance.now() - fetched);
    bytes += file.length;
    zipped += gzipSync(file).length;
  }
  const size = bytes / samples;
  results.push({
    rows: count,
    "JSON KiB": kib(JSON.stringify(rows).length),
    "file KiB": kib(size),
    "gzip KiB": kib(zipped / samples),
    "write p50 ms, first 100": Math.round(at(writes.slice(0, 100), 0.5)),
    "write p95 ms, first 100": Math.round(at(writes.slice(0, 100), 0.95)),
    "write p50 ms, last 100": Math.round(at(writes.slice(-100), 0.5)),
    "download p50 ms": Math.round(at(reads, 0.5)),
    [`stored MiB, ${EDITS} edits`]: Math.round((size * EDITS) / 1024 / 1024),
  });
}
console.table(results);
await context.dispose();
