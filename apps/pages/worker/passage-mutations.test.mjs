import assert from "node:assert/strict";
import { readRevision } from "./operation-journal.ts";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage, projectPage } from "../model/page.ts";
import { textPath } from "../model/richtext.ts";
import { blockAddress, nodeAddresses } from "../model/addresses.ts";
import { footnoteDefinitions } from "../model/footnotes.ts";
import { documentMutation, operationKey, recoverDocumentMutations } from "./mutations.ts";
import { headsFor } from "./revisions.ts";

class Storage {
  values = new Map();
  durable = new Map();
  beforeSync;
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key)) await this.put(name, entry);
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    this.values.delete(key);
  }
  async list({ prefix = "", limit = Infinity, startAfter } = {}) {
    return new Map(
      [...this.values]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .filter(([key]) => key.startsWith(prefix) && (!startAfter || key > startAfter))
        .slice(0, limit),
    );
  }
  async sync() {
    this.beforeSync?.();
    this.durable = structuredClone(this.values);
  }
}

function fixture(t, markdown = "Alpha first.\n\nBeta second.\n\nKeep the tail.") {
  const storage = new Storage();
  let doc = A.change(
    A.from(createPageData({ pageId: "passage-fixture", title: "Passage fixture" })),
    (draft) => initializePage(draft, markdown),
  );
  const id = Object.keys(doc.blocks)[0];
  const block = blockAddress(doc, id);
  const identity = { principal: "user:passage-fixture", driver: "Codex" };
  const handle = {
    doc: () => doc,
    async update(fn) {
      doc = fn(doc);
    },
  };
  let applications = 0;
  const appliedArguments = [];
  const context = (args, overrides = {}) => ({
    storage,
    handle,
    operation: "edit_page",
    args,
    identity,
    apply(draft, effectiveArgs) {
      applications++;
      appliedArguments.push(structuredClone(effectiveArgs));
      return applyPageOperation(draft, {
        operation: "edit_page",
        arguments: effectiveArgs,
        identity,
      });
    },
    flush: () => storage.sync(),
    ...overrides,
  });
  const native = (fn) => {
    doc = A.change(doc, fn);
  };
  const replace = (match, replacement) =>
    native((draft) => {
      const start = draft.blocks[id].richText.indexOf(match);
      assert.ok(start >= 0);
      A.splice(draft, textPath(id), start, match.length, replacement);
    });
  /** Another writer's change, as page scope applies `operations` now. */
  const edit = (operations) =>
    native((draft) => {
      applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
    });
  const revision = (heads = A.getHeads(doc)) => readRevision(storage, "page", heads);
  const args = async (overrides = {}) => ({
    nonce: `passage-${crypto.randomUUID()}`,
    revision: await revision(),
    conflict_scope: "target",
    operations: [{ op: "replace_match", node_id: block, match_text: "Beta", replacement: "Agent" }],
    ...overrides,
  });
  t.after(() => A.free(doc));
  return {
    storage,
    handle,
    id,
    block,
    context,
    native,
    replace,
    edit,
    args,
    revision,
    heads: (handle) => headsFor(storage, "page", handle),
    nodes: () => nodeAddresses(doc, id),
    key: (args) => operationKey(args, identity, "page"),
    appliedArguments,
    applications: () => applications,
    markdown: () => projectPage(doc).blocks[0].markdown,
  };
}

const operationEntries = (f) =>
  [...f.storage.values].filter(([key]) => key.startsWith("host/operation/"));

test("target-scoped stale edit preserves an unrelated native edit in the same rich block", async (t) => {
  const f = fixture(t);
  const args = await f.args();
  const object = A.getObjectId(f.handle.doc().blocks[f.id], "richText");
  f.replace("Alpha", "Human");
  const observed = A.getHeads(f.handle.doc());
  const receipt = await documentMutation(f.context(args));
  assert.equal(f.markdown(), "Human first.\n\nAgent second.\n\nKeep the tail.");
  assert.equal(A.getObjectId(f.handle.doc().blocks[f.id], "richText"), object);
  assert.equal(receipt.concurrency.rebased, true);
  assert.equal(receipt.concurrency.base_revision, args.revision);
  assert.deepEqual(await f.heads(receipt.concurrency.observed_revision), observed);
  assert.deepEqual(await f.heads(receipt.revision), A.getHeads(f.handle.doc()));
  assert.equal(f.applications(), 1);
});

