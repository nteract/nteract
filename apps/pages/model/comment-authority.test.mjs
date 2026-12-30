import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { EntitySet, REJECTION, admitCommentChanges } from "./comment-authority.ts";
import { applyComment } from "./comments.ts";
import { commentDecision } from "./comment-rules.ts";
import { commentsGenesis } from "./comments-doc.ts";
import { editorCommentSpans, markdownCommentSpans } from "./comment-content.ts";
import {
  MISSING_ANCESTOR_CASES,
  addInside,
  deleteContainer,
  UNREADABLE_MARKERS,
  UNREADABLE_MARKS,
  proseNewlineSpans,
} from "./richtext-test-support.mjs";
import { decode } from "./wordgard-doc.ts";
import { BLOCKING } from "../sync/comments.ts";

const ALICE = "account:alice";
const BOB = "account:bob";
const UUID = "0f5db4ee-ab47-48e4-a0e2-facc277a3efe";
const actor = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
const who = (principal) => ({ principal, displayName: principal.slice(8), driver: "Browser" });
const page = A.from({
  blocks: { b1: { position: "a0", richText: "One" }, b2: { position: "a1", richText: "Two" } },
});

/** Alice's thread (her first message, then Bob's reply) and Bob's thread. */
function seed() {
  let doc = A.clone(commentsGenesis(UUID), { actor: actor() });
  const ids = {};
  doc = A.change(doc, (d) => {
    const alice = applyComment(d, { block_id: "b1", body: "Alice opens" }, who(ALICE), null, {
      page,
      role: "editor",
    });
    const reply = applyComment(
      d,
      { action: "reply", thread_id: alice.thread_id, body: "Bob replies" },
      who(BOB),
      null,
      { page, role: "commenter" },
    );
    const bob = applyComment(d, { block_id: "b2", body: "Bob opens" }, who(BOB), null, {
      page,
      role: "commenter",
    });
    Object.assign(ids, {
      aliceThread: alice.thread_id,
      aliceMessage: alice.message_id,
      bobReply: reply.message_id,
      bobThread: bob.thread_id,
      bobMessage: bob.message_id,
    });
  });
  return { doc, ids };
}

/** The changes `fn` makes on a fork of `doc` with a fresh actor. */
function changesOf(doc, fn) {
  const fork = A.clone(doc, { actor: actor() });
  const next = A.change(fork, fn);
  return A.getChanges(doc, next);
}

function admit(doc, principal, role, fn) {
  const result = admitCommentChanges(doc, changesOf(doc, fn), principal, { role });
  if (result.ok) A.free(result.next);
  return result;
}

const now = () => new Date().toISOString();
/** A message map: its rich text, author and times. `text` is stored with no
 * marker opening it: unmarked text, which admission accepts as a merge can
 * leave it. */
const richMessage = (text, principal) => ({
  richText: text,
  author: who(principal),
  createdAt: now(),
  deletedAt: null,
});

/** Raw writes, bypassing comment-rules: what a hostile peer could sync. */
const RAW = {
  add: (d) => {
    d.threads.newthread = {
      target: { kind: "block", blockId: "b1" },
      author: who(RAW.principal),
      createdAt: now(),
      status: { value: "open", at: now() },
      messages: {
        m1: richMessage("hello", RAW.principal),
      },
    };
  },
  reply: (d, ids) => {
    d.threads[ids.thread].messages.newreply = richMessage("reply", RAW.principal);
  },
  resolve: (d, ids) => {
    d.threads[ids.thread].status = { value: "resolved", at: now() };
  },
  reopen: (d, ids) => {
    d.threads[ids.thread].status = { value: "open", at: now() };
  },
  edit: (d, ids) => {
    A.updateText(d, ["threads", ids.thread, "messages", ids.message, "richText"], "rewritten");
  },
  delete_message: (d, ids) => {
    d.threads[ids.thread].messages[ids.message].deletedAt = now();
  },
  delete_thread: (d, ids) => {
    delete d.threads[ids.thread];
  },
  move_anchor: (d, ids) => {
    d.threads[ids.thread].target = { kind: "block", blockId: "b2" };
  },
};

// The state × event table. A state is the acting principal's role and
// whether the thread and message the action touches are its own. Every cell
// is written out, then checked three ways: against comment-rules, against
// the tools (applyComment), and against native admission of a raw change.
const Y = true,
  N = false;
const TABLE = {
  //            add reply resolve reopen edit delete_message delete_thread move_anchor
  "owner/own": [Y, Y, Y, Y, Y, Y, Y, Y],
  "owner/other": [Y, Y, Y, Y, N, N, Y, N],
  "editor/own": [Y, Y, Y, Y, Y, Y, Y, Y],
  "editor/other": [Y, Y, Y, Y, N, N, Y, N],
  "commenter/own": [Y, Y, Y, Y, Y, Y, Y, Y],
  "commenter/other": [Y, Y, Y, Y, N, N, N, N],
  "viewer/own": [N, N, N, N, N, N, N, N],
  "viewer/other": [N, N, N, N, N, N, N, N],
};
const EVENTS = [
  "add",
  "reply",
  "resolve",
  "reopen",
  "edit",
  "delete_message",
  "delete_thread",
  "move_anchor",
];

