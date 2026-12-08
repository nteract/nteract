// Properties of the active_nodes hint: the envelope fit, the changes one
// observation committed, and ActiveNodes against a reference model of
// commits, clocks and reads. The example tests are in active-nodes.test.mjs.
// Replay a failure with --test-name-pattern plus PAGES_FUZZ_SEED and
// PAGES_FUZZ_PATH.
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData } from "../model/page.ts";
import { nodeIds } from "../model/node-ids.ts";
import { nativeNodes } from "../model/read-changes.ts";
import { textPath } from "../model/richtext.ts";
import { setRichMarkdown } from "../model/richtext-page.ts";
import { fuzzParameters as parameters } from "../test/fuzz-parameters.mjs";
import {
  ActiveNodes,
  ACTIVE_NODE_LIMIT,
  ACTIVE_NODE_WINDOW_MS,
  fitActiveNodes,
  observedChanges,
} from "./active-nodes.ts";

const PREFIX = "aabbccdd";

/** Run `body(keep)` and free the memory of every document passed to `keep`
 * once afterwards. Versions of one document share a backend, so keeping
 * each version as it is made frees each backend once. */
function owning(body) {
  const backends = new Set();
  try {
    return body((doc) => {
      backends.add(A.getBackend(doc));
      return doc;
    });
  } finally {
    for (const backend of backends) backend.free();
  }
}
const AUTHOR = "aabb0011";

// fitActiveNodes

const bytes = (body) => Buffer.byteLength(JSON.stringify(body));
const entry = fc.record(
  {
    node_id: fc.stringMatching(/^[0-9]{1,4}@[0-9a-f]{8}$/),
    seconds_since_edit: fc.nat(29),
    author_kind: fc.constantFrom("human", "agent"),
  },
  { noNullPrototype: true },
);
const body = fc
  .record(
    {
      markdown: fc.string({ unit: "grapheme", maxLength: 200 }),
      revision: fc.option(fc.stringMatching(/^r[0-9a-f]{1,16}$/), { nil: undefined }),
      // Bodies never carry an empty list: ActiveNodes omits the field instead.
      active_nodes: fc.option(fc.array(entry, { minLength: 1, maxLength: 40 }), { nil: undefined }),
      active_nodes_truncated: fc.option(fc.constant(true), { nil: undefined }),
    },
    { requiredKeys: ["markdown"], noNullPrototype: true },
  )
  .map((record) =>
    Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined)),
  );

test("fitActiveNodes keeps a prefix, flags exactly what it dropped and fits whenever the content does", () => {
  fc.assert(
    fc.property(body, fc.nat(), (input, slack) => {
      const budget = slack % (bytes(input) + 64);
      const fits = (candidate) => bytes(candidate) <= budget;
      const original = structuredClone(input);
      const nodes = input.active_nodes;
      const result = input;
      fitActiveNodes(result, fits);

      // The caller's array is copied, never shortened in place.
      if (nodes) assert.deepEqual(nodes, original.active_nodes);
      if (fits(original)) assert.deepEqual(result, original);
      const { active_nodes: _nodes, active_nodes_truncated: _flag, ...content } = original;
      assert.deepEqual(
        Object.fromEntries(
          Object.entries(result).filter(([key]) => !key.startsWith("active_nodes")),
        ),
        content,
      );
      if (fits(content)) assert.ok(fits(result), "a read whose content fits still fits");

      const kept = result.active_nodes ?? [];
      assert.notEqual(result.active_nodes?.length, 0, "no empty list");
      assert.deepEqual(kept, (original.active_nodes ?? []).slice(0, kept.length));
      const dropped = (original.active_nodes?.length ?? 0) - kept.length;
      const flagged = dropped > 0 || original.active_nodes_truncated === true;
      assert.equal(
        result.active_nodes_truncated === true,
        flagged && fits({ ...result, active_nodes_truncated: true }),
      );
    }),
    { ...parameters, numRuns: Math.max(parameters.numRuns, 300) },
  );
});

