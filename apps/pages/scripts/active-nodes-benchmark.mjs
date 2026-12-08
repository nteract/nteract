// The active_nodes hint (worker/active-nodes.ts) in Node: what the Page
// host's change listener pays per commit in ActiveNodes.changed (and for one
// commit of 10,000 patches into a block at its mark cap), what a
// read_page or read_page_changes pays in ActiveNodes.read with a full window
// of pending commits, one block's live node lookup (nodeIds, which a read
// runs once per block with activity), what fitting the hint into a full
// envelope costs, and the heap ActiveNodes holds at its caps. No Durable
// Object, storage or sync. Records timings on this machine, which is faster
// than the Workers host; compare cases and revisions, not absolute times.
// Gates on nothing.
//
// Run from apps/pages:
//   TSX_TSCONFIG_PATH=tsconfig.runtime.json node --expose-gc --import tsx scripts/active-nodes-benchmark.mjs
// Options (environment):
//   PAGES_ACTIVE_SIZES          comma-separated node counts (default 100,1000,10000)
//   PAGES_ACTIVE_COMMIT_SAMPLES timed changed() calls per case (default 1000)
//   PAGES_ACTIVE_READ_SAMPLES   most timed reads per case (default 5)
//   PAGES_ACTIVE_READ_SECONDS   reads stop sampling a case after this many
//                               seconds, after at least one (default 30)
//   PAGES_ACTIVE_ONE_BLOCK_READ_MAX  largest one-block page whose reads run
//                               (default 10000)
//   PAGES_ACTIVE_MIXED_MAX      largest page whose mixed-writer reads run
//                               (default 10000)
//
// Fixtures: N one-line paragraphs, in blocks of 100 paragraphs ("blocks")
// and in one block ("one block"). Commits:
//   one node  a browser's splice in one paragraph, as typing makes
//   wide      a browser's splice in each of min(N, 200) paragraphs spread
//             over the document, as a bulk edit or paste makes
//   mixed     one publication of two concurrent one-node splices, a
//             browser's and a tool's (an actor under the host prefix, with
//             an author), as a repaired publication carries them; the read
//             places each writer's ops on the live document
// changed() is timed at the pending cap and under it. A read meets the last
// ACTIVE_NODE_LIMIT commits pending, then a second read meets none and only
// validates what the first retained. The read budget (READ_UNITS in
// worker/active-nodes.ts) and the mark caps (worker/active-marks.ts) can end
// a read with active_nodes_truncated: the note after each read says how
// many entries it kept and whether it was cut short. A wide window holds
// more marks than the total cap, so it meets the caps.
// Writes test-results/active-nodes-benchmark.json (every sample) and prints
// median and p95 in microseconds.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import * as A from "@automerge/automerge";
import { createPageData } from "../model/page.ts";
import { nodeIds } from "../model/node-ids.ts";
import { textPath } from "../model/richtext.ts";
import { setRichMarkdown } from "../model/richtext-page.ts";
import { ActiveNodes, ACTIVE_NODE_LIMIT, fitActiveNodes } from "../worker/active-nodes.ts";

const pages = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SIZES = (process.env.PAGES_ACTIVE_SIZES || "100,1000,10000").split(",").map(Number);
const COMMIT_SAMPLES = Number(process.env.PAGES_ACTIVE_COMMIT_SAMPLES || 1000);
const READ_SAMPLES = Number(process.env.PAGES_ACTIVE_READ_SAMPLES || 5);
const READ_SECONDS = Number(process.env.PAGES_ACTIVE_READ_SECONDS || 30);
const ONE_BLOCK_READ_MAX = Number(process.env.PAGES_ACTIVE_ONE_BLOCK_READ_MAX || 10000);
const MIXED_MAX = Number(process.env.PAGES_ACTIVE_MIXED_MAX || 10000);
for (const n of [
  ...SIZES,
  COMMIT_SAMPLES,
  READ_SAMPLES,
  READ_SECONDS,
  ONE_BLOCK_READ_MAX,
  MIXED_MAX,
])
  assert.ok(Number.isInteger(n) && n >= 1, "sizes and sample counts must be positive integers");
assert.equal(typeof globalThis.gc, "function", "run with node --expose-gc");

const PREFIX = "aabbccdd";
const PER_BLOCK = 100;
const WIDE = 200;
const blockKey = (i) => `b${String(i).padStart(4, "0")}`;

