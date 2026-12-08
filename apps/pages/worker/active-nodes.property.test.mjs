// Properties of the active_nodes hint: the envelope fit, the changes one
// observation committed, the position transform against Automerge cursors,
// and ActiveNodes against a reference model of commits, clocks and reads.
// The example tests are in active-nodes.test.mjs.
// Replay a failure with --test-name-pattern plus PAGES_FUZZ_SEED and
// PAGES_FUZZ_PATH.
import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData } from "../model/page.ts";
import { nodeIds } from "../model/node-ids.ts";
import { textPath } from "../model/richtext.ts";
import { blockMarkdown, setRichMarkdown } from "../model/richtext-page.ts";
import { fuzzParameters as parameters } from "../test/fuzz-parameters.mjs";
import { afterDelete, afterInsert, textEdits } from "./active-marks.ts";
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
  // How many runs reached each outcome, so the test fails if the generator
  // stops producing one.
  const reached = { unchanged: 0, someKept: 0, flagKept: 0, flagDropped: 0 };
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
      if (fits(original)) reached.unchanged++;
      else if (kept.length && dropped) reached.someKept++;
      else if (!kept.length && result.active_nodes_truncated) reached.flagKept++;
      else if (!kept.length && flagged) reached.flagDropped++;
    }),
    { ...parameters, numRuns: Math.max(parameters.numRuns, 300) },
  );
  for (const [outcome, count] of Object.entries(reached))
    assert.ok(count > 0, `${outcome}: ${JSON.stringify(reached)}`);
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
  // How many runs observed heads with a merge in their history, and a
  // beforeHeads on a concurrent branch (not an ancestor of heads).
  const reached = { merge: 0, concurrent: 0 };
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
          const prior = reachable(graph, beforeHeads);
          if (heads.length > 1 || [...expected].some((hash) => graph.get(hash).length > 1))
            reached.merge++;
          if ([...prior].some((hash) => !expected.has(hash))) reached.concurrent++;
          for (const hash of prior) expected.delete(hash);
          assert.equal(new Set(actual).size, actual.length, "each change once");
          assert.deepEqual(new Set(actual), expected);
        }),
    ),
    parameters,
  );
  for (const [outcome, count] of Object.entries(reached))
    assert.ok(count > 0, `${outcome}: ${JSON.stringify(reached)}`);
});

// The position transform against Automerge cursors

const TEXT = ["blocks", "b", "richText"];
const textOp = fc.oneof(
  fc.record({ op: fc.constant("insert"), at: fc.nat(), text: fc.constantFrom("x", "yz", "uvw") }),
  fc.record({ op: fc.constant("delete"), at: fc.nat(), length: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ op: fc.constant("format"), at: fc.nat(), length: fc.integer({ min: 1, max: 6 }) }),
  fc.record({ op: fc.constant("split"), at: fc.nat() }),
);
const markSpec = fc.record({
  gap: fc.boolean(),
  at: fc.nat(),
  length: fc.integer({ min: 1, max: 8 }),
});

/** Apply one generated op inside the sentinels at either end of the text,
 * which no op deletes, so every character has a surviving one on each side:
 * a cursor at index 0 can't tell a deleted character from a live one.
 * Inserts and splits also reach index 0, before the first sentinel. */
function applyTextOp(draft, op) {
  const text = draft.blocks.b.richText;
  if (op.op === "insert") return A.splice(draft, TEXT, op.at % text.length, 0, op.text);
  if (op.op === "split")
    return A.splitBlock(draft, TEXT, op.at % text.length, {
      type: "paragraph",
      parents: [],
      attrs: {},
    });
  const low = text.indexOf("<") + 1;
  const high = text.indexOf(">");
  if (high <= low) return;
  const at = low + (op.at % (high - low));
  const span = Math.min(op.length, high - at);
  if (span < 1) return;
  if (op.op === "delete") return A.splice(draft, TEXT, at, span);
  A.mark(draft, TEXT, { start: at, end: at + span, expand: "none" }, "bold", true);
}

