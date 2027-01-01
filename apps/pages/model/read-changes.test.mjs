import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { ATTRIBUTION_MAX_CHANGES, projectReadChanges } from "./read-changes.ts";
import { projectReadContent } from "./read-content.ts";
import { setRichMarkdown, textPath } from "./richtext.ts";
import { richFromSource } from "./richtext-test-support.mjs";
import { stampFeatures } from "./schema-features.ts";
import { replaceMatch } from "./replace-match.ts";
import { applyComment as applyCommentTo } from "./comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { nodeAddresses } from "./addresses.ts";
import { nodeIds } from "./node-ids.ts";
import {
  appendBlock,
  applyPageOperation,
  createPageData,
  initializePage,
  orderedBlockIds,
} from "./page.ts";
import { positionForInsertion } from "./order.ts";
import { pageWithSpans, SHAPES } from "../test/address-inputs.mjs";

const author = { principal: "user", displayName: "Collaborator", driver: "Browser" };
function page(markdown = "# Start\n\nFirst paragraph.\n\n## Later\n\nSecond paragraph.") {
  return A.change(
    A.from({ page_id: "changes-fixture", title: "Page title", blocks: {} }),
    (doc) => {
      doc.blocks.one = {
        position: new A.RawString("a0"),
        markdown,
      };
      richFromSource(doc, "one");
      stampFeatures(doc, ["comments-doc"]);
    },
  );
}
function read(doc, since_heads, options = {}) {
  const heads = A.getHeads(doc),
    bytes = A.save(doc);
  const result = projectReadChanges(doc, { since_heads, ...options });
  assert.deepEqual(A.getHeads(doc), heads);
  assert.deepEqual(A.save(doc), bytes);
  return result;
}
/** The cursor at the nth top-level block marker, found by scanning the
 * stored spans. Every node in these fixtures opens with its own marker. */
function markerCursor(doc, n) {
  let at = 0,
    seen = 0;
  for (const span of A.spans(doc, textPath("one"))) {
    if (span.type === "block" && !span.value.isEmbed && !span.value.parents.length && seen++ === n)
      return A.getCursor(doc, textPath("one"), at);
    at += span.type === "text" ? span.value.length : 1;
  }
  throw Error(`No marker ${n}`);
}
const errorCode = (status, code) => (error) => error.status === status && error.code === code;

test("slash-key unindexed blocks fail closed with resync_required", () => {
  const key = "legacy/block";
  const empty = A.from(createPageData({ pageId: "changes-fixture" }));
  const slashBefore = A.change(empty, (doc) => {
    doc.blocks[key] = { position: new A.RawString("a0"), richText: "First" };
  });
  assert.throws(
    () => read(slashBefore, A.getHeads(empty), { comments: "none" }),
    errorCode(409, "resync_required"),
  );
  const slashAfter = A.change(A.clone(slashBefore), (doc) =>
    A.splice(doc.blocks[key], ["richText"], 5, 0, " edit"),
  );
  assert.throws(
    () => read(slashAfter, A.getHeads(slashBefore), { comments: "none" }),
    errorCode(409, "resync_required"),
  );
});

test("a past view whose block was deleted from the live document fails closed with resync_required", () => {
  const before = A.from(createPageData({ pageId: "changes-fixture" }));
  const init = A.change(before, (doc) => initializePage(doc, "First", "one"));
  const after = A.change(init, (doc) => {
    const at = doc.blocks.one.richText.indexOf("First") + "First".length;
    A.splice(doc.blocks.one, ["richText"], at, 0, " edit");
  });
  const live = A.change(after, (doc) => {
    delete doc.blocks.one;
  });
  const view = A.view(live, A.getHeads(after));
  assert.throws(
    () => projectReadChanges(view, { since_heads: A.getHeads(init), comments: "none" }),
    errorCode(409, "resync_required"),
  );
});

test("read and change feed agree on bounded nested image occurrences", () => {
  const before = page("Before");
  const src = `/api/pages/${crypto.randomUUID()}/assets/${"b".repeat(64)}`;
  const after = A.change(A.clone(before), (doc) =>
    setRichMarkdown(doc, "one", `> ![quote](${src})\n>\n> - ![nested](${src})`),
  );
  const outline = projectReadContent(after, {}).outline.find((entry) => entry.summary?.images);
  const delta = read(after, A.getHeads(before));
  const changed = delta.changes.find((entry) => entry.summary?.images);
  assert.deepEqual(changed.summary.images, outline.summary.images);
  assert.equal(changed.summary.images.length, 2);
});
/** Changes since a Page revision and a comments revision, each with its own
 * heads, as the Page host reads them. */
function readBoth(doc, comments, since_heads, since_comment_heads, options = {}) {
  const heads = A.getHeads(doc),
    commentHeads = A.getHeads(comments);
  const result = projectReadChanges(
    doc,
    { since_heads, ...(since_comment_heads && { since_comment_heads }), ...options },
    comments,
  );
  assert.deepEqual(A.getHeads(doc), heads);
  assert.deepEqual(A.getHeads(comments), commentHeads);
  return result;
}
/** Apply comment actions in order, in one change on `comments`. */
function commentChange(doc, comments, fn) {
  const results = [];
  const next = A.change(comments, (draft) =>
    fn((input, who = author) => {
      const value = applyCommentDraft(draft, doc, input, who);
      results.push(value);
      return value;
    }, draft),
  );
  return { comments: next, results };
}
const applyCommentDraft = (draft, page, input, who) =>
  applyCommentTo(draft, input, who, undefined, { page, role: "editor" });