function pageOf(nodes, perBlock) {
  return A.change(
    A.from(createPageData({ pageId: "active-benchmark", title: "Benchmark" }), {
      actor: "01".repeat(16),
    }),
    (draft) => {
      for (let b = 0; b * perBlock < nodes; b++) {
        const count = Math.min(perBlock, nodes - b * perBlock);
        const key = blockKey(b);
        draft.blocks[key] = {
          position: new A.RawString(`a${String(b).padStart(4, "0")}`),
          richText: "",
        };
        setRichMarkdown(
          draft,
          key,
          Array.from({ length: count }, (_, i) => `Paragraph ${b}.${i} says one thing.`).join(
            "\n\n",
          ),
        );
      }
    },
  );
}

/** Every paragraph's block and start, in document order. */
function paragraphs(doc) {
  return Object.keys(doc.blocks)
    .sort()
    .flatMap((block) => nodeIds(doc, block).map(({ at }) => ({ block, at })));
}

/** `count` commits by one browser actor, each splicing one character into
 * `width` paragraphs spread over the document. Splices go back to front so
 * earlier offsets stay valid. */
function commits(base, count, width) {
  let doc = A.clone(base, { actor: "11223344" });
  const targets = paragraphs(doc);
  const step = targets.length / width;
  const out = [];
  for (let c = 0; c < count; c++) {
    const chosen = new Set(
      Array.from({ length: width }, (_, k) => (Math.floor(k * step) + c) % targets.length),
    );
    const before = A.getHeads(doc);
    doc = A.change(doc, (draft) => {
      for (const k of [...chosen].sort((a, b) => b - a))
        A.splice(draft, textPath(targets[k].block), targets[k].at + 1, 0, "x");
    });
    // Each splice moves the later paragraphs of its block on by one.
    let shift = 0;
    targets.forEach((target, k) => {
      if (k && target.block !== targets[k - 1].block) shift = 0;
      target.at += shift;
      if (chosen.has(k)) shift++;
    });
    const heads = A.getHeads(doc);
    out.push({ heads, before, patches: A.diff(doc, before, heads) });
  }
  return { doc, commits: out };
}

/** `count` publications, each the merge of a browser's splice and a tool's
 * splice, made concurrently on the same document, in two paragraphs spread
 * over it. A tool change takes its own actor under the host prefix after the
 * tool's author is set, as the host writes it. */
function mixedCommits(base, count) {
  let doc = A.clone(base, { actor: "11223344" });
  const total = paragraphs(doc).length;
  const step = total / (2 * count);
  const splice = (from, actor, k, author) => {
    const { block, at } = paragraphs(from)[Math.floor(k * step) % total];
    const writer = A.clone(author ? A.clone(from, { author }) : from, { actor });
    return A.change(writer, (draft) => A.splice(draft, textPath(block), at + 1, 0, "x"));
  };
  const out = [];
  for (let c = 0; c < count; c++) {
    const before = A.getHeads(doc);
    const human = splice(doc, `22${c.toString(16).padStart(6, "0")}`, 2 * c);
    const tool = splice(doc, PREFIX + c.toString(16).padStart(8, "0"), 2 * c + 1, "aabb0011");
    doc = A.merge(human, tool);
    const heads = A.getHeads(doc);
    out.push({ heads, before, patches: A.diff(doc, before, heads) });
  }
  return { doc, commits: out };
}

/** Time reads of `doc` with `window` pending, then again with none. */
function timeReads(doc, window, now) {
  const first = [];
  const second = [];
  let result;
  const started = performance.now();
  while (
    first.length < READ_SAMPLES &&
    (!first.length || performance.now() - started < READ_SECONDS * 1000)
  ) {
    const reader = new ActiveNodes(() => now);
    for (const c of window) reader.changed(c.heads, c.before, c.patches, PREFIX);
    let start = performance.now();
    result = reader.read(doc);
    first.push(performance.now() - start);
    start = performance.now();
    reader.read(doc);
    second.push(performance.now() - start);
  }
  const kinds = new Set(result.active_nodes?.map((entry) => entry.author_kind));
  const note = `${first.length} samples, ${result.active_nodes?.length ?? 0} entries (${[...kinds].join(", ") || "none"})${result.active_nodes_truncated ? ", truncated" : ""}`;
  return { first, second, note };
}

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
};
const report = { node: process.version, results: [], memory: [] };
function record(row) {
  const us = (ms) => (ms * 1000).toFixed(1).padStart(10);
  row.median_us = quantile(row.samples, 0.5) * 1000;
  row.p95_us = quantile(row.samples, 0.95) * 1000;
  report.results.push(row);
  console.log(
    `${row.case.padEnd(30)} ${row.fixture.padEnd(21)} median ${us(row.median_us / 1000)} us  p95 ${us(row.p95_us / 1000)} us${row.note ? `  ${row.note}` : ""}`,
  );
}

