// The render report's readers (shared/render-report.ts) and the renderer
// client's answer reader (worker/renderer.ts `classifySnapshot`) on
// serialized documents of growing size, in Node. Shows that no reader is
// quadratic in the document's size. Records timings; gates on nothing.
//
//   TSX_TSCONFIG_PATH=tsconfig.runtime.json node --import tsx scripts/render-report-benchmark.mjs
// Options (environment):
//   PAGES_RENDER_REPORT_SAMPLES  timed samples per case (default 31, minimum 15)
//   PAGES_RENDER_REPORT_WARMUP   untimed samples first (default 5)
//
// Documents, each a render page as a browser serializes it, about 100 KiB,
// 1 MiB and 5 MiB:
//   report last   Page content, then the page's own report as the body's
//                 last element
//   forged tags   Page content that is nothing but report start tags in one
//                 attribute order, in a style's raw text, then the real
//                 report: the other order's search runs the whole document
//   near misses   Page content that is both orders' start tags short of their
//                 `>`, so every search position matches all but the last
//                 character, then the real report
// Cases:
//   renderReportIn and rootRenderState on each document; rootRenderState on a
//   root start tag and on a prologue of comments that fill its 64 KiB bound;
//   parseRenderReport on the largest report RENDER_REPORT_LIMITS allows, and
//   renderReportIn on a document that holds it; classifySnapshot on a 12 MiB
//   answer whose picture is a 5 MiB PNG, with the base64 decode, and the
//   JSON.parse of that answer's text, which the transport runs first.
// Writes test-results/render-report-benchmark.json (every sample) and prints
// median and p95 milliseconds, and each document case's time per MiB.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  RENDER_REPORT_ID,
  RENDER_REPORT_LIMITS,
  parseRenderReport,
  renderReportIn,
  rootRenderState,
} from "../shared/render-report.ts";
import { ANSWER_MAX_BYTES, RENDER_IMAGE_MAX_BYTES, classifySnapshot } from "../worker/renderer.ts";

const pages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLES = Number(process.env.PAGES_RENDER_REPORT_SAMPLES || 31);
const WARMUP = Number(process.env.PAGES_RENDER_REPORT_WARMUP || 5);
assert.ok(
  Number.isInteger(SAMPLES) && SAMPLES >= 15,
  "PAGES_RENDER_REPORT_SAMPLES must be at least 15",
);
const output = path.join(pages, "test-results");
mkdirSync(output, { recursive: true });

const KiB = 1024;
const MiB = 1024 * KiB;
const PAGE = "11111111-1111-4111-8111-111111111111";
const EXPECTED = { pageId: PAGE, viewId: null, theme: "light" };
const TAG = `<script type="application/json" id="${RENDER_REPORT_ID}">`;
/** The report as render-page.ts writeReport writes it. */
const reportElement = (report) =>
  `${TAG}${JSON.stringify(report).replace(/</g, "\\u003c")}</script>`;
const report = (fields = {}) => ({
  version: 1,
  state: "settled",
  page_id: PAGE,
  view_id: null,
  theme: "light",
  error: null,
  widgets: Array.from({ length: 20 }, (_, i) => ({
    kind: "view",
    id: `view-${i}`,
    state: "drawn",
    message: "",
    height: 320,
  })),
  document: { width: 1280, height: 24000 },
  ...fields,
});
const HEAD =
  '<!DOCTYPE html><html lang="en" data-render-state="settled" data-theme="light">' +
  '<head><meta charset="utf-8"><title>Page</title>' +
  '<script type="module" src="/assets/main.js"></script></head><body><div id="root">' +
  '<main class="workspace document render-page"><article>';
const TAIL = "</article></main></div>";
/** `unit` repeated to make the whole document about `bytes` long. */
function documentOf(bytes, unit, wrap = (filler) => filler, last = reportElement(report())) {
  const fixed = HEAD.length + TAIL.length + last.length + "</body></html>".length;
  const filler = unit.repeat(
    Math.max(0, Math.ceil((bytes - fixed - wrap("").length) / unit.length)),
  );
  return `${HEAD}${wrap(filler)}${TAIL}${last}</body></html>`;
}
const PARAGRAPH =
  '<p data-node="n">A paragraph of a Page, with <strong>marks</strong>, a <a href="https://example.com/">link</a> and &lt;escaped&gt; text.</p>';
const sizes = { "100 KiB": 100 * KiB, "1 MiB": MiB, "5 MiB": 5 * MiB };
const documents = {};
for (const [label, bytes] of Object.entries(sizes)) {
  documents[`report last, ${label}`] = documentOf(bytes, PARAGRAPH);
  documents[`forged tags, ${label}`] = documentOf(
    bytes,
    TAG,
    (filler) => `<style>${filler}</style>`,
  );
  documents[`near misses, ${label}`] = documentOf(
    bytes,
    `${TAG.slice(0, -1)} ${TAG.replace(/type="[^"]*" (id="[^"]*")/, '$1 type="application/json"').slice(0, -1)} `,
    (filler) => `<style>${filler}</style>`,
  );
}
for (const [name, html] of Object.entries(documents))
  assert.deepEqual(renderReportIn(html), report(), name);

/** The largest report the limits allow: every string at its bound, every
 * character one JSON escapes to six. */