/** `mark` moved through one commit's patches, as EditMarks moves it, or
 * null once a deletion loses it. */
function moved(mark, patches) {
  if (!mark) return null;
  const next = { ...mark };
  for (const edit of patches.flatMap(textEdits))
    if (edit.type === "insert") afterInsert(next, edit.at, edit.length);
    else if (edit.type === "delete" && !afterDelete(next, edit.at, edit.length)) return null;
  return next;
}

/**
 * Each character of the text when a mark was made, as a cursor that
 * resolves to the previous and the next surviving character once it is
 * deleted. A character survives while the two agree.
 */
function anchors(doc) {
  return Array.from({ length: doc.blocks.b.richText.length }, (_, i) => ({
    before: A.getCursor(doc, TEXT, i, "before"),
    after: A.getCursor(doc, TEXT, i, "after"),
  }));
}
const resolve = (doc, anchor) => ({
  before: A.getCursorPosition(doc, TEXT, anchor.before),
  after: A.getCursorPosition(doc, TEXT, anchor.after),
});

/** Where a mark boundary that follows the character `index` (its end, or a
 * gap: `side` "before") or precedes it (its start: `side` "after") must be.
 * Exactly beside the character while it survives. Once it is deleted,
 * between the surviving characters that were on either side of it: the
 * transform keeps a gap left of text inserted where the deletion was, while
 * a cursor at a deleted character resolves right of it. */
function expectedBoundary(doc, chars, index, side) {
  const own = resolve(doc, chars[index]);
  if (own.before === own.after) return { exact: own.before + (side === "before" ? 1 : 0) };
  const survives = (i) => {
    const at = resolve(doc, chars[i]);
    return at.before === at.after ? at.before : null;
  };
  let low = index;
  while (survives(low) === null) low--;
  let high = index;
  while (survives(high) === null) high++;
  return { low: survives(low) + 1, high: survives(high) };
}

test("the position transform moves marks as Automerge cursors move", () => {
  const reached = {
    exact: 0,
    deleted: 0,
    gap: 0,
    collapsed: 0,
    lost: 0,
    multiPatch: 0,
    split: 0,
    origin: 0,
  };
  fc.assert(
    fc.property(
      fc.string({ minLength: 2, maxLength: 24, unit: fc.constantFrom("a", "b", "c", " ") }),
      fc.array(markSpec, { minLength: 1, maxLength: 5 }),
      fc.array(fc.array(textOp, { minLength: 1, maxLength: 3 }), { minLength: 1, maxLength: 8 }),
      (text, specs, commits) =>
        owning((keep) => {
          let doc = keep(A.from({ blocks: { b: { richText: `<${text}>` } } }));
          const chars = anchors(doc);
          const length = doc.blocks.b.richText.length;
          // Marks before the last sentinel: a range of characters, the
          // first sentinel's included, or a gap after a character.
          let marks = specs.map(({ gap, at, length: span }) => {
            const start = gap ? 1 + (at % (length - 1)) : at % (length - 1);
            const end = gap ? start : Math.min(length - 1, start + span);
            return { start, end, observation: 0 };
          });
          const origins = marks.map(({ start, end }) => ({ start, end }));
          for (const ops of commits) {
            const before = A.getHeads(doc);
            doc = keep(A.change(doc, (draft) => ops.forEach((op) => applyTextOp(draft, op))));
            const patches = A.diff(doc, before, A.getHeads(doc));
            if (patches.length > 1) reached.multiPatch++;
            if (ops.some((op) => op.op === "split")) reached.split++;
            if (marks.some((mark) => mark?.start === 0)) reached.origin++;
            marks = marks.map((mark) => {
              const next = moved(mark, patches);
              if (mark && !next) reached.lost++;
              return next;
            });
            marks.forEach((mark, i) => {
              if (!mark) return;
              if (mark.collapsed) reached.collapsed++;
              const origin = origins[i];
              const check = (actual, expected, what) => {
                if ("exact" in expected) {
                  reached.exact++;
                  assert.equal(actual, expected.exact, what);
                } else {
                  reached.deleted++;
                  assert.ok(
                    expected.low <= actual && actual <= expected.high,
                    `${what}: ${actual} outside [${expected.low}, ${expected.high}]`,
                  );
                }
              };
              if (origin.start === origin.end) {
                reached.gap++;
                const at = expectedBoundary(doc, chars, origin.start - 1, "before");
                check(mark.start, at, "gap");
                assert.equal(mark.start, mark.end, "a gap stays a gap");
              } else {
                check(mark.start, expectedBoundary(doc, chars, origin.start, "after"), "start");
                check(mark.end, expectedBoundary(doc, chars, origin.end - 1, "before"), "end");
                assert.ok(mark.start <= mark.end);
              }
            });
          }
        }),
    ),
    { ...parameters, numRuns: Math.max(parameters.numRuns, 200) },
  );
  for (const [outcome, count] of Object.entries(reached))
    assert.ok(count > 0, `${outcome}: ${JSON.stringify(reached)}`);
});