for (const size of SIZES) {
  for (const [layout, perBlock] of [
    ["blocks", PER_BLOCK],
    ["one block", size],
  ]) {
    if (layout === "one block" && size <= PER_BLOCK) continue;
    const fixture = `${size} nodes, ${layout}`;
    const base = pageOf(size, perBlock);
    for (const [shape, width] of [
      ["one node", 1],
      ["wide", Math.min(size, WIDE)],
    ]) {
      const { doc, commits: window } = commits(base, ACTIVE_NODE_LIMIT, width);
      const now = 100_000;

      // changed(): the listener's per-commit cost, at the pending cap. The
      // window replays; an untimed passed() joins its end to its start, so
      // the heads chain holds and the marks stay at their caps.
      const activity = new ActiveNodes(() => now);
      for (const c of window) activity.changed(c.heads, c.before, c.patches, PREFIX);
      const commitSamples = [];
      let last = window.at(-1).heads;
      for (let i = 0; i < COMMIT_SAMPLES; i++) {
        const c = window[i % window.length];
        if (last !== c.before) activity.passed?.(c.before, last);
        const start = performance.now();
        activity.changed(c.heads, c.before, c.patches, PREFIX);
        commitSamples.push(performance.now() - start);
        last = c.heads;
      }
      record({
        case: `changed, ${shape}`,
        fixture,
        note: `${window[0].patches.length} patches, at the pending cap, ${activity.marks.size} marks held`,
        samples: commitSamples,
      });
      // Under the cap: a new ActiveNodes every ACTIVE_NODE_LIMIT calls, so
      // no call evicts a pending commit.
      const underCap = [];
      let fresh;
      for (let i = 0; i < COMMIT_SAMPLES; i++) {
        if (i % ACTIVE_NODE_LIMIT === 0) fresh = new ActiveNodes(() => now);
        const c = window[i % window.length];
        const start = performance.now();
        fresh.changed(c.heads, c.before, c.patches, PREFIX);
        underCap.push(performance.now() - start);
      }
      record({ case: `changed, ${shape}, under cap`, fixture, samples: underCap });

      // read(): a full window pending, then a read with nothing pending.
      if (layout === "one block" && size > ONE_BLOCK_READ_MAX) {
        console.log(`read, ${shape}`.padEnd(31) + fixture.padEnd(22) + "skipped");
        A.free(doc);
        continue;
      }
      const { first, second, note } = timeReads(doc, window, now);
      record({
        case: `read, ${ACTIVE_NODE_LIMIT} ${shape} pending`,
        fixture,
        note,
        samples: first,
      });
      record({ case: `read again, ${shape}`, fixture, samples: second });
      A.free(doc);
    }
    if (layout === "blocks" && size <= MIXED_MAX) {
      const { doc, commits: window } = mixedCommits(base, ACTIVE_NODE_LIMIT);
      const { first, second, note } = timeReads(doc, window, 100_000);
      record({ case: `read, ${ACTIVE_NODE_LIMIT} mixed pending`, fixture, note, samples: first });
      record({ case: "read again, mixed", fixture, samples: second });
      A.free(doc);
    }
    A.free(base);
  }
}

// One block's live node lookup (nodeIds), which a read runs once per block
// with activity. Five samples each, after one untimed warm-up.
for (const size of [100, 1000, 10000]) {
  const doc = pageOf(size, size);
  const block = blockKey(0);
  nodeIds(doc, block);
  const samples = Array.from({ length: 5 }, () => {
    const start = performance.now();
    nodeIds(doc, block);
    return performance.now() - start;
  });
  record({ case: "nodeIds, live", fixture: `${size} nodes, one block`, samples });
  A.free(doc);
}