for (const [state, expected] of Object.entries(TABLE)) {
  const [role, ownership] = state.split("/");
  for (const [index, event] of EVENTS.entries()) {
    test(`per-author table: ${role} on ${ownership === "own" ? "its own" : "another's"} thread, ${event} → ${expected[index] ? "allowed" : "refused"}`, () => {
      const { doc, ids } = seed();
      // Bob acts. "own" targets Bob's thread and message; "other" targets
      // Alice's thread and her first message.
      const target =
        ownership === "own"
          ? { thread: ids.bobThread, message: ids.bobMessage }
          : { thread: ids.aliceThread, message: ids.aliceMessage };
      const thread = doc.threads[target.thread];
      const message = thread.messages[target.message];
      const decision = commentDecision({ action: event, role, principal: BOB, thread, message });
      assert.equal(decision.allowed, expected[index], "comment-rules");

      if (event !== "move_anchor") {
        const input = {
          action: event,
          ...(event !== "add" && { thread_id: target.thread }),
          ...(["edit", "delete_message"].includes(event) && { message_id: target.message }),
          ...(event === "add" && { block_id: "b1" }),
          ...(["add", "reply", "edit"].includes(event) && { body: "text" }),
        };
        let toolError;
        const fork = A.clone(doc, { actor: actor() });
        try {
          A.change(fork, (d) => applyComment(d, input, who(BOB), null, { page, role }));
        } catch (error) {
          toolError = error;
        }
        assert.equal(!toolError, expected[index], `tools: ${toolError?.message}`);
        if (toolError) assert.ok([403].includes(toolError.status), toolError.message);
      }

      // Native admission never sees a viewer's put: the policy refuses it
      // first. The checker refuses it anyway.
      RAW.principal = BOB;
      const result = admit(doc, BOB, role, (d) => RAW[event](d, target));
      assert.equal(result.ok, expected[index], `native: ${JSON.stringify(result.reason)}`);
    });
  }
}

test("a forged author on a new thread or reply is refused", () => {
  const { doc, ids } = seed();
  RAW.principal = ALICE;
  assert.equal(
    admit(doc, BOB, "commenter", (d) => RAW.add(d)).reason.code,
    REJECTION.AUTHOR_MISMATCH,
  );
  assert.equal(
    admit(doc, BOB, "editor", (d) => RAW.reply(d, { thread: ids.aliceThread })).reason.code,
    REJECTION.AUTHOR_MISMATCH,
  );
});

test("author and createdAt are immutable, even for the author", () => {
  const { doc, ids } = seed();
  const result = admit(doc, BOB, "commenter", (d) => {
    d.threads[ids.bobThread].messages[ids.bobMessage].author = who(ALICE);
  });
  assert.equal(result.reason.code, REJECTION.IMMUTABLE_FIELD);
  const created = admit(doc, BOB, "commenter", (d) => {
    d.threads[ids.bobThread].createdAt = now();
  });
  assert.equal(created.reason.code, REJECTION.IMMUTABLE_FIELD);
});

test("messages are soft-deleted; removing or replacing one is refused", () => {
  const { doc, ids } = seed();
  const removed = admit(doc, BOB, "editor", (d) => {
    delete d.threads[ids.bobThread].messages[ids.bobMessage];
  });
  assert.equal(removed.reason.code, REJECTION.MESSAGE_DELETE);
  const replaced = admit(doc, BOB, "editor", (d) => {
    d.threads[ids.bobThread].messages[ids.bobMessage] = {
      body: "x",
      author: who(BOB),
      createdAt: now(),
      deletedAt: null,
    };
  });
  assert.equal(replaced.reason.code, REJECTION.MESSAGE_REPLACE);
});

test("an existing thread cannot be replaced, and threads cannot be replaced at all", () => {
  const { doc, ids } = seed();
  RAW.principal = BOB;
  const replaced = admit(doc, BOB, "owner", (d) => {
    d.threads[ids.bobThread] = {
      target: { kind: "block", blockId: "b1" },
      author: who(BOB),
      createdAt: now(),
      status: { value: "open", at: now() },
      messages: {},
    };
  });
  assert.equal(replaced.reason.code, REJECTION.THREAD_REPLACE);
  const root = admit(doc, BOB, "owner", (d) => {
    d.threads = {};
  });
  assert.equal(root.reason.code, REJECTION.IMMUTABLE_FIELD);
});

test("a new thread needs a valid anchor, status and first message, and no unknown fields", () => {
  const { doc } = seed();
  const base = () => ({
    target: { kind: "block", blockId: "b1" },
    author: who(BOB),
    createdAt: now(),
    status: { value: "open", at: now() },
    messages: { m1: richMessage("hello", BOB) },
  });
  for (const [label, patch] of [
    ["anchor", { target: { kind: "elsewhere" } }],
    ["status", { status: { value: "archived", at: now() } }],
    ["messages", { messages: {} }],
    ["unknown field", { reactions: {} }],
  ]) {
    const result = admit(doc, BOB, "commenter", (d) => {
      d.threads.fresh = { ...base(), ...patch };
    });
    assert.equal(result.ok, false, label);
  }
  assert.equal(
    admit(doc, BOB, "commenter", (d) => {
      d.threads.fresh = base();
    }).ok,
    true,
  );
});

test("empty or oversized content is refused; markers don't count toward the length", () => {
  const { doc, ids } = seed();
  const text = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];
  const empty = admit(doc, BOB, "commenter", (d) => {
    A.updateText(d, text, "   ");
  });
  assert.equal(empty.reason.code, REJECTION.INVALID_VALUE);
  const large = admit(doc, BOB, "commenter", (d) => {
    A.updateText(d, text, "x".repeat(16001));
  });
  assert.equal(large.reason.code, REJECTION.INVALID_VALUE);
  // 16000 characters in 100 list items: within the limit.
  const list = Array.from({ length: 100 }, () => `- ${"x".repeat(160)}`).join("\n");
  const items = admit(doc, BOB, "commenter", (d) => {
    A.updateSpans(d, text, markdownCommentSpans(list));
  });
  assert.equal(items.ok, true, JSON.stringify(items.reason));
});