test("an unchanged revision returns an empty net feed without author inference", () => {
  const doc = page(),
    heads = A.getHeads(doc);
  assert.deepEqual(read(doc, heads), {
    page_id: "changes-fixture",
    since_heads: heads,
    heads,
    title_changed: false,
    changes: [],
    comments: [],
    comments_mode: "summary",
    attribution: "unavailable",
  });
});

test("each change names the writers of its block; a deleted block and the title name theirs", () => {
  let doc = A.change(page(), (draft) => {
    draft.blocks.two = { position: new A.RawString("a1"), markdown: "Other block." };
    richFromSource(draft, "two");
  });
  const before = A.getHeads(doc);
  const actors = { agent: "aa".repeat(16), person: "bb".repeat(16), old: "cc".repeat(16) };
  const by = (actor, fn) => {
    const next = A.change(A.clone(doc, { actor }), fn);
    doc = A.merge(doc, next);
    A.free(next);
  };
  by(actors.agent, (draft) =>
    replaceMatch(draft, "one", { match_text: "Second", replacement: "Changed" }),
  );
  by(actors.person, (draft) =>
    replaceMatch(draft, "one", { match_text: "First", replacement: "Also changed" }),
  );
  by(actors.old, (draft) => {
    delete draft.blocks.two;
  });
  by(actors.person, (draft) => A.updateText(draft, ["title"], "New title"));
  const writers = {
    [actors.agent]: {
      principal: "user:a",
      displayName: "A",
      driver: "Kilo",
      agent: { name: "Rel" },
      via: "tool",
    },
    [actors.person]: { principal: "user:b", displayName: "B", driver: "Browser", via: "sync" },
  };
  const result = projectReadChanges(doc, { since_heads: before, comments: "none" }, undefined, {
    writerOf: ({ actor }) => writers[actor] ?? null,
  });
  assert.equal(result.attribution, "block");
  const named = (indexes) => indexes.map((index) => result.writers[index]);
  assert.equal(result.writers.length, 3);
  const deleted = result.changes.find((change) => change.change === "deleted");
  assert.deepEqual(named(deleted.written_by), [{ recorded: false }]);
  const updated = result.changes.filter((change) => change.change === "updated");
  assert.equal(updated.length, 2);
  // Block granularity: both node changes in block one name both writers.
  for (const change of updated)
    assert.deepEqual(named(change.written_by), [writers[actors.agent], writers[actors.person]]);
  assert.deepEqual(named(result.title_written_by), [writers[actors.person]]);
  // Without a resolver the projection makes no attribution claim.
  const plain = projectReadChanges(doc, { since_heads: before, comments: "none" });
  assert.equal(plain.attribution, "unavailable");
  assert.equal(plain.writers, undefined);
  assert.ok(plain.changes.every((change) => !("written_by" in change)));
});

test("the writers table holds only writers a reported change or the title names", () => {
  let doc = page();
  const before = A.getHeads(doc);
  const by = (actor, fn) => {
    const next = A.change(A.clone(doc, { actor }), fn);
    doc = A.merge(doc, next);
    A.free(next);
  };
  // A block inserted and deleted again since the baseline reports nothing,
  // so its writers don't reach the table.
  by("aa".repeat(16), (draft) => {
    draft.blocks.gone = { position: new A.RawString("a5"), markdown: "Brief" };
    richFromSource(draft, "gone");
  });
  by("bb".repeat(16), (draft) => {
    delete draft.blocks.gone;
  });
  by("cc".repeat(16), (draft) =>
    replaceMatch(draft, "one", { match_text: "Second", replacement: "Kept" }),
  );
  const result = projectReadChanges(doc, { since_heads: before, comments: "none" }, undefined, {
    writerOf: ({ actor }) => ({ principal: actor, displayName: actor, driver: "API", via: "tool" }),
  });
  assert.deepEqual(
    result.writers.map((writer) => writer.principal),
    ["cc".repeat(16)],
  );
  assert.ok(result.changes.every((change) => change.written_by.join() === "0"));
});

test("a change that replaces the blocks map writes every block the delta reports", () => {
  let doc = page();
  const before = A.getHeads(doc);
  const next = A.change(A.clone(doc, { actor: "dd".repeat(16) }), (draft) => {
    draft.blocks = {};
  });
  doc = A.merge(doc, next);
  A.free(next);
  const result = projectReadChanges(doc, { since_heads: before, comments: "none" }, undefined, {
    writerOf: () => ({ principal: "user:d", displayName: "D", driver: "Browser", via: "sync" }),
  });
  assert.ok(result.changes.length > 0);
  assert.deepEqual(result.writers, [
    { principal: "user:d", displayName: "D", driver: "Browser", via: "sync" },
  ]);
  for (const change of result.changes) assert.deepEqual(change.written_by, [0]);
});