// observedChanges

/** The hashes `heads` reaches, through `deps`. */
function reachable(graph, heads) {
  const seen = new Set();
  const queue = [...heads];
  while (queue.length) {
    const hash = queue.pop();
    if (seen.has(hash)) continue;
    seen.add(hash);
    queue.push(...graph.get(hash));
  }
  return seen;
}
const graphStep = fc.oneof(
  fc.record({ commit: fc.nat(3) }),
  fc.record({ merge: fc.tuple(fc.nat(3), fc.nat(3)) }),
);

test("observedChanges is the changes heads reaches and beforeHeads does not", () => {
  fc.assert(
    fc.property(
      fc.array(graphStep, { minLength: 1, maxLength: 24 }),
      fc.nat(),
      fc.nat(),
      fc.boolean(),
      (steps, pickHeads, pickBefore, asView) =>
        owning((keep) => {
          const root = keep(A.from({ n: 0 }, { actor: "00".repeat(16) }));
          const branches = [0, 1, 2, 3].map((i) =>
            keep(A.clone(root, { actor: String(i + 1).repeat(32) })),
          );
          // Every state a branch passes through, as an observation's heads.
          const snapshots = [A.getHeads(root)];
          steps.forEach((step, i) => {
            if ("commit" in step) {
              const b = step.commit;
              branches[b] = keep(
                A.change(branches[b], (d) => {
                  d[`k${i}`] = i;
                }),
              );
              snapshots.push(A.getHeads(branches[b]));
            } else {
              const [into, from] = step.merge;
              if (into === from) return;
              branches[into] = keep(A.merge(branches[into], branches[from]));
              snapshots.push(A.getHeads(branches[into]));
            }
          });
          // The host's document holds every change, including ones after the
          // observation's heads.
          let live = keep(A.clone(root));
          for (const branch of branches) live = keep(A.merge(live, branch));
          const graph = new Map(
            A.getAllChanges(live).map((bytes) => {
              const change = A.decodeChange(bytes);
              return [change.hash, change.deps];
            }),
          );
          const heads = snapshots[pickHeads % snapshots.length];
          const beforeHeads = snapshots[pickBefore % snapshots.length];
          const doc = asView ? A.view(live, heads) : live;
          const actual = observedChanges(doc, beforeHeads, heads).map((change) => change.hash);
          const expected = reachable(graph, heads);
          for (const hash of reachable(graph, beforeHeads)) expected.delete(hash);
          assert.equal(new Set(actual).size, actual.length, "each change once");
          assert.deepEqual(new Set(actual), expected);
        }),
    ),
    parameters,
  );
});

// Pages for the ActiveNodes and projection properties.

const paragraph = fc
  .tuple(fc.constantFrom("", "## "), fc.constantFrom("Alpha", "Beta", "Gamma", "Delta"), fc.nat(99))
  .map(([heading, word, n]) => `${heading}${word} ${n} words.`);
const pageShape = fc.array(fc.array(paragraph, { minLength: 1, maxLength: 4 }), {
  minLength: 1,
  maxLength: 2,
});

function pageOf(blocks) {
  return A.change(
    A.from(createPageData({ pageId: "active-properties", title: "Active" }), {
      actor: "01".repeat(16),
    }),
    (draft) => {
      blocks.forEach((paragraphs, i) => {
        draft.blocks[`b${i}`] = { position: new A.RawString(`a${i}`), richText: "" };
        setRichMarkdown(draft, `b${i}`, paragraphs.join("\n\n"));
      });
    },
  );
}

/** A writer's next commit. A tool change takes its own actor under the host
 * prefix and carries the tool's author; a maintenance change takes an actor
 * under the prefix with no author; a browser change takes any other actor. */
