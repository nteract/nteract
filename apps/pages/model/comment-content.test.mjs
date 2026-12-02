import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  applyComment as applyCommentTo,
  projectComments as projectCommentsOf,
} from "./comments.ts";
import { projectReadComments as projectReadCommentsOf } from "./read-comments.ts";
import { projectReadChanges as projectReadChangesOf } from "./read-changes.ts";
import { currentForm } from "./richtext-test-support.mjs";

// Comment content, isolated from document separation: one document plays
// both roles, holding the blocks anchors resolve against and the threads.
const applyComment = (d, input, identity, spans) =>
  applyCommentTo(d, input, identity, spans, { page: d, role: "editor" });
const projectComments = (doc) => projectCommentsOf(doc, doc);
const projectReadComments = (doc, options) => projectReadCommentsOf(doc, options, doc);
const projectReadChanges = (doc, args) =>
  projectReadChangesOf(doc, { ...args, since_comment_heads: args.since_heads }, doc);
import {
  commentMarkdown,
  validateCommentSpans,
  markdownCommentSpans,
  plainCommentSpans,
} from "./comment-content.ts";
import { pageSpans } from "./richtext-spans.ts";
import { unmarkedSpans } from "./richtext-test-support.mjs";
import { parseAgentMarkdown } from "./markdown-import.ts";
import { schema, Paragraph, PagesImage } from "./wordgard-doc.ts";
import { Leaf } from "wordgard/doc";

const identity = { principal: "fixture", displayName: "Writer", driver: "Test" };
const fixture = () =>
  A.change(
    A.from({
      page_id: "comments",
      title: "Test",
      blocks: { one: { markdown: "A passage", position: "a0" } },
      threads: {},
    }),
    currentForm,
  );
const table =
  "**Decision**\n\n| Option | Result |\n| --- | --- |\n| Native | **Editable** |\n| Markdown | `Portable` |";
function add(doc, body = table, extra = {}) {
  let ids;
  doc = A.change(doc, (d) => {
    ids = applyComment(
      d,
      {
        action: "add",
        block_id: "one",
        selected_text: "passage",
        body,
        body_format: "markdown",
        ...extra,
      },
      identity,
    );
  });
  return { doc, ids, path: ["threads", ids.thread_id, "messages", ids.message_id] };
}
const messageAt = (doc, path) => path.reduce((value, key) => value[key], doc);

test("Markdown comments store native tables and marks, with Markdown tool projections", () => {
  const { doc, path } = add(fixture());
  const message = messageAt(doc, path);
  assert.equal(message.body, undefined, "a rich message stores no Markdown copy");
  const spans = A.spans(message, ["richText"]);
  assert.deepEqual(plain(spans), plain(pageSpans(parseAgentMarkdown(table))), "editor form");
  assert.ok(spans.some((s) => s.type === "block" && String(s.value.type) === "table-cell"));
  assert.ok(spans.some((s) => s.type === "text" && s.marks?.strong));
  const full = projectComments(doc)[0],
    compact = projectReadComments(doc)[0];
  assert.equal(full.selectionContext.text, "passage");
  for (const view of [full, compact]) {
    assert.equal(view.messages[0].body_format, "markdown");
    assert.match(view.messages[0].body, /\| Native\s*\| \*\*Editable\*\*/);
    assert.equal(view.messages[0].richText, undefined);
  }
  assert.equal(commentMarkdown(messageAt(A.load(A.save(doc)), path)), commentMarkdown(message));
});

// Spans as plain data, for comparing stored spans with written ones.
const plain = (spans) =>
  JSON.parse(
    JSON.stringify(spans, (_key, value) => (A.isImmutableString?.(value) ? String(value) : value)),
  ).map((span) => (span.type === "text" ? { ...span, marks: span.marks ?? {} } : span));