// Pages for the ActiveNodes properties.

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
  fc.record({ op: fc.constant("append"), kind, target }),
  fc.record({ op: fc.constant("join"), kind, target }),
  fc.record({ op: fc.constant("insert"), kind, target }),
  fc.record({ op: fc.constant("delete"), kind, target }),
  fc.record({ op: fc.constant("replace"), kind, target }),
  fc.record({ op: fc.constant("replace_block"), kind, target }),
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
  // Typing at a node's end, before the next node's marker.
  if (step.op === "append") return A.splice(draft, textPath(at.block), at.end, 0, "x");
  // Deleting the next node's marker joins that node to this one.
  if (step.op === "join") {
    if (at.end >= draft.blocks[at.block].richText.length) throw Error("no node after");
    return A.splice(draft, textPath(at.block), at.end, 1);
  }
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

/** What one side of a concurrent publication does to its target node. */
const sideAction = fc.constantFrom("splice", "delete", "format", "marker");
const ORIGINAL = `@${"01".repeat(16)}`;
/** Marker edits `side` made, so the property can tell it reached them. */
let markerEdits = 0;
let formats = 0;

/** Apply one side's `action` at `at`, and answer how a read later tells
 * whether its ops can still be placed. `marker` changes the level of a
 * heading the page was made with: its ops act on a marker older than any
 * window, which is never placed. Where an action can't apply (no heading the
 * page was made with, or a node too short), the side splices instead. */
function side(draft, action, at) {
  const path = textPath(at.block);
  const text = A.getObjectId(draft.blocks[at.block], "richText");
  const sameText = (doc) => A.getObjectId(doc.blocks[at.block] ?? {}, "richText") === text;
  // Rewriting the block's Markdown round-trips its formatting too, which
  // touches other nodes: only a block with none changes the level alone.
  if (action === "marker" && at.id.endsWith(ORIGINAL) && !A.marks(draft, path).length) {
    const nodes = nodeIds(draft, at.block);
    const lines = blockMarkdown(draft.blocks[at.block]).split("\n\n");
    const index = nodes.findIndex(({ id }) => id === at.id);
    if (lines.length === nodes.length && /^#{2,3} /.test(lines[index])) {
      lines[index] = lines[index].startsWith("## ") ? `#${lines[index]}` : lines[index].slice(1);
      setRichMarkdown(draft, at.block, lines.join("\n\n"));
      markerEdits++;
      return () => false;
    }
  }
  // Deletes and formatting need a few characters of text in the node.
  const roomy = at.end - at.at >= 5;
  // A deletion is never placed: the character it names is gone.
  if (action === "delete" && roomy) {
    A.splice(draft, path, at.at + 2, 1);
    return () => false;
  }
  if (action === "format" && roomy) {
    // A span's ops name the characters before its start and at its end.
    const anchors = [at.at + 1, at.at + 3].map((i) => ({
      path,
      cursor: A.getCursor(draft, path, i),
    }));
    // A value of its own: formatting that changes nothing makes no patch.
    const value = `v${++formats}`;
    A.mark(draft, path, { start: at.at + 2, end: at.at + 4, expand: "none" }, "highlight", value);
    return (doc) => sameText(doc) && anchors.every((anchor) => survives(doc, anchor));
  }
  A.splice(draft, path, at.at + 1, 0, "x");
  const inserted = { path, cursor: A.getCursor(draft, path, at.at + 1) };
  return (doc) => survives(doc, inserted);
}