function writer(keep) {
  let count = 0;
  return (doc, kind) => {
    const suffix = (++count).toString(16).padStart(8, "0");
    // A fork keeps its source's author, and setting an author draws a new
    // actor: set this writer's author first, then its actor.
    const authored = keep(A.clone(doc));
    A.getBackend(authored).setAuthor(kind === "agent" ? AUTHOR : null);
    return keep(A.clone(authored, { actor: kind === "human" ? `11${suffix}` : PREFIX + suffix }));
  };
}

const kind = fc.constantFrom("human", "agent", "maintenance");
const target = fc.record({ block: fc.nat(), node: fc.nat() });
const edit = fc.oneof(
  fc.record({ op: fc.constant("splice"), kind, target }),
  fc.record({ op: fc.constant("insert"), kind, target }),
  fc.record({ op: fc.constant("delete"), kind, target }),
  fc.record({ op: fc.constant("replace"), kind, target }),
);

/** The live node ids of every block, by block. */
const liveIds = (doc) =>
  new Map(Object.keys(doc.blocks).map((block) => [block, nodeIds(doc, block).map(({ id }) => id)]));
function pick(doc, { block, node }) {
  const blocks = Object.keys(doc.blocks).sort();
  if (!blocks.length) return null;
  const key = blocks[block % blocks.length];
  const nodes = nodeIds(doc, key).filter(({ id }) => id);
  if (!nodes.length) return null;
  return { block: key, ...nodes[node % nodes.length] };
}
/** Apply one generated edit at `at` to `draft`. `replace_block` deletes the
 * block's map and writes a new one under the same key, at the same
 * position. */
function apply(draft, step, at) {
  if (step.op === "splice") return A.splice(draft, textPath(at.block), at.at + 1, 0, "x");
  if (step.op === "replace_block") {
    const position = draft.blocks[at.block].position;
    delete draft.blocks[at.block];
    draft.blocks[at.block] = { position, richText: "" };
    return setRichMarkdown(draft, at.block, "Fresh block.");
  }
  const operation = {
    insert: { op: "insert_markdown", after_node_id: at.id, markdown: "Inserted text." },
    delete: { op: "delete_node", node_id: at.id },
    replace: { op: "replace_nodes", node_id: at.id, markdown: "Replacement text." },
  }[step.op];
  applyPageOperation(draft, { operation: "edit_page", arguments: { operations: [operation] } });
}

// ActiveNodes against a reference model

const step = fc.oneof(
  { weight: 4, arbitrary: edit },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("concurrent"),
      kinds: fc.tuple(kind, kind),
      a: target,
      b: target,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      op: fc.constant("time"),
      dt: fc.constantFrom(-3_000, -1, 0, 0, 999, 1_000, 7_000, 29_999, 30_000, 45_000),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("read") }) },
);

/** The nodes one writer edited between two documents: those new at `after`,
 * plus the targets of in-place edits that survive. */
function edited(before, after, targets) {
  const old = new Set([...liveIds(before).values()].flat());
  const out = [];
  for (const [block, ids] of liveIds(after))
    for (const id of ids)
      if (id && (!old.has(id) || targets.some((t) => t.block === block && t.id === id)))
        out.push({ block, node_id: id });
  return out;
}

/** The reference: the latest edit time of each (kind, node), expired at
 * every call as ActiveNodes expires, reported for nodes still live. */
