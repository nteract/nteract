import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { Decoration } from "wordgard/editor";
import {
  applyComment as applyCommentTo,
  projectComments as projectCommentsOf,
} from "../model/comments.ts";
import { createProgressTargets } from "../model/presence.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { textPath } from "../model/richtext.ts";
import { richFromSource } from "../model/richtext-test-support.mjs";
import { stampFeatures } from "../model/schema-features.ts";
import { browser, newId, urlOf } from "../sync/test-helpers.mjs";
import { framePipe } from "../sync/wire.ts";
import { captureCommentDraft, resolveCommentDraft } from "./comment-draft.ts";
import { PageSession } from "./session.ts";
import { createWordgardBinding } from "./wordgard-binding.ts";
import { decode } from "./wordgard-model.ts";
import { projectChanges } from "./wordgard-projection.ts";
import {
  createWordgardCollaboration,
  publishWordgardSelection,
  wordgardCommentRanges,
  wordgardCommentSelection,
} from "./wordgard-collaboration.ts";

// One document plays both roles here: it holds the blocks anchors resolve
// against and the comments document's `threads`.
const applyComment = (d, input) =>
  applyCommentTo(d, input, undefined, undefined, { page: d, role: "editor" });
const projectComments = (doc) => projectCommentsOf(doc, doc);
function fixture(source = "Same passage here and same passage again 😀.") {
  let doc = A.from({ blocks: {}, threads: {} });
  doc = A.change(doc, (d) => {
    for (const [id, position] of [
      ["first", "a0"],
      ["second", "a1"],
    ]) {
      d.blocks[id] = { position, markdown: source };
      richFromSource(d, id);
    }
    stampFeatures(d, ["comments-doc"]);
  });
  return doc;
}
const current = (doc) => decode(A.spans(doc, textPath("first")));
const entries = (set) => {
  const result = [];
  for (const cursor = set.cursor(); cursor.value; cursor.next())
    result.push({ from: cursor.from, to: cursor.to, value: cursor.value });
  return result;
};
const presence = (doc, from, to = from) => ({
  block_id: "first",
  start: A.getCursor(doc, textPath("first"), from, "after"),
  end: A.getCursor(doc, textPath("first"), to, "before"),
  heads: A.getHeads(doc),
});
function harness(doc) {
  let time = 1000;
  let target = null;
  let focusCount = 0;
  const scrolls = [];
  const publications = [];
  const names = new Map();
  const changeIdentities = new Map();
  const actorProfiles = new Map();
  const attestedChanges = new Map();
  const replica = {
    doc,
    peers: new Map(),
    canWrite: true,
    publishPresence: (value) => publications.push(value),
    actorDisplayName: (actor) => names.get(actor) ?? "Collaborator",
    changeIdentity: (hash) => changeIdentities.get(hash) ?? null,
    actorIdentity: (actor) => actorProfiles.get(actor) ?? null,
    attestedActor: (hash) => attestedChanges.get(hash) ?? null,
  };
  const editor = {
    hasFocus: true,
    state: { selection: { anchor: 1, head: 1 } },
    focus() {
      focusCount++;
    },
    domAtPos(position) {
      return {
        node: {
          nodeType: 3,
          parentElement: { scrollIntoView: (opts) => scrolls.push({ position, opts }) },
        },
      };
    },
  };
  const collaboration = createWordgardCollaboration({
    replica,
    id: "first",
    getEditor: () => editor,
    getCurrent: () => current(replica.doc),
    getThreads: () => projectComments(replica.doc),
    getTarget: () => target,
    now: () => time,
  });
  return {
    changeIdentities,
    actorProfiles,
    attestedChanges,
    replica,
    editor,
    collaboration,
    publications,
    scrolls,
    names,
    focusCount: () => focusCount,
    setTime: (value) => {
      time = value;
    },
    setTarget: (value) => {
      target = value;
    },
  };
}

test("native Wordgard selections publish backwards cursors and preserve repeated Unicode comment passages", () => {
  const h = harness(fixture("repeat 😀 and repeat 😀"));
  const source = h.replica.doc.blocks.first.richText;
  const from = source.lastIndexOf("repeat 😀");
  const to = from + "repeat 😀".length;
  const { map } = current(h.replica.doc);
  h.editor.state.selection = { anchor: map.amToWg[to], head: map.amToWg[from] };
  const heads = A.getHeads(h.replica.doc);
  publishWordgardSelection(h.replica, "first", h.editor, map);
  const value = h.publications[0];
  assert.equal(value.backward, true);
  assert.equal(A.getCursorPosition(h.replica.doc, textPath("first"), value.start), from);
  assert.equal(A.getCursorPosition(h.replica.doc, textPath("first"), value.end), to);
  assert.deepEqual(value.heads, heads);
  const selection = wordgardCommentSelection(h.replica, "first", h.editor, map);
  assert.deepEqual(selection, { text: "repeat 😀", occurrence: 2 });
  const draft = captureCommentDraft(h.replica.doc, "first", selection);
  h.replica.doc = A.change(h.replica.doc, (d) =>
    A.splice(d, textPath("first"), 0, 0, "repeat 😀 "),
  );
  assert.deepEqual(resolveCommentDraft(h.replica.doc, draft), {
    block_id: "first",
    selected_text: "repeat 😀",
    occurrence: 3,
  });
  h.editor.hasFocus = false;
  publishWordgardSelection(h.replica, "first", h.editor, map);
  assert.equal(h.publications.length, 1);
});

