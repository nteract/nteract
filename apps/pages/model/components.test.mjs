import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "./page.ts";
import { validateCommentSpans } from "./comment-content.ts";
import { commentDraftText } from "./comment-text.ts";
import { commentPreviewText } from "./comment-read.ts";
import { collectMarkdownUserMentions, collectDocumentMentions } from "./mention-refs.ts";
import { comment, newCommentsDoc, corruptComponentEmbed } from "./comments-test-support.mjs";
import { documentFeatures } from "./schema-features.ts";
import { parseAgentMarkdown } from "./markdown-import.ts";
import { parseInlineMarkdown } from "./markdown-inline.ts";
import { cardContent, showsContent } from "./page-card.ts";
import { renderNode } from "./page-preview.ts";
import { treeMarkdown } from "./markdown-serializer.ts";
import { decode, encode } from "./wordgard-doc.ts";
import { validComponent } from "./component-catalog.ts";
import { parseComponentTag } from "./component-nodes.ts";

const strings = (attrs) =>
  Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, String(value)]));
const roundTrip = (markdown) => treeMarkdown(decode(encode(parseAgentMarkdown(markdown))).doc);

test("components round-trip through Markdown and stored spans, in prose and table cells", () => {
  const source = [
    'Pass rate is <Stat source="runs" column="pass" agg="mean" format="percent" /> and climbing <Sparkline source="runs" column="pass" by="day" />.',
    "",
    '## <Stat channel="demo.count" /> for <Text channel="demo.team" weight="normal" />',
    "",
    "| Model | Trend |",
    "| --- | --- |",
    '| Sol | <Sparkline source="runs" column="pass" where="model=Sol" type="bar" color="success" /> |',
    '| <Text source="runs" column="model" agg="first" by="day" weight="bold" /> | <Stat channel="demo.mean" weight="bold" /> |',
    '| Live | <Stat channel="release.count" format="compact" color="success" /> |',
    '| Curve | <Sparkline channel="runway.curve" type="line" color="info" /> |',
    '| Status | <Badge text="Beta" color="info" /> <Badge channel="runway.status" /> <Badge source="runs" column="model" color="accent" /> |',
  ].join("\n");
  assert.equal(roundTrip(source), source);
  assert.equal(
    roundTrip("<Sparkline column='pass'  source='runs'/>"),
    '<Sparkline source="runs" column="pass" />',
  );
  assert.equal(
    roundTrip("<Sparkline color='success' type='bar' channel='demo.series' />"),
    '<Sparkline channel="demo.series" type="bar" color="success" />',
  );
  assert.equal(
    roundTrip("<Badge color='warning' text='Watch burn' />"),
    '<Badge text="Watch burn" color="warning" />',
  );
  assert.equal(
    roundTrip('<span data-text-color="green"><Badge text="Shipped" /></span>'),
    '<Badge text="Shipped" color="success" />',
  );
  assert.equal(
    roundTrip('<span data-text-color="red"><Sparkline channel="demo.series" /></span>'),
    '<Sparkline channel="demo.series" color="destructive" />',
  );
});

test("a component stores one flat marker and stamps one feature", () => {
  const spans = encode(parseAgentMarkdown('<Stat source="runs" column="pass" />'));
  const marker = spans.find((span) => span.type === "block" && span.value.isEmbed).value;
  assert.equal(String(marker.type), "component");
  assert.deepEqual(strings(marker.attrs), { name: "Stat", source: "runs", column: "pass" });
  const doc = A.change(
    A.from(createPageData({ pageId: "77777777-7777-4777-8777-777777777777", title: "C" })),
    (d) => initializePage(d, '<Stat source="runs" column="pass" />'),
  );
  assert.ok(documentFeatures(doc).includes("components"));
});

test("a component from a newer build keeps its place and its attributes", () => {
  const spans = encode(parseAgentMarkdown('a <Stat source="runs" column="pass" /> b'));
  const marker = spans.find((span) => span.type === "block" && span.value.isEmbed);
  marker.value.attrs = { name: "Gauge", source: "runs", max: "10" };
  const read = decode(spans);
  assert.equal(read.lossy, false);
  const again = encode(read.doc).find((span) => span.type === "block" && span.value.isEmbed);
  assert.deepEqual(strings(again.value.attrs), { name: "Gauge", source: "runs", max: "10" });
});