test("plain input is stored as unformatted spans and read back literally", () => {
  const literal = "**literal** | <b>text</b>\n2 * 3";
  const { doc, ids, path } = add(fixture(), literal, { body_format: "plain" });
  const message = messageAt(doc, path);
  assert.equal(message.format, undefined, "a message stores its spans and no format field");
  assert.equal(message.bodyFormat, "plain", "the author's format is recorded");
  assert.equal(message.body, undefined);
  const spans = A.spans(message, ["richText"]);
  assert.deepEqual(plain(spans), plain(plainCommentSpans(literal)));
  assert.ok(spans.every((span) => span.type !== "text" || !Object.keys(span.marks ?? {}).length));
  assert.ok(
    spans.some((span) => span.type === "block" && String(span.value.type) === "hard-break"),
    "a newline is a hard break, as the editor writes it",
  );
  for (const view of [projectComments(doc)[0], projectReadComments(doc)[0]]) {
    assert.equal(view.messages[0].body, literal);
    assert.equal(view.messages[0].body_format, undefined, "plain reads keep their contract");
    assert.equal(view.messages[0].bodyFormat, undefined);
  }
  // An edit without a format keeps the author's plain text literal.
  const edited = A.change(doc, (d) =>
    applyComment(d, { action: "edit", ...ids, body: "_still_ literal" }, identity),
  );
  assert.equal(commentMarkdown(messageAt(edited, path)), "_still_ literal");
  assert.equal(messageAt(edited, path).bodyFormat, "plain");
});

test("an edit switches between plain and Markdown in place", () => {
  let { doc, ids, path } = add(fixture(), "**plain**", { body_format: "plain" });
  const target = doc.threads[ids.thread_id].target;
  doc = A.change(doc, (d) =>
    applyComment(
      d,
      { action: "edit", ...ids, body: "**Rich now**", body_format: "markdown" },
      identity,
    ),
  );
  assert.deepEqual(doc.threads[ids.thread_id].target, target);
  assert.equal(projectComments(doc)[0].messages[0].id, ids.message_id);
  assert.equal(messageAt(doc, path).bodyFormat, undefined);
  assert.equal(commentMarkdown(messageAt(doc, path)), "**Rich now**");
  assert.equal(projectReadComments(doc)[0].messages[0].body_format, "markdown");
  // A rich message's edits stay Markdown; explicit plain input stays literal.
  doc = A.change(doc, (d) =>
    applyComment(d, { action: "edit", ...ids, body: "**Updated**" }, identity),
  );
  assert.equal(commentMarkdown(messageAt(doc, path)), "**Updated**");
  doc = A.change(doc, (d) =>
    applyComment(
      d,
      { action: "edit", ...ids, body: "**literal**", body_format: "plain" },
      identity,
    ),
  );
  assert.equal(messageAt(doc, path).richText, "\ufffc**literal**");
  assert.equal(commentMarkdown(messageAt(doc, path)), "**literal**");
});

test("a message written without body_format is Markdown, and its edits stay Markdown", () => {
  let { doc, ids, path } = add(fixture(), "**Bold** and `code`", { body_format: undefined });
  let replied;
  doc = A.change(doc, (d) => {
    replied = applyComment(
      d,
      { action: "reply", thread_id: ids.thread_id, body: "_Reply_" },
      identity,
    );
  });
  // Messages sort by createdAt and then id, so a reply written in the same
  // millisecond can come first: find each by its id.
  const read = (id) => projectReadComments(doc)[0].messages.find((message) => message.id === id);
  for (const [id, body] of [
    [ids.message_id, "**Bold** and `code`"],
    [replied.message_id, "*Reply*"],
  ]) {
    assert.equal(read(id).body_format, "markdown");
    assert.equal(read(id).body, body);
  }
  const spans = A.spans(messageAt(doc, path), ["richText"]);
  assert.ok(spans.some((s) => s.type === "text" && s.marks?.strong && s.value === "Bold"));
  assert.equal(messageAt(doc, path).bodyFormat, undefined);
  doc = A.change(doc, (d) =>
    applyComment(d, { action: "edit", ...ids, body: "**Edited**" }, identity),
  );
  assert.equal(messageAt(doc, path).bodyFormat, undefined);
  assert.equal(read(ids.message_id).body, "**Edited**");
});