// changed() for one commit of 10,000 spaced one-character splices into a
// block already holding its cap of marks: the per-block edit limit
// (worker/active-marks.ts) bounds the work. Patches only, no document.
{
  const splice = (at) => ({ action: "splice", path: ["blocks", "b", "richText", at], value: "x" });
  const burst = Array.from({ length: 10_000 }, (_, i) => splice(i * 3));
  const samples = [];
  let note;
  for (let sample = 0; sample < 20; sample++) {
    const activity = new ActiveNodes(() => 100_000);
    // 32 commits of four spaced splices: 128 marks, the block's cap.
    for (let c = 0; c < ACTIVE_NODE_LIMIT; c++)
      activity.changed(
        [`h${c + 1}`],
        [`h${c}`],
        [0, 1, 2, 3].map((k) => splice(40_000 + (c * 4 + k) * 10)),
        PREFIX,
      );
    const held = activity.marks.size;
    const start = performance.now();
    activity.changed(["burst"], [`h${ACTIVE_NODE_LIMIT}`], burst, PREFIX);
    samples.push(performance.now() - start);
    note = `${held} marks held before, ${activity.marks.size} after`;
  }
  record({ case: "changed, 10,000 patches", fixture: "one block at its mark cap", note, samples });
}

// fitActiveNodes on an envelope at read_page's largest max_bytes, with the
// host's fits (one JSON.stringify of the body per call). "drops all" has room
// for the content only, so every entry and the flag give way.
{
  const maxBytes = 262_144;
  const entries = Array.from({ length: ACTIVE_NODE_LIMIT }, (_, i) => ({
    node_id: `${100 + i}@${"ab".repeat(16)}`,
    seconds_since_edit: i % 30,
    author_kind: i % 2 ? "agent" : "human",
  }));
  const bytes = (value) => Buffer.byteLength(JSON.stringify(value));
  const content = { markdown: "x".repeat(maxBytes - 4096) };
  for (const [name, budget] of [
    ["fits", maxBytes],
    ["drops all", bytes(content) + 512],
  ]) {
    const samples = [];
    let calls = 0;
    for (let i = 0; i < READ_SAMPLES * 5; i++) {
      const body = { ...content, active_nodes: entries };
      calls = 0;
      const start = performance.now();
      fitActiveNodes(body, (value) => (calls++, bytes(value) + 512 <= budget));
      samples.push(performance.now() - start);
    }
    record({
      case: `fit, ${name}`,
      fixture: "256 KB envelope",
      note: `${calls} fits calls`,
      samples,
    });
  }
}

// Heap held by ActiveNodes: its pending observations and marks at the
// pending and mark caps, and its retained edits at the retained cap after a
// read. Measured over many copies, each with its own strings, so shared
// strings do not hide the cost. ActiveNodes holds no Automerge document, so
// it holds no WebAssembly memory.
{
  const base = pageOf(WIDE, PER_BLOCK);
  const { doc, commits: window } = commits(base, ACTIVE_NODE_LIMIT, WIDE);
  const copy = (heads) => heads.map((head) => Buffer.from(head).toString());
  const COPIES = 200;
  const measure = (label, build) => {
    globalThis.gc();
    const heapBefore = process.memoryUsage().heapUsed;
    const held = Array.from({ length: COPIES }, build);
    globalThis.gc();
    const perCopy = (process.memoryUsage().heapUsed - heapBefore) / held.length;
    report.memory.push({ label, bytes: Math.round(perCopy) });
    console.log(`${label.padEnd(50)} ${(perCopy / 1024).toFixed(1).padStart(8)} KiB`);
    return held;
  };
  const pending = () => {
    const activity = new ActiveNodes(() => 100_000);
    for (const c of window) activity.changed(copy(c.heads), copy(c.before), c.patches, PREFIX);
    return activity;
  };
  measure(
    `ActiveNodes, ${ACTIVE_NODE_LIMIT} wide commits pending (${pending().marks.size} marks)`,
    pending,
  );
  const reader = pending();
  reader.read(doc);
  // `edits` is ActiveNodes' private map of retained edits.
  const edits = reader.edits;
  measure(`retained edits (${edits.size} entries)`, () => structuredClone(edits));
  A.free(doc);
  A.free(base);
}

const output = path.join(pages, "test-results");
mkdirSync(output, { recursive: true });
writeFileSync(path.join(output, "active-nodes-benchmark.json"), JSON.stringify(report, null, 2));