test("a node id follows its native passage after an earlier paragraph is inserted", async (t) => {
  const f = fixture(t, "First apple.\n\nSecond apple.\n\nTail.");
  const second = nodeAddresses(f.handle.doc(), f.id)[1];
  assert.ok(second);
  const args = await f.args({
    operations: [
      {
        op: "replace_match",
        node_id: second,
        match_text: "apple",
        replacement: "pear",
      },
    ],
  });
  f.native((draft) => {
    A.splitBlock(draft, textPath(f.id), 0, {
      type: new A.ImmutableString("paragraph"),
      parents: [],
      attrs: {},
      isEmbed: false,
    });
    // A new first paragraph, under its own marker, before the old one.
    A.splice(draft, textPath(f.id), 1, 0, "New introduction.");
  });
  assert.equal(f.markdown(), "New introduction.\n\nFirst apple.\n\nSecond apple.\n\nTail.");
  const receipt = await documentMutation(f.context(args));
  assert.equal(receipt.concurrency.rebased, true);
  // The id names the same node at any revision: the edit applies as sent.
  assert.deepEqual(f.appliedArguments[0].operations, args.operations);
  assert.equal(f.markdown(), "New introduction.\n\nFirst apple.\n\nSecond pear.\n\nTail.");
});

for (const conflict of [
  "text",
  "same-visible-replacement",
  "formatting",
  "deleted-block",
  "replaced-block-object",
]) {
  test(`changed target (${conflict}) rejects before recording or applying an intent`, async (t) => {
    const f = fixture(t);
    const args = await f.args();
    if (conflict === "deleted-block") {
      f.native((draft) => {
        delete draft.blocks[f.id];
      });
    } else if (conflict === "replaced-block-object") {
      const replacement = A.toJS(f.handle.doc()).blocks[f.id];
      f.native((draft) => {
        draft.blocks[f.id] = replacement;
      });
    } else if (conflict === "formatting") {
      f.native((draft) => {
        const start = draft.blocks[f.id].richText.indexOf("Beta");
        A.mark(draft, textPath(f.id), { start, end: start + 4, expand: "none" }, "bold", true);
      });
    } else f.replace("Beta", conflict === "text" ? "Human" : "Beta");
    const before = A.save(f.handle.doc());
    await assert.rejects(
      documentMutation(f.context(args)),
      (error) => error.status === 409 && error.code === "edit_conflict",
    );
    assert.deepEqual(A.save(f.handle.doc()), before);
    assert.equal(f.applications(), 0);
    assert.equal(operationEntries(f).length, 0);
  });
}

test("page scope rejects an unrelated stale revision", async (t) => {
  const f = fixture(t);
  const args = await f.args({ conflict_scope: "page" });
  f.replace("Alpha", "Human");
  await assert.rejects(
    documentMutation(f.context(args)),
    (error) => error.status === 409 && error.code === "stale_revision",
  );
  assert.equal(f.applications(), 0);
  assert.equal(operationEntries(f).length, 0);
});

test("a batch with no scope applies past an unrelated native edit", async (t) => {
  const f = fixture(t);
  const args = await f.args({ conflict_scope: undefined });
  f.replace("Alpha", "Human");
  const observed = A.getHeads(f.handle.doc());
  const receipt = await documentMutation(f.context(args));
  assert.equal(f.markdown(), "Human first.\n\nAgent second.\n\nKeep the tail.");
  assert.equal(receipt.concurrency.rebased, true);
  assert.equal(receipt.concurrency.base_revision, args.revision);
  assert.deepEqual(await f.heads(receipt.concurrency.observed_revision), observed);
  // An exact retry returns the receipt it journaled, after later edits too.
  f.replace("Human", "Later");
  assert.deepEqual(await documentMutation(f.context(args)), receipt);
  assert.equal(f.applications(), 1);
});

test("a batch with no scope at the current revision applies as page scope does", async (t) => {
  const f = fixture(t);
  // The second operation matches text the first one writes, which no
  // target-scoped batch can do: its targets are found at the revision read.
  const operations = [
    { op: "replace_match", node_id: f.block, match_text: "Beta", replacement: "Agent" },
    { op: "format_match", node_id: f.block, match_text: "Agent", add: { strong: true } },
  ];
  await assert.rejects(
    documentMutation(f.context(await f.args({ operations }))),
    (error) => error.status === 400 && error.code === "invalid_edit_selector",
  );
  const args = await f.args({ conflict_scope: undefined, operations });
  const receipt = await documentMutation(f.context(args));
  assert.equal(f.markdown(), "Alpha first.\n\n**Agent** second.\n\nKeep the tail.");
  assert.equal(Object.hasOwn(receipt, "concurrency"), false);
  assert.equal(f.applications(), 1);
});

