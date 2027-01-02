import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import { history, undo, redo } from "wordgard/history";
import { Command, deleteUnit, enter, insertText, toggleMark } from "wordgard/command";
import { codeBlock, codeBlockLanguage, orderedList } from "wordgard/schema";
import { documentIdToBinary } from "../shared/automerge-url.ts";
import { browser, host } from "../sync/test-helpers.mjs";

/** Resolve once `check` stops throwing; rethrow its last error after 4 s. */
async function eventually(check, timeout = 4000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
import {
  appendBlock,
  applyPageOperation,
  createPageData,
  initializePage,
  projectPage,
} from "../model/page.ts";
import { orderedBlockIds } from "../model/order.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { Leaf, Slice } from "wordgard/doc";
import { textPath, blockMarkdown } from "../model/richtext.ts";
import {
  ADJUSTED_NESTING_CASES,
  ADJUSTED_NESTING_WORDS,
  richFromSource,
} from "../model/richtext-test-support.mjs";
import { updateSpansExactly } from "../model/richtext-format.ts";
import { repairBlockMarkers } from "../model/richtext-page.ts";
import {
  schema,
  Paragraph,
  Strong,
  Emphasis,
  PagesLink,
  Heading,
  CodeBlock,
  OrderedList,
  ListItem,
  CodeBlockLanguage,
  PagesImage,
  PagesHighlight,
  PagesForeignMarks,
  decode,
  encode,
} from "./wordgard-model.ts";
import { MARK_REGISTRY } from "../model/marks.ts";
import FEATURE_FILE from "../model/features.json" with { type: "json" };
import {
  documentFeatures,
  featureRegistry,
  installFeatureRegistryForTests,
} from "../model/schema-features.ts";
import {
  commitEditorTransactions,
  createWordgardBinding,
  remoteEditorPosition,
  wordgardCodeNewlines,
  wordgardForeignMarks,
  wordgardHistory,
  wordgardListJoins,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import { projectChanges } from "./wordgard-projection.ts";
const fixture = (markdown = "hello 🌊 world") =>
  replicaOf(A.change(A.from({ blocks: { one: { markdown } } }), (d) => richFromSource(d, "one")));
/** A replica of `doc` that publishes its own and received changes. */
function replicaOf(doc) {
  const observers = new Set();
  const publish = (before, after, remote) => {
    for (const fn of observers)
      fn({
        remote,
        patches: A.diff(after, A.getHeads(before), A.getHeads(after)),
        patchInfo: { before, after },
      });
  };
  return {
    get doc() {
      return doc;
    },
    change(fn) {
      const before = doc;
      doc = A.change(doc, fn);
      publish(before, doc, false);
    },
    receive(next) {
      const before = doc;
      doc = A.merge(doc, next);
      publish(before, doc, true);
    },
    observeChange(fn) {
      observers.add(fn);
      return () => observers.delete(fn);
    },
    get observerCount() {
      return observers.size;
    },
  };
}
const state = (binding) =>
  GardState.create({
    doc: binding.current.doc,
    config: schema.elements.map((e) => GardState.schemaElement.of(e)),
  });
test("structural edits keep nested opaque image attrs; unsupported values refuse writes", () => {
  for (const source of [
    "![cat](https://example.com/cat.png)",
    "> - ![cat](https://example.com/cat.png)",
  ]) {
    for (const future of ["opaque", { nested: true }]) {
      const replica = fixture(source);
      replica.change((d) => {
        const spans = A.spans(d, textPath("one"));
        for (const span of spans)
          if (span.type === "block" && String(span.value.type) === "image")
            span.value.attrs.future = future;
        A.updateSpans(d, textPath("one"), spans);
      });
      const binding = createWordgardBinding(replica, "one");
      const before = A.spans(replica.doc, textPath("one"));
      const tr = state(binding).update({
        changes: {
          from: binding.current.doc.length,
          insert: [Paragraph.create([Leaf.text("After")])],
        },
      });
      if (typeof future === "object") {
        assert.throws(() => binding.applyEditorTransaction(tr), /newer version/);
        assert.deepEqual(A.spans(replica.doc, textPath("one")), before);
      } else {
        binding.applyEditorTransaction(tr);
        const image = A.spans(replica.doc, textPath("one")).find(
          (s) => s.type === "block" && String(s.value.type) === "image",
        );
        assert.equal(String(image.value.attrs.future), future);
      }
      binding.destroy();
    }
  }
});
test("typing and formatting retain native object identity and exact offsets after the opening marker", () => {
  const replica = fixture(),
    binding = createWordgardBinding(replica, "one");
  const object = A.getObjectId(replica.doc.blocks.one, "richText"),
    cursor = A.getCursor(replica.doc, textPath("one"), 9);
  binding.applyEditorTransaction(
    state(binding).update({ changes: { from: 1, insert: [Leaf.text("New ")] } }),
  );
  assert.equal(replica.doc.blocks.one.richText, "\ufffcNew hello 🌊 world");
  assert.equal(A.spans(replica.doc, textPath("one"))[0].type, "block");
  assert.equal(A.getObjectId(replica.doc.blocks.one, "richText"), object);
  assert.equal(A.getCursorPosition(replica.doc, textPath("one"), cursor), 13);
  const before = replica.doc;
  binding.applyEditorTransaction(
    state(binding).update({ changes: { from: 5, to: 10, add: Strong } }),
  );
  assert.equal(A.marksAt(replica.doc, textPath("one"), 5).strong, true);
  assert.ok(
    !A.diff(replica.doc, A.getHeads(before), A.getHeads(replica.doc)).some(
      (p) => p.action === "splice" || p.action === "spliceText",
    ),
  );
  assert.equal(blockMarkdown(replica.doc.blocks.one), "New **hello** 🌊 world");
  binding.destroy();
  assert.equal(replica.observerCount, 0);
});
test("structural edits preserve surviving cursors and canonical Pages markers", () => {
  const replica = fixture("hello world"),
    binding = createWordgardBinding(replica, "one");
  const cursor = A.getCursor(replica.doc, textPath("one"), 9);
  const target = schema.doc([
    Heading.of(2).create([Leaf.text("hello")]),
    Paragraph.create([Leaf.text(" world")]),
  ]);
  const before = state(binding);
  binding.applyEditorTransaction(before.update({ changes: projectChanges(before.doc, target) }));
  assert.ok(binding.current.doc.eq(target));
  assert.equal(
    replica.doc.blocks.one.richText[A.getCursorPosition(replica.doc, textPath("one"), cursor)],
    "r",
  );
  assert.equal(blockMarkdown(replica.doc.blocks.one), "## hello\n\n world");
  binding.destroy();
});
test("incoming changes publish an incremental projection and actor metadata", () => {
  const replica = fixture("one two three"),
    binding = createWordgardBinding(replica, "one"),
    events = [];
  binding.observe((event) => events.push(event));
  const remote = A.change(A.clone(replica.doc), (d) => {
    A.splice(d, textPath("one"), 1, 3, "ONE");
    A.mark(d, textPath("one"), { start: 5, end: 8, expand: "both" }, "em", true);
  });
  replica.receive(remote);
  const event = events.at(-1);
  assert.equal(event.remote, true);
  assert.deepEqual(event.actors, [A.getActorId(remote)]);
  assert.equal(event.nativeAfter, replica.doc);
  assert.ok(event.changes.apply(event.before.doc).eq(event.after.doc));
  assert.equal(event.changes.mapPos(6), 6);
  assert.ok(binding.current.doc.eq(decode(A.spans(replica.doc, textPath("one"))).doc));
  binding.destroy();
});
test("stale editor transactions reject without changing shared state", () => {
  const replica = fixture(),
    binding = createWordgardBinding(replica, "one"),
    old = state(binding);
  replica.change((d) => A.splice(d, textPath("one"), 1, 0, "Ahead "));
  const heads = A.getHeads(replica.doc);
  assert.throws(
    () =>
      binding.applyEditorTransaction(
        old.update({ changes: { from: 1, insert: [Leaf.text("stale")] } }),
      ),
    /behind/,
  );
  assert.deepEqual(A.getHeads(replica.doc), heads);
  binding.destroy();
});

test("real Repo handles drive Wordgard changes while undo preserves a remote insertion", async (t) => {
  // Two browsers on plain Automerge sync through one host.
  const syncHost = await host();
  const peers = [
    await browser(syncHost, { principal: "account:first" }),
    await browser(syncHost, { principal: "account:second" }),
  ];
  let binding;
  t.after(async () => {
    binding?.destroy();
    for (const peer of peers) await peer.repo.shutdown();
  });
  const first = await peers[0].repo.create(
    createPageData({ pageId: "wordgard-history", title: "Fixture" }),
  );
  syncHost.register(Buffer.from(documentIdToBinary(first.documentId)).toString("hex"));
  await first.change((d) => initializePage(d, "Original"));
  await peers[0].repo.flush();
  await peers[0].backend.synchronizeTree(documentIdToBinary(first.documentId));
  const second = await peers[1].repo.find(first.url),
    id = orderedBlockIds(first.doc())[0];
  let local = 0;
  const replica = {
    get doc() {
      return second.doc();
    },
    change(fn) {
      local++;
      try {
        return second.change(fn);
      } finally {
        local--;
      }
    },
    observeChange(fn) {
      const listener = (e) => fn({ ...e, remote: !local });
      second.on("change", listener);
      return () => second.off("change", listener);
    },
  };
  binding = createWordgardBinding(replica, id);
  let editorState = GardState.create({
    doc: binding.current.doc,
    config: [...schema.elements.map((e) => GardState.schemaElement.of(e)), history()],
  });
  binding.observe((event) => {
    if (event.remote)
      editorState = editorState.update({
        changes: event.changes,
        annotations: [
          Transaction.remote.of(true),
          Transaction.addToHistory.of(false),
          history.isolate.of(true),
        ],
      }).state;
  });
  const localChange = (spec) => {
    const tr = editorState.update(spec);
    binding.applyEditorTransaction(tr);
    editorState = tr.state;
  };
  localChange({ changes: { from: 1, insert: [Leaf.text("Local ")] } });
  await peers[1].repo.flush();
  await eventually(() => assert.equal(first.doc().blocks[id].richText, "\ufffcLocal Original"));
  await first.change((d) =>
    A.splice(d, ["blocks", id, "richText"], d.blocks[id].richText.length, 0, " Remote"),
  );
  await eventually(() => assert.equal(editorState.doc.textContent(), "Local Original Remote"));
  const undoSpec = undo({ state: editorState });
  assert.ok(undoSpec);
  localChange(undoSpec);
  assert.equal(replica.doc.blocks[id].richText, "\ufffcOriginal Remote");
  const redoSpec = redo({ state: editorState });
  assert.ok(redoSpec);
  localChange(redoSpec);
  assert.equal(replica.doc.blocks[id].richText, "\ufffcLocal Original Remote");
  await peers[1].repo.flush();
  // The text alone matches before the undo arrives; wait for the redo itself.
  await eventually(() =>
    assert.deepEqual(A.getHeads(first.doc()).sort(), A.getHeads(replica.doc).sort()),
  );
  await first.change((d) =>
    A.updateSpans(
      d,
      ["blocks", id, "richText"],
      encode(schema.doc([Heading.of(2).create([Leaf.text("Local Original Remote")])])),
    ),
  );
  await eventually(() => assert.equal(editorState.doc.content[0].type, Heading));
  localChange(undo({ state: editorState }));
  assert.equal(
    binding.current.doc.content[0].type,
    Heading,
    "undo retains the collaborator's structural edit",
  );
  assert.equal(binding.current.doc.textContent(), "Original Remote");
});

test("unrelated comments, titles and blocks do not redraw the Wordgard projection", () => {
  const replica = fixture(),
    binding = createWordgardBinding(replica, "one");
  const original = binding.current;
  let notified = 0;
  binding.observe(() => notified++);
  replica.change((d) => {
    d.title = "Renamed";
    d.comments = { thread: { body: "Note" } };
    d.blocks.other = { richText: "Elsewhere" };
  });
  replica.change((d) => A.updateText(d, ["blocks", "other", "richText"], "Another edit"));
  assert.equal(notified, 0);
  assert.equal(binding.current, original);
  replica.change((d) => A.splice(d, textPath("one"), 1, 0, "Own "));
  assert.equal(notified, 1);
  binding.destroy();
});

test("formatting across a hard break applies to text without unsupported embed marks", () => {
  const replica = fixture("One  \nTwo"),
    binding = createWordgardBinding(replica, "one");
  const initial = state(binding);
  binding.applyEditorTransaction(
    initial.update({ changes: { from: 1, to: initial.doc.length - 1, add: Strong } }),
  );
  assert.equal(blockMarkdown(replica.doc.blocks.one), "**One**\\\n**Two**");
  binding.destroy();
});

test("the Enter fence command creates native code and language changes round-trip", () => {
  for (const fence of ["```", "```mermaid"]) {
    const replica = fixture(""),
      binding = createWordgardBinding(replica, "one");
    let editorState = GardState.create({
      doc: binding.current.doc,
      selection: { anchor: 1 },
      config: [
        GardState.schemaElement.of(schema.elements),
        wordgardCodeNewlines,
        codeBlock(),
        codeBlockLanguage({ languages: ["Mermaid"] }),
      ],
    });
    const editor = {
      get state() {
        return editorState;
      },
      dispatch(spec) {
        const tr = editorState.update(spec);
        binding.applyEditorTransaction(tr);
        editorState = tr.state;
        assert.ok(binding.current.doc.eq(editorState.doc));
      },
    };
    for (const character of fence) {
      const from = editorState.selection.head;
      editor.dispatch({
        changes: { from, insert: [Leaf.text(character)] },
        selection: { anchor: from + 1 },
      });
    }
    assert.equal(Command.dispatch(editor, enter), true);
    assert.equal(editorState.doc.content[0].type, CodeBlock.type);
    assert.equal(editorState.doc.textContent(), "");
    assert.equal(
      editorState.doc.content[0].mark(CodeBlockLanguage),
      fence === "```" ? undefined : "mermaid",
    );
    assert.equal(
      String(A.spans(replica.doc, textPath("one"))[0].value.attrs.params),
      fence === "```" ? "" : "mermaid",
    );
    const type = (text) => {
      const from = editorState.selection.head;
      editor.dispatch({
        changes: { from, insert: [Leaf.text(text)] },
        selection: { anchor: from + text.length },
      });
    };
    type("graph TD");
    assert.equal(Command.dispatch(editor, enter), true);
    type(" A[🌊] --> B");
    assert.equal(Command.dispatch(editor, enter), true);
    type(" B --> C");
    const source = "graph TD\n A[🌊] --> B\n B --> C";
    editor.dispatch({ changes: { from: 0, add: CodeBlockLanguage.of("mermaid") } });
    assert.equal(String(A.spans(replica.doc, textPath("one"))[0].value.attrs.params), "mermaid");
    editor.dispatch({
      changes: { from: 0, remove: CodeBlockLanguage.isInSet(editorState.doc.content[0].tag.marks) },
    });
    assert.equal(String(A.spans(replica.doc, textPath("one"))[0].value.attrs.params), "");
    assert.equal(editorState.doc.content[0].mark(CodeBlockLanguage), undefined);
    assert.equal(editorState.doc.textContent(), source);
    assert.equal(
      A.spans(replica.doc, textPath("one"))
        .filter((span) => span.type === "text")
        .map((span) => span.value)
        .join(""),
      source,
    );
    for (let i = 0; i < 3; i++) assert.equal(Command.dispatch(editor, enter), true);
    type("After code");
    assert.equal(editorState.doc.content[0].textContent(), source);
    assert.equal(editorState.doc.content[1].type, Paragraph.type);
    assert.equal(editorState.doc.content[1].textContent(), "After code");
    binding.destroy();
  }
});

test("code clipboard text normalizes locally, supports history, and skips remote corrections", () => {
  const replica = fixture("```mermaid\nprefix 🌊\n```"),
    binding = createWordgardBinding(replica, "one");
  let editorState = GardState.create({
    doc: binding.current.doc,
    selection: { anchor: binding.current.doc.length - 1 },
    config: [GardState.schemaElement.of(schema.elements), wordgardCodeNewlines, history()],
  });
  const dispatch = (spec) => {
    const tr = editorState.update(spec);
    binding.applyEditorTransaction(tr);
    editorState = tr.state;
    assert.ok(binding.current.doc.eq(editorState.doc));
  };
  const pasted = "\n Alpha 🌊\n Beta",
    from = editorState.selection.head;
  dispatch({
    changes: { from, fit: Slice.of([Leaf.text(pasted)]) },
    selection: { anchor: from + pasted.length },
    userEvent: "input.paste",
    annotations: history.isolate.of(true),
  });
  const source = "prefix 🌊" + pasted;
  assert.equal(editorState.doc.textContent(), source);
  assert.equal(editorState.selection.head, from + pasted.length);
  assert.equal(editorState.doc.content[0].content.filter((node) => !node.isText).length, 2);
  assert.ok(
    editorState.doc.content[0].content.every((node) => !node.isText || !node.param.includes("\n")),
  );
  dispatch(undo({ state: editorState }));
  assert.equal(editorState.doc.textContent(), "prefix 🌊");
  dispatch(redo({ state: editorState }));
  assert.equal(editorState.doc.textContent(), source);
  const remote = editorState.update({
    changes: { from: 1, fit: Slice.of([Leaf.text("remote\n")]) },
    annotations: Transaction.remote.of(true),
  });
  assert.ok(
    remote.newDoc.content[0].content.some((node) => node.isText && node.param.includes("remote\n")),
  );
  binding.destroy();
});

test("combined bold, italic and titled links retain canonical marks through undo and redo", () => {
  const replica = fixture("alpha beta"),
    binding = createWordgardBinding(replica, "one");
  let editorState = GardState.create({
    doc: binding.current.doc,
    selection: { anchor: 1, head: 6 },
    config: [GardState.schemaElement.of(schema.elements), wordgardCodeNewlines, history()],
  });
  const editor = {
    get state() {
      return editorState;
    },
    dispatch(spec) {
      const tr = editorState.update({ ...spec, annotations: history.isolate.of(true) });
      binding.applyEditorTransaction(tr);
      editorState = tr.state;
      assert.ok(binding.current.doc.eq(editorState.doc));
      assert.ok(decode(A.spans(replica.doc, textPath("one"))).doc.eq(editorState.doc));
    },
  };
  const link = { href: "/p/fixture", title: "Stable title" };
  assert.equal(Command.dispatch(editor, toggleMark, Strong), true);
  assert.equal(Command.dispatch(editor, toggleMark, Emphasis), true);
  assert.equal(Command.dispatch(editor, toggleMark, PagesLink.of(link)), true);
  const combined = editorState.doc;
  const spans = A.spans(replica.doc, textPath("one"));
  assert.equal(spans[1].value, "alpha");
  assert.deepEqual(spans[1].marks, { strong: true, em: true, link: JSON.stringify(link) });
  assert.deepEqual(spans[2], { type: "text", value: " beta" });
  assert.deepEqual(A.marksAt(replica.doc, textPath("one"), 1), spans[1].marks);
  assert.ok(
    decode([
      spans[0],
      { ...spans[1], marks: { link: JSON.stringify(link), em: true, strong: true } },
      spans[2],
    ]).doc.eq(combined),
  );
  editor.dispatch(undo({ state: editorState }));
  assert.deepEqual(A.marksAt(replica.doc, textPath("one"), 1), { strong: true, em: true });
  editor.dispatch(undo({ state: editorState }));
  assert.deepEqual(A.marksAt(replica.doc, textPath("one"), 1), { strong: true });
  editor.dispatch(undo({ state: editorState }));
  assert.deepEqual(A.marksAt(replica.doc, textPath("one"), 1), {});
  for (let i = 0; i < 3; i++) editor.dispatch(redo({ state: editorState }));
  assert.ok(editorState.doc.eq(combined));
  assert.equal(replica.doc.blocks.one.richText, "\ufffcalpha beta");
  binding.destroy();
});

test("non-default ordered-list input and paste normalize before native commit with undo", () => {
  for (const mode of ["input rule", "paste"]) {
    const replica = fixture(""),
      binding = createWordgardBinding(replica, "one");
    let editorState = GardState.create({
      doc: binding.current.doc,
      selection: { anchor: 1 },
      config: [
        GardState.schemaElement.of(schema.elements),
        wordgardListStarts,
        orderedList(),
        history(),
      ],
    });
    const dispatch = (spec) => {
      for (const tr of Transaction.append(editorState.update(spec))) {
        binding.applyEditorTransaction(tr);
        editorState = tr.state;
        assert.ok(binding.current.doc.eq(editorState.doc));
      }
    };
    if (mode === "input rule") {
      for (const character of "2. ") {
        const from = editorState.selection.head;
        dispatch({
          changes: { from, insert: [Leaf.text(character)] },
          selection: { anchor: from + 1 },
          userEvent: "input.type",
        });
      }
    } else {
      const list = OrderedList.of(2).create([
        ListItem.create([Paragraph.create([Leaf.text("Pasted 🌊")])]),
      ]);
      dispatch({
        changes: { from: 0, to: editorState.doc.length, fit: Slice.of([list]) },
        userEvent: "input.paste",
        annotations: history.isolate.of(true),
      });
    }
    assert.equal(editorState.doc.content[0].type, OrderedList);
    assert.equal(editorState.doc.content[0].tag.param, 1);
    const normalized = editorState.doc;
    assert.ok(
      A.spans(replica.doc, textPath("one")).some(
        (span) => span.type === "block" && String(span.value.type) === "ordered-list-item",
      ),
    );
    dispatch(undo({ state: editorState }));
    assert.equal(editorState.doc.content[0].type, Paragraph.type);
    assert.equal(editorState.doc.textContent(), mode === "input rule" ? "2. " : "");
    dispatch(redo({ state: editorState }));
    assert.ok(editorState.doc.eq(normalized));
    assert.equal(editorState.doc.textContent(), mode === "paste" ? "Pasted 🌊" : "");
    binding.destroy();
  }
});

const imageSrc = `/api/pages/${"3".repeat(8)}/assets/${"a".repeat(64)}`;
const image = PagesImage.of({ src: imageSrc, alt: "cat", title: null });
// The browser editor's commit path: local transactions through the binding,
// remote projections back into the editor, Backspace/Delete as deleteUnit.
test("a remote insert inside a block reaches the open editor as a fresh decode reads it", () => {
  for (const [source, inserted] of [
    ["Start **end**\n\nNext", "Plain *and em*"],
    ["- a\n- b\n\nNext", "Para\n\n> quote\n\n1. one"],
    ["Start\n\nNext", "```js\ncode\n```\n\n---\n\n## Heading"],
    ["Only", "- [ ] task"],
  ]) {
    const replica = replicaOf(
      A.change(A.from(createPageData({ pageId: "5".repeat(8), title: "Plan" })), (d) =>
        initializePage(d, source, "one"),
      ),
    );
    const binding = createWordgardBinding(replica, "one"),
      events = [];
    binding.observe((event) => events.push(event));
    const remote = A.change(A.clone(replica.doc), (d) => {
      applyPageOperation(d, {
        operation: "edit_page",
        arguments: {
          operations: [
            {
              op: "insert_markdown",
              markdown: inserted,
              after_node_id: nodeAddresses(d, "one")[0],
            },
          ],
        },
      });
    });
    replica.receive(remote);
    const event = events.at(-1);
    assert.equal(event.remote, true, source);
    assert.ok(event.changes.apply(event.before.doc).eq(event.after.doc), source);
    assert.ok(
      binding.current.doc.eq(decode(A.spans(replica.doc, textPath("one"))).doc),
      `${source}: ${binding.current.doc}`,
    );
    assert.match(blockMarkdown(replica.doc.blocks.one), /Para|Plain|code|task/, source);
    binding.destroy();
  }
});
function editorFor(replica, id) {
  const binding = createWordgardBinding(replica, id),
    undoHistory = wordgardHistory(),
    errors = [];
  let editorState = GardState.create({
    doc: binding.current.doc,
    config: [
      GardState.schemaElement.of(schema.elements),
      wordgardCodeNewlines,
      wordgardForeignMarks,
      wordgardListStarts,
      wordgardListJoins,
      undoHistory.extension,
    ],
  });
  const editor = {
    binding,
    errors,
    get state() {
      return editorState;
    },
    dispatch(spec) {
      // Each keystroke here is its own undo step, as when a person pauses.
      const annotations = [spec.annotations ?? []].flat().concat(history.isolate.of(true));
      const trs = Transaction.append(editorState.update({ ...spec, annotations }));
      editorState = trs.at(-1).state;
      try {
        commitEditorTransactions(editor, binding, trs, {
          annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
          undoHistory,
        });
      } catch (error) {
        errors.push(error.message);
      }
    },
    run(command, arg) {
      return Command.dispatch(editor, command, arg);
    },
  };
  return editor;
}
const nativeSpans = (replica, id) => A.spans(replica.doc, ["blocks", id, "richText"]);
const imagePositions = (doc) => {
  const positions = [];
  for (let pos = 0; pos < doc.length; pos++)
    if (doc.nodeAt(pos)?.type === PagesImage) positions.push(pos);
  return positions;
};
function assertInSync(editor, replica, id, label) {
  assert.deepEqual(editor.errors, [], label);
  assert.ok(editor.binding.current.doc.eq(editor.state.doc), `${label}: ${editor.state.doc}`);
  assert.ok(decode(nativeSpans(replica, id)).doc.eq(editor.state.doc), label);
}
const deletions = {
  "Backspace on the selected image"(editor, pos) {
    editor.dispatch({ selection: GardSelection.node(pos, editor.state.doc.nodeAt(pos)) });
    assert.equal(editor.run(deleteUnit, "backward"), true);
  },
  "Delete on the selected image"(editor, pos) {
    editor.dispatch({ selection: GardSelection.node(pos, editor.state.doc.nodeAt(pos)) });
    assert.equal(editor.run(deleteUnit, "forward"), true);
  },
  "a range spanning the image"(editor, pos) {
    const doc = editor.state.doc;
    editor.dispatch({ selection: { anchor: pos, head: pos + 1 } });
    // Widen to the neighbouring text when there is any, crossing block edges.
    const from = Math.max(1, pos - 2),
      to = Math.min(doc.length - 1, pos + 3);
    editor.dispatch({ selection: { anchor: from, head: to } });
    assert.equal(editor.run(deleteUnit, "backward"), true);
  },
};
// Each shape builds a block the way the browser does: type, Enter, insert the
// uploaded image at the cursor with the same transaction as image-upload.mjs.
const shapes = {
  "alone in the first paragraph, before text (the reported Page)": {
    markdown: "Hope you can edit this with me.",
    place(editor) {
      editor.dispatch({ changes: { from: 1, fit: [image] } });
      editor.dispatch({ selection: { anchor: 2 } });
      assert.equal(editor.run(enter), true);
    },
  },
  "alone in a middle paragraph": {
    markdown: "With image!\n\nHope you can edit this with me.",
    place(editor) {
      editor.dispatch({ selection: { anchor: 12 } });
      assert.equal(editor.run(enter), true);
      editor.dispatch({
        changes: { from: editor.state.selection.head, fit: [image] },
      });
    },
  },
  "alone at the end of the document": {
    markdown: "With image!",
    place(editor) {
      editor.dispatch({ selection: { anchor: 12 } });
      assert.equal(editor.run(enter), true);
      editor.dispatch({
        changes: { from: editor.state.selection.head, fit: [image] },
      });
    },
  },
  "inline at the start of the document": {
    markdown: "Hope",
    place(editor) {
      editor.dispatch({ changes: { from: 1, fit: [image] } });
    },
  },
};
test("deleting an image keeps the editor and native Page projection identical", () => {
  for (const [shape, { markdown, place }] of Object.entries(shapes))
    for (const [method, remove] of Object.entries(deletions)) {
      const label = `${shape} / ${method}`,
        replica = fixture(markdown),
        editor = editorFor(replica, "one");
      place(editor);
      assertInSync(editor, replica, "one", `${label} (inserted)`);
      const inserted = editor.state.doc,
        [pos] = imagePositions(inserted);
      assert.ok(pos > 0, label);
      remove(editor, pos);
      assertInSync(editor, replica, "one", `${label} (deleted)`);
      assert.deepEqual(imagePositions(editor.state.doc), [], label);
      assert.ok(!JSON.stringify(nativeSpans(replica, "one")).includes(imageSrc), label);
      assert.ok(!blockMarkdown(replica.doc.blocks.one).includes(imageSrc), label);
      editor.dispatch(undo({ state: editor.state }));
      assertInSync(editor, replica, "one", `${label} (undo)`);
      assert.equal(imagePositions(editor.state.doc).length, 1, label);
      assert.ok(blockMarkdown(replica.doc.blocks.one).includes(imageSrc), label);
      editor.dispatch(redo({ state: editor.state }));
      assertInSync(editor, replica, "one", `${label} (redo)`);
      assert.deepEqual(imagePositions(editor.state.doc), [], label);
      editor.binding.destroy();
    }
});

test("deleting an insert_image block by hand leaves an empty, exportable block", () => {
  for (const [method, remove] of Object.entries(deletions)) {
    let doc = A.change(A.from(createPageData({ pageId: "3".repeat(8) })), (d) =>
      initializePage(d, "With image!"),
    );
    let result;
    let id;
    doc = A.change(doc, (d) => {
      id = appendBlock(d, "placeholder");
      const [placeholder] = nodeAddresses(d, id);
      result = applyPageOperation(d, {
        operation: "edit_page",
        arguments: {
          operations: [
            {
              op: "insert_image",
              asset_id: "a".repeat(64),
              alt: "cat",
              after_node_id: placeholder,
            },
            { op: "delete_node", node_id: placeholder },
          ],
        },
      });
    });
    assert.equal(nodeAddresses(doc, id)[0], result.edits[0].nodes[0]);
    const replica = {
      get doc() {
        return doc;
      },
      change(fn) {
        doc = A.change(doc, fn);
      },
      observeChange: () => () => {},
    };
    const editor = editorFor(replica, id),
      [pos] = imagePositions(editor.state.doc);
    remove(editor, pos);
    assert.deepEqual(editor.errors, [], method);
    assert.ok(decode(nativeSpans(replica, id)).doc.eq(editor.state.doc), method);
    assert.deepEqual(imagePositions(editor.state.doc), [], method);
    const page = projectPage(doc);
    assert.equal(page.blocks.find((block) => block.id === id).markdown, "", method);
    assert.ok(!JSON.stringify(page).includes(imageSrc.split("/assets/")[1]), method);
    editor.binding.destroy();
  }
});

test("Enter at the start of a block keeps the empty paragraph it creates", () => {
  const replica = fixture("Hope"),
    editor = editorFor(replica, "one");
  editor.dispatch({ selection: { anchor: 1 } });
  assert.equal(editor.run(enter), true);
  assertInSync(editor, replica, "one", "Enter at start");
  assert.equal(editor.state.doc.content.length, 2);
  editor.binding.destroy();
});

// Two lists of one type with nothing between them are stored as one list,
// so the editor joins them in the transaction that brings them together.
test("deleting the paragraph between two lists joins them", () => {
  const replica = fixture("- a\n\nmid\n\n- b"),
    editor = editorFor(replica, "one");
  assert.equal(editor.state.doc.content.length, 3);
  const from = editor.state.doc.content[0].length;
  editor.dispatch({ changes: { from, to: from + editor.state.doc.content[1].length } });
  assertInSync(editor, replica, "one", "after the deletion");
  assert.equal(editor.state.doc.content.length, 1);
  assert.equal(editor.state.doc.content[0].content.length, 2, "one list of two items");
  editor.binding.destroy();
});

test("a rejected local transaction restores the editor and drops its undo history", () => {
  const replica = fixture("Hope"),
    editor = editorFor(replica, "one");
  editor.dispatch({ changes: { from: 1, insert: [image] } });
  const accepted = editor.state.doc,
    heads = A.getHeads(replica.doc);
  // Force the safety check to fail for one structural commit.
  const original = replica.change;
  replica.change = (fn) =>
    original((d) => {
      fn(d);
      throw Error("Wordgard operation did not reproduce its native Pages projection");
    });
  editor.dispatch({ changes: { from: 1, to: 2 } });
  replica.change = original;
  assert.deepEqual(editor.errors, [
    "Wordgard operation did not reproduce its native Pages projection",
  ]);
  editor.errors.length = 0;
  assert.deepEqual(A.getHeads(replica.doc), heads, "the native change rolled back");
  assert.ok(editor.state.doc.eq(accepted), "the editor shows the accepted document");
  assertInSync(editor, replica, "one", "after rejection");
  // Undo must not replay the inverse of the rejected deletion (a second image).
  assert.equal(undo({ state: editor.state }), false);
  editor.dispatch({ changes: { from: 2, insert: [Leaf.text(" again")] } });
  assertInSync(editor, replica, "one", "later edits");
  assert.equal(replica.doc.blocks.one.richText.length, " again".length + "Hope".length + 2);
  editor.binding.destroy();
});

// Automerge stores a lone surrogate as U+FFFD, the same length, so a write
// that trusted its own tree would keep a projection the Page doesn't hold and
// refuse every later structural or formatting write.
test("pasting a lone surrogate leaves later Enter and formatting writable", () => {
  for (const next of ["Enter", "Strong"]) {
    const replica = fixture("Hope"),
      editor = editorFor(replica, "one");
    editor.dispatch({ changes: { from: 3, insert: [Leaf.text("\uD83D")] } });
    editor.errors.length = 0;
    assert.ok(decode(nativeSpans(replica, "one")).doc.eq(editor.state.doc), `${next}: after paste`);
    if (next === "Enter") {
      editor.dispatch({ selection: { anchor: 2 } });
      assert.equal(editor.run(enter), true);
      assertInSync(editor, replica, "one", "Enter after the paste");
      assert.equal(editor.state.doc.content.length, 2);
    } else {
      editor.dispatch({ changes: { from: 1, to: 3, add: Strong } });
      assertInSync(editor, replica, "one", "bold after the paste");
      assert.equal(A.marksAt(replica.doc, textPath("one"), 1).strong, true);
    }
    editor.binding.destroy();
  }
});

test("a failed write check makes the next write read the block again", () => {
  let broken = true;
  const replica = fixture("Hope"),
    paths = [];
  const binding = createWordgardBinding(replica, "one", {
    // One structural write encodes the wrong text, so its check fails.
    encodeSpans: (doc) => (broken ? encode(schema.doc([Paragraph.create([])])) : encode(doc)),
    trace: (kind) => paths.push(kind),
  });
  const heading = (doc) => schema.doc([Heading.of(2).create([Leaf.text("Hope")])]).eq(doc);
  const start = state(binding);
  assert.throws(
    () =>
      binding.applyEditorTransaction(
        start.update({
          changes: projectChanges(
            start.doc,
            schema.doc([Heading.of(2).create([Leaf.text("Hope")])]),
          ),
        }),
      ),
    /did not reproduce/,
  );
  broken = false;
  paths.length = 0;
  binding.applyEditorTransaction(
    state(binding).update({ changes: { from: 1, insert: [Leaf.text("x")] } }),
  );
  assert.equal(paths[0], "read", "the projection is read again after the failed check");
  assert.ok(!heading(binding.current.doc));
  assert.ok(decode(A.spans(replica.doc, textPath("one"))).doc.eq(binding.current.doc));
  binding.destroy();
});

test("editor writes stamp the schema features their content needs in the same change", (t) => {
  // A test-only registry makes highlights non-baseline.
  t.after(
    installFeatureRegistryForTests(
      featureRegistry(
        {
          version: 1,
          features: [...FEATURE_FILE.features, { id: "test-highlight", description: "For tests." }],
        },
        {
          marks: MARK_REGISTRY.marks.map((mark) =>
            mark.name === "highlight" ? { ...mark, feature: "test-highlight" } : mark,
          ),
        },
      ),
    ),
  );
  const stampedIn = (replica, before) => {
    const changes = A.getChanges(before, replica.doc);
    assert.equal(changes.length, 1);
    const [applied] = A.applyChanges(A.load(A.save(before)), changes);
    return documentFeatures(applied);
  };
  // Baseline formatting writes no stamp.
  let replica = fixture("hello world"),
    binding = createWordgardBinding(replica, "one");
  binding.applyEditorTransaction(
    state(binding).update({ changes: { from: 1, to: 6, add: Strong } }),
  );
  assert.equal(replica.doc.schema, undefined);
  // A mark-only change.
  let before = replica.doc;
  binding.applyEditorTransaction(
    state(binding).update({ changes: { from: 7, to: 12, add: PagesHighlight.of("green") } }),
  );
  assert.deepEqual(stampedIn(replica, before), ["test-highlight"]);
  binding.destroy();
  // Typed text that carries the mark.
  replica = fixture("hello");
  binding = createWordgardBinding(replica, "one");
  before = replica.doc;
  binding.applyEditorTransaction(
    state(binding).update({
      changes: { from: 1, insert: [Leaf.text("new ", [PagesHighlight.of("pink")])] },
    }),
  );
  assert.equal(A.marksAt(replica.doc, textPath("one"), 1).highlight, "pink");
  assert.deepEqual(stampedIn(replica, before), ["test-highlight"]);
  binding.destroy();
  // A structural change re-encodes the block.
  replica = fixture("hello world");
  binding = createWordgardBinding(replica, "one");
  before = replica.doc;
  const target = schema.doc([
    Heading.of(2).create([Leaf.text("hello", [PagesHighlight.of("blue")])]),
    Paragraph.create([Leaf.text(" world")]),
  ]);
  const start = state(binding);
  binding.applyEditorTransaction(start.update({ changes: projectChanges(start.doc, target) }));
  assert.deepEqual(stampedIn(replica, before), ["test-highlight"]);
  binding.destroy();
});

// Two people typing at the same spot each keep an unbroken run: a caret sticks
// to the character before it, so text a peer inserts there lands after it.
test("a caret keeps its side of a peer's insertion at the same spot", () => {
  for (const peerActor of ["00".repeat(16), "ff".repeat(16)]) {
    const replica = fixture("ab cd"),
      binding = createWordgardBinding(replica, "one"),
      events = [];
    binding.observe((event) => events.push(event));
    const path = textPath("one");
    const base = A.clone(replica.doc, { actor: peerActor });
    // Local typing: "L" after "ab", caret after it at editor position 4.
    replica.change((d) => A.splice(d, path, 3, 0, "L"));
    const caret = 4;
    // The peer typed "R" at the same spot without seeing "L".
    replica.receive(A.change(base, (d) => A.splice(d, path, 3, 0, "R")));
    const event = events.at(-1);
    assert.equal(event.remote, true);
    const text = replica.doc.blocks.one.richText;
    const at = remoteEditorPosition(event, path, caret, { caret: true });
    assert.equal(text.slice(0, at), text.slice(0, text.indexOf("L") + 1), peerActor);
    binding.destroy();
  }
});

test("a caret at a peer's insertion point stays before the inserted text", () => {
  const replica = fixture("ab cd"),
    binding = createWordgardBinding(replica, "one"),
    events = [];
  binding.observe((event) => events.push(event));
  const path = textPath("one");
  replica.receive(A.change(A.clone(replica.doc), (d) => A.splice(d, path, 3, 0, "XY")));
  const event = events.at(-1);
  // Caret after "ab" (editor position 3) stays there; a selection end moves.
  assert.equal(remoteEditorPosition(event, path, 3, { caret: true }), 3);
  assert.equal(remoteEditorPosition(event, path, 3), 5);
  // A caret at the start of the paragraph has no character before it.
  assert.equal(remoteEditorPosition(event, path, 1, { caret: true }), 1);
  binding.destroy();
});

test("a caret whose preceding character a peer deletes stays in place", () => {
  const replica = fixture("ab cd"),
    binding = createWordgardBinding(replica, "one"),
    events = [];
  binding.observe((event) => events.push(event));
  const path = textPath("one");
  replica.receive(A.change(A.clone(replica.doc), (d) => A.splice(d, path, 2, 1)));
  const event = events.at(-1);
  assert.equal(replica.doc.blocks.one.richText, "\ufffca cd");
  assert.equal(remoteEditorPosition(event, path, 3, { caret: true }), 2);
  // Deleting the whole run before the caret leaves it at the paragraph start.
  replica.receive(A.change(A.clone(replica.doc), (d) => A.splice(d, path, 1, 1)));
  assert.equal(remoteEditorPosition(events.at(-1), path, 2, { caret: true }), 1);
  binding.destroy();
});

test("a caret after an emoji keeps its side of a peer's insertion", () => {
  const replica = fixture("Wave 🌊 end"),
    binding = createWordgardBinding(replica, "one"),
    events = [];
  binding.observe((event) => events.push(event));
  const path = textPath("one");
  const raw = () => replica.doc.blocks.one.richText;
  // The caret sits right after the emoji.
  const caret = binding.current.map.amToWg[raw().indexOf(" end")];
  replica.receive(
    A.change(A.clone(replica.doc), (d) => A.splice(d, path, raw().indexOf(" end"), 0, "XY")),
  );
  const at = remoteEditorPosition(events.at(-1), path, caret, { caret: true });
  // Still right after the emoji, before the peer's text.
  assert.equal(at, binding.current.map.amToWg[raw().indexOf("XY")]);
  // A peer's emoji typed before the caret moves it by one whole code point.
  const before = binding.current.map.amToWg[raw().indexOf("XY")];
  replica.receive(A.change(A.clone(replica.doc), (d) => A.splice(d, path, 1, 0, "🌍")));
  const moved = remoteEditorPosition(events.at(-1), path, before, { caret: true });
  assert.equal(moved, binding.current.map.amToWg[raw().indexOf("XY")]);
  binding.destroy();
});

test("the binding refuses writes to a block decode couldn't draw as stored", () => {
  const replica = fixture("Before\n\nAfter");
  replica.change((d) => {
    const at = d.blocks.one.richText.indexOf("After") - 1;
    A.splitBlock(d, textPath("one"), at, {
      type: new A.ImmutableString("paragraph"),
      parents: [new A.ImmutableString("future-box")],
      attrs: {},
      isEmbed: false,
    });
  });
  const binding = createWordgardBinding(replica, "one");
  assert.equal(binding.current.lossy, true);
  const heads = A.getHeads(replica.doc);
  assert.throws(
    () =>
      binding.applyEditorTransaction(
        state(binding).update({ changes: { from: 1, insert: [Leaf.text("x")] } }),
      ),
    /newer version of Pages/,
  );
  assert.deepEqual(A.getHeads(replica.doc), heads);
});

// Every node opens with its marker, the block's first paragraph included: an
// editor position inside the first paragraph maps one for one onto the
// native text after that marker.
test("deleting a whole node deletes its own marker, so its neighbours keep their ids", () => {
  const paragraph = () => ({
    type: "block",
    value: { type: new A.ImmutableString("paragraph"), parents: [], attrs: {}, isEmbed: false },
  });
  const replica = fixture("x");
  replica.change((d) =>
    updateSpansExactly(d, textPath("one"), [
      paragraph(),
      paragraph(),
      { type: "text", value: "Second" },
    ]),
  );
  const path = textPath("one");
  const second = A.getCursor(replica.doc, path, 1);
  const editor = editorFor(replica, "one");
  // Backspace in the empty first paragraph removes that paragraph.
  editor.dispatch({ selection: { anchor: 1 } });
  assert.equal(editor.run(deleteUnit, "backward"), true);
  assertInSync(editor, replica, "one", "Backspace in an empty first paragraph");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph"]);
  assert.equal(A.getCursor(replica.doc, path, 0), second);
  editor.binding.destroy();
});

test("emptying a paragraph that has its own marker keeps the marker", () => {
  const replica = fixture("First\n\nSecond");
  const path = textPath("one");
  const first = A.getCursor(replica.doc, path, 0);
  const editor = editorFor(replica, "one");
  editor.dispatch({ selection: { anchor: 1, head: 6 } });
  assert.equal(editor.run(deleteUnit, "backward"), true);
  assertInSync(editor, replica, "one", "emptied paragraph");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph"]);
  assert.equal(A.getCursor(replica.doc, path, 0), first);
  editor.binding.destroy();
});

test("a person can edit a block whose only problem is parents no writer wrote", () => {
  for (const [name, spansOf] of Object.entries(ADJUSTED_NESTING_CASES)) {
    const replica = fixture("x");
    replica.change((d) => updateSpansExactly(d, textPath("one"), spansOf()));
    const before = blockMarkdown(replica.doc.blocks.one);
    const editor = editorFor(replica, "one");
    assert.equal(editor.binding.current.adjusted, true, name);
    const word = ADJUSTED_NESTING_WORDS[name];
    const at = editor.binding.current.map.amToWg[replica.doc.blocks.one.richText.indexOf(word)];
    editor.dispatch({ changes: { from: at, insert: [Leaf.text("z")] } });
    assertInSync(editor, replica, "one", name);
    // The edit is written through encode, which stores the tree the editor
    // drew: nothing is adjusted any more, and only the typed text changed.
    assert.equal(decode(nativeSpans(replica, "one")).lossy, false, name);
    assert.equal(
      blockMarkdown(replica.doc.blocks.one),
      before.replace(new RegExp(`\\b${word}\\b`), `z${word}`),
      name,
    );
    editor.binding.destroy();
  }
});

const markerTypes = (replica, id) =>
  nativeSpans(replica, id)
    .filter((span) => span.type === "block")
    .map((span) => String(span.value.type));

test("typing at the start of a block writes after its opening marker", () => {
  const replica = fixture("Hope"),
    editor = editorFor(replica, "one");
  editor.dispatch({ changes: { from: 1, insert: [Leaf.text("New ")] } });
  assertInSync(editor, replica, "one", "typing at the start");
  assert.equal(replica.doc.blocks.one.richText, "￼New Hope");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph"]);
  editor.binding.destroy();
});

test("Backspace at the start of a block's first node changes nothing but that node", () => {
  // A paragraph: there is nothing before it in this block to join.
  const replica = fixture("Hope"),
    editor = editorFor(replica, "one");
  const heads = A.getHeads(replica.doc);
  editor.dispatch({ selection: { anchor: 1 } });
  editor.run(deleteUnit, "backward");
  assertInSync(editor, replica, "one", "Backspace on a paragraph");
  assert.equal(replica.doc.blocks.one.richText, "￼Hope");
  assert.deepEqual(A.getHeads(replica.doc), heads);
  editor.binding.destroy();
  // A heading keeps its marker, and so its node id, too.
  const titled = fixture("## Title\n\nBody"),
    second = editorFor(titled, "one");
  const marker = A.getCursor(titled.doc, textPath("one"), 0);
  second.dispatch({ selection: { anchor: 1 } });
  second.run(deleteUnit, "backward");
  assertInSync(second, titled, "one", "Backspace on a heading");
  assert.equal(blockMarkdown(titled.doc.blocks.one), "## Title\n\nBody");
  assert.equal(A.getCursorPosition(titled.doc, textPath("one"), marker), 0);
  second.binding.destroy();
});

test("Enter in the middle of a block's first paragraph splits it under two markers", () => {
  const replica = fixture("Hope floats"),
    editor = editorFor(replica, "one");
  const first = A.getCursor(replica.doc, textPath("one"), 0);
  editor.dispatch({ selection: { anchor: 5 } });
  assert.equal(editor.run(enter), true);
  assertInSync(editor, replica, "one", "Enter mid-paragraph");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph"]);
  assert.equal(blockMarkdown(replica.doc.blocks.one), "Hope\n\n floats");
  // The first paragraph keeps its marker, so its node id.
  assert.equal(A.getCursorPosition(replica.doc, textPath("one"), first), 0);
  editor.binding.destroy();
});

test("a selection across a block's nodes deletes through the markers between them", () => {
  const replica = fixture("First line\n\n## Second\n\nThird"),
    editor = editorFor(replica, "one");
  // From inside the first paragraph to inside the heading.
  editor.dispatch({ selection: { anchor: 6, head: editor.state.doc.content[0].length + 4 } });
  assert.equal(editor.run(deleteUnit, "backward"), true);
  assertInSync(editor, replica, "one", "deleting across nodes");
  assert.equal(blockMarkdown(replica.doc.blocks.one), "Firstond\n\nThird");
  assert.equal(nativeSpans(replica, "one")[0].type, "block");
  editor.binding.destroy();
});

/** Native offsets of the markers whose cursors `cursors` holds. */
const markerOffsets = (replica, cursors) =>
  cursors.map((cursor) => A.getCursorPosition(replica.doc, textPath("one"), cursor));

test("typing over a selection from an empty paragraph into the next node keeps surviving ids", () => {
  const paragraph = () => ({
    type: "block",
    value: { type: new A.ImmutableString("paragraph"), parents: [], attrs: {}, isEmbed: false },
  });
  const replica = fixture("x");
  replica.change((d) =>
    updateSpansExactly(d, textPath("one"), [
      paragraph(),
      paragraph(),
      { type: "text", value: "Second" },
      paragraph(),
      { type: "text", value: "Third" },
    ]),
  );
  const path = textPath("one");
  const [first, third] = [A.getCursor(replica.doc, path, 0), A.getCursor(replica.doc, path, 8)];
  const editor = editorFor(replica, "one");
  // From inside the empty paragraph to after "Sec".
  assert.equal(
    editor.run(insertText, { from: 1, to: 6, insert: "X", userEvent: "input.type" }),
    true,
  );
  assertInSync(editor, replica, "one", "typing over the selection");
  assert.equal(blockMarkdown(replica.doc.blocks.one), "Xond\n\nThird");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph"]);
  // The paragraph the typing lands in and the one after keep their markers.
  assert.deepEqual(markerOffsets(replica, [first, third]), [0, 5]);
  editor.binding.destroy();
});

test("a cut across two nodes keeps the markers of the nodes that survive", () => {
  const replica = fixture("First line\n\n## Second\n\nThird"),
    path = textPath("one");
  // Markers at 0 (First line), 11 (Second) and 18 (Third).
  const [first, third] = [0, 18].map((at) => A.getCursor(replica.doc, path, at));
  const editor = editorFor(replica, "one");
  // As the editor cuts: delete the selection from inside "First line" to
  // inside the heading, with content fitted to the schema.
  const to = editor.state.doc.content[0].length + 4;
  editor.dispatch({ changes: { from: 6, to, fit: [] }, userEvent: "delete.cut" });
  assertInSync(editor, replica, "one", "cut across nodes");
  assert.equal(blockMarkdown(replica.doc.blocks.one), "Firstond\n\nThird");
  // The first paragraph keeps its marker; the heading's goes with the cut.
  assert.deepEqual(markerOffsets(replica, [first, third]), [0, 9]);
  editor.binding.destroy();
});

test("a caret after a peer's edit before it, in the first paragraph, keeps its text", () => {
  const replica = fixture("ab cd"),
    binding = createWordgardBinding(replica, "one"),
    events = [];
  binding.observe((event) => events.push(event));
  const path = textPath("one");
  // The peer types at the very start of the first paragraph, after its marker.
  replica.receive(A.change(A.clone(replica.doc), (d) => A.splice(d, path, 1, 0, "XY")));
  const at = remoteEditorPosition(events.at(-1), path, 4, { caret: true });
  // Still right after "ab ", which now follows the peer's text.
  assert.equal(replica.doc.blocks.one.richText.slice(at - 3, at), "ab ");
  assert.equal(at, 6);
  binding.destroy();
});

test("editing unmarked text a merge left gives it its marker", () => {
  // The first node deleted while a peer typed into it: " typed" has no marker.
  const replica = fixture("Intro words\n\nSecond");
  const base = A.clone(replica.doc);
  const deleted = A.change(A.clone(base, { actor: "0a".repeat(16) }), (d) =>
    A.splice(d, textPath("one"), 0, d.blocks.one.richText.indexOf("Second") - 1),
  );
  const typed = A.change(A.clone(base, { actor: "0b".repeat(16) }), (d) =>
    A.splice(d, textPath("one"), d.blocks.one.richText.indexOf(" words") + 6, 0, " typed"),
  );
  replica.receive(A.merge(deleted, typed));
  assert.equal(nativeSpans(replica, "one")[0].type, "text");
  const editor = editorFor(replica, "one");
  assert.equal(editor.state.doc.content.length, 2);
  // The person types inside it: the write marks it.
  editor.dispatch({ changes: { from: 1, insert: [Leaf.text("Now")] } });
  assertInSync(editor, replica, "one", "typing in unmarked text");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph"]);
  assert.equal(blockMarkdown(replica.doc.blocks.one), "Now typed\n\nSecond");
  editor.binding.destroy();
});

/** A replica whose block "one" opens with unmarked " typed", then "Second". */
function unmarkedFixture() {
  const replica = fixture("Intro words\n\nSecond");
  const base = A.clone(replica.doc);
  const deleted = A.change(A.clone(base, { actor: "0a".repeat(16) }), (d) =>
    A.splice(d, textPath("one"), 0, d.blocks.one.richText.indexOf("Second") - 1),
  );
  const typed = A.change(A.clone(base, { actor: "0b".repeat(16) }), (d) =>
    A.splice(d, textPath("one"), d.blocks.one.richText.indexOf(" words") + 6, 0, " typed"),
  );
  replica.receive(A.merge(deleted, typed));
  assert.equal(nativeSpans(replica, "one")[0].type, "text");
  return replica;
}

test("formatting unmarked text, or a selection reaching into it, gives it its marker", () => {
  for (const [name, range] of [
    ["inside it", () => ({ from: 2, to: 6 })],
    ["from it into a marked paragraph", (doc) => ({ from: 2, to: doc.length - 3 })],
  ]) {
    const replica = unmarkedFixture(),
      editor = editorFor(replica, "one");
    editor.dispatch({ changes: { ...range(editor.state.doc), add: Strong } });
    assertInSync(editor, replica, "one", name);
    assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph"], name);
    assert.ok(
      nativeSpans(replica, "one").some((span) => span.type === "text" && span.marks?.strong),
      name,
    );
    editor.binding.destroy();
  }
  // A selection that stays in marked text writes marks alone (below).
  markedOnly();
});

test("two concurrent repairs leave an empty paragraph, and Backspace removes it", () => {
  const replica = unmarkedFixture();
  const repair = (actor) =>
    A.change(A.clone(replica.doc, { actor }), (d) => repairBlockMarkers(d, "one"));
  replica.receive(A.merge(repair("0c".repeat(16)), repair("0d".repeat(16))));
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph", "paragraph"]);
  const editor = editorFor(replica, "one");
  assert.equal(editor.state.doc.content[0].content.length, 0);
  // The caret at the start of " typed", right after the empty paragraph.
  editor.dispatch({ selection: { anchor: editor.state.doc.content[0].length + 1 } });
  assert.equal(editor.run(deleteUnit, "backward"), true);
  assertInSync(editor, replica, "one", "Backspace into the empty paragraph");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph", "paragraph"]);
  assert.equal(blockMarkdown(replica.doc.blocks.one), " typed\n\nSecond");
  editor.binding.destroy();
});

function markedOnly() {
  const replica = unmarkedFixture(),
    editor = editorFor(replica, "one");
  const end = editor.state.doc.length;
  editor.dispatch({ changes: { from: end - 5, to: end - 2, add: Strong } });
  assertInSync(editor, replica, "one", "marked text only");
  assert.deepEqual(markerTypes(replica, "one"), ["paragraph"]);
  editor.binding.destroy();
}

// A readable mark replaces a stored value of the same name this build can't
// read: the foreign mark loses that entry, keeps its others, and goes when it
// has none left. Removing the readable mark brings nothing back.
function foreignFixture(marks) {
  const replica = fixture("x");
  replica.change((d) =>
    updateSpansExactly(d, textPath("one"), [
      {
        type: "block",
        value: { type: new A.ImmutableString("paragraph"), parents: [], attrs: {}, isEmbed: false },
      },
      { type: "text", value: "word", marks },
    ]),
  );
  return replica;
}
const storedMarks = (replica) => nativeSpans(replica, "one")[1].marks;

test("replacing a foreign mark drops keys missing from its new value", () => {
  const replica = foreignFixture({ future: "v1", oldKey: true });
  const editor = editorFor(replica, "one");
  editor.dispatch({ changes: { from: 1, to: 5, add: PagesForeignMarks.of({ future: "v2" }) } });
  assert.deepEqual(storedMarks(replica), { future: "v2" });
  editor.binding.destroy();
});

test("a line break and a mark change in one transaction are both stored", () => {
  const lineBreak = { from: 1, insert: [schema.lineBreak] };
  for (const [name, replica, change] of [
    ["code language", fixture("```\nabc\n```"), { from: 0, add: CodeBlockLanguage.of("python") }],
    [
      "foreign mark",
      foreignFixture({ future: "v1" }),
      { from: 1, to: 5, add: PagesForeignMarks.of({ future: "v2" }) },
    ],
    ["readable mark", fixture("word"), { from: 1, to: 5, add: Strong }],
  ]) {
    const editor = editorFor(replica, "one");
    editor.dispatch({ changes: [lineBreak, change] });
    assertInSync(editor, replica, "one", name);
    editor.binding.destroy();
  }
});

test("a readable mark applied over a stored value of the same name replaces it", () => {
  const link = { href: "https://example.org", title: null };
  for (const [name, stored, mark, written] of [
    ["bold", { strong: "yes", future: "x" }, Strong, { strong: true, future: "x" }],
    ["highlight", { highlight: "teal" }, PagesHighlight.of("yellow"), { highlight: "yellow" }],
    ["link", { link: 7 }, PagesLink.of(link), { link: JSON.stringify(link) }],
  ]) {
    const replica = foreignFixture(stored),
      editor = editorFor(replica, "one");
    editor.dispatch({ selection: { anchor: 1, head: 5 } });
    assert.equal(editor.run(toggleMark, mark), true, name);
    assertInSync(editor, replica, "one", name);
    assert.deepEqual(storedMarks(replica), written, name);
    editor.binding.destroy();
  }
});

test("removing bold from text whose stored strong this build couldn't read stores no strong", () => {
  const replica = foreignFixture({ strong: "yes" }),
    editor = editorFor(replica, "one");
  editor.dispatch({ selection: { anchor: 1, head: 5 } });
  assert.equal(editor.run(toggleMark, Strong), true);
  assert.equal(editor.run(toggleMark, Strong), true);
  assertInSync(editor, replica, "one", "bold off");
  assert.deepEqual(storedMarks(replica) ?? {}, {});
  editor.binding.destroy();
});

const storedText = (replica) =>
  nativeSpans(replica, "one")
    .filter((span) => span.type === "text")
    .map((span) => [span.value, span.marks ?? {}]);

// Bold over "wo" of "word", whose stored strong this build can't read.
function partBold() {
  const replica = foreignFixture({ strong: "yes", future: "x" }),
    editor = editorFor(replica, "one");
  const before = storedText(replica);
  editor.dispatch({ selection: { anchor: 1, head: 3 } });
  assert.equal(editor.run(toggleMark, Strong), true);
  assertInSync(editor, replica, "one", "part bold");
  return { replica, editor, before };
}

test("bold over part of a run with a stored strong replaces it only there", () => {
  const { replica, editor } = partBold();
  assert.deepEqual(storedText(replica), [
    ["wo", { strong: true, future: "x" }],
    ["rd", { strong: "yes", future: "x" }],
  ]);
  editor.binding.destroy();
});

test("undo after bold over a stored strong restores the stored spans", () => {
  const { replica, editor, before } = partBold();
  assert.equal(editor.run(undo), true);
  assertInSync(editor, replica, "one", "undo");
  assert.deepEqual(storedText(replica), before);
  editor.binding.destroy();
});

test("sustained typing inside an expanding bold span skips redundant mark ops", () => {
  const replica = fixture("**ab**");
  const editor = editorFor(replica, "one");
  const beforeChanges = A.getAllChanges(replica.doc).length;
  for (let i = 0; i < 300; i++) {
    const at = 2 + i;
    assert.equal(
      editor.run(insertText, { from: at, to: at, insert: "x", userEvent: "input.type" }),
      true,
    );
  }
  assertInSync(editor, replica, "one", "300 bold keystrokes");
  assert.deepEqual(storedText(replica), [[`a${"x".repeat(300)}b`, { strong: true }]]);
  const added = A.getAllChanges(replica.doc).slice(beforeChanges);
  assert.equal(added.length, 300);
  // Each keystroke writes only its splice op, not redundant markBegin/markEnd ops.
  for (const bytes of added) {
    assert.equal(A.decodeChange(bytes).ops.length, 1);
  }
  assert.equal(editor.run(undo), true);
  assertInSync(editor, replica, "one", "undo bold typing");
  editor.binding.destroy();
});

test("link typing inherits inside without redundant ops, marks at boundaries, and updates changed values", () => {
  const hrefA = { href: "https://example.com/a", title: null };
  const hrefB = { href: "https://example.com/b", title: null };
  const replica = fixture("[ab](https://example.com/a)");
  const editor = editorFor(replica, "one");

  // Typing strictly inside a link inherits the mark with 1 op (no redundant A.mark).
  const beforeInside = A.getAllChanges(replica.doc).length;
  assert.equal(
    editor.run(insertText, { from: 2, to: 2, insert: "x", userEvent: "input.type" }),
    true,
  );
  assertInSync(editor, replica, "one", "inside link");
  assert.deepEqual(storedText(replica), [["axb", { link: JSON.stringify(hrefA) }]]);
  const insideChange = A.getAllChanges(replica.doc).slice(beforeInside);
  assert.equal(insideChange.length, 1);
  assert.equal(A.decodeChange(insideChange[0]).ops.length, 1);

  // Inserting link-marked text at the non-expanding right boundary writes A.mark.
  editor.dispatch({
    changes: { from: 4, insert: [Leaf.text("y", [PagesLink.of(hrefA)])] },
  });
  assertInSync(editor, replica, "one", "link boundary insert");
  assert.deepEqual(storedText(replica), [["axby", { link: JSON.stringify(hrefA) }]]);

  // Inserting text with a DIFFERENT link value inside an existing link writes A.mark.
  editor.dispatch({
    changes: { from: 2, insert: [Leaf.text("z", [PagesLink.of(hrefB)])] },
  });
  assertInSync(editor, replica, "one", "different link value inside link");
  assert.deepEqual(storedText(replica), [
    ["a", { link: JSON.stringify(hrefA) }],
    ["z", { link: JSON.stringify(hrefB) }],
    ["xby", { link: JSON.stringify(hrefA) }],
  ]);
  editor.binding.destroy();
});

test("inserting plain text inside a bold run still unmarks the inserted range", () => {
  const replica = fixture("**ab**");
  const editor = editorFor(replica, "one");
  editor.dispatch({
    changes: { from: 2, insert: [Leaf.text("plain")] },
  });
  assertInSync(editor, replica, "one", "plain inside bold");
  assert.deepEqual(storedText(replica), [
    ["a", { strong: true }],
    ["plain", {}],
    ["b", { strong: true }],
  ]);
  editor.binding.destroy();
});

test("typing inside a bold span follows a concurrent unbold of the enclosing span", () => {
  const base = fixture("**ab**");
  const peerA = replicaOf(A.clone(base.doc, { actor: "01".repeat(16) }));
  const peerB = replicaOf(A.clone(base.doc, { actor: "02".repeat(16) }));

  const edA = editorFor(peerA, "one");
  assert.equal(edA.run(insertText, { from: 2, to: 2, insert: "x", userEvent: "input.type" }), true);
  edA.binding.destroy();

  const edB = editorFor(peerB, "one");
  edB.dispatch({ selection: { anchor: 1, head: 3 } });
  assert.equal(edB.run(toggleMark, Strong), true);
  edB.binding.destroy();

  const merged = replicaOf(A.merge(A.clone(peerA.doc), peerB.doc));
  assert.deepEqual(storedText(merged), [["axb", {}]]);
});

test("shared A.marks snapshot handles mixed bold/plain/bold tokens and multiple replacements in one transaction", () => {
  const replica = fixture("**ab** cd **ef**");
  const editor = editorFor(replica, "one");
  const beforeChanges = A.getAllChanges(replica.doc).length;
  // One transaction: insert bold+plain+bold inside **ab**, and bold inside **ef**.
  editor.dispatch({
    changes: [
      {
        from: 2,
        insert: [Leaf.text("1", [Strong]), Leaf.text("2"), Leaf.text("3", [Strong])],
      },
      {
        from: 8,
        insert: [Leaf.text("4", [Strong])],
      },
    ],
  });
  assertInSync(editor, replica, "one", "multi-range mixed-format transaction");
  assert.deepEqual(storedText(replica), [
    ["a1", { strong: true }],
    ["2", {}],
    ["3b", { strong: true }],
    [" cd ", {}],
    ["e4f", { strong: true }],
  ]);
  const added = A.getAllChanges(replica.doc).slice(beforeChanges);
  assert.equal(added.length, 1);
  // 4 spliced characters ("1", "2", "3", "4") + 2 unmark ops for "2" (zero
  // redundant mark ops for the inherited bold tokens "1", "3", and "4").
  assert.equal(A.decodeChange(added[0]).ops.length, 6);
  editor.binding.destroy();
});