test("exactly ATTRIBUTION_MAX_CHANGES changes are attributed; one more comes whole, without writers", (t) => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) =>
    replaceMatch(draft, "one", { match_text: "Second", replacement: "Late" }),
  );
  const afterEdit = A.getHeads(doc);
  for (let n = 1; n < ATTRIBUTION_MAX_CHANGES; n++)
    doc = A.change(doc, (draft) => {
      draft.counter = n;
    });
  const writer = { principal: "user:w", displayName: "W", driver: "API", via: "tool" };
  let resolved = 0;
  const writerOf = () => {
    resolved++;
    return writer;
  };
  const read = () =>
    projectReadChanges(doc, { since_heads: before, comments: "none" }, undefined, { writerOf });

  assert.equal(A.getChangesSince(doc, before).length, ATTRIBUTION_MAX_CHANGES);
  const at = read();
  assert.equal(at.attribution, "block");
  assert.equal(at.attribution_reason, undefined);
  assert.deepEqual(at.writers, [writer]);
  assert.deepEqual(at.changes[0].written_by, [0]);
  assert.ok(resolved > 0);

  doc = A.change(doc, (draft) => {
    draft.counter = ATTRIBUTION_MAX_CHANGES;
  });
  assert.equal(A.getChangesSince(doc, before).length, ATTRIBUTION_MAX_CHANGES + 1);
  resolved = 0;
  const bytes = t.mock.method(A.getBackend(doc), "getChanges");
  const past = read();
  assert.equal(past.attribution, "unavailable");
  assert.equal(past.attribution_reason, "too_many_changes");
  assert.equal(past.writers, undefined);
  assert.equal(resolved, 0);
  assert.equal(past.changes.length, 1);
  assert.equal(past.changes[0].markdown, "Late paragraph.");
  assert.ok(!("written_by" in past.changes[0]));
  assert.equal(bytes.mock.callCount(), 0);
  doc = A.change(doc, (draft) => {
    draft.counter++;
  });
  const empty = projectReadChanges(doc, { since_heads: afterEdit }, undefined, { writerOf });
  assert.deepEqual(empty.changes, []);
  assert.equal(empty.attribution_reason, "too_many_changes");
  assert.equal(empty.writers, undefined);
  assert.equal(resolved, 0);
});

test("one native paragraph edit returns only its current Markdown and revision-bound address", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) =>
    replaceMatch(draft, "one", { match_text: "Second", replacement: "Updated 🌊" }),
  );
  const result = read(doc, before);
  assert.deepEqual(result.changes, [
    {
      node_id: markerCursor(doc, 3),
      scope: "node",
      change: "updated",
      type: "paragraph",
      heading_path: ["Start", "Later"],
      markdown: "Updated 🌊 paragraph.",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /text_object_id|cursor|richText|First paragraph/);
});

test("inserting an earlier native node does not report untouched shifted nodes as changes", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    A.splitBlock(draft, textPath("one"), 0, {
      type: new A.RawString("paragraph"),
      parents: [],
      attrs: {},
    });
    A.splice(draft, textPath("one"), 1, 0, "New opening.");
  });
  assert.deepEqual(read(doc, before).changes, [
    {
      node_id: markerCursor(doc, 0),
      scope: "node",
      change: "inserted",
      type: "paragraph",
      heading_path: [],
      // The node it now comes before.
      before_node_id: markerCursor(doc, 1),
      markdown: "New opening.",
    },
  ]);
});

test("native deletion reports its old id and the node it came before, without historical text", () => {
  let doc = page();
  const before = A.getHeads(doc);
  const deletedId = markerCursor(doc, 1),
    nextId = markerCursor(doc, 2),
    lastId = markerCursor(doc, 3);
  doc = A.change(doc, (draft) => {
    const path = textPath("one"),
      start = draft.blocks.one.richText.indexOf("First paragraph.") - 1;
    A.splice(draft, path, start, "First paragraph.".length + 1, "");
  });
  const result = read(doc, before);
  assert.deepEqual(result.changes, [
    {
      node_id: deletedId,
      scope: "node",
      change: "deleted",
      type: "paragraph",
      before_node_id: nextId,
    },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /First paragraph/);
  for (const change of result.changes) {
    assert.equal("node_index" in change, false);
    assert.equal("before_node_index" in change, false);
    assert.equal("block_id" in change, false);
  }
  // The last node at the baseline came before nothing.
  const beforeLast = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    const path = textPath("one"),
      start = draft.blocks.one.richText.indexOf("Second paragraph.") - 1;
    A.splice(draft, path, start, "Second paragraph.".length + 1, "");
  });
  assert.deepEqual(read(doc, beforeLast).changes, [
    {
      node_id: lastId,
      scope: "node",
      change: "deleted",
      type: "paragraph",
      before_node_id: null,
    },
  ]);
});

test("format-only updates preserve node identity and return the current formatting", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    const at = draft.blocks.one.richText.indexOf("First");
    A.mark(draft, textPath("one"), { start: at, end: at + 5, expand: "none" }, "strong", true);
  });
  const result = read(doc, before);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].change, "updated");
  assert.equal(result.changes[0].node_id, markerCursor(doc, 1));
  assert.equal(result.changes[0].markdown, "**First** paragraph.");
});