test("authored components take only declared attributes and values", () => {
  for (const tag of [
    '<Text channel="team" source="runs" />',
    '<Text channel="team" format="compact" />',
    '<Text channel="team" weight="heavy" />',
    '<Text source="runs" column="model" agg="sum" />',
    '<Stat channel="count" weight="500" />',
    '<Sparkline source="runs" column="pass" weight="bold" />',
    '<Stat channel="count" source="runs" column="x" />',
    '<Stat channel="count" agg="sum" />',
    '<Stat channel="count" where="x=y" />',
    '<Stat channel="count" by="x" />',
    '<Stat channel="bad..name" />',
    '<Stat channel="constructor" />',
    '<Sparkline channel="count" column="pass" />',
    '<Sparkline channel="count" source="runs" />',
    '<Sparkline channel="bad..name" />',
    "<Badge />",
    '<Badge text="" />',
    '<Badge text="   " />',
    '<Badge channel="demo.status" text="Healthy" />',
    '<Badge channel="demo.status" weight="bold" />',
    '<Badge text="Beta" format="number" />',
    '<Badge source="runs" />',
    '<Badge source="runs" column="status" agg="sum" />',
    '<Sparkline source="runs" />',
    '<Sparkline source="Runs!" column="pass" />',
    '<Sparkline source="runs" column="pass" onclick="x" />',
    '<Sparkline source="runs" column="pass" column="fail" />',
    '<Sparkline source="runs" column={pass} />',
    '<Stat source="runs" column="pass" agg="eval" />',
    '<Stat source="runs" column="pass" where="model" />',
    '<Stat source="runs" column="pass" agg="count" format="percent" />',
  ]) {
    assert.equal(parseComponentTag(tag), null, tag);
    assert.throws(() => parseAgentMarkdown(tag), tag);
  }
  assert.throws(() =>
    parseAgentMarkdown('[<Stat source="runs" column="pass" />](https://example.com)'),
  );
  assert.throws(() =>
    parseAgentMarkdown('[**<Stat source="runs" column="pass" />**](https://example.com)'),
  );
  assert.throws(() => parseInlineMarkdown('**<Stat channel="demo.count" />**'));
  assert.throws(() => parseAgentMarkdown('**<User id="user:kilo:ada" />**', { commentBody: true }));
  // In comment bodies, Stat/Text tags are not tokenized as components at all.
  assert.equal(
    treeMarkdown(parseAgentMarkdown('**<Stat channel="demo.count" />**', { commentBody: true })),
    '**\\<Stat channel="demo.count" />**',
  );
  assert.equal(validComponent({ name: "Stat", column: 'a"b' }), null);
  assert.equal(validComponent({ name: "Stat", column: { nested: true } }), null);
});

test("bold and color Markdown around components desugar cleanly and nested marks keep outer formatting", () => {
  assert.equal(
    roundTrip('<Text channel="demo.team" /> and <Stat channel="demo.count" />'),
    '<Text channel="demo.team" /> and <Stat channel="demo.count" />',
  );
  const boldStat = roundTrip('**<Stat source="runs" column="pass" />**');
  assert.equal(boldStat, '<Stat source="runs" column="pass" weight="bold" />');
  assert.equal(roundTrip(boldStat), boldStat);
  assert.equal(
    roundTrip('__<Stat source="runs" column="pass" />__'),
    '<Stat source="runs" column="pass" weight="bold" />',
  );
  assert.equal(
    roundTrip('**Before __<Stat channel="demo.count" />__ after**'),
    '**Before** <Stat channel="demo.count" weight="bold" /> **after**',
  );
  assert.equal(roundTrip("**outer __inner__ tail**"), "**outer inner tail**");
  assert.equal(roundTrip("*a _b_ c*"), "*a b c*");
  assert.deepEqual(parseInlineMarkdown("**outer __inner__ tail**"), [
    { text: "outer inner tail", marks: { strong: true } },
  ]);
  assert.deepEqual(parseInlineMarkdown("*a _b_ c*"), [{ text: "a b c", marks: { em: true } }]);
  assert.equal(
    roundTrip('**<Text channel="demo.team" color="accent" />**'),
    '<Text channel="demo.team" weight="bold" color="accent" />',
  );
  assert.equal(
    roundTrip('**<Text channel="demo.team" weight="bold" color="accent" />**'),
    '<Text channel="demo.team" weight="bold" color="accent" />',
  );
  assert.equal(
    roundTrip('**<Text channel="demo.team" weight="normal" />**'),
    '<Text channel="demo.team" weight="normal" />',
  );
  assert.equal(
    roundTrip('**Total: <Stat channel="demo.count" /> items**'),
    '**Total:** <Stat channel="demo.count" weight="bold" /> **items**',
  );
  for (const [textColor, componentColor] of [
    ["green", "success"],
    ["orange", "warning"],
    ["red", "destructive"],
    ["blue", "info"],
    ["purple", "accent"],
    ["gray", "muted"],
  ]) {
    assert.equal(
      roundTrip(`<span data-text-color="${textColor}"><Stat channel="demo.count" /></span>`),
      `<Stat channel="demo.count" color="${componentColor}" />`,
      textColor,
    );
  }
  assert.equal(
    roundTrip(
      '<span data-text-color="gray" data-variant="light"><Text channel="demo.team" /></span>',
    ),
    '<Text channel="demo.team" color="muted" />',
  );
  assert.equal(
    roundTrip('<span data-text-color="blue"><Sparkline source="runs" column="pass" /></span>'),
    '<Sparkline source="runs" column="pass" color="info" />',
  );
  assert.equal(
    roundTrip('**<span data-text-color="green"><Text channel="demo.status" /></span>**'),
    '<Text channel="demo.status" weight="bold" color="success" />',
  );
  assert.equal(
    roundTrip(
      '<span data-text-color="green">Status: <Stat channel="demo.count" color="destructive" /></span>',
    ),
    '<span data-text-color="green">Status: </span><Stat channel="demo.count" color="destructive" />',
  );
  // Unsupported formatting marks unwrap gracefully while saving the component.
  assert.equal(
    roundTrip('*<Stat source="runs" column="pass" />*'),
    '<Stat source="runs" column="pass" />',
  );
  assert.equal(
    roundTrip('***<Stat source="runs" column="pass" />***'),
    '<Stat source="runs" column="pass" weight="bold" />',
  );
  assert.equal(
    roundTrip('**<mark data-color="yellow"><Stat source="runs" column="pass" /></mark>**'),
    '<Stat source="runs" column="pass" weight="bold" />',
  );
  assert.equal(
    roundTrip('~~**<Stat source="runs" column="pass" />**~~'),
    '<Stat source="runs" column="pass" weight="bold" />',
  );
  assert.equal(
    roundTrip('**<Sparkline source="runs" column="pass" />**'),
    '<Sparkline source="runs" column="pass" />',
  );
  assert.equal(roundTrip('**<User id="user:kilo:ada" />**'), '<User id="user:kilo:ada" />');
  assert.equal(
    roundTrip('**<Agent slug="reviewer" owner="user:kilo:ada" />**'),
    '<Agent slug="reviewer" owner="user:kilo:ada" />',
  );
  const mixedTable = roundTrip(
    '| Metric |\n| --- |\n| **Total: <Stat channel="demo.count" />** (*live*) |',
  );
  assert.equal(
    mixedTable,
    '| Metric |\n| --- |\n| **Total:** <Stat channel="demo.count" weight="bold" /> (*live*) |',
  );
  assert.equal(roundTrip(mixedTable), mixedTable);
});