test("a new message holds only the fields this format stores", () => {
  const { doc, ids } = seed();
  for (const [field, value] of [
    ["body", "hello"],
    ["format", "automerge-rich-text-v1"],
  ]) {
    const result = admit(doc, BOB, "commenter", (d) => {
      d.threads[ids.aliceThread].messages.extra = { ...richMessage("hello", BOB), [field]: value };
    });
    assert.equal(result.reason?.code, REJECTION.UNKNOWN_PATH, field);
    assert.equal(result.reason.details.field, field);
  }
  for (const bodyFormat of ["markdown", "html"]) {
    const result = admit(doc, BOB, "commenter", (d) => {
      d.threads[ids.aliceThread].messages.format = { ...richMessage("hello", BOB), bodyFormat };
    });
    assert.equal(result.reason.code, REJECTION.INVALID_VALUE, bodyFormat);
  }
  const plain = admit(doc, BOB, "commenter", (d) => {
    d.threads[ids.aliceThread].messages.plain = {
      ...richMessage("hello", BOB),
      bodyFormat: "plain",
    };
  });
  assert.equal(plain.ok, true, JSON.stringify(plain.reason));
  // An existing message takes no other field either.
  const edited = admit(doc, BOB, "commenter", (d) => {
    d.threads[ids.bobThread].messages[ids.bobMessage].format = "automerge-rich-text-v1";
  });
  assert.equal(edited.reason?.code, REJECTION.UNKNOWN_PATH);
});

test("a rich reply written by the tools passes native admission", () => {
  const { doc, ids } = seed();
  const changes = changesOf(doc, (d) =>
    applyComment(
      d,
      {
        action: "reply",
        thread_id: ids.aliceThread,
        body: "| a | b |\n| - | - |\n| 1 | ~~2~~ |",
        body_format: "markdown",
      },
      who(BOB),
      null,
      { page, role: "commenter" },
    ),
  );
  const result = admitCommentChanges(doc, changes, BOB, { role: "commenter" });
  assert.equal(result.ok, true, JSON.stringify(result.reason));
  A.free(result.next);
});

test("a stamp may name only features this build knows", () => {
  const { doc } = seed();
  const result = admit(doc, BOB, "commenter", (d) => {
    d.schema = { features: ["from-the-future"] };
  });
  assert.equal(result.reason.code, REJECTION.UNSUPPORTED_FEATURE);
  assert.equal(
    admit(doc, BOB, "commenter", (d) => {
      d.schema = { features: ["strike"] };
    }).ok,
    true,
  );
});

test("a reply racing its thread's deletion is admitted and changes nothing visible", () => {
  const { doc, ids } = seed();
  // Alice (editor) deletes her thread while Bob replies to it concurrently.
  const reply = changesOf(doc, (d) => {
    RAW.principal = BOB;
    RAW.reply(d, { thread: ids.aliceThread });
  });
  const deleted = admitCommentChanges(
    doc,
    changesOf(doc, (d) => RAW.delete_thread(d, { thread: ids.aliceThread })),
    ALICE,
    { role: "editor" },
  );
  assert.equal(deleted.ok, true);
  const raced = admitCommentChanges(deleted.next, reply, BOB, { role: "commenter" });
  assert.equal(raced.ok, true, JSON.stringify(raced.reason));
  assert.equal(Object.hasOwn(raced.next.threads, ids.aliceThread), false);
  A.free(deleted.next);
  A.free(raced.next);
});

test("a status or anchor write to a thread a non-map value shadows is refused", () => {
  const { doc, ids } = seed();
  // The host's document holds a value that is not a map where a thread was.
  // A write made before that still names the thread, and the final check
  // refuses it. An anchor write over a value other than null is refused
  // before that check, with no author to match.
  const resolve = [BOB, "commenter", REJECTION.INVALID_VALUE];
  const move = [ALICE, "editor", REJECTION.NOT_THREAD_AUTHOR];
  for (const [event, value, [principal, role, code]] of [
    ["resolve", "x", resolve],
    ["resolve", 1, resolve],
    ["resolve", ["x"], resolve],
    ["resolve", null, resolve],
    ["move_anchor", "x", move],
    ["move_anchor", 1, move],
    ["move_anchor", ["x"], move],
    ["move_anchor", null, [ALICE, "editor", REJECTION.INVALID_VALUE]],
  ]) {
    const write = changesOf(doc, (d) => RAW[event](d, { thread: ids.aliceThread }));
    const shadowed = A.change(A.clone(doc, { actor: actor() }), (d) => {
      d.threads[ids.aliceThread] = value;
    });
    const result = admitCommentChanges(shadowed, write, principal, { role });
    const label = `${event} over ${JSON.stringify(value)}`;
    assert.equal(result.ok, false, label);
    assert.equal(result.reason.code, code, label);
  }
});

test("unknown root paths are refused", () => {
  const { doc } = seed();
  assert.equal(
    admit(doc, BOB, "owner", (d) => {
      d.origin = "elsewhere";
    }).reason.code,
    REJECTION.UNKNOWN_PATH,
  );
});