test("collapsed, invalid, and structure-only selections cannot become comments", () => {
  const h = harness(fixture("# Heading\n\nText"));
  const { map } = current(h.replica.doc);
  const marker = h.replica.doc.blocks.first.richText.indexOf("\ufffc");
  for (const selection of [
    { anchor: 1, head: 1 },
    { anchor: -1, head: 1 },
    { anchor: map.amToWg[marker], head: map.amToWg[marker + 1] },
  ]) {
    h.editor.state.selection = selection;
    assert.equal(wordgardCommentSelection(h.replica, "first", h.editor, map), null);
  }
});

test("a chart selection anchors its exact marker through insertions and detaches on removal", () => {
  let doc = fixture("Before");
  doc = A.change(doc, (d) => {
    for (const viewId of ["first-chart", "second-chart"])
      A.splitBlock(d, textPath("first"), d.blocks.first.richText.length, {
        type: new A.ImmutableString("view"),
        parents: [],
        attrs: { view_id: new A.ImmutableString(viewId) },
        isEmbed: false,
      });
  });
  const h = harness(doc);
  const at = doc.blocks.first.richText.length - 1;
  const { map } = current(doc);
  h.editor.state.selection = { anchor: map.amToWg[at], head: map.amToWg[at + 1] };
  const selection = wordgardCommentSelection(h.replica, "first", h.editor, map);
  assert.deepEqual(selection, { text: "\ufffc", occurrence: 3, label: "Chart" });
  const draft = captureCommentDraft(doc, "first", selection);
  doc = A.change(doc, (d) => A.splice(d, textPath("first"), 1, 0, "More text. "));
  const input = resolveCommentDraft(doc, draft);
  doc = A.change(doc, (d) => applyComment(d, { ...input, body: "Why connect these points?" }));
  const [thread] = projectComments(doc);
  assert.equal(thread.selectionContext.text, "Chart");
  assert.equal(thread.selectionContext.start.offsetUtf16, doc.blocks.first.richText.length - 1);
  assert.equal(wordgardCommentRanges(doc, "first", current(doc).map, [thread]).length, 1);
  doc = A.change(doc, (d) =>
    A.splice(d, textPath("first"), d.blocks.first.richText.length - 1, 1, ""),
  );
  assert.equal(projectComments(doc)[0].selectionContext.status, "detached");
  assert.throws(() => resolveCommentDraft(doc, draft), /removed or replaced/);
});

test("an image selection anchors its embed, quotes Image, and detaches when the image goes", () => {
  let doc = fixture(
    "See ![A cat](https://example.com/cat.png) and ![A dog](https://example.com/dog.png)",
  );
  const h = harness(doc);
  const source = doc.blocks.first.richText;
  const at = source.lastIndexOf("\ufffc");
  const { map } = current(doc);
  h.editor.state.selection = { anchor: map.amToWg[at], head: map.amToWg[at + 1] };
  const selection = wordgardCommentSelection(h.replica, "first", h.editor, map);
  assert.deepEqual(selection, { text: "\ufffc", occurrence: 3, label: "Image" });
  const draft = captureCommentDraft(doc, "first", selection);
  doc = A.change(doc, (d) => A.splice(d, textPath("first"), 0, 0, "Look: "));
  const input = resolveCommentDraft(doc, draft);
  doc = A.change(doc, (d) => applyComment(d, { ...input, body: "Is this the right dog?" }));
  const [thread] = projectComments(doc);
  assert.equal(thread.selectionContext.text, "Image");
  assert.equal(thread.selectionContext.start.offsetUtf16, at + "Look: ".length);
  assert.equal(wordgardCommentRanges(doc, "first", current(doc).map, [thread]).length, 1);
  doc = A.change(doc, (d) => A.splice(d, textPath("first"), at + "Look: ".length, 1, ""));
  assert.equal(projectComments(doc)[0].selectionContext.status, "detached");
});

test("presence holds a causal cursor while newer heads are pending, then follows the arriving text", () => {
  const h = harness(fixture("Hello world"));
  const source = h.replica.doc.blocks.first.richText;
  const at = source.indexOf("world");
  h.replica.peers.set("peer", {
    value: { ...presence(h.replica.doc, at, at + 5), name: "Untrusted" },
    at: 1000,
    displayName: "Kyle Kelley · Browser",
  });
  const first = h.collaboration.carets();
  assert.equal(first.length, 1);
  assert.equal(first[0].session, "peer");
  assert.equal(first[0].displayName, "Kyle Kelley · Browser");
  assert.equal(first[0].position, current(h.replica.doc).map.amToWg[at + 5]);
  assert.ok(
    entries(h.collaboration.ranges())[0].value.eq(
      Decoration.Range.wrapper("span", {
        attributes: {
          class: "peer-selection",
          title: "Kyle Kelley · Browser",
          style: `--peer-color: ${first[0].color.background}`,
        },
      }),
    ),
  );
  const remote = A.change(A.clone(h.replica.doc), (d) =>
    A.splice(d, textPath("first"), at, 0, "new "),
  );
  h.replica.peers.set("peer", {
    value: presence(remote, at + 4, at + 9),
    at: 1100,
    displayName: "Kyle Kelley · Browser",
  });
  assert.equal(
    h.collaboration.carets()[0].position,
    first[0].position,
    "missing heads keep the prior causal cursor",
  );
  h.replica.doc = A.merge(h.replica.doc, remote);
  assert.equal(h.collaboration.carets()[0].position, current(h.replica.doc).map.amToWg[at + 9]);
  h.replica.peers.delete("peer");
  assert.equal(h.collaboration.carets().length, 0, "explicit departure clears cached presence");
});