test("heading paths use current titles when both a section and its prose changed", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    replaceMatch(draft, "one", { match_text: "Later", replacement: "Current section" });
    replaceMatch(draft, "one", { match_text: "Second", replacement: "Updated" });
  });
  const changes = read(doc, before).changes;
  assert.deepEqual(
    changes.map((c) => c.node_id),
    [markerCursor(doc, 2), markerCursor(doc, 3)],
  );
  assert.deepEqual(
    changes.map((c) => c.heading_path),
    [
      ["Start", "Current section"],
      ["Start", "Current section"],
    ],
  );
});

test("dense historical blocks resolve marker cursors in bulk across marks and surrogate pairs", (t) => {
  const doc = page(Array.from({ length: 64 }, (_, i) => `Line **${i}** \u{1D11E}`).join("\n\n"));
  const original = nodeAddresses(doc, "one");
  const heads = A.getHeads(doc);
  const live = A.change(doc, (draft) => {
    A.splice(draft, textPath("one"), 0, 10);
    delete draft.blocks.one;
  });
  const cursor = t.mock.method(A.getBackend(live), "getCursor");
  const delta = read(live, heads);
  assert.deepEqual(
    delta.changes.map((entry) => entry.node_id),
    original,
  );
  assert.ok(cursor.mock.callCount() < 4);
});

test("large historical blocks keep exact marker ids without repeated prefix scans", (t) => {
  const doc = page(
    Array.from({ length: 128 }, (_, i) => `**${i}** ${"x".repeat(300)}`).join("\n\n"),
  );
  const heads = A.getHeads(doc);
  const original = nodeAddresses(doc, "one");
  const live = A.change(doc, (draft) => {
    delete draft.blocks.one;
  });
  const cursor = t.mock.method(A.getBackend(live), "getCursor");
  const delta = read(live, heads);
  assert.deepEqual(
    delta.changes.map((entry) => entry.node_id),
    original,
  );
  assert.equal(cursor.mock.callCount(), 0);
});

test("oversized cursor scans request a new baseline without returning a partial delta", (t) => {
  const doc = page(Array.from({ length: 100 }, () => "x".repeat(1400)).join("\n\n"));
  const heads = A.getHeads(doc);
  const live = A.change(doc, (draft) => {
    draft.title = "New title";
  });
  const cursor = t.mock.method(A.getBackend(live), "getCursor");
  assert.throws(() => read(live, heads), errorCode(409, "resync_required"));
  assert.equal(cursor.mock.callCount(), 0);
  assert.deepEqual(read(live, A.getHeads(live)).changes, []);
});

test("direct cursor scans share one budget across historical blocks", () => {
  // Each block exceeds the bulk-read threshold and costs about 1.33M
  // prefix units. Either fits alone, but the pair exceeds the 2M budget.
  const markdown = Array.from({ length: 20 }, () => "x".repeat(7000)).join("\n\n");
  const one = page(markdown);
  const two = A.change(A.clone(one), (draft) => {
    draft.blocks.two = { position: new A.RawString("a1"), markdown };
    richFromSource(draft, "two");
  });
  const live = A.change(two, (draft) => {
    draft.title = "Updated";
  });
  assert.throws(() => read(live, A.getHeads(two)), errorCode(409, "resync_required"));
  const single = A.change(one, (draft) => {
    draft.title = "Updated";
  });
  assert.equal(read(single, A.getHeads(one)).title_changed, true);
});

test("replaced native text objects retain the original deletion cursors without a fork", (t) => {
  let doc = page();
  const before = A.getHeads(doc);
  const original = nodeAddresses(doc, "one");
  doc = A.change(doc, (draft) => {
    draft.blocks.one.richText = "";
    setRichMarkdown(draft, "one", "Replacement only.");
  });
  const fork = t.mock.method(A.getBackend(doc), "fork");
  const result = read(doc, before);
  assert.equal(fork.mock.callCount(), 0);
  assert.deepEqual(
    result.changes.filter((c) => c.change === "deleted").map((c) => c.node_id),
    original,
  );
  assert.equal(result.changes.filter((c) => c.change === "inserted").length, 1);
  assert.equal(result.changes.at(-1).markdown, "Replacement only.");
});

test("a title-only change including an empty title leaves the body feed empty", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    draft.title = "";
  });
  const result = read(doc, before);
  assert.equal(result.title_changed, true);
  assert.equal(result.title, "");
  assert.deepEqual(result.changes, []);
});

test("block insert, move and deletion stay explicit without raw extension fields", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    draft.blocks.two = { position: new A.RawString("a1"), markdown: "Added" };
    richFromSource(draft, "two");
    draft.blocks.one.position = new A.RawString("a2");
  });
  const result = read(doc, before);
  const oneFirst = nodeAddresses(doc, "one")[0],
    twoFirst = nodeAddresses(doc, "two")[0];
  assert.ok(result.changes.every((c) => c.scope === "node" && !("block" in c)));
  assert.ok(
    result.changes.some(
      (c) =>
        c.node_id === twoFirst &&
        c.scope === "node" &&
        c.change === "inserted" &&
        c.before_node_id === oneFirst &&
        c.markdown === "Added",
    ),
  );
  const next = A.getHeads(doc);
  const oneIds = nodeAddresses(doc, "one");
  doc = A.change(doc, (draft) => {
    delete draft.blocks.one;
  });
  // Deleted nodes from a removed block report as node deletions.
  assert.deepEqual(
    read(doc, next).changes.map((c) => [c.node_id, c.scope, c.change]),
    oneIds.map((id) => [id, "node", "deleted"]),
  );
});