const escaped = (n) => "\u0001".repeat(n);
const { id, message, widgetMessage, widgets } = RENDER_REPORT_LIMITS;
const largest = report({
  state: "failed",
  page_id: escaped(id),
  view_id: escaped(id),
  error: { code: escaped(id), message: escaped(message) },
  widgets: Array.from({ length: widgets }, () => ({
    kind: "dataframe",
    id: escaped(id),
    state: "blocked",
    message: escaped(widgetMessage),
    height: Number.MAX_VALUE,
  })),
  document: { width: Number.MAX_VALUE, height: Number.MAX_VALUE },
});
assert.deepEqual(parseRenderReport(largest), largest);
const largestHtml = documentOf(MiB, PARAGRAPH, undefined, reportElement(largest)).replace(
  'data-render-state="settled"',
  'data-render-state="failed"',
);
assert.deepEqual(renderReportIn(largestHtml), largest);

// The 64 KiB the root reader looks at, filled two ways.
const rootBound = 64 * KiB;
const longRootTag = `<html ${'lang="en" '.repeat((rootBound - 200) / 10)}data-render-state="settled"><body></body></html>`;
const commentPrologue = `${"<!---->".repeat(Math.floor((rootBound - 100) / 7))}<html data-render-state="settled"><body></body></html>`;
assert.equal(rootRenderState(longRootTag), "settled");
assert.equal(rootRenderState(commentPrologue), "settled");

// A 12 MiB answer: a 5 MiB PNG, base64, and the rest the page's HTML.
const png = new Uint8Array(RENDER_IMAGE_MAX_BYTES);
png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
for (let i = 8; i < png.length; i += 1) png[i] = (i * 2654435761) >>> 24;
const screenshot = Buffer.from(png).toString("base64");
const answerOf = (html) => JSON.stringify({ success: true, result: { screenshot, content: html } });
// JSON escapes the HTML's quotes, so size the HTML by its escaped length.
const escapedRatio = JSON.stringify(PARAGRAPH).length / PARAGRAPH.length;
const content = documentOf(
  (ANSWER_MAX_BYTES - answerOf("").length - 4 * KiB) / escapedRatio,
  PARAGRAPH,
);
const answerText = answerOf(content);
assert.ok(answerText.length <= ANSWER_MAX_BYTES, `${answerText.length}`);
assert.ok(answerText.length > ANSWER_MAX_BYTES - 256 * KiB, `${answerText.length}`);
const answer = JSON.parse(answerText);
const drawn = classifySnapshot(200, new Headers(), { read: "json", value: answer }, EXPECTED);
assert.equal(drawn.kind, "drawn");
assert.equal(drawn.image.length, RENDER_IMAGE_MAX_BYTES);

const cases = [];
for (const [name, html] of Object.entries(documents)) {
  cases.push({
    name: `renderReportIn, ${name}`,
    bytes: html.length,
    run: () => renderReportIn(html),
  });
  cases.push({
    name: `rootRenderState, ${name}`,
    bytes: html.length,
    run: () => rootRenderState(html),
  });
}
cases.push(
  { name: "rootRenderState, a 64 KiB root start tag", run: () => rootRenderState(longRootTag) },
  {
    name: "rootRenderState, 64 KiB of comments first",
    run: () => rootRenderState(commentPrologue),
  },
  { name: "parseRenderReport, the largest report", run: () => parseRenderReport(largest) },
  {
    name: `renderReportIn, the largest report (${(largestHtml.length / MiB).toFixed(1)} MiB)`,
    run: () => renderReportIn(largestHtml),
  },
  {
    name: `JSON.parse, a ${(answerText.length / MiB).toFixed(1)} MiB answer`,
    run: () => JSON.parse(answerText),
  },
  {
    name: `classifySnapshot, a ${(answerText.length / MiB).toFixed(1)} MiB answer with a 5 MiB PNG`,
    run: () => classifySnapshot(200, new Headers(), { read: "json", value: answer }, EXPECTED),
  },
);

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
};
const results = { node: process.version, samples: SAMPLES, warmup: WARMUP, results: [] };
for (const { name, bytes, run } of cases) {
  const samples = [];
  for (let i = -WARMUP; i < SAMPLES; i += 1) {
    const start = performance.now();
    run();
    const ms = performance.now() - start;
    if (i >= 0) samples.push(ms);
  }
  results.results.push({
    name,
    bytes: bytes ?? null,
    median: quantile(samples, 0.5),
    p95: quantile(samples, 0.95),
    samples,
  });
}
writeFileSync(
  path.join(output, "render-report-benchmark.json"),
  `${JSON.stringify(results, null, 2)}\n`,
);

const fmt = (n) => (n < 0.1 ? n.toFixed(4) : n.toFixed(2));
console.log(`node ${process.version}, ${SAMPLES} samples after ${WARMUP} warmups`);
console.log("\n| Case | Median ms | p95 ms | ms per MiB |");
console.log("| --- | ---: | ---: | ---: |");
for (const { name, bytes, median, p95 } of results.results)
  console.log(
    `| ${name} | ${fmt(median)} | ${fmt(p95)} | ${bytes ? fmt(median / (bytes / MiB)) : ""} |`,
  );