test("Markdown comments refuse math and HTML and name both ways out", () => {
  for (const [body, escape] of [
    ["Costs $x$ each", /\\\$/],
    ["Use <b>bold</b>", /\\</],
  ]) {
    assert.throws(
      () => add(fixture(), body, { body_format: undefined }),
      (error) =>
        error.code === "unsupported_markdown" &&
        escape.test(error.message) &&
        error.message.includes('pass body_format: "plain"'),
      body,
    );
    const { doc, path } = add(fixture(), body, { body_format: "plain" });
    assert.equal(commentMarkdown(messageAt(doc, path)), body);
  }
  for (const body of ["$x^2$", "$$\\int f$$", "> $$\n> x\n> $$", "$`x^2`$2"])
    assert.throws(() => add(fixture(), body, { body_format: undefined }), {
      code: "unsupported_markdown",
    });
  assert.doesNotThrow(() => add(fixture(), "```math\n$x^2$\n```", { body_format: undefined }));
  assert.doesNotThrow(() =>
    add(fixture(), "See $a [link](https://example.com/$)", { body_format: undefined }),
  );
  // Escaped markers are text, not math or HTML.
  for (const body of ["Costs \\$x\\$ each", "Use \\<b>"])
    assert.doesNotThrow(() => add(fixture(), body, { body_format: undefined }), body);
});

test("dollar amounts in a Markdown comment are stored and read back as written", () => {
  for (const body of [
    "That's a $1,000,000 idea.",
    "It costs $5 and $10.",
    "Between $5 and $10, or $20.",
    "The total is $5. Then we pay $7.",
  ]) {
    const { doc, path } = add(fixture(), body, { body_format: undefined });
    assert.equal(projectReadComments(doc)[0].messages[0].body_format, "markdown", body);
    assert.equal(commentMarkdown(messageAt(doc, path)), body);
  }
});

test("the length limit counts text characters, not block markers", () => {
  // 16000 characters across 100 list items: 200 markers on top, an item's
  // and its paragraph's.
  const items = Array.from({ length: 100 }, () => "x".repeat(160));
  const spans = markdownCommentSpans(items.map((item) => `- ${item}`).join("\n"));
  assert.equal(spans.filter((span) => span.type === "block").length, 200);
  assert.doesNotThrow(() => validateCommentSpans(spans));
  const over = markdownCommentSpans(`${items.map((item) => `- ${item}`).join("\n")}x`);
  assert.throws(() => validateCommentSpans(over), /16000/);
  // Unmarked text, which a merge can leave, has one marker fewer than the
  // editor's form; either counts the same.
  const tree = schema.doc([Paragraph.create([Leaf.text("y".repeat(16000))])]);
  assert.doesNotThrow(() => validateCommentSpans(unmarkedSpans(tree)));
  assert.doesNotThrow(() => validateCommentSpans(pageSpans(tree)));
});

test("an image-only comment is content; whitespace-only text is not", () => {
  const image = pageSpans(
    schema.doc([
      Paragraph.create([
        PagesImage.of({
          src: "https://example.org/i.png",
          alt: "",
          title: null,
          dark_src: null,
        }),
      ]),
    ]),
  );
  assert.doesNotThrow(() => validateCommentSpans(image));
  assert.throws(() => validateCommentSpans(plainCommentSpans("  \n ")), /16000/);
});

test("formatting-only comment changes are visible in both change-feed modes", () => {
  const { doc: before, path, ids } = add(fixture(), "Native text");
  const start = messageAt(before, path).richText.indexOf("Native");
  const after = A.change(before, (d) =>
    A.mark(d, [...path, "richText"], { start, end: start + 6, expand: "both" }, "strong", true),
  );
  assert.equal(JSON.stringify(before.threads), JSON.stringify(after.threads));
  for (const comments of ["summary", "all"]) {
    const result = projectReadChanges(after, { since_heads: A.getHeads(before), comments });
    assert.equal(result.comments.length, 1);
    assert.equal(result.comments[0].id, ids.thread_id);
    if (comments === "all") assert.match(result.comments[0].messages[0].body, /\*\*Native\*\*/);
  }
});

test("rich tombstones expose no body or native content", () => {
  const { doc: before, ids } = add(fixture());
  const after = A.change(before, (d) =>
    applyComment(d, { action: "delete_message", ...ids }, identity),
  );
  for (const messages of [
    projectComments(after)[0].messages,
    projectReadComments(after)[0].messages,
  ]) {
    assert.ok(messages[0].deletedAt);
    assert.equal(messages[0].body, undefined);
    assert.equal(messages[0].richText, undefined);
  }
});

test("comment inputs bound source and structural size and reject invalid format", () => {
  for (const [body, extra, error] of [
    ["x".repeat(16001), {}, /16000/],
    [" ", {}, /16000/],
    ["Text", { body_format: "html" }, /body_format/],
    ["| A | B |\n| --- | --- |\n" + "| | |\n".repeat(1000), {}, /64 KiB/],
  ])
    assert.throws(() => add(fixture(), body, extra), error);
  const { doc, path } = add(fixture());
  assert.doesNotThrow(() => validateCommentSpans(A.spans(messageAt(doc, path), ["richText"])));
});