test("presence cache expires and cannot cross blocks or replaced native text objects", () => {
  const h = harness(fixture("Hello world"));
  const peer = { value: presence(h.replica.doc, 3), at: 1000, displayName: "Kyle Kelley" };
  h.replica.peers.set("peer", peer);
  assert.equal(h.collaboration.carets().length, 1);
  h.setTime(31001);
  assert.equal(h.collaboration.carets().length, 0);
  h.setTime(1000);
  h.replica.peers.set("peer", peer);
  assert.equal(h.collaboration.carets().length, 1);
  h.replica.peers.set("peer", { ...peer, value: { ...peer.value, block_id: "second" } });
  assert.equal(h.collaboration.carets().length, 0);
  h.replica.peers.set("peer", { ...peer, value: { ...peer.value, heads: ["a".repeat(64)] } });
  assert.equal(
    h.collaboration.carets().length,
    0,
    "returning with unseen heads cannot revive a different-block cursor",
  );
  h.replica.peers.set("peer", peer);
  assert.equal(h.collaboration.carets().length, 1);
  h.replica.doc = A.change(h.replica.doc, (d) => {
    delete d.blocks.first.richText;
  });
  h.replica.doc = A.change(h.replica.doc, (d) => {
    d.blocks.first.richText = "Different text";
  });
  assert.equal(h.collaboration.carets().length, 0);
});

test("native comment anchors follow edits and choose active or narrower overlapping passages", () => {
  let doc = fixture("Same passage here and same passage again");
  const ids = {};
  doc = A.change(doc, (d) => {
    for (const [name, block_id, selected_text] of [
      ["wide", "first", "Same passage here"],
      ["narrow", "first", "passage"],
      ["other", "second", "passage"],
    ])
      ids[name] = applyComment(d, {
        action: "add",
        block_id,
        selected_text,
        occurrence: 1,
        body: name,
      }).thread_id;
  });
  const h = harness(doc);
  const range = () =>
    wordgardCommentRanges(
      h.replica.doc,
      "first",
      current(h.replica.doc).map,
      projectComments(h.replica.doc),
    ).find((value) => value.id === ids.narrow);
  assert.equal(h.collaboration.commentAtPosition(range().from + 1), ids.narrow);
  h.setTarget({ id: ids.wide });
  assert.equal(h.collaboration.commentAtPosition(range().from + 1), ids.wide);
  h.replica.doc = A.change(h.replica.doc, (d) => A.splice(d, textPath("first"), 0, 0, "More "));
  assert.equal(h.collaboration.commentAtPosition(range().from + 1), ids.wide);
  h.replica.doc = A.change(h.replica.doc, (d) =>
    applyComment(d, { action: "resolve", thread_id: ids.wide }),
  );
  assert.equal(h.collaboration.commentAtPosition(range().from + 1), ids.narrow);
  assert.equal(
    entries(h.collaboration.ranges()).length,
    2,
    "an active resolved thread remains visible alongside open passage",
  );
  const context = projectComments(h.replica.doc).find(
    (thread) => thread.id === ids.narrow,
  ).selectionContext;
  h.replica.doc = A.change(h.replica.doc, (d) =>
    A.splice(
      d,
      textPath("first"),
      context.start.offsetUtf16,
      context.end.offsetUtf16 - context.start.offsetUtf16,
      "",
    ),
  );
  assert.equal(
    h.collaboration.commentAtPosition(5),
    null,
    "deleted quote never jumps to repeated words",
  );
});

test("revealing a comment preserves selection, reply focus, read-only state, and native heads", () => {
  let doc = fixture();
  let thread;
  doc = A.change(doc, (d) => {
    thread = applyComment(d, {
      action: "add",
      block_id: "first",
      selected_text: "passage",
      occurrence: 1,
      body: "Look here",
    }).thread_id;
  });
  const h = harness(doc);
  const selection = h.editor.state.selection;
  const heads = A.getHeads(doc);
  assert.equal(h.collaboration.revealThread(thread), true);
  assert.equal(h.scrolls.length, 1);
  assert.equal(h.focusCount(), 0);
  assert.equal(h.editor.state.selection, selection);
  h.replica.canWrite = false;
  h.collaboration.revealThread(thread, { focus: true, scroll: false });
  assert.equal(h.focusCount(), 0);
  h.editor.composing = true;
  assert.equal(h.collaboration.revealThread(thread), false);
  assert.deepEqual(A.getHeads(h.replica.doc), heads);
});

test("remote illumination follows native cursors, refreshes trusted names, and expires without document writes", () => {
  const h = harness(fixture("Hello world"));
  const before = h.replica.doc;
  const at = before.blocks.first.richText.indexOf("world");
  const after = A.change(A.clone(before), (d) => A.splice(d, textPath("first"), at, 0, "😀 new "));
  h.replica.doc = after;
  const decoded = current(after);
  h.collaboration.observeChange({
    nativeBefore: before,
    nativeAfter: after,
    before: current(before),
    after: decoded,
    changes: projectChanges(current(before).doc, decoded.doc),
    actors: [A.getActorId(after)],
    remote: true,
  });
  assert.ok(entries(h.collaboration.ranges()).length > 0);
  // No host-attested change: never borrow the actor's name.
  h.names.set(A.getActorId(after), "Kyle Kelley · Codex");
  const mark = entries(h.collaboration.ranges())[0];
  assert.ok(
    mark.value.eq(
      Decoration.Range.wrapper("span", {
        attributes: { class: "remote-edit", title: "Edited by a collaborator" },
      }),
    ),
  );
  h.replica.doc = A.change(h.replica.doc, (d) => A.splice(d, textPath("first"), 0, 0, "prefix "));
  assert.ok(entries(h.collaboration.ranges())[0].from > mark.from);
  const heads = A.getHeads(h.replica.doc);
  h.setTime(3000);
  assert.equal(entries(h.collaboration.ranges()).length, 0);
  assert.deepEqual(A.getHeads(h.replica.doc), heads);
});