test("literal text that looks like a component stays text", () => {
  const source = '\\<Sparkline source="runs" column="pass" />';
  assert.equal(roundTrip(source), source);
});

test("a figure holds its place in a loading Page and a card, and the card asks for a picture", () => {
  const { content } = parseAgentMarkdown('Pass rate <Stat source="runs" column="pass" /> today');
  assert.deepEqual(renderNode(content[0]), [
    ["p", {}, "Pass rate ", ["span", { "data-component": "Stat" }], " today"],
  ]);
  const doc = A.change(
    A.from(createPageData({ pageId: "33333333-3333-4333-8333-333333333333", title: "Runs" })),
    (draft) => initializePage(draft, 'Pass rate <Stat source="runs" column="pass" /> today'),
  );
  const card = cardContent(doc);
  assert.match(JSON.stringify(card.blocks), /"data-component":"Stat"/);
  assert.equal(card.rich, true);
  assert.equal(showsContent(["p", {}, ["span", { "data-component": "Stat" }]]), true);
});

test("User and Agent mention components round-trip in prose, tables and comments, and never mark cards rich", () => {
  const source = [
    'Assigned to <User id="user:kilo:ada" /> and <Agent slug="laptop-bot" owner="user:kilo:ada" />.',
    "",
    "| Task | Owner |",
    "| --- | --- |",
    '| Ship | <User id="user:kilo:ada" /> |',
  ].join("\n");
  assert.equal(roundTrip(source), source);

  for (const bad of [
    "<User />",
    '<User id="" />',
    '<User id="ada" />',
    '<User id="user:kilo" />',
    '<User id="user:kilo:ada" extra="1" />',
    '<Agent slug="laptop" />',
    '<Agent slug="Bad_Slug" owner="user:kilo:ada" />',
    '<Agent slug="-bad" owner="user:kilo:ada" />',
    '<Agent slug="laptop" owner="not-a-principal" />',
  ]) {
    assert.equal(parseComponentTag(bad), null, bad);
    assert.throws(() => parseAgentMarkdown(bad), bad);
  }

  // Comments accept <User /> and <Agent /> mentions, but refuse data components.
  const commentMarkdown =
    'Ping <User id="user:kilo:ada" /> and <Agent slug="laptop" owner="user:kilo:ada" /> please.';
  const pageDoc = A.change(
    A.from(createPageData({ pageId: "44444444-4444-4444-8444-444444444444", title: "Mentions" })),
    (draft) => initializePage(draft, 'Owner <User id="user:kilo:ada" />'),
  );
  // Mention chits draw neutrally in cards and do not require a stored card picture.
  assert.equal(cardContent(pageDoc).rich, false);

  const blockId = Object.keys(pageDoc.blocks)[0];
  const { comments: commentsDoc, result: created } = comment(
    pageDoc,
    newCommentsDoc(pageDoc.page_id),
    { action: "add", block_id: blockId, body: commentMarkdown, body_format: "markdown" },
    { principal: "user:kilo:owner", displayName: "Owner", driver: "Browser" },
  );
  const message = commentsDoc.threads[created.thread_id].messages[created.message_id];
  assert.equal(commentDraftText(A.spans(message, ["richText"])), "Ping @user and @laptop please.");
  assert.equal(commentPreviewText(message), "Ping @user and @laptop please.");

  // Data components are still refused in comment Markdown.
  const emptyComments = newCommentsDoc(pageDoc.page_id);
  const author = { principal: "user:kilo:owner", displayName: "Owner", driver: "Browser" };
  assert.throws(() =>
    comment(
      pageDoc,
      emptyComments,
      { action: "add", block_id: blockId, body: '<Stat source="runs" column="pass" />' },
      author,
    ),
  );
  assert.throws(() =>
    comment(
      pageDoc,
      emptyComments,
      { action: "add", block_id: blockId, body: '<Sparkline source="runs" column="pass" />' },
      author,
    ),
  );
  assert.throws(() =>
    comment(
      pageDoc,
      emptyComments,
      { action: "add", block_id: blockId, body: '<Text channel="demo.team" />' },
      author,
    ),
  );

  // Native span admission also refuses data components in comments while allowing mention components.
  const statSpans = encode(parseAgentMarkdown('<Stat source="runs" column="pass" />'));
  assert.throws(() => validateCommentSpans(statSpans), /not data components/);
  const userSpans = encode(parseAgentMarkdown('<User id="user:kilo:ada" />'));
  assert.doesNotThrow(() => validateCommentSpans(userSpans));

  // Direct mention-refs extraction: skips escaped literals, caps at max, and ignores deleted comments.
  assert.deepEqual(
    collectMarkdownUserMentions(
      [
        '<User id="user:kilo:a" /> and \\<User id="user:kilo:escaped" /> and <User id="user:kilo:b" />',
      ],
      1,
    ),
    ["user:kilo:a"],
  );
  const deletedComments = A.change(commentsDoc, (draft) => {
    draft.threads[created.thread_id].messages[created.message_id].deletedAt =
      "2027-01-01T00:00:00.000Z";
  });
  const docMentions = collectDocumentMentions(pageDoc, deletedComments);
  assert.deepEqual([...docMentions.users], ["user:kilo:ada"]);
  assert.equal(docMentions.agents.size, 0);
});