test("a changed passage refuses a batch with no scope as edit_conflict", async (t) => {
  const f = fixture(t);
  const args = await f.args({ conflict_scope: undefined });
  f.replace("Beta", "Human");
  const before = A.save(f.handle.doc());
  await assert.rejects(documentMutation(f.context(args)), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "edit_conflict");
    assert.deepEqual(error.details.conflicts, [
      { node_id: f.block, reason: "target_text_changed" },
    ]);
    return true;
  });
  assert.deepEqual(A.save(f.handle.doc()), before);
  assert.equal(f.applications(), 0);
  assert.equal(operationEntries(f).length, 0);
});

// Each batch applies at the revision it read. Past it, the guard can't tell
// whether its passages are the ones the caller meant, so the refusal is the
// one page scope gives: the caller resends at the current revision.
for (const [name, operations] of [
  ["a title", () => [{ op: "set_title", title: "Agent title" }]],
  ["a deletion", (f) => [{ op: "delete_node", node_id: f.nodes()[2] }]],
  [
    "an insert beside a deletion",
    (f) => [
      { op: "insert_markdown", markdown: "Agent paragraph." },
      { op: "delete_node", node_id: f.nodes()[2] },
    ],
  ],
  [
    "a passage operation that matches what an insert wrote",
    (f) => [
      { op: "insert_markdown", markdown: "Agent paragraph.", after_node_id: f.nodes()[2] },
      { op: "replace_match", node_id: f.block, match_text: "Agent", replacement: "Our" },
    ],
  ],
  [
    "format_match with all",
    (f) => [
      { op: "format_match", node_id: f.block, match_text: "second", all: true, add: { em: true } },
    ],
  ],
  [
    "an operation that depends on an earlier one",
    (f) => [
      { op: "replace_match", node_id: f.block, match_text: "Beta", replacement: "Agent" },
      { op: "format_match", node_id: f.block, match_text: "Agent", add: { strong: true } },
    ],
  ],
  [
    "overlapping targets",
    (f) => [
      {
        op: "replace_match",
        node_id: f.block,
        match_text: "Beta second",
        replacement: "Beta third",
      },
      { op: "format_match", node_id: f.block, match_text: "Beta", add: { strong: true } },
    ],
  ],
]) {
  test(`a batch with no scope holding ${name} keeps the exact-revision guard`, async (t) => {
    const f = fixture(t);
    const args = await f.args({ conflict_scope: undefined, operations: operations(f) });
    f.replace("Alpha", "Human");
    const before = A.save(f.handle.doc());
    await assert.rejects(documentMutation(f.context(args)), (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, "stale_revision");
      assert.deepEqual(error.details, { current_heads: A.getHeads(f.handle.doc()).sort() });
      return true;
    });
    assert.deepEqual(A.save(f.handle.doc()), before);
    assert.equal(f.applications(), 0);
    assert.equal(operationEntries(f).length, 0);
    // The same batch applies at the revision the refusal named.
    await documentMutation(
      f.context({ ...args, nonce: `resent-${crypto.randomUUID()}`, revision: await f.revision() }),
    );
    assert.equal(f.applications(), 1);
  });
}

test("an insert with no scope applies past an unrelated native edit", async (t) => {
  const f = fixture(t);
  const args = await f.args({
    conflict_scope: undefined,
    operations: [
      { op: "insert_markdown", markdown: "After alpha.", after_node_id: f.nodes()[0] },
      { op: "insert_markdown", markdown: "Appended." },
    ],
  });
  f.replace("Beta", "Human");
  const observed = A.getHeads(f.handle.doc());
  const receipt = await documentMutation(f.context(args));
  assert.equal(
    f.markdown(),
    "Alpha first.\n\nAfter alpha.\n\nHuman second.\n\nKeep the tail.\n\nAppended.",
  );
  assert.equal(receipt.concurrency.rebased, true);
  assert.equal(receipt.concurrency.base_revision, args.revision);
  assert.deepEqual(await f.heads(receipt.concurrency.observed_revision), observed);
  assert.deepEqual(f.appliedArguments[0].operations, args.operations);
  // An exact retry returns the receipt it journaled, after later edits too.
  f.replace("Human", "Later");
  assert.deepEqual(await documentMutation(f.context(args)), receipt);
  assert.equal(f.applications(), 1);
});