test("one bad change rejects the whole batch with its hash", () => {
  const { doc, ids } = seed();
  const fork = A.clone(doc, { actor: actor() });
  const good = A.change(fork, (d) => RAW.resolve(d, { thread: ids.aliceThread }));
  const bad = A.change(good, (d) =>
    RAW.edit(d, { thread: ids.aliceThread, message: ids.aliceMessage }),
  );
  const changes = A.getChanges(doc, bad);
  const result = admitCommentChanges(doc, changes, BOB, { role: "commenter" });
  assert.equal(result.ok, false);
  assert.equal(result.reason.code, REJECTION.NOT_MESSAGE_AUTHOR);
  assert.equal(result.reason.change, A.decodeChange(changes[1]).hash);
});

test("changes with missing dependencies are refused, not queued", () => {
  const { doc, ids } = seed();
  const fork = A.clone(doc, { actor: actor() });
  const first = A.change(fork, (d) => RAW.resolve(d, { thread: ids.aliceThread }));
  const second = A.change(first, (d) => RAW.reopen(d, { thread: ids.aliceThread }));
  const result = admitCommentChanges(doc, A.getChanges(first, second), BOB, { role: "commenter" });
  assert.equal(result.reason.code, REJECTION.MISSING_DEPENDENCIES);
});

test("undecodable bytes, a missing principal and a non-commenting role are refused", () => {
  const { doc } = seed();
  assert.equal(
    admitCommentChanges(doc, [new Uint8Array([1, 2, 3])], BOB, { role: "editor" }).reason.code,
    REJECTION.MALFORMED_CHANGE,
  );
  assert.equal(
    admitCommentChanges(doc, [], "", { role: "editor" }).reason.code,
    REJECTION.INVALID_PRINCIPAL,
  );
  assert.equal(
    admitCommentChanges(doc, [], BOB, { role: "viewer" }).reason.code,
    REJECTION.NOT_ALLOWED,
  );
});

test("changes the document already holds are not attributed again", () => {
  const { doc } = seed();
  const held = A.getAllChanges(doc);
  const result = admitCommentChanges(doc, held, BOB, { role: "commenter" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.actors, []);
  A.free(result.next);
});

test("an Automerge actor stays with the principal that first used it", () => {
  const { doc, ids } = seed();
  const changes = changesOf(doc, (d) => RAW.resolve(d, { thread: ids.aliceThread }));
  const result = admitCommentChanges(doc, changes, BOB, {
    role: "commenter",
    actorPrincipal: () => ALICE,
  });
  assert.equal(result.reason.code, REJECTION.ACTOR_CLAIMED);
});

test("authority keys on the principal, not the session label", () => {
  const { doc, ids } = seed();
  // Another session of Bob, with a different display name and driver,
  // edits Bob's message.
  const result = admit(doc, BOB, "commenter", (d) =>
    applyComment(
      d,
      { action: "edit", thread_id: ids.bobThread, message_id: ids.bobMessage, body: "Edited" },
      { principal: BOB, displayName: "release agent", driver: "Kilo" },
      null,
      { page, role: "commenter" },
    ),
  );
  assert.equal(result.ok, true, JSON.stringify(result.reason));
});

test("concurrent creates of one absent ID: exactly one is accepted, in queue order", () => {
  const { doc } = seed();
  const create = (principal) =>
    changesOf(doc, (d) => {
      RAW.principal = principal;
      RAW.add(d);
    });
  const first = admitCommentChanges(doc, create(BOB), BOB, { role: "commenter" });
  assert.equal(first.ok, true);
  const second = admitCommentChanges(first.next, create(ALICE), ALICE, { role: "editor" });
  assert.equal(second.ok, false);
  // The second create meets a thread that now exists: a replacement.
  assert.equal(second.reason.code, REJECTION.THREAD_REPLACE);
  A.free(first.next);
});

test("entity sets keep (thread, id) pairs distinct", () => {
  const set = new EntitySet();
  set.add("a", "b-c");
  set.add("a-b", "c");
  assert.equal([...set].length, 2);
  assert.equal(set.has("a", "b-c"), true);
  assert.equal(set.has("a", "c"), false);
});

test("every write leaves a message in the editor's span form", () => {
  const { doc: seeded, ids } = seed();
  // A newline stored as text, where the editor writes a hard break.
  const adapter = proseNewlineSpans();
  const created = admit(seeded, BOB, "commenter", (d) => {
    d.threads[ids.aliceThread].messages.adapter = richMessage("", BOB);
    A.updateSpans(d, ["threads", ids.aliceThread, "messages", "adapter", "richText"], adapter);
  });
  assert.equal(created.reason?.code, REJECTION.OUTDATED_FORM);
  assert.match(created.reason.message, /editor/);
  const bobText = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];
  const edited = admit(seeded, BOB, "commenter", (d) => A.updateSpans(d, bobText, adapter));
  assert.equal(edited.reason?.code, REJECTION.OUTDATED_FORM);
  const editor = admit(seeded, BOB, "commenter", (d) =>
    A.updateSpans(d, bobText, markdownCommentSpans("One\n\nTwo")),
  );
  assert.equal(editor.ok, true, JSON.stringify(editor.reason));
});

test("two edits of one message that merge into unmarked text are both admitted", () => {
  const { doc: seeded, ids } = seed();
  const bobText = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];
  let doc = A.change(seeded, (d) => A.updateSpans(d, bobText, markdownCommentSpans("One\n\nTwo")));
  // One of Bob's tabs deletes the first paragraph, marker and text; the other
  // types into it. Each is in the editor's form; their merge leaves " typed"
  // with no marker opening it.
  const deleted = changesOf(doc, (d) => A.splice(d, bobText, 0, "One".length + 1));
  const typed = changesOf(doc, (d) => A.splice(d, bobText, 4, 0, " typed"));
  for (const changes of [deleted, typed]) {
    const result = admitCommentChanges(doc, changes, BOB, { role: "commenter" });
    assert.equal(result.ok, true, JSON.stringify(result.reason));
    A.free(doc);
    doc = result.next;
  }
  assert.equal(A.spans(doc, bobText)[0].type, "text");
});