class Model {
  entries = new Map();
  pending = [];
  expire(now) {
    this.pending = this.pending.filter((event) => now - event.at < ACTIVE_NODE_WINDOW_MS);
    for (const [key, value] of this.entries)
      if (now - value.at >= ACTIVE_NODE_WINDOW_MS) this.entries.delete(key);
  }
  commit(now, edits) {
    this.expire(now);
    this.pending.push({ at: now, edits });
  }
  read(now, doc) {
    this.expire(now);
    for (const { at, edits } of this.pending)
      for (const { kind, block, node_id } of edits) {
        const key = `${kind}:${node_id}`;
        const prior = this.entries.get(key);
        if (!prior || prior.at <= at) this.entries.set(key, { kind, block, node_id, at });
      }
    this.pending = [];
    const live = liveIds(doc);
    return [...this.entries.values()]
      .filter(({ block, node_id }) => live.get(block)?.includes(node_id))
      .sort(
        (a, b) => b.at - a.at || a.node_id.localeCompare(b.node_id) || a.kind.localeCompare(b.kind),
      )
      .map(({ node_id, kind, at }) => ({
        node_id,
        seconds_since_edit: Math.max(0, Math.floor((now - at) / 1000)),
        author_kind: kind,
      }));
  }
}

test("ActiveNodes reports what a reference model of commits, clocks and reads expects", () => {
  fc.assert(
    fc.property(pageShape, fc.array(step, { minLength: 1, maxLength: 20 }), (shape, steps) =>
      owning((keep) => {
        let now = 100_000;
        let peak = now;
        let doc = keep(pageOf(shape));
        const next = writer(keep);
        const activity = new ActiveNodes(() => now);
        const model = new Model();
        const observe = (after, edits) => {
          const before = A.getHeads(doc);
          const heads = A.getHeads(after);
          activity.changed(heads, before, A.diff(after, before, heads), PREFIX);
          model.commit(now, edits);
          doc = after;
        };
        const check = () => {
          const expected = model.read(now, doc);
          const actual = activity.read(doc);
          assert.notEqual(actual.active_nodes?.length, 0, "no empty list");
          const reported = actual.active_nodes ?? [];
          const times = new Map(expected.map((e) => [`${e.author_kind}:${e.node_id}`, e]));
          for (const e of reported) {
            const model = times.get(`${e.author_kind}:${e.node_id}`);
            assert.ok(model, `reported but not edited in the window: ${JSON.stringify(e)}`);
            assert.ok(e.seconds_since_edit >= 0);
            assert.equal(e.seconds_since_edit, model.seconds_since_edit);
          }
          // Newest first: reported entries keep the model's order.
          const order = expected.map((e) => `${e.author_kind}:${e.node_id}`);
          const positions = reported.map((e) => order.indexOf(`${e.author_kind}:${e.node_id}`));
          assert.deepEqual(
            positions,
            positions.toSorted((a, b) => a - b),
          );
          if (!actual.active_nodes_truncated) assert.deepEqual(reported, expected);
          else assert.ok(reported.length <= ACTIVE_NODE_LIMIT);
        };
        for (const s of steps) {
          if (s.op === "time") peak = Math.max(peak, (now += s.dt));
          else if (s.op === "read") check();
          else if (s.op === "concurrent") {
            const a = pick(doc, s.a);
            const b = pick(doc, s.b);
            if (!a || !b) continue;
            const left = A.change(next(doc, s.kinds[0]), (d) => apply(d, { op: "splice" }, a));
            const right = A.change(next(doc, s.kinds[1]), (d) => apply(d, { op: "splice" }, b));
            const merged = keep(A.merge(keep(A.clone(left)), right));
            const edits = [
              [s.kinds[0], a],
              [s.kinds[1], b],
            ]
              .filter(([k]) => k !== "maintenance")
              .map(([k, t]) => ({ kind: k, block: t.block, node_id: t.id }));
            observe(merged, edits);
          } else {
            const at = pick(doc, s.target);
            if (!at) continue;
            let after;
            try {
              // next() keeps the fork; A.change makes a version of it.
              after = A.change(next(doc, s.kind), (d) => apply(d, s, at));
            } catch {
              continue; // A refused edit commits nothing.
            }
            const edits =
              s.kind === "maintenance"
                ? []
                : edited(doc, after, s.op === "splice" ? [at] : []).map((e) => ({
                    ...e,
                    kind: s.kind,
                  }));
            observe(after, edits);
          }
        }
        check();
        // The window always closes.
        now = peak + ACTIVE_NODE_WINDOW_MS;
        assert.deepEqual(activity.read(doc).active_nodes, undefined);
      }),
    ),
    { ...parameters, numRuns: Math.max(parameters.numRuns, 150) },
  );
});