test("a field a peer adds to a block is neither reported nor returned", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    draft.blocks.one.private = "never returned";
  });
  const result = read(doc, before);
  assert.deepEqual(result.changes, []);
  assert.doesNotMatch(JSON.stringify(result), /never returned|metadata_changed/);
});

test("lists and tables are whole top-level nodes while nearby prose stays out", () => {
  let doc = page("# Data\n\n- One\n- Two\n\n| A | B |\n|---|---|\n| x | y |\n\nOutside.");
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    replaceMatch(draft, "one", { match_text: "Two", replacement: "Three" });
    replaceMatch(draft, "one", { match_text: "y", replacement: "z" });
  });
  const changes = read(doc, before).changes,
    ids = nodeAddresses(doc, "one");
  assert.deepEqual(
    changes.map((c) => [c.node_id, c.type, c.change]),
    [
      [ids[1], "bullet-list", "updated"],
      [ids[2], "table", "updated"],
    ],
  );
  assert.match(changes[0].markdown, /Three/);
  assert.match(changes[1].markdown, /z/);
  assert.doesNotMatch(JSON.stringify(changes), /Outside/);
});

test("concurrent independent edits both appear in one captured net feed", () => {
  let doc = page(),
    peer = A.clone(doc),
    before = A.getHeads(doc);
  doc = A.change(doc, (draft) =>
    replaceMatch(draft, "one", { match_text: "First", replacement: "Left" }),
  );
  peer = A.change(peer, (draft) =>
    replaceMatch(draft, "one", { match_text: "Second", replacement: "Right" }),
  );
  doc = A.merge(doc, peer);
  assert.deepEqual(
    read(doc, before).changes.map((c) => c.markdown),
    ["Left paragraph.", "Right paragraph."],
  );
});

test("edit then undo to the same visible state is not presented as an audit event", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) =>
    replaceMatch(draft, "one", { match_text: "First", replacement: "Changed" }),
  );
  doc = A.change(doc, (draft) =>
    replaceMatch(draft, "one", { match_text: "Changed", replacement: "First" }),
  );
  assert.deepEqual(read(doc, before).changes, []);
});

test("native changes ignore immutable Markdown import provenance", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    draft.blocks.one.markdown = "Irrelevant stale import";
  });
  assert.deepEqual(read(doc, before).changes, []);
});

test("unknown heads require resync instead of returning a root-to-current feed", () => {
  const doc = page();
  assert.throws(() => read(doc, ["0".repeat(64)]), errorCode(409, "resync_required"));
  for (const since_heads of [
    null,
    undefined,
    "heads",
    [],
    ["bad"],
    Object.assign([], { length: 1 }),
    Array.from({ length: 129 }, (_, index) => index.toString(16).padStart(64, "0")),
    [A.getHeads(doc)[0], A.getHeads(doc)[0]],
  ])
    assert.throws(() => read(doc, since_heads), errorCode(400, "invalid_change_selector"));
});

test("an unprojectable baseline returns safe resync guidance after current content is repaired", () => {
  let doc = page();
  doc = A.change(doc, (draft) => {
    delete draft.blocks.one.richText;
  });
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => {
    draft.blocks.one.richText = "";
    setRichMarkdown(draft, "one", "REPAIRED CURRENT CONTENT");
  });
  const bytes = A.save(doc),
    heads = A.getHeads(doc);
  assert.throws(
    () => read(doc, before, { comments: "none" }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "resync_required");
      assert.match(error.message, /current Page or outline/);
      assert.match(error.message, /No partial delta/);
      assert.doesNotMatch(error.message, /REPAIRED|richText|RangeError|_root|invalid path/);
      assert.equal(error.details, undefined);
      assert.equal(error.cause, undefined);
      return true;
    },
  );
  assert.deepEqual(A.save(doc), bytes);
  assert.deepEqual(A.getHeads(doc), heads);
  assert.deepEqual(read(doc, heads).changes, []);
});

test("replacing a comment's marked text with identical plain text reports a formatting change", () => {
  const doc = page();
  const { comments, result } = comment(doc, newCommentsDoc(), {
    block_id: "one",
    body: "Original",
  });
  const path = ["threads", result.thread_id, "messages", result.message_id, "richText"];
  const marked = A.change(comments, (draft) => {
    A.mark(draft, path, { start: 0, end: 8, expand: "both" }, "strong", true);
  });
  const before = A.getHeads(marked);
  const after = A.change(marked, (draft) => {
    draft.threads[result.thread_id].messages[result.message_id].richText = "Original";
  });
  const delta = readBoth(doc, after, A.getHeads(doc), before, { comments: "all" });
  assert.equal(delta.comments[0].messages[0].body, "Original");
});

