import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.ts";
import { nodeIds } from "../model/node-ids.ts";
import { textPath } from "../model/richtext.ts";
import { setRichMarkdown } from "../model/richtext-page.ts";
import { ActiveNodes, ACTIVE_NODE_LIMIT, fitActiveNodes } from "./active-nodes.ts";

const prefix = "aabbccdd";
function fixture(markdown = "First paragraph.\n\nSecond paragraph.") {
  let now = 100_000;
  let doc = A.change(A.from(createPageData({ pageId: "active-test", title: "Test" })), (d) =>
    initializePage(d, markdown),
  );
  const block = Object.keys(doc.blocks)[0];
  const activity = new ActiveNodes(() => now);
  const change = (fn, { actor = "11223344", author } = {}) => {
    const before = A.getHeads(doc);
    const authored = A.clone(doc, { author });
    const clone = A.clone(authored, { actor });
    doc = A.change(clone, fn);
    activity.changed(A.getHeads(doc), before, A.diff(doc, before, A.getHeads(doc)), prefix);
    return doc;
  };
  return {
    activity,
    change,
    block,
    path: textPath(block),
    ids: () => nodeIds(doc, block),
    time: (n) => {
      now = n;
    },
    doc: () => doc,
  };
}

test("only the edited paragraph is active; reads do not renew the 30 second window", () => {
  const f = fixture();
  const id = f.ids()[0].id;
  f.change((d) => A.splice(d, f.path, 2, 0, "new "));
  f.time(104_999);
  assert.deepEqual(f.activity.read(f.doc()), {
    active_nodes: [{ node_id: id, seconds_since_edit: 4, author_kind: "human" }],
  });
  f.time(129_999);
  assert.equal(f.activity.read(f.doc()).active_nodes[0].seconds_since_edit, 29);
  f.time(130_000);
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("tool edits cannot mask human edits, and browser author assertions cannot impersonate tools", () => {
  const f = fixture();
  f.change((d) => A.splice(d, f.path, 2, 0, "human"), { author: "aabb0011" });
  f.time(105_000);
  f.change((d) => A.splice(d, f.path, 2, 0, "agent"), {
    actor: prefix + "11223344",
    author: "aabb0011",
  });
  assert.deepEqual(
    f.activity.read(f.doc()).active_nodes.map((n) => [n.author_kind, n.seconds_since_edit]),
    [
      ["agent", 0],
      ["human", 5],
    ],
  );
  f.time(130_000);
  assert.deepEqual(
    f.activity.read(f.doc()).active_nodes.map((n) => n.author_kind),
    ["agent"],
  );
});

test("title, no-op and host-maintenance writes do not create activity; deleting a node removes it", () => {
  const f = fixture();
  f.change((d) => {
    d.title = "Renamed";
  });
  f.change(() => {});
  f.change((d) => A.splice(d, f.path, 2, 0, "maintenance"), { actor: prefix + "11223344" });
  assert.deepEqual(f.activity.read(f.doc()), {});
  f.change((d) => A.splice(d, f.path, 2, 0, "typed"));
  assert.equal(f.activity.read(f.doc()).active_nodes.length, 1);
  f.change((d) => {
    delete d.blocks[f.block];
  });
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("formatting is activity and unchanged siblings stay quiet", () => {
  const f = fixture();
  f.change((d) => A.mark(d, f.path, { start: 2, end: 5 }, "bold", true));
  assert.deepEqual(
    f.activity.read(f.doc()).active_nodes.map((n) => n.node_id),
    [f.ids()[0].id],
  );
});

test("large edits have a bounded summary with explicit truncation", () => {
  const f = fixture(
    Array.from({ length: ACTIVE_NODE_LIMIT + 1 }, (_, i) => `Paragraph ${i}`).join("\n\n"),
  );
  f.change((d) =>
    A.mark(d, f.path, { start: 1, end: d.blocks[f.block].richText.length }, "bold", true),
  );
  assert.equal(f.activity.read(f.doc()).active_nodes.length, ACTIVE_NODE_LIMIT);
  assert.equal(f.activity.read(f.doc()).active_nodes_truncated, true);
});

test("deleting one whole paragraph never marks its surviving neighbor active", () => {
  const f = fixture();
  const end = f.ids()[0].end;
  f.change((d) => A.splice(d, f.path, 0, end, ""));
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("moving a storage block does not label all its paragraphs as edited", () => {
  const f = fixture();
  f.change((d) => {
    d.blocks[f.block].position = new A.RawString("b0");
  });
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("buffer overflow is explicit and expires; reads preserve edit time", () => {
  const f = fixture();
  for (let i = 0; i < ACTIVE_NODE_LIMIT + 1; i++) f.change((d) => A.splice(d, f.path, 2, 0, "x"));
  f.time(110_000);
  const result = f.activity.read(f.doc());
  assert.equal(result.active_nodes_truncated, true);
  assert.equal(result.active_nodes[0].seconds_since_edit, 10);
  f.time(130_000);
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("oversized observations do no projection on commit and report an incomplete read", () => {
  const f = fixture("x".repeat(600_000));
  f.change((d) => A.splice(d, f.path, 2, 0, "x"));
  assert.deepEqual(f.activity.read(f.doc()), { active_nodes_truncated: true });
  f.time(130_000);
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("one repaired publication keeps concurrent human and tool edits on their own nodes", () => {
  const f = fixture("First paragraph.\n\nSecond paragraph.\n\nThird paragraph.");
  const base = f.doc();
  const ids = f.ids();
  const human = A.change(A.clone(base, { actor: "12345678" }), (d) =>
    A.splice(d, f.path, 2, 0, "human"),
  );
  const authored = A.clone(base, { author: "aabb0011" });
  const agent = A.change(A.clone(authored, { actor: prefix + "12345678" }), (d) =>
    A.splice(d, f.path, ids[1].at + 2, 0, "agent"),
  );
  const maintenance = A.change(A.clone(base, { actor: prefix + "55667788" }), (d) =>
    A.splice(d, f.path, ids[2].at + 2, 0, "maintenance"),
  );
  const merged = A.merge(A.merge(human, agent), maintenance);
  f.activity.changed(
    A.getHeads(merged),
    A.getHeads(base),
    A.diff(merged, A.getHeads(base), A.getHeads(merged)),
    prefix,
  );
  const actual = f.activity.read(merged).active_nodes.map((n) => [n.node_id, n.author_kind]);
  assert.deepEqual(
    new Map(actual),
    new Map([
      [ids[0].id, "human"],
      [ids[1].id, "agent"],
    ]),
  );
});

test("an observation counts its own changes, not the ones committed after it", () => {
  const f = fixture();
  const [first, second] = f.ids().map(({ id }) => id);
  f.change((d) => A.splice(d, f.path, 2, 0, "human"));
  // One tool publication of more changes than a mixed-writer observation may
  // project, all after the human's commit and all on the other paragraph.
  const before = A.getHeads(f.doc());
  let doc = f.doc();
  const end = doc.blocks[f.block].richText.length - 2;
  // Each tool change takes its own actor under the host's prefix. Cloned
  // again onto one reused actor, the later changes carry no author here and
  // read as host maintenance.
  for (let i = 0; i < ACTIVE_NODE_LIMIT + 1; i++)
    doc = A.change(
      A.clone(A.clone(doc, { author: "aabb0011" }), {
        actor: prefix + i.toString(16).padStart(8, "0"),
      }),
      (d) => A.splice(d, f.path, end, 0, "y"),
    );
  f.activity.changed(A.getHeads(doc), before, A.diff(doc, before, A.getHeads(doc)), prefix);
  assert.deepEqual(f.activity.read(doc), {
    active_nodes: [
      { node_id: first, seconds_since_edit: 0, author_kind: "human" },
      { node_id: second, seconds_since_edit: 0, author_kind: "agent" },
    ].sort((a, b) => a.node_id.localeCompare(b.node_id)),
  });
});

test("a validation budget miss omits a retained hint for this read without destroying it", () => {
  const f = fixture("x".repeat(300_000));
  f.change((d) => A.splice(d, f.path, 2, 0, "x"));
  const original = f.activity.read(f.doc()).active_nodes;
  assert.equal(original.length, 1);
  f.change((d) => {
    d.blocks.other = { position: new A.RawString("b0"), richText: "x".repeat(700_000) };
  });
  const limited = f.activity.read(f.doc());
  assert.equal(limited.active_nodes_truncated, true);
  assert.equal(limited.active_nodes, undefined);
  assert.deepEqual(f.activity.read(f.doc()).active_nodes, original);
});

test("an unexpected history projection failure yields an incomplete hint for the rest of the window", (t) => {
  const f = fixture();
  f.change((d) => A.splice(d, f.path, 2, 0, "x"));
  const projection = t.mock.method(f.activity, "project", () => {
    throw Error("history unavailable");
  });
  assert.deepEqual(f.activity.read(f.doc()), { active_nodes_truncated: true });
  projection.mock.restore();
  assert.deepEqual(f.activity.read(f.doc()), { active_nodes_truncated: true });
  f.time(130_000);
  assert.deepEqual(f.activity.read(f.doc()), {});
});

test("the hint gives way to content: entries first, then the incomplete flag", () => {
  const size = (body) => JSON.stringify(body).length;
  const entry = (i) => ({ node_id: `${i}@ab`, seconds_since_edit: 1, author_kind: "human" });
  const content = { markdown: "x".repeat(100) };
  // Room for one entry and the flag.
  const some = { ...content, active_nodes: [entry(1), entry(2), entry(3)] };
  const roomForOne = size({ ...content, active_nodes: [entry(1)], active_nodes_truncated: true });
  fitActiveNodes(some, (body) => size(body) <= roomForOne);
  assert.deepEqual(some, { ...content, active_nodes: [entry(1)], active_nodes_truncated: true });
  // Room for the content alone: no entry and no flag, so the read still fits.
  const none = { ...content, active_nodes: [entry(1)] };
  fitActiveNodes(none, (body) => size(body) <= size(content));
  assert.deepEqual(none, content);
  // A summary that is only the flag gives way too.
  const flagOnly = { ...content, active_nodes_truncated: true };
  fitActiveNodes(flagOnly, (body) => size(body) <= size(content));
  assert.deepEqual(flagOnly, content);
  // With room, the flag stays.
  const roomy = { ...content, active_nodes_truncated: true };
  fitActiveNodes(roomy, () => true);
  assert.deepEqual(roomy, { ...content, active_nodes_truncated: true });
});

// The minimal case of the replaced-block property in
// active-nodes.property.test.mjs: the view before the commit projects the
// block as null, so the commit's new paragraph is dropped without the
// incomplete flag. Remove the todo once ActiveNodes projects the earlier
// heads on an owned copy, as `historical()` in model/read-changes.ts does,
// and this passes.
test(
  "replacing a block's map under the same key reports its new paragraph",
  { todo: "ActiveNodes projects views; a replaced block's history needs an owned fork" },
  () => {
    const f = fixture("Alpha 0 words.");
    f.change((d) => {
      const position = d.blocks[f.block].position;
      delete d.blocks[f.block];
      d.blocks[f.block] = { position, richText: "" };
      setRichMarkdown(d, f.block, "Fresh block.");
    });
    assert.deepEqual(f.activity.read(f.doc()), {
      active_nodes: [{ node_id: f.ids()[0].id, seconds_since_edit: 0, author_kind: "human" }],
    });
  },
);

test("a commit is recorded by its heads, with no document", () => {
  const f = fixture();
  const before = A.getHeads(f.doc());
  const doc = A.change(A.clone(f.doc(), { actor: "99887766" }), (d) =>
    A.splice(d, f.path, 2, 0, "x"),
  );
  const heads = A.getHeads(doc);
  f.activity.changed(heads, before, A.diff(doc, before, heads), prefix);
  assert.equal(f.activity.read(doc).active_nodes.length, 1);
  assert.equal(f.activity.changed.length, 4, "heads, beforeHeads, patches and the host prefix");
});