test("passage operations and inserts with no scope apply together past a native edit", async (t) => {
  const f = fixture(t);
  const args = await f.args({
    conflict_scope: undefined,
    operations: [
      { op: "insert_markdown", markdown: "After alpha.", after_node_id: f.nodes()[0] },
      { op: "replace_match", node_id: f.block, match_text: "Beta", replacement: "Agent" },
      { op: "insert_markdown", markdown: "Appended." },
    ],
  });
  f.replace("tail", "ending");
  const receipt = await documentMutation(f.context(args));
  assert.equal(
    f.markdown(),
    "Alpha first.\n\nAfter alpha.\n\nAgent second.\n\nKeep the ending.\n\nAppended.",
  );
  assert.equal(receipt.concurrency.rebased, true);
  assert.equal(f.applications(), 1);
});

test("an insert after a node deleted since the read refuses edit_conflict", async (t) => {
  const f = fixture(t);
  const anchor = f.nodes()[1];
  const args = await f.args({
    conflict_scope: undefined,
    operations: [{ op: "insert_markdown", markdown: "After beta.", after_node_id: anchor }],
  });
  f.edit([{ op: "delete_node", node_id: anchor }]);
  const before = A.save(f.handle.doc());
  await assert.rejects(documentMutation(f.context(args)), (error) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "edit_conflict");
    assert.deepEqual(error.details, {
      current_heads: A.getHeads(f.handle.doc()),
      conflicts: [{ node_id: anchor, reason: "anchor_deleted" }],
    });
    return true;
  });
  assert.deepEqual(A.save(f.handle.doc()), before);
  assert.equal(f.applications(), 0);
  assert.equal(operationEntries(f).length, 0);
  // Page scope refuses the same batch for its revision alone.
  await assert.rejects(
    documentMutation(
      f.context({ ...args, nonce: `scoped-${crypto.randomUUID()}`, conflict_scope: "page" }),
    ),
    (error) => error.status === 409 && error.code === "stale_revision",
  );
});

test("an insert that rewrites a footnote needs the exact revision", async (t) => {
  const f = fixture(t);
  const note = "11111111-1111-4111-8111-111111111111";
  const body = () => footnoteDefinitions(f.handle.doc(), [note])[0].markdown;
  f.edit([{ op: "insert_markdown", markdown: `Noted.[^${note}]\n\n[^${note}]: Initial note.` }]);
  const args = await f.args({
    conflict_scope: undefined,
    operations: [
      { op: "insert_markdown", markdown: `Again.[^${note}]\n\n[^${note}]: Agent note.` },
    ],
  });
  // Another writer revises the note the insert defines again.
  f.edit([{ op: "set_footnote", note_id: note, markdown: "Their revision." }]);
  const before = A.save(f.handle.doc());
  await assert.rejects(
    documentMutation(f.context(args)),
    (error) => error.status === 409 && error.code === "stale_revision",
  );
  assert.deepEqual(A.save(f.handle.doc()), before);
  assert.equal(body(), "Their revision.");
  assert.equal(f.applications(), 0);
  assert.equal(operationEntries(f).length, 0);
  // Read again, the same insert rewrites the note as it does at any current
  // revision.
  const receipt = await documentMutation(
    f.context({ ...args, nonce: `current-${crypto.randomUUID()}`, revision: await f.revision() }),
  );
  assert.equal(receipt.concurrency, undefined);
  assert.equal(body(), "Agent note.");
});

test("an insert past a changed revision refuses as it does at the current one", async (t) => {
  const f = fixture(t);
  const anchor = f.nodes()[0];
  const args = await f.args({
    conflict_scope: undefined,
    operations: [{ op: "insert_markdown", markdown: "- mine", after_node_id: anchor }],
  });
  // Another writer puts a list directly after the same node.
  f.edit([{ op: "insert_markdown", markdown: "- theirs", after_node_id: anchor }]);
  const before = A.save(f.handle.doc());
  const joins = (error) => error.status === 400 && error.code === "nodes_would_join";
  await assert.rejects(documentMutation(f.context(args)), joins);
  await assert.rejects(
    documentMutation(
      f.context({ ...args, nonce: `current-${crypto.randomUUID()}`, revision: await f.revision() }),
    ),
    joins,
  );
  assert.deepEqual(A.save(f.handle.doc()), before);
  assert.equal(operationEntries(f).length, 0);
});