test("open comment snapshots and deltas track the open set without leaking resolved bodies", () => {
  const doc = page();
  let {
    comments,
    result: { thread_id },
  } = comment(doc, newCommentsDoc(), { block_id: "one", body: "Original" });
  const open = (since) => readBoth(doc, comments, A.getHeads(doc), since, { comments: "open" });
  const change = (action, extra = {}) => {
    const prior = A.getHeads(comments);
    ({ comments } = commentChange(doc, comments, (apply) => {
      apply({ action, thread_id, ...extra });
    }));
    return open(prior).comments;
  };
  const snapshot = open();
  assert.equal(snapshot.comments_snapshot, true);
  assert.equal(snapshot.comments[0].messages[0].body, "Original");
  const reply = change("reply", { body: "Reply" });
  assert.equal(reply[0].change, "updated");
  assert.deepEqual(
    reply[0].messages.map((m) => m.body),
    ["Reply"],
  );
  assert.deepEqual(change("resolve"), [{ thread_id, change: "resolved" }]);
  assert.deepEqual(open().comments, []);
  const closed = A.getHeads(comments);
  const reopened = change("reopen");
  assert.equal(reopened[0].change, "inserted");
  assert.deepEqual(reopened[0].messages.map((m) => m.body).sort(), ["Original", "Reply"]);
  const active = A.getHeads(comments);
  comments = A.change(comments, (d) => {
    delete d.threads[thread_id];
  });
  assert.deepEqual(open(active).comments, [{ thread_id, change: "deleted" }]);
  assert.deepEqual(open(closed).comments, []);
});

test("comment defaults return compact changes and all mode only changed current messages", (t) => {
  const doc = page();
  let { comments, result: ids } = comment(doc, newCommentsDoc(), {
    block_id: "one",
    body: "Old visible message",
  });
  const before = A.getHeads(doc),
    commentsBefore = A.getHeads(comments);
  let reply;
  ({ comments } = commentChange(doc, comments, (apply) => {
    reply = apply({ action: "reply", thread_id: ids.thread_id, body: "New reply" });
    apply({ action: "resolve", thread_id: ids.thread_id });
  }));
  // Comment writes never move the Page's heads.
  assert.deepEqual(A.getHeads(doc), before);
  const fork = t.mock.method(A.getBackend(comments), "fork");
  const summary = readBoth(doc, comments, before, commentsBefore);
  assert.equal(fork.mock.callCount(), 0);
  assert.deepEqual(summary.comment_heads, A.getHeads(comments));
  assert.deepEqual(summary.changes, []);
  assert.equal(summary.comments.length, 1);
  assert.equal(summary.comments[0].state, "resolved");
  assert.equal(summary.comments[0].message_count, 2);
  assert.equal(summary.comments[0].messages, undefined);
  const all = readBoth(doc, comments, before, commentsBefore, { comments: "all" });
  assert.equal(all.comments[0].messages.length, 1);
  assert.equal(all.comments[0].messages[0].id, reply.message_id);
  assert.equal(all.comments[0].messages[0].body, "New reply");
  assert.doesNotMatch(JSON.stringify(all), /Old visible message/);
  assert.deepEqual(
    readBoth(doc, comments, before, commentsBefore, { comments: "none" }).comments,
    [],
  );
  // Without a comments baseline the delta is unknown: every current thread,
  // flagged as a snapshot, so an older client keeps seeing comments.
  const unknown = readBoth(doc, comments, before);
  assert.equal(unknown.comments_snapshot, true);
  assert.equal(unknown.comments.length, 1);
  assert.equal(unknown.comments[0].change, "snapshot");
  assert.equal(unknown.comments[0].thread_id, ids.thread_id);
  assert.equal(unknown.comments[0].messages, undefined, "summary mode carries no bodies");
  const unknownAll = readBoth(doc, comments, before, undefined, { comments: "all" });
  assert.equal(unknownAll.comments[0].messages.length, 2);
  assert.equal(
    readBoth(doc, comments, before, undefined, { comments: "none" }).comments_snapshot,
    undefined,
  );
  assert.throws(
    () => readBoth(doc, comments, before, ["0".repeat(64)]),
    errorCode(409, "resync_required"),
  );
});

test("comment tombstones and removed threads/messages never export old bodies or authors", () => {
  const doc = page();
  let one, two, three;
  let { comments } = commentChange(doc, newCommentsDoc(), (apply) => {
    one = apply(
      { block_id: "one", body: "SECRET TOMBSTONE" },
      { ...author, displayName: "SECRET AUTHOR" },
    );
    two = apply({ block_id: "one", body: "SECRET THREAD" });
    three = apply({ action: "reply", thread_id: one.thread_id, body: "SECRET REMOVED" });
  });
  const before = A.getHeads(doc),
    commentsBefore = A.getHeads(comments);
  ({ comments } = commentChange(doc, comments, (apply, draft) => {
    apply({ action: "delete_message", thread_id: one.thread_id, message_id: one.message_id });
    // Raw removals a peer could sync; the authority check refuses them, but
    // the projection must stay safe either way.
    delete draft.threads[one.thread_id].messages[three.message_id];
    delete draft.threads[two.thread_id];
  }));
  const result = readBoth(doc, comments, before, commentsBefore, { comments: "all" });
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  assert.ok(result.comments.some((c) => c.thread_id === two.thread_id && c.change === "deleted"));
  const updated = result.comments.find((c) => c.thread_id === one.thread_id);
  assert.equal(updated.messages.length, 1);
  assert.equal(updated.messages[0].body, undefined);
  assert.equal(updated.messages[0].author, undefined);
  assert.deepEqual(updated.removed_message_ids, [three.message_id]);
});