const step = fc.oneof(
  { weight: 4, arbitrary: edit },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("concurrent"),
      kinds: fc.tuple(kind, kind),
      actions: fc.tuple(sideAction, sideAction),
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

/** Whether the character `cursor` names is still in `doc`'s live text: the
 * cursor resolves to a position whose own cursor it is. */
function survives(doc, { path, cursor }) {
  try {
    return A.getCursor(doc, path, A.getCursorPosition(doc, path, cursor)) === cursor;
  } catch {
    return false;
  }
}

/** The node before `at` in its block at `doc`, or null. */
function previous(doc, at) {
  const nodes = nodeIds(doc, at.block);
  const index = nodes.findIndex(({ id }) => id === at.id);
  return index > 0 ? nodes[index - 1].id : null;
}

/** The node a step's gap lands on, as ActiveNodes reads positions: a
 * deletion (delete, replace) leaves a gap where the node began, and an
 * inserted marker (insert, replace) counts the gap before it, so the node
 * before that boundary reads as edited too. For insert that is the target
 * itself. Splices and block replacements leave no such gap. */
function boundaryNode(doc, step, at) {
  if (step.op === "insert") return at.id;
  if (step.op === "delete" || step.op === "replace") return previous(doc, at);
  return null;
}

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
 * every call as ActiveNodes expires, reported for nodes still live.
 * It repeats ActiveNodes for the expiry boundary (`>=` the window), the
 * floor and clamp of seconds_since_edit, the newest-first tie-break and the
 * liveness source (nodeIds). It is independent in what each commit edited
 * (the generated target and the ids new after the commit, not projection
 * positions), in which changes an observation owns, in attribution by
 * writer, and in the latest-time rule under a clock that stalls or goes
 * back.
 *
 * Two rules follow ActiveNodes on purpose, where a comparison of node
 * contents would differ. A step that deletes a node or inserts one also
 * marks the node before the boundary it leaves (boundaryNode). And in a
 * commit with two writers, one whose text is gone by the read can't be
 * placed, so it is credited with every node the commit edited: `later`
 * answers those extra edits at read time. A third: a join moves the
 * unread edits of the node it absorbs to the node that absorbs it, where
 * their text now is (`absorb`). */
class Model {
  entries = new Map();
  pending = [];
  joined = new Map();
  absorb(from, to) {
    this.joined.set(from, to);
  }
  #survivor(id) {
    while (this.joined.has(id)) id = this.joined.get(id);
    return id;
  }
  expire(now) {
    this.pending = this.pending.filter((event) => now - event.at < ACTIVE_NODE_WINDOW_MS);
    for (const [key, value] of this.entries)
      if (now - value.at >= ACTIVE_NODE_WINDOW_MS) this.entries.delete(key);
  }
  commit(now, edits, later = () => []) {
    this.expire(now);
    this.pending.push({ at: now, edits, later });
  }
  read(now, doc) {
    this.expire(now);
    for (const { at, edits, later } of this.pending)
      for (const edit of [...edits, ...later(doc)]) {
        const { kind, block } = edit;
        const node_id = this.#survivor(edit.node_id);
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

/** Assert one read equals the model's: its newest ACTIVE_NODE_LIMIT
 * entries, flagged incomplete exactly when it has more. These generators
 * reach no other omission: fewer commits than the pending cap, small
 * publications, fewer edits than the retained cap and a small read budget. */
function assertRead(activity, model, now, doc, reached) {
  const expected = model.read(now, doc);
  const actual = activity.read(doc);
  const kinds = new Set(expected.map((e) => e.author_kind));
  if (kinds.size > 1) reached.mixed++;
  if (expected.length > ACTIVE_NODE_LIMIT) reached.truncated++;
  assert.deepEqual(actual, {
    ...(expected.length && { active_nodes: expected.slice(0, ACTIVE_NODE_LIMIT) }),
    ...(expected.length > ACTIVE_NODE_LIMIT && { active_nodes_truncated: true }),
  });
}

test("ActiveNodes reports what a reference model of commits, clocks and reads expects", () => {
  // How many runs reached each case, so the test fails if the generator stops
  // producing one.
  markerEdits = 0;
  const reached = {
    concurrent: 0,
    unplaced: 0,
    side_splice: 0,
    side_delete: 0,
    side_format: 0,
    append: 0,
    join: 0,
    mixed: 0,
    backward: 0,
    maintenance: 0,
    truncated: 0,
    splice: 0,
    insert: 0,
    delete: 0,
    replace: 0,
    replace_block: 0,
  };
  fc.assert(
    fc.property(pageShape, fc.array(step, { minLength: 1, maxLength: 20 }), (shape, steps) =>
      owning((keep) => {
        let now = 100_000;
        let peak = now;
        let doc = keep(pageOf(shape));
        const next = writer(keep);
        const activity = new ActiveNodes(() => now);
        const model = new Model();
        const observe = (after, edits, later) => {
          const before = A.getHeads(doc);
          const heads = A.getHeads(after);
          activity.changed(heads, before, A.diff(after, before, heads), PREFIX);
          model.commit(now, edits, later);
          doc = after;
        };
        const check = () => assertRead(activity, model, now, doc, reached);
        for (const s of steps) {
          if (s.op === "time") {
            peak = Math.max(peak, (now += s.dt));
            if (s.dt < 0) reached.backward++;
          } else if (s.op === "read") check();
          else if (s.op === "concurrent") {
            const a = pick(doc, s.a);
            const b = pick(doc, s.b);
            if (!a || !b) continue;
            reached.concurrent++;
            // A.diff reports adjacent formatting in two text objects as one
            // patch on one of them (the "two blocks formatted in one commit"
            // todo in active-nodes.test.mjs), so formatting in two blocks
            // becomes a splice in the second.
            const actions =
              s.actions[0] === "format" && s.actions[1] === "format" && a.block !== b.block
                ? [s.actions[0], "splice"]
                : s.actions;
            const placeable = [];
            const left = A.change(next(doc, s.kinds[0]), (d) => {
              placeable[0] = side(d, actions[0], a);
            });
            const right = A.change(next(doc, s.kinds[1]), (d) => {
              placeable[1] = side(d, actions[1], b);
            });
            const merged = keep(A.merge(keep(A.clone(left)), right));
            for (const action of actions) if (action !== "marker") reached[`side_${action}`]++;
            const sides = [
              [s.kinds[0], a, placeable[0]],
              [s.kinds[1], b, placeable[1]],
            ];
            const edits = sides
              .filter(([k]) => k !== "maintenance")
              .map(([k, t]) => ({ kind: k, block: t.block, node_id: t.id }));
            const mixed = s.kinds[0] !== s.kinds[1];
            const later = (current) =>
              sides.flatMap(([k, , x]) =>
                mixed && k !== "maintenance" && !x(current)
                  ? sides.map(([, t]) => ({ kind: k, block: t.block, node_id: t.id }))
                  : [],
              );
            if (mixed && sides.some(([k]) => k !== "maintenance")) reached.unplaced++;
            observe(merged, edits, later);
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
            if (s.kind === "maintenance") reached.maintenance++;
            reached[s.op]++;
            const boundary = boundaryNode(doc, s, at);
            const nodes = nodeIds(doc, at.block);
            const absorbed =
              s.op === "join" ? nodes[nodes.findIndex(({ id }) => id === at.id) + 1]?.id : null;
            const edits =
              s.kind === "maintenance"
                ? []
                : [
                    ...edited(doc, after, ["splice", "append", "join"].includes(s.op) ? [at] : []),
                    ...(boundary ? [{ block: at.block, node_id: boundary }] : []),
                  ].map((e) => ({ ...e, kind: s.kind }));
            observe(after, edits);
            if (absorbed) model.absorb(absorbed, at.id);
          }
        }
        check();
        // The window always closes.
        now = peak + ACTIVE_NODE_WINDOW_MS;
        assert.deepEqual(activity.read(doc), {});
      }),
    ),
    { ...parameters, numRuns: Math.max(parameters.numRuns, 150) },
  );
  // A run of these steps edits fewer nodes than ACTIVE_NODE_LIMIT; the
  // burst property below reaches truncation.
  const { truncated: _truncated, ...cases } = { ...reached, side_marker: markerEdits };
  for (const [outcome, count] of Object.entries(cases))
    assert.ok(count > 0, `${outcome}: ${JSON.stringify(reached)}`);
});

const burst = fc.record({
  kind: fc.constantFrom("human", "agent"),
  paragraphs: fc.integer({ min: 4, max: 12 }),
  dt: fc.constantFrom(0, 0, 1_000, 4_000, 9_000),
});

test("a window with more edits than ACTIVE_NODE_LIMIT reports the newest ones, flagged, until it drains", () => {
  const reached = { truncated: 0, mixed: 0, persisted: 0 };
  fc.assert(
    fc.property(
      fc.array(burst, { minLength: 3, maxLength: 6 }),
      fc.array(fc.constantFrom(1_000, 5_000, 10_000, 20_000), { minLength: 1, maxLength: 6 }),
      (bursts, reads) =>
        owning((keep) => {
          let now = 100_000;
          let doc = keep(pageOf([["Seed paragraph."]]));
          const next = writer(keep);
          const activity = new ActiveNodes(() => now);
          const model = new Model();
          for (const { kind, paragraphs, dt } of bursts) {
            now += dt;
            const ids = nodeIds(doc, "b0");
            const markdown = Array.from({ length: paragraphs }, (_, i) => `Burst ${i}.`);
            const before = A.getHeads(doc);
            const after = A.change(next(doc, kind), (d) =>
              applyPageOperation(d, {
                operation: "edit_page",
                arguments: {
                  operations: [
                    {
                      op: "insert_markdown",
                      after_node_id: ids.at(-1).id,
                      markdown: markdown.join("\n\n"),
                    },
                  ],
                },
              }),
            );
            const heads = A.getHeads(after);
            activity.changed(heads, before, A.diff(after, before, heads), PREFIX);
            model.commit(
              now,
              [...edited(doc, after, []), { block: "b0", node_id: ids.at(-1).id }].map((e) => ({
                ...e,
                kind,
              })),
            );
            doc = after;
          }
          let flagged = 0;
          for (const dt of [0, ...reads]) {
            now += dt;
            const before = reached.truncated;
            assertRead(activity, model, now, doc, reached);
            if (reached.truncated > before) flagged++;
          }
          if (flagged > 1) reached.persisted++;
          now += ACTIVE_NODE_WINDOW_MS;
          assert.deepEqual(activity.read(doc), {});
        }),
    ),
    parameters,
  );
  for (const [outcome, count] of Object.entries(reached))
    assert.ok(count > 0, `${outcome}: ${JSON.stringify(reached)}`);
});