test("illumination ignores own changes and does not attach to surviving text after a deletion", () => {
  const h = harness(fixture("Hello world"));
  const before = h.replica.doc;
  const at = before.blocks.first.richText.indexOf("world");
  const after = A.change(A.clone(before), (d) => A.splice(d, textPath("first"), at, 0, "XYZ "));
  h.replica.doc = after;
  const event = {
    nativeBefore: before,
    nativeAfter: after,
    after: current(after),
    changes: projectChanges(current(before).doc, current(after).doc),
    actors: [A.getActorId(after)],
  };
  h.collaboration.observeChange({ ...event, remote: false });
  assert.equal(entries(h.collaboration.ranges()).length, 0);
  h.collaboration.observeChange({ ...event, remote: true });
  assert.ok(entries(h.collaboration.ranges()).length > 0);
  h.replica.doc = A.change(h.replica.doc, (d) => A.splice(d, textPath("first"), at, 4, ""));
  assert.equal(entries(h.collaboration.ranges()).length, 0);
  h.collaboration.destroy();
});

test("agent progress decorates anchored Wordgard text without publishing a caret or changing content", () => {
  const h = harness(fixture("Hello **world** and goodbye."));
  const targets = createProgressTargets(
    h.replica.doc,
    [{ node_id: nodeAddresses(h.replica.doc, "first")[0], match_text: "world" }],
    A.getHeads(h.replica.doc),
  );
  const progress = {
    progress_id: "agent",
    displayName: "Kyle",
    driver: "ChatGPT",
    message: "Reviewing this passage",
    targets,
    until: 2000,
  };
  h.replica.agentProgress = new Map([["agent", progress]]);
  const heads = A.getHeads(h.replica.doc);
  const ranges = entries(h.collaboration.ranges());
  assert.equal(ranges.length, 1);
  assert.ok(
    ranges[0].value.eq(
      Decoration.Range.wrapper("span", {
        attributes: {
          class: "agent-progress-passage",
          title: "ChatGPT on behalf of Kyle: Reviewing this passage",
          "data-progress-id": "agent",
          "data-progress-target": "0",
        },
      }),
    ),
  );
  assert.deepEqual(h.collaboration.carets(), []);
  assert.deepEqual(h.publications, []);
  assert.deepEqual(A.getHeads(h.replica.doc), heads);
  h.replica.doc = A.change(h.replica.doc, (d) => A.splice(d, textPath("first"), 0, 0, "Prefix "));
  assert.ok(entries(h.collaboration.ranges())[0].from > ranges[0].from);
  h.setTime(2000);
  assert.equal(entries(h.collaboration.ranges()).length, 0);
  h.setTime(1000);
  h.replica.doc = A.change(h.replica.doc, (d) => {
    d.blocks.first.richText = "Replacement";
  });
  assert.equal(entries(h.collaboration.ranges()).length, 0);
});

const agent = (doc, targets, extra = {}) => ({
  agent_id: "agent-1",
  principal: "user:kyle",
  displayName: "Kyle Kelley",
  driver: "Kilo",
  state: "active",
  seq: 1,
  targets,
  until: 1_000_000,
  fadesAt: null,
  ...extra,
});
const textAt = (doc, kind, from, to) => ({ kind, ...presence(doc, from, to) });

test("an agent write fills the changed text, then collapses to a labeled caret", () => {
  const doc = fixture("Ship on Tuesday morning.");
  const h = harness(doc);
  const at = 1 + "Ship on ".length;
  h.replica.agentPresence = new Map([
    ["agent-1", agent(doc, [textAt(doc, "text", at, at + "Tuesday morning".length)])],
  ]);
  const map = current(doc).map;
  let [caret] = h.collaboration.carets();
  assert.equal(caret.type, "caret");
  assert.equal(caret.displayName, "Kyle Kelley's Kilo");
  assert.equal(caret.tag, "agent");
  assert.equal(caret.title, "Kilo on behalf of Kyle Kelley");
  assert.equal(caret.position, map.amToWg[at + "Tuesday morning".length]);
  let fills = entries(h.collaboration.ranges()).filter((e) =>
    (e.value.elt.attrs[e.value.elt.attrs.indexOf("class") + 1] ?? "").includes("agent-selection"),
  );
  assert.equal(fills.length, 1);
  assert.equal(fills[0].from, map.amToWg[at]);
  assert.equal(h.collaboration.nextRepaint(), 600);

  h.setTime(1600);
  fills = entries(h.collaboration.ranges()).filter((e) =>
    (e.value.elt.attrs[e.value.elt.attrs.indexOf("class") + 1] ?? "").includes("agent-selection"),
  );
  assert.equal(fills.length, 0, "the select beat ends");
  assert.equal(h.collaboration.nextRepaint(), null);
  [caret] = h.collaboration.carets();
  assert.equal(caret.type, "caret");

  // The host publishes when the caret fades; this clock applies it.
  h.replica.agentPresence.get("agent-1").fadesAt = 2000;
  [caret] = h.collaboration.carets();
  assert.equal(caret.idle, false);
  h.setTime(2000);
  [caret] = h.collaboration.carets();
  assert.equal(caret.idle, true, "faded on the viewer's clock");
  // Idle from the host: still placed, faded, no fill.
  h.replica.agentPresence.get("agent-1").state = "idle";
  [caret] = h.collaboration.carets();
  assert.equal(caret.idle, true);

  // A new write (next seq) gets its own beat.
  h.replica.agentPresence.set("agent-1", agent(doc, [textAt(doc, "text", 0, 4)], { seq: 2 }));
  assert.equal(h.collaboration.nextRepaint(), 600);
});