test("moving text before a comment does not itself count as a comment mutation", () => {
  let doc = page();
  const { comments } = comment(doc, newCommentsDoc(), {
    block_id: "one",
    selected_text: "Second",
    body: "Discuss",
  });
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) =>
    replaceMatch(draft, "one", { match_text: "First", replacement: "Much longer first" }),
  );
  assert.deepEqual(readBoth(doc, comments, before, A.getHeads(comments)).comments, []);
});

test("byte budget errors return counts and recovery guidance, never a truncated success", () => {
  let doc = page();
  const before = A.getHeads(doc);
  doc = A.change(doc, (draft) => setRichMarkdown(draft, "one", "🌊".repeat(2000)));
  assert.throws(
    () => read(doc, before, { max_bytes: 4096 }),
    (error) => {
      assert.equal(error.code, "changes_budget_exceeded");
      assert.equal(error.status, 413);
      assert.equal(error.details.max_bytes, 4096);
      assert.ok(error.details.required_bytes > 4096);
      assert.ok(error.details.counts.changes > 0);
      assert.equal(error.details.changes, undefined);
      return true;
    },
  );
  assert.ok(read(doc, before, { max_bytes: 16384 }).changes.length);
});

test("selectors reject unsupported modes and unbounded arguments", () => {
  const doc = page(),
    heads = A.getHeads(doc);
  for (const args of [
    { comments: "unread" },
    { comments: null },
    { max_bytes: 4095 },
    { max_bytes: 262145 },
    { max_bytes: 4.5 },
    { unexpected: true },
  ])
    assert.throws(() => read(doc, heads, args), errorCode(400, "invalid_change_selector"));
});

/** The order `baseline` (ids) becomes after the change feed's `entries` for
 * that scope, from the feed alone: drop what was deleted or moved, then
 * place each inserted or moved entry before its before_node_id (at the end
 * for null), last entry first, so every entry's successor is already in
 * place. */
function reconstruct(baseline, entries) {
  const placed = entries.filter(
    (entry) => entry.change === "inserted" || entry.change === "moved" || entry.moved,
  );
  const gone = new Set(
    entries.filter((entry) => entry.change === "deleted").map((entry) => entry.node_id),
  );
  for (const entry of placed) gone.add(entry.node_id);
  const order = baseline.filter((id) => !gone.has(id));
  for (const entry of [...placed].reverse()) {
    assert.ok(Object.hasOwn(entry, "before_node_id"), JSON.stringify(entry));
    const at = entry.before_node_id === null ? order.length : order.indexOf(entry.before_node_id);
    assert.ok(at >= 0, `${entry.before_node_id} is placed`);
    order.splice(at, 0, entry.node_id);
  }
  return order;
}
const marker = () => ({
  type: new A.ImmutableString("paragraph"),
  parents: [],
  attrs: {},
  isEmbed: false,
});
/** A new paragraph holding `text`, written as the editor writes one: its
 * marker at text offset `at`, then its text. */
function insertParagraph(doc, key, at, text) {
  A.splitBlock(doc, textPath(key), at, marker());
  A.splice(doc, textPath(key), at + 1, 0, text);
}
const markerAt = (doc, key, id) => nodeIds(doc, key).find((entry) => entry.id === id).at;

test("inserted and moved entries carry before_node_id, so the feed rebuilds node order", () => {
  let doc = A.from(createPageData({ pageId: "placement", title: "Placement" }));
  doc = A.change(doc, (draft) => initializePage(draft, "Alpha\n\nBravo\n\nCharlie"));
  const [key] = orderedBlockIds(doc);
  const baseline = nodeAddresses(doc, key);
  const heads = A.getHeads(doc);
  const cases = {
    "insert at the front": (draft) => insertParagraph(draft, key, 0, "Front"),
    "insert between": (draft) =>
      insertParagraph(draft, key, markerAt(draft, key, baseline[1]), "Between"),
    "insert at the end": (draft) =>
      insertParagraph(draft, key, draft.blocks[key].richText.length, "End"),
    "insert next to a deletion": (draft) => {
      const start = markerAt(draft, key, baseline[1]);
      const end = markerAt(draft, key, baseline[2]);
      A.splice(draft, textPath(key), start, end - start);
      insertParagraph(draft, key, start, "Replacement");
    },
  };
  for (const [name, edit] of Object.entries(cases)) {
    const after = A.change(A.clone(doc), edit);
    const feed = read(after, heads).changes.filter((entry) => entry.scope === "node");
    assert.deepEqual(reconstruct(baseline, feed), nodeAddresses(after, key), name);
    for (const entry of feed.filter((item) => item.change !== "deleted"))
      assert.ok(Array.isArray(entry.heading_path), name);
  }
});