test("an insert with no scope is checked again after external preparation", async (t) => {
  const f = fixture(t);
  const [first, second] = f.nodes();
  const after = (node, markdown) => ({ op: "insert_markdown", markdown, after_node_id: node });
  // An unrelated edit lands while the batch prepares: the insert applies past it.
  const unrelated = await f.args({
    conflict_scope: undefined,
    operations: [after(first, "After alpha.")],
  });
  const receipt = await documentMutation(
    f.context(unrelated, { prepare: async () => f.replace("Beta", "Human") }),
  );
  assert.equal(receipt.concurrency.rebased, true);
  assert.equal(f.markdown(), "Alpha first.\n\nAfter alpha.\n\nHuman second.\n\nKeep the tail.");
  // The node it follows is deleted while the batch prepares.
  const deleted = await f.args({
    conflict_scope: undefined,
    operations: [after(second, "After beta.")],
  });
  await assert.rejects(
    documentMutation(
      f.context(deleted, {
        prepare: async () => f.edit([{ op: "delete_node", node_id: second }]),
      }),
    ),
    (error) => error.status === 409 && error.code === "edit_conflict",
  );
  assert.equal(f.applications(), 1);
});

test("a batch with no scope is checked again after external preparation", async (t) => {
  const f = fixture(t);
  // An unrelated edit lands while the batch prepares: it applies past it.
  const unrelated = await f.args({ conflict_scope: undefined });
  const receipt = await documentMutation(
    f.context(unrelated, { prepare: async () => f.replace("Alpha", "Human") }),
  );
  assert.equal(receipt.concurrency.rebased, true);
  assert.equal(f.markdown(), "Human first.\n\nAgent second.\n\nKeep the tail.");
  // An edit to the passage itself lands while the batch prepares.
  const changed = await f.args({
    conflict_scope: undefined,
    operations: [{ op: "replace_match", node_id: f.block, match_text: "tail", replacement: "end" }],
  });
  await assert.rejects(
    documentMutation(f.context(changed, { prepare: async () => f.replace("tail", "story") })),
    (error) => error.status === 409 && error.code === "edit_conflict",
  );
  assert.equal(f.applications(), 1);
});

test("one changed passage rejects the complete target-scoped batch before either edit", async (t) => {
  const f = fixture(t);
  const args = await f.args({
    operations: [
      { op: "replace_match", node_id: f.block, match_text: "Beta", replacement: "Agent" },
      { op: "replace_match", node_id: f.block, match_text: "tail", replacement: "ending" },
    ],
  });
  f.replace("tail", "human ending");
  const before = A.save(f.handle.doc());
  await assert.rejects(
    documentMutation(f.context(args)),
    (error) => error.status === 409 && error.code === "edit_conflict",
  );
  assert.deepEqual(A.save(f.handle.doc()), before);
  assert.match(f.markdown(), /Beta second/);
  assert.equal(f.applications(), 0);
  assert.equal(operationEntries(f).length, 0);
});

test("target mode records a non-rebased receipt when its revision is current", async (t) => {
  const f = fixture(t);
  const args = await f.args();
  const receipt = await documentMutation(f.context(args));
  assert.deepEqual(receipt.concurrency, {
    rebased: false,
    base_revision: args.revision,
    observed_revision: args.revision,
  });
  const bytes = A.save(f.handle.doc());
  assert.deepEqual(await documentMutation(f.context(args)), receipt);
  assert.deepEqual(A.save(f.handle.doc()), bytes);
  assert.equal(f.applications(), 1);
});

test("a native target edit during external preparation is caught by the second guard", async (t) => {
  const f = fixture(t);
  const args = await f.args();
  let prepared = 0;
  await assert.rejects(
    documentMutation(
      f.context(args, {
        async prepare() {
          prepared++;
          f.replace("Beta", "Human");
        },
      }),
    ),
    (error) => error.status === 409 && error.code === "edit_conflict",
  );
  assert.equal(prepared, 1);
  assert.equal(f.applications(), 0);
  assert.equal(operationEntries(f).length, 0);
  assert.match(f.markdown(), /Human second/);
});