test("a target that attaches after the caret has faded gets no select beat", () => {
  // A caret whose cursors name a change this replica hasn't received yet,
  // fading at 16 s on the harness clock.
  const late = () => {
    const doc = fixture("Ship on Tuesday morning.");
    const h = harness(doc);
    const ahead = A.change(A.clone(doc), (d) => A.splice(d, textPath("first"), 1, 0, "Please "));
    const at = 1 + "Please Ship on ".length;
    h.replica.agentPresence = new Map([
      [
        "agent-1",
        agent(ahead, [textAt(ahead, "text", at, at + "Tuesday".length)], { fadesAt: 16_000 }),
      ],
    ]);
    assert.deepEqual(h.collaboration.carets(), [], "pending until the change arrives");
    return { h, ahead };
  };
  const fills = (h) =>
    entries(h.collaboration.ranges()).filter((e) =>
      (e.value.elt.attrs[e.value.elt.attrs.indexOf("class") + 1] ?? "").includes("agent-selection"),
    );
  // The change arrives after the caret faded, with no new roster to say so.
  const faded = late();
  faded.h.setTime(20_000);
  faded.h.replica.doc = A.merge(faded.h.replica.doc, faded.ahead);
  const [caret] = faded.h.collaboration.carets();
  assert.equal(caret.type, "caret");
  assert.equal(caret.idle, true);
  assert.equal(fills(faded.h).length, 0, "no beat for an idle caret");
  assert.equal(faded.h.collaboration.nextRepaint(), null);
  // The same late attachment before the fade still gets its beat.
  const fresh = late();
  fresh.h.setTime(5000);
  fresh.h.replica.doc = A.merge(fresh.h.replica.doc, fresh.ahead);
  assert.equal(fresh.h.collaboration.carets()[0].idle, false);
  assert.equal(fills(fresh.h).length, 1);
  assert.equal(fresh.h.collaboration.nextRepaint(), 600);
});

test("an agent caret's anchor survives text shifts and idle, and changes with the next write", () => {
  const doc = fixture("Ship on Tuesday morning.");
  const h = harness(doc);
  const at = 1 + "Ship on ".length;
  h.replica.agentPresence = new Map([
    ["agent-1", agent(doc, [textAt(doc, "text", at, at + "Tuesday".length)])],
  ]);
  const [first] = h.collaboration.carets();
  assert.equal(typeof first.anchor, "string");
  // A person types before the caret: it moves, its anchor does not.
  h.replica.doc = A.change(h.replica.doc, (d) => A.splice(d, textPath("first"), 1, 0, "Please "));
  const [shifted] = h.collaboration.carets();
  assert.equal(shifted.position, first.position + "Please ".length);
  assert.equal(shifted.anchor, first.anchor);
  h.replica.agentPresence.get("agent-1").state = "idle";
  assert.equal(h.collaboration.carets()[0].anchor, first.anchor);
  // The next write batch is a new record, even at the same characters.
  h.replica.agentPresence.set(
    "agent-1",
    agent(doc, [textAt(doc, "text", at, at + "Tuesday".length)], { seq: 2 }),
  );
  assert.notEqual(h.collaboration.carets()[0].anchor, first.anchor);
});

test("reading shows a margin bar per passage, fills search hits, and labels once", () => {
  const doc = fixture("fade here and fade there");
  const h = harness(doc);
  h.replica.agentPresence = new Map([
    [
      "agent-1",
      agent(doc, [textAt(doc, "hit", 0, 4), textAt(doc, "hit", 14, 18)], { state: "reading" }),
    ],
  ]);
  const bars = h.collaboration.carets();
  assert.deepEqual(
    bars.map((bar) => [bar.type, bar.label]),
    [
      ["bar", "Kyle Kelley's Kilo is reading"],
      ["bar", ""],
    ],
  );
  const fills = entries(h.collaboration.ranges()).filter((e) =>
    (e.value.elt.attrs[e.value.elt.attrs.indexOf("class") + 1] ?? "").includes("agent-selection"),
  );
  assert.equal(fills.length, 2);
});

test("block targets become a corner dot; other blocks and expired agents show nothing", () => {
  const doc = fixture();
  const h = harness(doc);
  h.replica.agentPresence = new Map([
    ["a", agent(doc, [{ kind: "block", block_id: "first" }])],
    ["b", agent(doc, [{ kind: "block", block_id: "second" }], { agent_id: "b" })],
    ["c", agent(doc, [{ kind: "block", block_id: "first" }], { agent_id: "c", until: 10 })],
  ]);
  const shown = h.collaboration.carets();
  assert.deepEqual(
    shown.map((entry) => [entry.type, entry.session]),
    [["dot", "agent:agent-1"]],
  );
});

test("a session label follows the account and harness", () => {
  const doc = fixture();
  const h = harness(doc);
  h.replica.agentPresence = new Map([
    ["a", agent(doc, [{ kind: "block", block_id: "first" }], { agent: "release agent" })],
  ]);
  const [dot] = h.collaboration.carets();
  assert.equal(dot.displayName, "Kyle Kelley's Kilo · release agent");
  assert.equal(dot.title, "Kilo on behalf of Kyle Kelley (release agent)");
});