test("before_node_id names the next node that has an id, past unmarked text", () => {
  // A code block, then an image and text a merge left with no marker, then a
  // paragraph: the middle node has no id.
  const { doc, id: key } = pageWithSpans(SHAPES["image-after-code"]);
  const baseline = nodeAddresses(doc, key);
  assert.deepEqual(
    baseline.map((id) => id !== null),
    [true, false, true],
  );
  const heads = A.getHeads(doc);
  const path = textPath(key);
  const named = (ids) => ids.filter((id) => id !== null);
  const nodeFeed = (after) => read(after, heads).changes.filter((entry) => entry.scope === "node");

  // A rule holds nothing, so the unmarked text stays a node of its own after it.
  const inserted = A.change(A.clone(doc), (draft) =>
    A.splitBlock(draft, path, markerAt(draft, key, baseline[0]) + 2, {
      ...marker(),
      type: new A.ImmutableString("horizontal-rule"),
    }),
  );
  const current = nodeAddresses(inserted, key);
  assert.deepEqual(
    current.map((id) => id !== null),
    [true, true, false, true],
  );
  const rule = nodeFeed(inserted).find((entry) => entry.change === "inserted");
  assert.equal(rule.node_id, current[1]);
  assert.equal(rule.before_node_id, baseline[2]);
  assert.deepEqual(
    reconstruct(
      named(baseline),
      nodeFeed(inserted).filter((entry) => entry.node_id !== null),
    ),
    named(current),
  );

  // A deleted node's place is read at the baseline, by the same rule.
  const deleted = A.change(A.clone(doc), (draft) => A.splice(draft, path, 0, 2));
  const gone = nodeFeed(deleted).find((entry) => entry.change === "deleted");
  assert.equal(gone.node_id, baseline[0]);
  assert.equal(gone.before_node_id, baseline[2]);

  // Consecutive deletions can share a successor across an unmarked node.
  const removed = A.change(A.clone(doc), (draft) => {
    delete draft.blocks[key];
  });
  assert.deepEqual(
    nodeFeed(removed).map((entry) => entry.before_node_id),
    [baseline[2], baseline[2], null],
  );

  // Null only when no node with an id follows.
  const last = A.change(A.clone(doc), (draft) =>
    insertParagraph(draft, key, draft.blocks[key].richText.length, "End"),
  );
  assert.equal(nodeFeed(last).find((entry) => entry.change === "inserted").before_node_id, null);
});

test("inserted and moved nodes across internal blocks carry Page-wide before_node_id", () => {
  let doc = A.from(createPageData({ pageId: "block-placement", title: "Placement" }));
  doc = A.change(doc, (draft) => {
    initializePage(draft, "One");
    appendBlock(draft, "Two");
    appendBlock(draft, "Three");
  });
  const edit = (current, operations) =>
    A.change(A.clone(current), (draft) =>
      applyPageOperation(draft, { operation: "edit_page", arguments: { operations } }),
    );
  const keys = orderedBlockIds(doc);
  const allNodes = (current) =>
    orderedBlockIds(current).flatMap((key) => nodeAddresses(current, key));
  const baseline = allNodes(doc);
  const heads = A.getHeads(doc);
  const front = A.change(A.clone(doc), (draft) => {
    const key = "front-block";
    draft.blocks[key] = { position: positionForInsertion(draft, null), richText: "" };
    setRichMarkdown(draft, key, "Front");
  });
  const moved = A.change(A.clone(doc), (draft) => {
    draft.blocks[keys[2]].position = positionForInsertion(draft, null, keys[2]);
  });
  const replacedBlock = A.change(A.clone(doc), (draft) => {
    delete draft.blocks[keys[1]];
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          { op: "insert_markdown", markdown: "Replacement", after_node_id: baseline[0] },
        ],
      },
    });
  });
  const cases = {
    "a block at the front": front,
    "insert between": [{ op: "insert_markdown", markdown: "Between", after_node_id: baseline[0] }],
    "insert after the last node": [
      { op: "insert_markdown", markdown: "End", after_node_id: baseline[2] },
    ],
    "a move": moved,
    "insert next to a deletion": replacedBlock,
  };
  for (const [name, change] of Object.entries(cases)) {
    const after = Array.isArray(change) ? edit(doc, change) : change;
    const feed = read(after, heads).changes;
    assert.ok(
      feed.every((entry) => entry.scope === "node" && !("block" in entry)),
      name,
    );
    assert.ok(
      feed.some((entry) => entry.change === "inserted" || entry.change === "moved"),
      name,
    );
    assert.deepEqual(reconstruct(baseline, feed), allNodes(after), name);
  }
  // Null and an omitted after_node_id place nodes at the very start and end of the Page.
  for (const [name, after_node_id] of [
    ["insert into the first block", null],
    ["insert into the last block", undefined],
  ]) {
    const after = edit(doc, [
      {
        op: "insert_markdown",
        markdown: "Flow",
        ...(after_node_id !== undefined && { after_node_id }),
      },
    ]);
    const feed = read(after, heads).changes;
    assert.deepEqual(reconstruct(baseline, feed), allNodes(after), name);
  }
});