test("a raw-synced invalid mention is refused in comments and ignored by mention refs", () => {
  const pageDoc = A.change(
    A.from(createPageData({ pageId: "55555555-5555-4555-8555-555555555555", title: "Raw" })),
    (draft) => initializePage(draft, "Nothing to see here."),
  );
  const blockId = Object.keys(pageDoc.blocks)[0];
  const author = { principal: "user:kilo:owner", displayName: "Owner", driver: "Browser" };
  const add = () =>
    comment(
      pageDoc,
      newCommentsDoc(pageDoc.page_id),
      {
        action: "add",
        block_id: blockId,
        body: 'Ping <Agent slug="laptop" owner="user:kilo:owner" /> please.',
        body_format: "markdown",
      },
      author,
    );
  for (const attrs of [
    { name: "Agent", owner: "user:kilo:owner", slug: "Bad_Slug!" },
    { name: "Agent", owner: "not-a-principal", slug: "laptop" },
    { name: "User", id: "ada" },
  ]) {
    const { comments, result } = add();
    const corrupt = corruptComponentEmbed(comments, result, attrs);
    const message = corrupt.threads[result.thread_id].messages[result.message_id];
    const spans = A.spans(message, ["richText"]);
    // The stored form is well-formed enough to keep its place...
    assert.ok(
      validComponent(spans.find((s) => s.type === "block" && s.value?.isEmbed).value.attrs),
    );
    // ...but admission refuses it and mention refs ignore it.
    assert.throws(() => validateCommentSpans(spans));
    const mentions = collectDocumentMentions(pageDoc, corrupt);
    assert.equal(mentions.agents.size, 0, JSON.stringify(attrs));
    assert.deepEqual([...mentions.users], [], JSON.stringify(attrs));
  }
});
