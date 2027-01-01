import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "./page.ts";
import { documentFeatures } from "./schema-features.ts";
import { parseAgentMarkdown } from "./markdown-import.ts";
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
  ].join("\n");
  assert.equal(roundTrip(source), source);
  assert.equal(
    roundTrip("<Sparkline column='pass'  source='runs'/>"),
    '<Sparkline source="runs" column="pass" />',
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
    '<Sparkline channel="count" />',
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
  assert.throws(() => parseAgentMarkdown('**<Stat source="runs" column="pass" />**'));
  assert.equal(validComponent({ name: "Stat", column: 'a"b' }), null);
  assert.equal(validComponent({ name: "Stat", column: { nested: true } }), null);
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
