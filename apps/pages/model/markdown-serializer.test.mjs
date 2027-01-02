// Native Markdown behavior, serialization stability and stored-content preservation.
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import markdownCorpus from "./markdown-corpus.json" with { type: "json" };
import { parseAgentMarkdown, parseMarkdown } from "./markdown-import.ts";
import fc from "fast-check";
import { Leaf, Mark, Node, Plot } from "wordgard/doc";
import { exportMarkdown, noticeNode } from "./markdown-serializer.ts";
import { pageTreeArbitrary, toWordgardTree } from "../test/random-page-tree.mjs";
import { projectReadChanges } from "./read-changes.ts";
import { projectReadContent } from "./read-content.ts";
import { textPath } from "./richtext-format.ts";
import { blockMarkdown } from "./richtext-page.ts";
import { readTree, validateRich } from "./richtext-spans.ts";
import { PagesUnknownBlock } from "./wordgard-doc.ts";
import { updateSpansConfig } from "./marks.ts";
import { nativeRead, readMarkdown } from "./native-read.ts";
import {
  decode,
  encode,
  Cell,
  CodeBlock,
  CodeBlockLanguage,
  PagesLink,
  Strong,
  PagesHighlight,
  Aside,
  Blockquote,
  BulletList,
  HorizontalRule,
  LineBreak,
  ListItem,
  Paragraph,
  Table,
  TableRow,
} from "./wordgard-doc.ts";
import { PAGE_ID, pageWithSpans, randomInputs, shapeInputs } from "../test/address-inputs.mjs";
const S = (value) => new A.ImmutableString(value);
const block = (type, parents = [], attrs = {}, isEmbed = false) => ({
  type: "block",
  value: { type: S(type), parents: parents.map(S), attrs, isEmbed },
});
const text = (value, marks = {}) => ({ type: "text", value, marks });

test("code fences preserve backticks, language and newlines as native code", () => {
  const content = "```literal\n~~~still literal\n# not a heading\n";
  const tree = parseAgentMarkdown(`\`\`\`\`python\n${content}\`\`\`\``);
  const restored = decode(encode(parseAgentMarkdown(exportMarkdown(tree)))).doc.firstChild;
  assert.equal(restored.type, CodeBlock.type);
  assert.equal(restored.mark(CodeBlockLanguage), "python");
  assert.equal(restored.textContent({ leafText: "\n" }), content.slice(0, -1));
});

test("overlapping marks and link titles survive native serialization as separate runs", () => {
  const tree = parseAgentMarkdown('<mark>**one</mark> two** [three](/x "link title")');
  const after = decode(encode(parseAgentMarkdown(exportMarkdown(tree)))).doc;
  const runs = after.firstChild.content.filter((node) => node.isText);
  assert.equal(after.firstChild.textContent(), "one two three");
  assert.ok(
    runs.find((node) => node.param === "one").marks.some((mark) => mark.type === Strong.type),
  );
  assert.equal(runs.find((node) => node.param === "one").mark(PagesHighlight), "yellow");
  assert.ok(
    runs.find((node) => node.param === " two").marks.some((mark) => mark.type === Strong.type),
  );
  assert.deepEqual(runs.find((node) => node.param === "three").mark(PagesLink), {
    href: "/x",
    title: "link title",
  });
});

test("ragged native tables retain every cell's text through Markdown export", () => {
  const { doc, id } = pageWithSpans([
    block("table"),
    block("table-row", ["table"]),
    block("table-header", ["table", "table-row"]),
    text("a"),
    block("table-row", ["table"]),
    block("table-cell", ["table", "table-row"]),
    text("b"),
    block("table-cell", ["table", "table-row"]),
    text("c"),
  ]);
  const output = blockMarkdown(doc.blocks[id], PAGE_ID);
  const roundtrip = parseAgentMarkdown(output).firstChild;
  assert.deepEqual(
    roundtrip.content.map((row) => row.content.map((cell) => cell.textContent())),
    [
      ["a", ""],
      ["b", "c"],
    ],
  );
  A.free(doc);
});

test("foreign dataframe read isolation preserves its stored marker and future attributes", () => {
  const foreign = "/api/pages/99999999-9999-4999-8999-999999999999/assets/" + "c".repeat(64);
  const { doc, id } = pageWithSpans([
    block("dataframe", [], {
      src: S(foreign),
      media_type: S("application/vnd.apache.parquet"),
      title: S("Foreign"),
      future: S("kept"),
    }),
  ]);
  const before = A.save(doc),
    heads = A.getHeads(doc);
  const output = readMarkdown(nativeRead(doc.blocks[id], PAGE_ID).nodes);
  assert.match(output, /Unsupported node: dataframe/);
  assert.ok(!output.includes(foreign));
  assert.deepEqual(A.save(doc), before);
  assert.deepEqual(A.getHeads(doc), heads);
  assert.equal(String(A.spans(doc, textPath(id))[0].value.attrs.future), "kept");
  A.free(doc);
});