test("concurrent rich replies preserve both messages and the original selection anchor", () => {
  const { doc: before, ids } = add(fixture());
  const reply = (doc, body) =>
    A.change(doc, (d) =>
      applyComment(
        d,
        { action: "reply", thread_id: ids.thread_id, body, body_format: "markdown" },
        identity,
      ),
    );
  const merged = A.merge(reply(A.clone(before), "**One**"), reply(A.clone(before), "`Two`"));
  const thread = projectComments(merged)[0];
  assert.equal(thread.messages.length, 3);
  assert.equal(thread.selectionContext.text, "passage");
  assert.ok(thread.messages.some((m) => m.body === "**One**"));
  assert.ok(thread.messages.some((m) => m.body === "`Two`"));
});

test("browser submission stores the editor's spans without a Markdown round trip", () => {
  const spans = markdownCommentSpans("**[Linked](https://example.com/)** text");
  // A peer's spans holding unmarked text are stored in the editor's form.
  const adapterDoc = A.change(fixture(), (d) =>
    applyComment(
      d,
      { action: "add", block_id: "one" },
      identity,
      unmarkedSpans(parseAgentMarkdown("**[Linked](https://example.com/)** text")),
    ),
  );
  const [adapterMessage] = Object.values(Object.values(adapterDoc.threads)[0].messages);
  assert.deepEqual(plain(A.spans(adapterMessage, ["richText"])), plain(spans));
  let ids;
  const doc = A.change(fixture(), (d) => {
    ids = applyComment(
      d,
      { action: "add", block_id: "one", body: "Import provenance", body_format: "markdown" },
      identity,
      spans,
    );
  });
  const saved = A.load(A.save(doc));
  const message = saved.threads[ids.thread_id].messages[ids.message_id];
  assert.deepEqual(plain(A.spans(message, ["richText"])), plain(spans));
  assert.equal(message.body, undefined, "the spans are the message");
  assert.match(projectComments(saved)[0].messages[0].body, /example.com/);
});

test("one unreadable native comment preserves Page reads", () => {
  const { doc: before, ids, path } = add(fixture(), "Original import");
  const heads = A.getHeads(before);
  const after = A.change(before, (d) => {
    messageAt(d, path).richText = 7; // A malformed peer payload, never accepted by applyComment.
  });
  for (const projected of [projectComments(after), projectReadComments(after)]) {
    const message = projected[0].messages[0];
    assert.equal(message.body, "");
    assert.equal(message.body_format, "plain");
    assert.equal(message.content_error, "rich_text_unavailable");
    assert.equal(message.id, ids.message_id);
  }
  for (const comments of ["summary", "all"])
    assert.equal(projectReadChanges(after, { since_heads: heads, comments }).comments.length, 1);
  assert.equal(messageAt(after, path).richText, 7, "read recovery never rewrites native data");
});

test("invalid native submission rolls back every comment field", () => {
  const doc = fixture();
  const heads = A.getHeads(doc);
  const spans = markdownCommentSpans("x".repeat(16001));
  assert.throws(
    () =>
      A.change(doc, (d) =>
        applyComment(
          d,
          {
            action: "add",
            block_id: "one",
            body: "Small import",
            body_format: "markdown",
          },
          identity,
          spans,
        ),
      ),
    /16000/,
  );
  assert.deepEqual(A.getHeads(doc), heads);
  assert.deepEqual(projectComments(doc), []);
});

test("a plain comment with too many lines says so, and the source cap counts bytes", () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
  assert.throws(
    () => add(fixture(), lines, { body_format: "plain" }),
    (error) => {
      assert.equal(error.code, "comment_too_many_lines");
      assert.match(error.message, /too many lines for one comment/);
      return true;
    },
  );
  // 22,000 three-byte characters: under 64 Ki characters, over 64 KiB.
  assert.throws(() => add(fixture(), "€".repeat(22000), { body_format: "plain" }), /64 KiB/);
  assert.throws(() => add(fixture(), "€".repeat(22000), { body_format: "plain" }), /bytes/);
});