// Historical projections: a view against a document loaded at the same heads

/** A document holding exactly the changes `heads` reaches in `doc`. */
function loadAt(doc, heads) {
  const changes = new Map(
    A.getAllChanges(doc)
      .map((bytes) => [A.decodeChange(bytes), bytes])
      .map(([c, b]) => [c.hash, [c, b]]),
  );
  const graph = new Map([...changes].map(([hash, [change]]) => [hash, change.deps]));
  const wanted = reachable(graph, heads);
  const [loaded] = A.applyChanges(
    A.init(),
    [...changes.values()].filter(([change]) => wanted.has(change.hash)).map(([, bytes]) => bytes),
  );
  return loaded;
}
/** What the hint compares in a projection: each node's key, id and
 * fingerprint. */
const projected = (doc, block) =>
  nativeNodes(doc, block, [])?.map(({ key, node_id, fingerprint }) => ({
    key,
    node_id,
    fingerprint,
  })) ?? null;

/** Commit `steps` to a generated page, then compare, for every commit, the
 * projections the hint reads at the commit's heads and at the heads before
 * it, through views of the final document shaped as ActiveNodes shapes them,
 * against documents loaded at those heads. */
function viewsMatchLoadedDocuments(shape, steps) {
  owning((keep) => {
    let doc = keep(pageOf(shape));
    const next = writer(keep);
    const commits = [];
    for (const s of steps) {
      const at = pick(doc, s.target);
      if (!at) continue;
      const before = A.getHeads(doc);
      try {
        doc = A.change(next(doc, "human"), (d) => apply(d, s, at));
      } catch {
        continue;
      }
      commits.push({ before, heads: A.getHeads(doc) });
    }
    for (const { before, heads } of commits) {
      // ActiveNodes reads an observation through a view of the live document
      // at its heads, and the state before it through a view of that view.
      const after = A.view(doc, heads);
      for (const [view, at] of [
        [after, heads],
        [A.view(after, before), before],
      ]) {
        const loaded = keep(loadAt(doc, at));
        assert.deepEqual(Object.keys(view.blocks).sort(), Object.keys(loaded.blocks).sort());
        for (const block of Object.keys(loaded.blocks))
          assert.deepEqual(projected(view, block), projected(loaded, block), block);
      }
    }
  });
}
const nodeEdit = fc.record({
  op: fc.constantFrom("splice", "insert", "delete", "replace"),
  target,
});

test("a historical view projects node edits, inserts, deletes and replace_nodes as a loaded document does", () => {
  fc.assert(
    fc.property(pageShape, fc.array(nodeEdit, { minLength: 1, maxLength: 8 }), (shape, steps) =>
      viewsMatchLoadedDocuments(shape, steps),
    ),
    parameters,
  );
});

// In the pinned SDK a rich-text path on a view resolves its map keys against
// the live document before applying the view's heads (model/read-changes.ts,
// `historical`). Once a block's map is replaced under the same key, a view at
// heads before the replacement reads the new text object, which does not
// exist there: nativeNodes answers null and ActiveNodes drops the edit.
test(
  "a historical view projects a block replaced under the same key as a loaded document does",
  { todo: "ActiveNodes projects views; a replaced block's history needs an owned fork" },
  () => {
    fc.assert(
      fc.property(
        pageShape,
        fc.array(fc.oneof(nodeEdit, fc.record({ op: fc.constant("replace_block"), target })), {
          minLength: 1,
          maxLength: 8,
        }),
        (shape, steps) => viewsMatchLoadedDocuments(shape, steps),
      ),
      { ...parameters, endOnFailure: true },
    );
  },
);