test("Markdown corpus exports reimport without changing its visible rich content", () => {
  for (const { id, markdown } of markdownCorpus.cases) {
    const parsed = parseMarkdown(markdown);
    const output = exportMarkdown(parsed);
    assert.equal(exportMarkdown(parseAgentMarkdown(output)), output, id);
  }
});

test("stored shapes and generated native trees have consistent whole and partial reads", () => {
  for (const { name, spans } of [...shapeInputs(), ...randomInputs({ count: 200 })]) {
    const { doc, id } = pageWithSpans(spans);
    try {
      const bytes = A.save(doc),
        heads = A.getHeads(doc),
        object = A.getObjectId(doc.blocks[id], "richText");
      let markdown;
      try {
        markdown = blockMarkdown(doc.blocks[id], doc.page_id);
      } catch {
        assert.throws(() => projectReadContent(doc, {}));
        continue;
      }
      const read = projectReadContent(doc, {});
      assert.equal(read.blocks[0].markdown, markdown, name);
      // A node with no id (unmarked text, or any node of a block holding one
      // this build can't place) can't be named; the whole-block read covers it.
      for (const entry of read.outline) {
        if (entry.node_id === null) continue;
        const one = projectReadContent(doc, { node_ids: [entry.node_id] });
        assert.equal(entry.markdown_bytes, Buffer.byteLength(one.nodes[0].markdown), name);
      }
      assert.deepEqual(A.save(doc), bytes, name);
      assert.deepEqual(A.getHeads(doc), heads, name);
      assert.equal(A.getObjectId(doc.blocks[id], "richText"), object, name);
    } finally {
      A.free(doc);
    }
  }
});

test("a hard break stored in a code block reads as a line of the code", () => {
  // The ProseMirror read can't place it and refused the block.
  const { doc, id } = pageWithSpans([
    block("code-block", [], { params: "js" }),
    text("a"),
    block("hard-break", ["code-block"], {}, true),
    text("b"),
  ]);
  assert.equal(blockMarkdown(doc.blocks[id], doc.page_id), "```js\na\nb\n```");
});

test("a heading level this build doesn't write reads as a notice in every reader", () => {
  const { doc, id } = pageWithSpans([block("heading", [], { level: 9 }), text("x")]);
  // Registration refuses it; a peer's stored marker still reads.
  assert.throws(() => validateRich(doc.blocks[id]), /heading level/);
  assert.equal(readTree(doc.blocks[id], doc.page_id).content[0].type, PagesUnknownBlock);
  assert.equal(blockMarkdown(doc.blocks[id], doc.page_id), "\\[Unsupported node: heading\\]\n\nx");
});

test("read_page and read_page_changes read a hard break stored in a code block", () => {
  const spans = [
    block("code-block", [], { params: "js" }),
    text("a"),
    block("hard-break", ["code-block"], {}, true),
    text("b"),
  ];
  const { doc, id } = pageWithSpans(spans);
  const read = projectReadContent(doc, {});
  assert.equal(read.blocks[0].markdown, "```js\na\nb\n```");
  assert.deepEqual(
    read.outline.map((entry) => entry.type),
    ["code-block"],
  );
  const named = projectReadContent(doc, {
    node_ids: [read.outline[0].node_id],
    expected_heads: A.getHeads(doc),
  });
  assert.equal(named.nodes[0].markdown, "```js\na\nb\n```");
  const before = A.getHeads(doc);
  const after = A.change(A.clone(doc), (draft) =>
    A.updateSpans(draft, textPath(id), [...spans, text("c")], updateSpansConfig),
  );
  const changes = projectReadChanges(after, { since_heads: before });
  assert.deepEqual(
    changes.changes.map(({ scope, markdown }) => ({ scope, markdown })),
    [{ scope: "node", markdown: "```js\na\nbc\n```" }],
  );
});

// Node and mark types the serializer has no renderer or projection for, as a
// newer editor build could hand it.
const Box = Plot.define("TestBox", {
  group: Node.Group.Content,
  blockContent: Node.Group.Content,
  shape: { element: "div" },
});
const Line = Plot.define("TestLine", {
  group: Node.Group.Content,
  inlineContent: true,
  shape: { element: "p" },
});
const Chip = Leaf.Type.define("TestChip", { inline: true, shape: { element: "span" } });
const Glow = Mark.Type.define("TestGlow", { shape: { element: "b" } });
const para = (...content) => Paragraph.create(content);
const NOTICE = "\\[Unsupported node\\]";

test("prose keeps breaks before content; table cells also keep trailing breaks", () => {
  const first = Leaf.text("first"),
    next = Leaf.text("next");
  const prose = para(LineBreak, first, LineBreak, LineBreak, next, LineBreak, LineBreak);
  assert.equal(exportMarkdown({ content: [prose] }), "\\\nfirst\\\n\\\nnext");
  assert.equal(exportMarkdown({ content: [para(LineBreak, LineBreak)] }), "");

  const cell = Cell.create([first, LineBreak, LineBreak]);
  const table = Table.create([TableRow.create([cell])]);
  assert.equal(exportMarkdown({ content: [table] }), "| first<br><br> |\n| --- |");
});