test("two edits of one message that merge into a container with no marker are both admitted", () => {
  for (const [name, { markdown, markers }] of Object.entries(MISSING_ANCESTOR_CASES)) {
    const { doc: seeded, ids } = seed();
    const bobText = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];
    let doc = A.change(seeded, (d) => A.updateSpans(d, bobText, markdownCommentSpans(markdown)));
    // One of Bob's tabs deletes the container; the other adds a node inside it.
    const deleted = changesOf(doc, (d) => deleteContainer(d, bobText));
    const added = changesOf(doc, (d) => addInside(d, bobText, markers));
    for (const changes of [deleted, added]) {
      const result = admitCommentChanges(doc, changes, BOB, { role: "commenter" });
      assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.reason)}`);
      A.free(doc);
      doc = result.next;
    }
    const decoded = decode(A.spans(doc, bobText));
    assert.equal(decoded.lossy, false, name);
    if (name !== "table row") assert.ok(decoded.rebuilt.length, name);
    A.free(doc);
  }
});

test("non-attack refusals (outdated form, unsupported feature, merge conflict) never block the principal", () => {
  assert.equal(REJECTION.OUTDATED_FORM, "outdated_form");
  assert.equal(REJECTION.UNSUPPORTED_FEATURE, "unsupported_feature");
  assert.equal(REJECTION.MERGE_CONFLICT, "merge_conflict");
  assert.equal(BLOCKING.has(REJECTION.OUTDATED_FORM), false);
  assert.equal(BLOCKING.has(REJECTION.UNSUPPORTED_FEATURE), false);
  assert.equal(BLOCKING.has(REJECTION.MERGE_CONFLICT), false);
  assert.equal(BLOCKING.has(REJECTION.INVALID_VALUE), true);
});

test("a soft delete never checks the span form; a content write still does", () => {
  // Spans out of the editor's current form, as an earlier encoder wrote
  // them. A later Wordgard release that encodes differently leaves every
  // stored message like this.
  const { doc: seeded, ids } = seed();
  const bobText = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];
  const adapter = proseNewlineSpans();
  const doc = A.change(seeded, (d) => A.updateSpans(d, bobText, adapter));
  const deleted = admit(doc, BOB, "commenter", (d) => {
    d.threads[ids.bobThread].messages[ids.bobMessage].deletedAt = now();
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted.reason));
  const edited = admit(doc, BOB, "commenter", (d) => A.splice(d, bobText, 1, 0, "x"));
  assert.equal(edited.reason?.code, REJECTION.OUTDATED_FORM);
  const plain = admit(doc, BOB, "commenter", (d) => {
    d.threads[ids.bobThread].messages[ids.bobMessage].bodyFormat = "plain";
  });
  assert.equal(plain.reason?.code, REJECTION.OUTDATED_FORM);
});

/** An empty paragraph between two others, in the editor's form. */
function emptyParagraphSpans() {
  const spans = markdownCommentSpans("One\n\nTwo");
  const marker = spans.findIndex((span, index) => index > 0 && span.type === "block");
  const out = editorCommentSpans([
    ...spans.slice(0, marker),
    { type: "block", value: { type: "paragraph", parents: [], attrs: {}, isEmbed: false } },
    ...spans.slice(marker),
  ]);
  const blocks = out.map((span) => span.type);
  assert.ok(
    blocks.some((type, index) => type === "block" && blocks[index + 1] === "block"),
    JSON.stringify(out),
  );
  return out;
}

test("rich content passes admission through create, edit and soft delete", () => {
  const image = "![A chart](https://example.org/chart.png)";
  const cases = {
    image: { body: `See ${image}`, body_format: "markdown" },
    "hard break": { body: "line one\nline two", body_format: "plain" },
    highlight: { body: 'A <mark data-color="yellow">marked</mark> word', body_format: "markdown" },
    "empty paragraph": { spans: emptyParagraphSpans() },
  };
  for (const [name, content] of Object.entries(cases)) {
    let { doc, ids } = seed();
    const step = (input) => {
      let result;
      const changes = changesOf(doc, (d) => {
        result = applyComment(
          d,
          { ...input, ...(content.spans ? {} : content) },
          who(BOB),
          content.spans && input.action !== "delete_message" ? content.spans : null,
          { page, role: "commenter" },
        );
      });
      const admitted = admitCommentChanges(doc, changes, BOB, { role: "commenter" });
      assert.equal(
        admitted.ok,
        true,
        `${name} ${input.action}: ${JSON.stringify(admitted.reason)}`,
      );
      doc = admitted.next;
      return result;
    };
    const { message_id } = step({ action: "reply", thread_id: ids.aliceThread });
    const target = { thread_id: ids.aliceThread, message_id };
    step({ action: "edit", ...target });
    step({ action: "delete_message", ...target });
    assert.ok(doc.threads[ids.aliceThread].messages[message_id].deletedAt, name);
  }
});

// Readers draw a marker value they can't read as a notice, and a mark value
// as plain text. Admission still refuses both: a reply holding one, and an
// edit that writes one into a message.
test("admission refuses a message holding a marker or mark value this build can't read", () => {
  const { doc: seeded, ids } = seed();
  const S = (value) => new A.ImmutableString(value);
  const paragraph = {
    type: "block",
    value: { type: S("paragraph"), parents: [], attrs: {}, isEmbed: false },
  };
  const word = { type: "text", value: "word", marks: {} };
  const cases = [
    ...Object.entries(UNREADABLE_MARKERS).map(([name, value]) => [
      name,
      [{ type: "block", value: value() }, word],
    ]),
    ...Object.entries(UNREADABLE_MARKS).map(([name, marks]) => [
      name,
      [paragraph, { type: "text", value: "word", marks }],
    ]),
  ];
  const bobText = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];
  for (const [name, spans] of cases) {
    const reply = admit(seeded, BOB, "commenter", (d) => {
      d.threads[ids.aliceThread].messages.unreadable = richMessage("", BOB);
      A.updateSpans(d, ["threads", ids.aliceThread, "messages", "unreadable", "richText"], spans);
    });
    assert.equal(reply.ok, false, name);
    const edit = admit(seeded, BOB, "commenter", (d) => A.updateSpans(d, bobText, spans));
    assert.equal(edit.ok, false, name);
  }
  // The same message with values this build reads is admitted.
  const readable = admit(seeded, BOB, "commenter", (d) =>
    A.updateSpans(d, bobText, [paragraph, word]),
  );
  assert.equal(readable.ok, true, JSON.stringify(readable.reason));
});

const agentOf = (principal, agent) => ({ ...who(principal), agent });
const stampAgent = (d) => {
  d.schema = { features: ["comment-agent"] };
};
const rawReplyWith =
  (author, stamped = true) =>
  (d, ids) => {
    if (stamped) stampAgent(d);
    d.threads[ids.thread].messages.agentreply = { ...richMessage("reply", BOB), author };
  };

test("a well-formed author.agent is admitted on a browser-synced reply and a new thread", () => {
  const { doc, ids } = seed();
  for (const agent of [
    { name: "release agent" },
    { model: "gpt-5" },
    { name: "Rev", model: "m" },
  ]) {
    const reply = admit(doc, BOB, "commenter", (d) =>
      rawReplyWith(agentOf(BOB, agent))(d, { thread: ids.aliceThread }),
    );
    assert.equal(reply.ok, true, JSON.stringify(reply.reason));
    const thread = admit(doc, BOB, "commenter", (d) => {
      stampAgent(d);
      d.threads.newthread = {
        target: { kind: "block", blockId: "b1" },
        author: agentOf(BOB, agent),
        createdAt: now(),
        status: { value: "open", at: now() },
        messages: { m1: { ...richMessage("hello", BOB), author: agentOf(BOB, agent) } },
      };
    });
    assert.equal(thread.ok, true, JSON.stringify(thread.reason));
  }
});

test("author.agent outside the normalizer's shape and bounds is refused", () => {
  const { doc, ids } = seed();
  const bad = [
    {},
    { id: "session-1" },
    { name: "ok", extra: "x" },
    { name: 7 },
    { name: "x".repeat(81) },
    { model: "m".repeat(121) },
    { name: " padded " },
    { name: "tab\there" },
    { name: "bidi‮flip" },
    { name: "" },
    "agent",
    ["name"],
    null,
  ];
  for (const agent of bad) {
    const result = admit(doc, BOB, "commenter", (d) =>
      rawReplyWith(agentOf(BOB, agent))(d, { thread: ids.aliceThread }),
    );
    assert.equal(result.ok, false, JSON.stringify(agent));
    assert.equal(result.reason.code, REJECTION.INVALID_VALUE, JSON.stringify(agent));
  }
});

test("a message without author.agent is unchanged, and an existing author's agent is immutable", () => {
  const { doc, ids } = seed();
  const plain = admit(doc, BOB, "commenter", (d) =>
    rawReplyWith(who(BOB))(d, { thread: ids.aliceThread }),
  );
  assert.equal(plain.ok, true, JSON.stringify(plain.reason));
  const withAgent = changesOf(doc, (d) =>
    applyComment(d, { action: "reply", thread_id: ids.aliceThread, body: "x" }, who(BOB), null, {
      page,
      role: "commenter",
      agent: { name: "Rev", model: "m" },
    }),
  );
  const admitted = admitCommentChanges(doc, withAgent, BOB, { role: "commenter" });
  assert.equal(admitted.ok, true, JSON.stringify(admitted.reason));
  assert.deepEqual(documentAgent(admitted.next, ids.aliceThread), { name: "Rev", model: "m" });
  const next = admitted.next;
  const [threadId, messageId] = latestMessage(next, ids.aliceThread);
  const rewrite = admit(next, BOB, "commenter", (d) => {
    d.threads[threadId].messages[messageId].author.agent.name = "Someone else";
  });
  assert.equal(rewrite.reason.code, REJECTION.IMMUTABLE_FIELD);
  const drop = admit(next, BOB, "commenter", (d) => {
    delete d.threads[threadId].messages[messageId].author.agent;
  });
  assert.equal(drop.reason.code, REJECTION.IMMUTABLE_FIELD);
  A.free(next);
});

test("cell anchors require a feature stamp and a literal true flag", () => {
  const { doc } = seed();
  for (const [flag, stamp] of [
    [true, false],
    ["true", true],
    [false, true],
  ]) {
    const result = admit(doc, ALICE, "commenter", (d) => {
      const { thread_id } = applyComment(
        d,
        { block_id: "b1", selected_text: "One", body: "Check" },
        who(ALICE),
        null,
        { page, role: "commenter" },
      );
      if (stamp) d.schema.features.push("comment-cells");
      d.threads[thread_id].target.cells = flag;
    });
    assert.equal(result.reason.code, REJECTION.INVALID_VALUE);
  }
});

test("a passage comment saves its quote under a schema stamp", () => {
  const { doc } = seed();
  let id;
  const changes = changesOf(doc, (d) => {
    id = applyComment(
      d,
      { block_id: "b1", selected_text: "One", body: "Look here" },
      who(ALICE),
      null,
      { page, role: "commenter" },
    ).thread_id;
  });
  const { next } = admitCommentChanges(doc, changes, ALICE, { role: "commenter" });
  assert.equal(next.threads[id].target.quote, "One");
  assert.deepEqual(next.schema.features, ["comment-quote"]);
  const tooLong = admit(next, ALICE, "commenter", (d) => {
    d.threads[id].target.quote = "x".repeat(321);
  });
  assert.equal(tooLong.reason.code, REJECTION.INVALID_VALUE);
  A.free(next);
});

test("a tool write with an agent stamps comment-agent; one without does not", () => {
  const { doc, ids } = seed();
  const stamped = changesOf(doc, (d) =>
    applyComment(d, { action: "reply", thread_id: ids.aliceThread, body: "x" }, who(BOB), null, {
      page,
      role: "commenter",
      agent: { name: "Rev" },
    }),
  );
  const result = admitCommentChanges(doc, stamped, BOB, { role: "commenter" });
  assert.deepEqual(result.next.schema?.features, ["comment-agent"]);
  A.free(result.next);
  const fork = A.change(A.clone(doc, { actor: actor() }), (d) =>
    applyComment(d, { action: "reply", thread_id: ids.aliceThread, body: "x" }, who(BOB), null, {
      page,
      role: "commenter",
    }),
  );
  assert.equal(fork.schema, undefined);
});

function latestMessage(doc, threadId) {
  const messages = Object.entries(doc.threads[threadId].messages);
  messages.sort((a, b) => String(a[1].createdAt).localeCompare(String(b[1].createdAt)));
  return [threadId, messages.at(-1)[0]];
}
function documentAgent(doc, threadId) {
  const [, messageId] = latestMessage(doc, threadId);
  const agent = doc.threads[threadId].messages[messageId].author.agent;
  return agent && { ...agent };
}

test("an agent-bearing author is refused unless the comments document carries the stamp", () => {
  const { doc, ids } = seed();
  const agent = { name: "Rev" };
  const reply = admit(doc, BOB, "commenter", (d) =>
    rawReplyWith(agentOf(BOB, agent), false)(d, { thread: ids.aliceThread }),
  );
  assert.equal(reply.ok, false);
  assert.equal(reply.reason.code, REJECTION.INVALID_VALUE);
  const thread = admit(doc, BOB, "commenter", (d) => {
    d.threads.newthread = {
      target: { kind: "block", blockId: "b1" },
      author: agentOf(BOB, agent),
      createdAt: now(),
      status: { value: "open", at: now() },
      messages: { m1: { ...richMessage("hello", BOB), author: agentOf(BOB, agent) } },
    };
  });
  assert.equal(thread.reason.code, REJECTION.INVALID_VALUE);
  // A stamp already in the document is enough; the change need not carry it.
  const stamped = A.change(A.clone(doc, { actor: actor() }), stampAgent);
  const later = admit(stamped, BOB, "commenter", (d) =>
    rawReplyWith(agentOf(BOB, agent), false)(d, { thread: ids.aliceThread }),
  );
  assert.equal(later.ok, true, JSON.stringify(later.reason));
  // Canonical catalog icons are admitted; unknown or non-canonical icons are refused.
  const withIcon = admit(stamped, BOB, "commenter", (d) =>
    rawReplyWith(agentOf(BOB, { name: "Voice Scribe", icon: "mic" }), false)(d, {
      thread: ids.aliceThread,
    }),
  );
  assert.equal(withIcon.ok, true, JSON.stringify(withIcon.reason));
  for (const badIcon of ["not-in-catalog", "microphone", " Mic ", ""]) {
    const refused = admit(stamped, BOB, "commenter", (d) =>
      rawReplyWith(agentOf(BOB, { name: "Voice Scribe", icon: badIcon }), false)(d, {
        thread: ids.aliceThread,
      }),
    );
    assert.equal(refused.ok, false, badIcon);
    assert.equal(refused.reason.code, REJECTION.INVALID_VALUE, badIcon);
  }
});

// A feature stamp only grows. A build without a feature opens the comments
// read-only because the stamp names it, so no change may take an id away.
test("a change that removes a feature from the comments schema stamp is refused", () => {
  const { doc } = seed();
  const stamped = A.change(A.clone(doc, { actor: actor() }), (d) => {
    d.schema = { features: ["strike"] };
  });
  for (const [label, remove] of [
    ["the whole stamp", (d) => delete d.schema],
    ["the features list", (d) => delete d.schema.features],
    ["one id", (d) => d.schema.features.splice(0, 1)],
    ["a stamp replaced by an empty one", (d) => (d.schema = { features: [] })],
  ]) {
    const result = admit(stamped, BOB, "commenter", (d) => void remove(d));
    assert.equal(result.ok, false, label);
    assert.equal(result.reason.code, REJECTION.IMMUTABLE_FIELD, label);
    assert.deepEqual(result.reason.details.features, ["strike"], label);
  }
  // Adding an id the build knows beside the existing one is still admitted.
  const grown = admit(stamped, BOB, "commenter", (d) => {
    d.schema.features.push("comment-agent");
  });
  assert.equal(grown.ok, true, JSON.stringify(grown.reason));
  // A write that leaves the stamp alone is unaffected.
  const untouched = admit(stamped, BOB, "commenter", (d) => {
    d.schema.features[0] = "strike";
  });
  assert.equal(untouched.ok, true, JSON.stringify(untouched.reason));
  // Malformed schema stamps (including non-map Automerge scalars) are invalid_value.
  for (const [label, corrupt] of [
    ["scalar schema", (d) => (d.schema = 5)],
    ["RawString schema", (d) => (d.schema = new A.RawString("x"))],
    ["Date schema", (d) => (d.schema = new Date(0))],
    ["Uint8Array schema", (d) => (d.schema = new Uint8Array([1]))],
    ["Counter schema", (d) => (d.schema = new A.Counter(1))],
    ["non-array features", (d) => (d.schema = { features: "notalist" })],
    ["invalid feature id", (d) => (d.schema = { features: ["strike", "BAD ID!"] })],
  ]) {
    const refused = admit(stamped, BOB, "commenter", corrupt);
    assert.equal(refused.ok, false, label);
    assert.equal(refused.reason.code, REJECTION.INVALID_VALUE, label);
  }
  // A losing concurrent replacement at the same features list index is still caught.
  const win = A.change(A.clone(stamped, { actor: "ff".repeat(16) }), (d) => {
    d.schema.features[0] = "strike";
  });
  const lose = changesOf(stamped, (d) => {
    d.schema.features[0] = "from-the-future";
  });
  const indexConflict = admitCommentChanges(win, lose, BOB, { role: "commenter" });
  assert.equal(indexConflict.ok, false);
  assert.equal(indexConflict.reason.code, REJECTION.UNSUPPORTED_FEATURE);
  A.free(win);
});

test("a newer client writing an unknown mark alongside its feature stamp gets non-blocking unsupported_feature", () => {
  const { doc, ids } = seed();
  const result = admit(doc, BOB, "commenter", (d) => {
    d.schema = { features: ["future-mark"] };
    d.threads[ids.aliceThread].messages.futureMsg = {
      richText: "",
      author: who(BOB),
      createdAt: now(),
      deletedAt: null,
    };
    const path = ["threads", ids.aliceThread, "messages", "futureMsg", "richText"];
    A.updateSpans(d, path, [
      {
        type: "block",
        value: { type: new A.ImmutableString("paragraph"), parents: [], attrs: {}, isEmbed: false },
      },
      { type: "text", value: "hello", marks: { "future-mark": true } },
    ]);
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason.code, REJECTION.UNSUPPORTED_FEATURE);
  assert.equal(BLOCKING.has(result.reason.code), false);
});

test("honest concurrent edits by the same author that merge empty or oversized get non-blocking merge_conflict", () => {
  const { doc: seeded, ids } = seed();
  const bobText = ["threads", ids.bobThread, "messages", ids.bobMessage, "richText"];

  // Case 1: two valid concurrent edits to "ab" ("a" and "b") merge to empty.
  const shortDoc = A.change(A.clone(seeded), (d) =>
    A.updateSpans(d, bobText, markdownCommentSpans("ab")),
  );
  const editA = changesOf(shortDoc, (d) => A.splice(d, bobText, 2, 1, "")); // keeps "a"
  const editB = changesOf(shortDoc, (d) => A.splice(d, bobText, 1, 1, "")); // keeps "b"
  const first = admitCommentChanges(shortDoc, editA, BOB, { role: "commenter" });
  assert.equal(first.ok, true, JSON.stringify(first.reason));
  const mergedEmpty = admitCommentChanges(first.next, editB, BOB, { role: "commenter" });
  assert.equal(mergedEmpty.ok, false);
  assert.equal(mergedEmpty.reason.code, REJECTION.MERGE_CONFLICT);
  assert.equal(BLOCKING.has(mergedEmpty.reason.code), false);

  // Follow-up unrelated action (resolving the thread or replying) on top of the
  // merged empty state still gets non-blocking MERGE_CONFLICT, never blocking INVALID_VALUE.
  const mergedReplica = A.applyChanges(A.clone(first.next), editB)[0];
  const withResolve = A.change(A.clone(mergedReplica), (d) => {
    d.threads[ids.bobThread].status = { value: "resolved", at: now() };
  });
  const resolveBatch = A.getChanges(first.next, withResolve);
  const afterResolve = admitCommentChanges(first.next, resolveBatch, BOB, { role: "commenter" });
  assert.equal(afterResolve.ok, false);
  assert.equal(afterResolve.reason.code, REJECTION.MERGE_CONFLICT);
  assert.equal(BLOCKING.has(afterResolve.reason.code), false);
  A.free(mergedReplica);
  A.free(withResolve);
  A.free(first.next);

  // Case 2: two valid 9,000-char edits merge past the 16,000-char limit.
  const bigA = changesOf(shortDoc, (d) => A.splice(d, bobText, 1, 2, "a".repeat(9000)));
  const bigB = changesOf(shortDoc, (d) => A.splice(d, bobText, 1, 2, "b".repeat(9000)));
  const firstBig = admitCommentChanges(shortDoc, bigA, BOB, { role: "commenter" });
  assert.equal(firstBig.ok, true, JSON.stringify(firstBig.reason));
  const mergedBig = admitCommentChanges(firstBig.next, bigB, BOB, { role: "commenter" });
  assert.equal(mergedBig.ok, false);
  assert.equal(mergedBig.reason.code, REJECTION.MERGE_CONFLICT);
  A.free(firstBig.next);
});