test("native overlap after synchronous capture merges normally and exact retry never reauthors", async (t) => {
  const f = fixture(t);
  const args = await f.args();
  const observed = A.getHeads(f.handle.doc());
  let flushes = 0;
  const receipt = await documentMutation(
    f.context(args, {
      async flush() {
        if (++flushes === 1) f.replace("Beta", "Human");
        await f.storage.sync();
      },
    }),
  );
  assert.match(f.markdown(), /Human/);
  assert.match(f.markdown(), /Agent/);
  assert.deepEqual(receipt.concurrency, {
    rebased: false,
    base_revision: args.revision,
    observed_revision: args.revision,
  });
  assert.ok(A.hasHeads(f.handle.doc(), await f.heads(receipt.revision)));
  assert.notDeepEqual(A.getHeads(f.handle.doc()), await f.heads(receipt.revision));
  const bytes = A.save(f.handle.doc());
  const replay = f.context(args, {
    prepare: () => assert.fail("a retry must not repeat preparation"),
    apply: () => assert.fail("a retry must not author a new edit"),
  });
  assert.deepEqual(await documentMutation(replay), receipt);
  assert.deepEqual(A.save(f.handle.doc()), bytes);
  assert.equal(f.applications(), 1);
});

for (const [recovery, conflict_scope] of [
  ["retry", "target"],
  ["startup", "target"],
  ["retry", undefined],
  ["startup", undefined],
]) {
  test(`pending ${conflict_scope ?? "unscoped"} edit retains its bytes and receipt through ${recovery} after later edits`, async (t) => {
    const f = fixture(t);
    const args = await f.args({ conflict_scope });
    f.replace("Alpha", "Human");
    let flushes = 0;
    await assert.rejects(
      documentMutation(
        f.context(args, {
          async flush() {
            if (++flushes === 2) throw Error("Interrupted passage durability");
            await f.storage.sync();
          },
        }),
      ),
      /Interrupted passage durability/,
    );
    const key = await f.key(args);
    const pending = await f.storage.get(key);
    assert.equal(pending.pending, true);
    assert.equal(pending.receipt.concurrency.rebased, true);
    f.replace("Agent", "Later human");
    const beforeReplay = A.save(f.handle.doc());
    if (recovery === "startup")
      await recoverDocumentMutations(f.storage, f.handle, () => f.storage.sync());
    const replay = f.context(args, {
      prepare: () => assert.fail("pending replay must skip prerequisites"),
      apply: () => assert.fail("pending replay must reuse recorded bytes"),
    });
    assert.deepEqual(await documentMutation(replay), pending.receipt);
    assert.deepEqual(await documentMutation(replay), pending.receipt);
    assert.deepEqual(A.save(f.handle.doc()), beforeReplay);
    assert.equal((await f.storage.get(key)).pending, false);
    assert.equal(f.applications(), 1);
  });
}

test("crash after journaling but before apply replays the recorded passage against later native edits", async (t) => {
  const f = fixture(t);
  const args = await f.args();
  f.replace("Alpha", "Human");
  let interrupted = false;
  f.storage.beforeSync = () => {
    if (!interrupted && operationEntries(f).some(([, entry]) => entry.pending)) {
      interrupted = true;
      // The intent reached durable storage but its acknowledgement was lost.
      f.storage.durable = structuredClone(f.storage.values);
      throw Error("Crash after passage intent put");
    }
  };
  await assert.rejects(documentMutation(f.context(args)), /Crash after passage intent put/);
  const key = await f.key(args);
  const pending = await f.storage.get(key);
  assert.equal(pending.pending, true);
  assert.match(f.markdown(), /Beta second/);
  f.storage.beforeSync = undefined;
  f.storage.values = structuredClone(f.storage.durable);
  f.replace("Keep the tail", "Later human tail");
  await recoverDocumentMutations(f.storage, f.handle, () => f.storage.sync());
  assert.equal(f.markdown(), "Human first.\n\nAgent second.\n\nLater human tail.");
  assert.ok(A.hasHeads(f.handle.doc(), await f.heads(pending.receipt.revision)));
  const replay = f.context(args, { apply: () => assert.fail("recovery must not reauthor") });
  assert.deepEqual(await documentMutation(replay), pending.receipt);
  assert.equal(f.applications(), 1);
});