test("a block node with no renderer reads as the notice, then its content", () => {
  const content = [Box.create([para(Leaf.text("inside"))]), para(Leaf.text("after"))];
  assert.equal(exportMarkdown({ content }), `${NOTICE}\n\ninside\n\nafter`);
  assert.equal(noticeNode({ content }), "TestBox");
  const line = [Line.create([Leaf.text("words")])];
  assert.equal(exportMarkdown({ content: line }), `${NOTICE}\n\nwords`);
  const quoted = [Blockquote.create([Box.create([para(Leaf.text("q"))])])];
  assert.equal(exportMarkdown({ content: quoted }), `> ${NOTICE}\n>\n> q`);
});

test("an inline leaf with no renderer reads as the notice inline", () => {
  const content = [para(Leaf.text("a"), Chip.of(null), Leaf.text("b"))];
  assert.equal(exportMarkdown({ content }), `a${NOTICE}b`);
  assert.equal(noticeNode({ content }), "TestChip");
});

// markName already drops a mark type this build doesn't know, so this pins
// existing behaviour rather than the serializer's MARKS filter.
test("a mark this build doesn't know reads as its text, unmarked (existing behaviour)", () => {
  const text = Leaf.text("glow", Glow.of(true).addToSet(Mark.none));
  assert.equal(text.marks.length, 1);
  const content = [para(Leaf.text("a "), text, Leaf.text(" b"))];
  assert.equal(exportMarkdown({ content }), "a glow b");
  assert.equal(noticeNode({ content }), undefined);
});

test("noticeNode names an aside, and nothing in a tree with no notice", () => {
  assert.equal(noticeNode({ content: [Aside.create([para(Leaf.text("x"))])] }), "aside");
  assert.equal(noticeNode({ content: [para(Leaf.text("x"))] }), undefined);
});

test("generated trees with a node, leaf or mark the serializer can't draw still serialize", () => {
  const cases = fc.sample(
    fc.tuple(
      pageTreeArbitrary({ maxDepth: 2 }),
      fc.constantFrom("box", "line", "chip", "glow"),
      fc.nat(),
    ),
    { seed: 0x5eed, numRuns: 200 },
  );
  for (const [description, kind, at] of cases) {
    const content = [...toWordgardTree(description).content];
    const index = content.length ? at % content.length : 0;
    if (kind === "box" && content.length) content[index] = Box.create([content[index]]);
    else if (kind === "glow")
      content.splice(index, 0, para(Leaf.text("glow", Glow.of(true).addToSet(Mark.none))));
    else
      content.splice(
        index,
        0,
        kind === "chip" ? para(Leaf.text("a"), Chip.of(null)) : Line.create([Leaf.text("words")]),
      );
    const markdown = exportMarkdown({ content });
    if (kind === "glow") {
      assert.match(markdown, /glow/);
      continue;
    }
    assert.ok(markdown.includes(NOTICE), markdown);
    assert.notEqual(noticeNode({ content }), undefined);
  }
});

test("a notice separates from the block after it as a paragraph does", () => {
  const headings = (markdown) => {
    let count = 0;
    parseMarkdown(markdown).iterate((node) => {
      if (node.name === "Heading") count++;
    });
    return count;
  };
  const item = (value) => ListItem.create([value ? para(Leaf.text(value)) : para()]);
  const inItem = (node) => ({ content: [BulletList.create([ListItem.create([node])])] });
  for (const [wrap, shown] of [
    [Aside, "\\[Unsupported node: aside\\]"],
    [Box, NOTICE],
  ]) {
    // In a tight list item, a list whose empty first item can't interrupt a
    // paragraph needs a blank line, or its `-` underlines the notice.
    const nested = exportMarkdown(inItem(wrap.create([BulletList.create([item(""), item("b")])])));
    assert.equal(nested, `- \n  ${shown}\n\n  - \n  - b`);
    assert.equal(headings(nested), 0, nested);
    for (const [child, expected] of [
      [HorizontalRule, 0],
      [Blockquote.create([para(Leaf.text("q"))]), 0],
      [parseMarkdown("## h").content[0], 1],
    ]) {
      const out = exportMarkdown(inItem(wrap.create([child])));
      assert.equal(headings(out), expected, out);
    }
  }
  // A stored container this build doesn't know reads the same way.
  const li = "unordered-list-item";
  const { doc, id } = pageWithSpans([
    block(li),
    block("future-box", [li]),
    block(li, [li, "future-box"]),
    block(li, [li, "future-box"]),
    text("b"),
  ]);
  const stored = blockMarkdown(doc.blocks[id], doc.page_id);
  assert.equal(stored, "- \n  \\[Unsupported node: future-box\\]\n\n  - \n  - b");
  assert.equal(headings(stored), 0, stored);
  A.free(doc);
});