test("an agent's newest progress message rides on its caret", () => {
  const doc = fixture();
  const h = harness(doc);
  h.replica.agentPresence = new Map([
    ["a", agent(doc, [{ kind: "block", block_id: "first" }], { agent: "release agent" })],
  ]);
  const progress = (id, message, until, extra = {}) => [
    id,
    {
      progress_id: id,
      principal: "user:kyle",
      displayName: "Kyle Kelley",
      driver: "Kilo",
      agent: "release agent",
      message,
      until,
      targets: [],
      ...extra,
    },
  ];
  h.replica.agentProgress = new Map([
    // Equal expiries: the later accepted update wins.
    progress("p1", "Reading the rollout", 9000, { updated: 100 }),
    progress("p2", "Fixing the table", 9000, { updated: 200 }),
    progress("p3", "Another session", 9999, { agent: "rich text", updated: 300 }),
  ]);
  const [dot] = h.collaboration.carets();
  assert.equal(dot.message, "Fixing the table");
  assert.equal(dot.title, "Kilo on behalf of Kyle Kelley (release agent): Fixing the table");
  h.replica.agentProgress = new Map();
  assert.equal(h.collaboration.carets()[0].message, "");
});

// Insert text into the first block as one or more changes by fresh actors,
// then feed the viewer one sync event carrying all of them.
function batch(h, edits) {
  const before = h.replica.doc;
  const heads = A.getHeads(before);
  let doc = before;
  for (const [actor, apply] of edits)
    doc = A.change(A.clone(doc, { actor }), (d) => apply(d, textPath("first")));
  const metas = A.getChangesMetaSince(doc, heads);
  h.replica.doc = doc;
  h.collaboration.observeChange({
    nativeBefore: before,
    nativeAfter: doc,
    before: current(before),
    after: current(doc),
    changes: projectChanges(current(before).doc, current(doc).doc),
    actors: [...new Set(metas.map((m) => m.actor))],
    hashes: metas.map((m) => m.hash),
    changeOps: metas.map(({ hash, actor, startOp, maxOp }) => ({ hash, actor, startOp, maxOp })),
    remote: true,
  });
  return metas.map((m) => m.hash);
}
const marks = (h) =>
  entries(h.collaboration.ranges()).map((e) => {
    const attrs = e.value.elt.attrs;
    const at = attrs.indexOf("style");
    return {
      from: e.from,
      to: e.to,
      style: at < 0 ? null : attrs[at + 1],
      title: attrs[attrs.indexOf("title") + 1],
    };
  });

test("the edit underline takes the editor's caret color only from a host-attested change", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const h = harness(fixture("Hello world"));
  const at = h.replica.doc.blocks.first.richText.indexOf("world");
  const [hash] = batch(h, [["a1".repeat(16), (d, path) => A.splice(d, path, at, 0, "new ")]]);
  assert.equal(marks(h)[0].style, null, "unknown author: neutral");
  h.changeIdentities.set(hash, {
    principal: "user:kyle",
    displayName: "Kyle Kelley",
    driver: "Kilo",
    agent: "rich text",
  });
  const [mark] = marks(h);
  assert.equal(
    mark.style,
    `--peer-color: ${presenceColor("user:kyle", "Kilo", "rich text").background}`,
  );
  assert.equal(mark.title, "Edited by Kyle Kelley · Kilo · rich text");
});

test("a person's edit is named only for a change hash the host attested to its actor", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const h = harness(fixture("Hello world"));
  const actor = "d1".repeat(16);
  const [hash] = batch(h, [[actor, (d, path) => A.splice(d, path, 0, 0, "Ana says ")]]);
  const seen = () => marks(h).map(({ style, title }) => ({ style, title }));
  const neutral = [{ style: null, title: "Edited by a collaborator" }];
  assert.deepEqual(seen(), neutral, "unattested actor: neutral");
  // A profile alone names nothing: this change could have reached the host
  // inside a fragment, unchecked, under someone else's actor.
  h.actorProfiles.set(actor, { principal: "user:ana", displayName: "Ana", driver: "Browser" });
  assert.deepEqual(seen(), neutral, "attested actor, unattested hash: neutral");
  h.attestedChanges.set(hash, "d2".repeat(16));
  assert.deepEqual(seen(), neutral, "a hash attested to another actor: neutral");
  h.attestedChanges.set(hash, actor);
  // The same key as the caret: presenceColor(principal, driver).
  assert.deepEqual(seen(), [
    {
      style: `--peer-color: ${presenceColor("user:ana", "Browser").background}`,
      title: "Edited by Ana · Browser",
    },
  ]);
  // A retraction removes the profile and the actor's hashes.
  h.actorProfiles.delete(actor);
  h.attestedChanges.delete(hash);
  assert.deepEqual(seen(), neutral);
});

test("typing into text that just arrived takes those characters out of the earlier mark", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const h = harness(fixture("x"));
  // The host's whole paragraph reaches this editor as one remote change, as
  // when an editor mounts before its first sync. Within its mark's lifetime,
  // an attested writer types inside that paragraph.
  batch(h, [["e1".repeat(16), (d, path) => A.splice(d, path, 1, 0, "Writer keeps the caret.")]]);
  const actor = "d1".repeat(16);
  const at = h.replica.doc.blocks.first.richText.indexOf(".");
  const [typed] = batch(h, [[actor, (d, path) => A.splice(d, path, at, 0, " still here")]]);
  h.actorProfiles.set(actor, { principal: "user:ana", displayName: "Ana", driver: "Browser" });
  h.attestedChanges.set(typed, actor);
  const found = marks(h);
  // Editor positions equal Automerge text offsets in the first paragraph.
  const text = h.replica.doc.blocks.first.richText;
  const insertion = { from: at, to: at + " still here".length };
  // Every character has one edit mark: no range overlaps another.
  for (const [i, mark] of found.entries())
    for (const other of found.slice(i + 1))
      assert.ok(mark.to <= other.from || other.to <= mark.from, JSON.stringify([mark, other]));
  const covering = found.filter((mark) => mark.from < insertion.to && insertion.from < mark.to);
  assert.deepEqual(
    covering.map(({ from, to, style, title }) => ({ from, to, style, title })),
    [
      {
        ...insertion,
        style: `--peer-color: ${presenceColor("user:ana", "Browser").background}`,
        title: "Edited by Ana · Browser",
      },
    ],
  );
  // The host's paragraph keeps its neutral mark on both sides.
  assert.deepEqual(
    found
      .filter((mark) => mark.title === "Edited by a collaborator")
      .map(({ from, to }) => text.slice(from, to)),
    ["Writer keeps the caret", "."],
  );
});

test("a tool edit's change identity wins over an actor profile; the host actor stays neutral", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const host = "e1".repeat(16);
  const person = "e2".repeat(16);
  const h = harness(fixture("one two"));
  const [agentEdit, unhinted, personEdit] = batch(h, [
    [host, (d, path) => A.splice(d, path, 0, 0, "AAAA")],
    [host, (d, path) => A.splice(d, path, 4, 0, "HHHH")],
    [person, (d, path) => A.splice(d, path, 8, 0, "PPPP")],
  ]);
  assert.ok(unhinted && personEdit);
  // Even if a profile named the host actor, a tool hint names its own change.
  h.actorProfiles.set(host, {
    principal: "user:mallory",
    displayName: "Mallory",
    driver: "Browser",
  });
  h.changeIdentities.set(agentEdit, { principal: "user:kyle", driver: "Kilo", agent: "rich text" });
  h.attestedChanges.set(agentEdit, host);
  h.actorProfiles.set(person, { principal: "user:ana", displayName: "Ana", driver: "Browser" });
  h.attestedChanges.set(personEdit, person);
  const found = marks(h);
  assert.equal(found.length, 3);
  assert.equal(
    found[0].style,
    `--peer-color: ${presenceColor("user:kyle", "Kilo", "rich text").background}`,
  );
  assert.equal(found[2].style, `--peer-color: ${presenceColor("user:ana", "Browser").background}`);
  // The host never attests its own actor's changes: even with a profile, the
  // unhinted host change is neutral.
  assert.equal(found[1].style, null);
  h.actorProfiles.delete(host);
  const [, neutral] = marks(h);
  assert.equal(neutral.style, null);
  assert.equal(neutral.title, "Edited by a collaborator");
});

test("adjacent and interleaved inserts from two agents in one batch keep their own colors", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const ALPHA = { principal: "user:kyle", driver: "Kilo", agent: "release agent" };
  const OMEGA = { principal: "user:kyle", driver: "Kilo", agent: "rich text" };
  const color = (who) =>
    `--peer-color: ${presenceColor(who.principal, who.driver, who.agent).background}`;
  // Adjacent: B types right after A's text, so the projection merges them.
  {
    const h = harness(fixture("one two"));
    const [a, b] = batch(h, [
      ["a2".repeat(16), (d, path) => A.splice(d, path, 0, 0, "AAAA")],
      ["b2".repeat(16), (d, path) => A.splice(d, path, 4, 0, "BBBB")],
    ]);
    h.changeIdentities.set(a, ALPHA);
    h.changeIdentities.set(b, OMEGA);
    assert.deepEqual(
      marks(h).map((m) => m.style),
      [color(ALPHA), color(OMEGA)],
    );
  }
  // Interleaved: B inserts inside A's fresh text.
  {
    const h = harness(fixture("one two"));
    const [a, b] = batch(h, [
      ["a3".repeat(16), (d, path) => A.splice(d, path, 0, 0, "AAAAAA")],
      ["b3".repeat(16), (d, path) => A.splice(d, path, 3, 0, "BB")],
    ]);
    h.changeIdentities.set(a, ALPHA);
    h.changeIdentities.set(b, OMEGA);
    assert.deepEqual(
      marks(h).map((m) => m.style),
      [color(ALPHA), color(OMEGA), color(ALPHA)],
    );
  }
});

test("formatting-only changes and unknown changes stay neutral", () => {
  const h = harness(fixture("Hello world"));
  // Bold existing text: no character in the range was written by this batch.
  const [hash] = batch(h, [
    [
      "a4".repeat(16),
      (d, path) => A.mark(d, path, { start: 1, end: 6, expand: "none" }, "strong", true),
    ],
  ]);
  h.changeIdentities.set(hash, { principal: "user:kyle", driver: "Kilo", agent: "rich text" });
  // The host actor names whichever agent edited last; it must not leak.
  h.names.set("a4".repeat(16), "Kyle Kelley · Kilo · release agent");
  const found = marks(h);
  assert.ok(found.length > 0, "the formatting change is illuminated");
  for (const mark of found) {
    assert.equal(mark.style, null);
    assert.equal(mark.title, "Edited by a collaborator");
  }
});

test("many changes from one actor in one batch each find their own author", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const h = harness(fixture("x"));
  const host = "c5".repeat(16);
  const agents = Array.from({ length: 24 }, (_, i) => ({
    principal: "user:kyle",
    driver: "Kilo",
    agent: `session ${i}`,
  }));
  // One actor writes 24 changes, each appending its own word at the end.
  const hashes = batch(
    h,
    agents.map((_, i) => [
      host,
      (d, path) =>
        A.splice(d, path, d.blocks.first.richText.length, 0, ` w${String(i).padStart(2, "0")}`),
    ]),
  );
  hashes.forEach((hash, i) => h.changeIdentities.set(hash, agents[i]));
  const styles = marks(h).map((m) => m.style);
  assert.deepEqual(
    styles,
    agents.map(
      (who) => `--peer-color: ${presenceColor(who.principal, who.driver, who.agent).background}`,
    ),
  );
});

test("two unlabeled MCP sessions get different colors", async () => {
  const { presenceColor } = await import("./presence-color.ts");
  const a = presenceColor("user:kyle", "Kilo", null, "aaaaaaaaaaaaaaaa").background;
  const b = presenceColor("user:kyle", "Kilo", null, "bbbbbbbbbbbbbbbb").background;
  assert.notEqual(a, b);
  // Without a session the key is unchanged from before.
  assert.equal(
    presenceColor("user:kyle", "Kilo").background,
    presenceColor("user:kyle", "Kilo", null, null).background,
  );
});

test("comment anchors resolve once per projection map, and only for their own block", () => {
  let doc = fixture("Same passage here and same passage again");
  doc = A.change(doc, (d) => {
    for (const [block_id, selected_text] of [
      ["first", "here"],
      ["second", "again"],
    ])
      applyComment(d, { action: "add", block_id, selected_text, body: selected_text });
  });
  const threads = projectComments(doc);
  const cache = new WeakMap();
  let map = current(doc).map;
  const resolutions = () => {
    let count = 0;
    const proto = Object.getPrototypeOf(A.getBackend(doc));
    const original = proto.getCursorPosition;
    proto.getCursorPosition = function (...args) {
      count++;
      return original.apply(this, args);
    };
    try {
      return { ranges: wordgardCommentRanges(doc, "first", map, threads, cache), count };
    } finally {
      proto.getCursorPosition = original;
    }
  };
  const first = resolutions();
  assert.equal(first.ranges.length, 1);
  assert.equal(first.count, 2, "the thread in this block resolves its two cursors");
  // An update with no change to this block: the same map, nothing resolved.
  const again = resolutions();
  assert.equal(again.count, 0);
  assert.deepEqual(again.ranges, first.ranges);
  // An edit before the passage gives the block a new map; the range moves.
  const at = doc.blocks.first.richText.indexOf("Same");
  doc = A.change(doc, (d) => A.splice(d, textPath("first"), at, 0, "More "));
  map = current(doc).map;
  const moved = resolutions();
  assert.equal(moved.count, 2);
  assert.equal(moved.ranges[0].from, first.ranges[0].from + 5);
  assert.equal(moved.ranges[0].to, first.ranges[0].to + 5);
});

for (const source of ["", "Cached text."]) {
  test(`a ${source ? "populated" : "blank"} replica skips catch-up but illuminates the first live edit`, async (t) => {
    const { repo } = await browser(null, {}, { connect: false });
    const id = newId();
    const cached = fixture(source);
    const session = new PageSession("fixture");
    session.repo = repo;
    session.handle = await repo.import(A.save(cached), { docId: urlOf(id) });
    session.handle.on("change", (event) => session.receiveChange(event));
    const binding = createWordgardBinding(session, "first");
    const collab = createWordgardCollaboration({
      replica: session,
      id: "first",
      getEditor: () => null,
      getCurrent: () => binding.current,
    });
    const events = [];
    binding.observe((event) => {
      events.push(event);
      collab.observeChange(event);
    });
    t.after(async () => {
      collab.destroy();
      binding.destroy();
      await session.close();
    });

    const append = (doc, text) =>
      A.change(A.clone(doc), (d) =>
        A.splice(d, textPath("first"), d.blocks.first.richText.length, 0, text),
      );
    const first = append(cached, "First chunk.");
    const last = append(first, "Last chunk.");
    const live = append(last, "Live.");
    const link = framePipe();
    repo.addConnection(link.client);
    // Split the advertised history across frames without waiting for a save receipt.
    const send = async (before, after, frontier) => {
      const message = A.decodeSyncMessage(A.generateSyncMessage(frontier, A.initSyncState())[1]);
      message.changes = A.getChanges(before, after);
      const received = new Promise((resolve) => session.handle.once("change", resolve));
      link.host.send({
        t: "sync",
        doc: id,
        has: true,
        heads: A.getHeads(frontier),
        m: A.encodeSyncMessage(message),
      });
      await received;
      assert.ok(binding.current.doc.eq(current(after).doc));
      assert.equal(events.at(-1).remote, true);
    };
    await send(cached, first, last);
    await send(first, last, last);
    assert.deepEqual(
      events.map((event) => event.changeOps),
      [[], []],
    );
    assert.deepEqual(entries(collab.ranges()), []);
    await send(last, live, live);
    assert.equal(events.at(-1).changeOps.length, 1);
    const ranges = entries(collab.ranges());
    assert.equal(ranges.length, 1);
    const [mark] = ranges;
    assert.equal(mark.to - mark.from, "Live.".length);
  });
}

test("the first live edit in a synced blank block illuminates", () => {
  const h = harness(fixture(""));
  batch(h, [["e1".repeat(16), (d, path) => A.splice(d, path, 0, 0, "Live.")]]);
  assert.equal(marks(h).length, 1);
  h.collaboration.destroy();
});

test("local typing into an empty editor leaves subsequent remote edits visible", () => {
  const h = harness(fixture(""));
  const before = h.replica.doc;
  const afterLocal = A.change(A.clone(before), (d) =>
    A.splice(d, textPath("first"), 0, 0, "Local start"),
  );
  h.replica.doc = afterLocal;
  h.collaboration.observeChange({
    nativeBefore: before,
    nativeAfter: afterLocal,
    before: current(before),
    after: current(afterLocal),
    changes: projectChanges(current(before).doc, current(afterLocal).doc),
    actors: [A.getActorId(afterLocal)],
    remote: false,
  });
  assert.equal(entries(h.collaboration.ranges()).length, 0, "local typing never illuminates");

  batch(h, [["e3".repeat(16), (d, path) => A.splice(d, path, 11, 0, " + peer")]]);
  assert.ok(
    entries(h.collaboration.ranges()).length > 0,
    "remote edit after local text illuminates",
  );
  h.collaboration.destroy();
});
