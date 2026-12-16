import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  MARK_NAMES,
  TEXT_COLORS,
  HIGHLIGHT_COLORS,
  decodeMarkValue,
  encodeMarkValue,
  formatAddSchema,
  updateSpansConfig,
} from "./marks.ts";
import {
  createPageData,
  initializePage,
  applyPageOperation,
  orderedBlockIds,
  projectPage,
} from "./page.ts";
import {
  blockMarkdown,
  parseMarkdown,
  richDoc,
  textPath,
  unsupportedMarkdown,
  validateRich,
} from "./richtext.ts";
import { planFormatMatch, MAX_BATCH_MARK_WRITES } from "./replace-match.ts";
import { nodeAddresses } from "./addresses.ts";
import { expand, fromMarks, toMarks, Paragraph, PagesHighlight } from "./wordgard-doc.ts";

function fixture(markdown) {
  let doc = A.from(createPageData({ pageId: "page_fixture", title: "Marks" }));
  doc = A.change(doc, (draft) => initializePage(draft, markdown));
  return { doc, id: orderedBlockIds(doc)[0] };
}
function apply(doc, operations) {
  let result;
  const after = A.change(doc, (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { after, result };
}
// Whether a block's Markdown projection parses back to the same structure.
// `isAmgBlock` only records whether a paragraph had its own native marker.
const structure = (node) =>
  JSON.stringify(node.toJSON(), (key, value) => (key === "isAmgBlock" ? undefined : value));
const markdownReproduces = (block) =>
  structure(parseMarkdown(blockMarkdown(block))) === structure(richDoc(block));
const textMarks = (doc, id) =>
  A.spans(doc.blocks[id], ["richText"])
    .filter((span) => span.type === "text")
    .map((span) => [span.value, span.marks ?? {}]);

test("every consumer derives its mark list from the registry", () => {
  assert.deepEqual(MARK_NAMES, ["link", "em", "strong", "strike", "highlight", "color", "code"]);
  assert.deepEqual(HIGHLIGHT_COLORS, ["yellow", "green", "blue", "pink", "red"]);
  for (const name of MARK_NAMES) {
    const value =
      name === "link"
        ? encodeMarkValue("link", { href: "/x" })
        : name === "highlight"
          ? "yellow"
          : name === "color"
            ? "green"
            : true;
    assert.deepEqual(toMarks(fromMarks({ [name]: value })), { [name]: value });
  }
  assert.deepEqual(updateSpansConfig, {
    defaultExpand: "both",
    perMarkExpand: { link: "none", code: "none" },
  });
  assert.equal(expand, updateSpansConfig);
  assert.deepEqual(Object.keys(formatAddSchema().properties), [...MARK_NAMES, "variant"]);
});

test("mark values validate against the registry shapes", () => {
  assert.equal(decodeMarkValue("strong", true), true);
  assert.throws(() => decodeMarkValue("strong", "yes"));
  assert.equal(decodeMarkValue("highlight", "green"), "green");
  assert.equal(decodeMarkValue("highlight", "#00ff88"), "#00ff88");
  for (const bad of ["teal", "#00FF88", "#0f8", "", null])
    assert.throws(() => decodeMarkValue("highlight", bad));
  assert.equal(
    encodeMarkValue("link", { href: "https://example.com" }),
    JSON.stringify({ href: "https://example.com", title: null }),
  );
  assert.throws(() => encodeMarkValue("link", { href: "javascript:alert(1)" }));
  assert.throws(() => decodeMarkValue("link", JSON.stringify({ href: "/x", target: "_top" })));
});

test("highlights project as one fixed tag and import back losslessly", () => {
  const source =
    'Plain <mark data-color="green">green **bold**</mark> and <mark data-color="#1f6feb">custom</mark>.';
  const { doc, id } = fixture(source);
  assert.deepEqual(textMarks(doc, id), [
    ["Plain ", {}],
    ["green ", { highlight: "green" }],
    ["bold", { highlight: "green", strong: true }],
    [" and ", {}],
    ["custom", { highlight: "#1f6feb" }],
    [".", {}],
  ]);
  validateRich(doc.blocks[id]);
  // Bold always nests outside a highlight in the projection.
  assert.equal(
    blockMarkdown(doc.blocks[id]),
    'Plain <mark data-color="green">green </mark>**<mark data-color="green">bold</mark>** and <mark data-color="#1f6feb">custom</mark>.',
  );
  assert.ok(markdownReproduces(doc.blocks[id]));
});

test("a bare mark tag is yellow and a line may start with one", () => {
  const { doc, id } = fixture("<mark>first</mark> word\n\n<MARK DATA-COLOR='#ABCDEF'>x</MARK>");
  const spans = textMarks(doc, id);
  assert.deepEqual(spans[0], ["first", { highlight: "yellow" }]);
  assert.deepEqual(spans.at(-1), ["x", { highlight: "#abcdef" }]);
});

test("literal angle brackets before a highlight stay outside the mark", () => {
  const { doc, id } = fixture("<<<mark>word</mark><<");
  assert.deepEqual(textMarks(doc, id), [
    ["<<", {}],
    ["word", { highlight: "yellow" }],
    ["<<", {}],
  ]);
});

test("unbalanced, nested and unknown-color mark tags stay literal text", () => {
  for (const [source, text] of [
    ["open <mark>only", "open <mark>only"],
    ["close only</mark>", "close only</mark>"],
    ['bad <mark data-color="teal">x</mark>', 'bad <mark data-color="teal">x</mark>'],
  ]) {
    const tree = parseMarkdown(source);
    assert.equal(tree.textContent({ blockSeparator: "", leafText: "" }), text, source);
    let marked = false;
    tree.iterate((node) => {
      marked ||= node.marks.some((mark) => mark.type === PagesHighlight);
    });
    assert.equal(marked, false, source);
  }
  // A nested open is literal; the outer pair still highlights.
  const nested = parseMarkdown("<mark>a <mark>b</mark> c");
  assert.equal(nested.textContent({ blockSeparator: "", leafText: "" }), "a <mark>b c");
});

test("literal tag text is escaped on export so it reads back as text", () => {
  const { doc, id } = fixture("text");
  const after = A.change(doc, (d) => A.splice(d, textPath(id), 1, 4, "use <mark> tags"));
  const markdown = blockMarkdown(after.blocks[id]);
  assert.equal(markdown, "use \\<mark> tags");
  assert.equal(
    parseMarkdown(markdown).textContent({ blockSeparator: "", leafText: "" }),
    "use <mark> tags",
  );
  assert.ok(markdownReproduces(after.blocks[id]));
});

test("bold that crosses a highlight boundary exports Markdown that reads back the same", () => {
  for (const source of [
    "<mark>a **b</mark> c**",
    "**a <mark>b** c</mark>",
    "x <mark>*a* b</mark>",
  ]) {
    const { doc, id } = fixture(source);
    const markdown = blockMarkdown(doc.blocks[id]);
    assert.ok(parseMarkdown(markdown).eq(parseMarkdown(source)), `${source} -> ${markdown}`);
    assert.ok(markdownReproduces(doc.blocks[id]), source);
  }
});

test("other HTML is refused for agents and literal text otherwise", () => {
  for (const [source, excerpt] of [
    ["<marker>x</marker>", "<marker>"],
    ["<div>x</div>", "<div>"],
  ]) {
    assert.deepEqual(unsupportedMarkdown(source), {
      construct: "html",
      line: 1,
      column: 1,
      excerpt,
    });
    const doc = parseMarkdown(source);
    assert.equal(doc.firstChild.type, Paragraph.type);
    assert.equal(doc.textContent({ blockSeparator: "", leafText: "" }), source);
  }
  // Neither is a tag: `<mark:x>` is an autolink to a refused scheme, and a
  // tag's spaces are ASCII, as in CommonMark, so `<mark\u00a0>` is text. An
  // agent may write both.
  for (const source of ["<mark:x>", "<mark\u00a0>x</mark>"]) {
    assert.equal(unsupportedMarkdown(source), null, source);
    assert.equal(parseMarkdown(source).textContent({ blockSeparator: "", leafText: "" }), source);
  }
});

test("strikethrough round trips through Markdown and native spans", () => {
  for (const source of ["~~gone~~", "a ~~b **c**~~ d", "| A |\n| --- |\n| ~~x~~ |", "> ~~q~~"]) {
    const { doc, id } = fixture(source);
    assert.ok(
      textMarks(doc, id).some(([, marks]) => marks.strike === true),
      source,
    );
    assert.equal(blockMarkdown(doc.blocks[id]), source);
    assert.ok(markdownReproduces(doc.blocks[id]), source);
  }
  // A single tilde, a code span and an escape are not strikethrough.
  for (const source of ["~one~", "`~~x~~`", "\\~~x~~"]) {
    const { doc, id } = fixture(source);
    assert.ok(!textMarks(doc, id).some(([, marks]) => marks.strike), source);
  }
  // format_match adds and removes it like any flag mark.
  const { doc, id } = fixture("plain words");
  const { after } = apply(doc, [
    {
      op: "format_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "words",
      add: { strike: true },
    },
  ]);
  assert.equal(blockMarkdown(after.blocks[id]), "plain ~~words~~");
});

test("a bare link round trips as an autolink", () => {
  // A bare link is a link whose href is its text, with no title: what a
  // pasted URL becomes (viewer/bare-links.ts) and what draws as a chit.
  // Agents read it as `<url>` and may write it back unchanged.
  const page = "https://pages.example/p/0b6f6a8e-5d2c-4c7b-9a7e-2f1d3c4b5a69";
  for (const url of [page, `${page}#a-heading`, "https://example.com/a?b=c"]) {
    for (const source of [
      `<${url}>`,
      `See <${url}>.`,
      `- <${url}>`,
      `| A |\n| --- |\n| <${url}> |`,
    ]) {
      const { doc, id } = fixture(source);
      const linked = textMarks(doc, id).filter(([, marks]) => marks.link);
      assert.equal(linked.length, 1, source);
      const [text, marks] = linked[0];
      assert.equal(text, url, source);
      assert.deepEqual(JSON.parse(marks.link), { href: url, title: null }, source);
      assert.equal(blockMarkdown(doc.blocks[id]), source);
    }
  }
  // Bold draws inside the link (PagesLink's rank), so a bold bare link
  // projects as a Markdown link whose label is the URL. It is still a bare
  // link: its text is its href.
  {
    const source = `[**${page}**](${page})`;
    const { doc, id } = fixture(`**<${page}>**`);
    assert.equal(blockMarkdown(doc.blocks[id]), source);
    const again = fixture(source);
    assert.equal(blockMarkdown(again.doc.blocks[again.id]), source);
  }
  // A labeled link, or a titled one, stays a Markdown link.
  for (const source of [`[Title](${page})`, `[${page}](${page} "t")`]) {
    const { doc, id } = fixture(source);
    assert.equal(blockMarkdown(doc.blocks[id]), source);
  }
});

test("highlights inside table cells round trip", () => {
  const source = '| A | B |\n| --- | --- |\n| <mark data-color="pink">p</mark> | q |';
  const { doc, id } = fixture(source);
  assert.ok(textMarks(doc, id).some(([text, marks]) => text === "p" && marks.highlight === "pink"));
  assert.ok(markdownReproduces(doc.blocks[id]));
});

test("a mark from a newer build reads as plain text and survives text edits", () => {
  const { doc, id } = fixture("future text");
  const marked = A.change(doc, (d) =>
    A.mark(d, textPath(id), { start: 1, end: 7, expand: "none" }, "underline", true),
  );
  assert.equal(blockMarkdown(marked.blocks[id]), "future text");
  assert.equal(markdownReproduces(marked.blocks[id]), false);
  assert.throws(() => validateRich(marked.blocks[id]), /Unsupported rich mark/);
  // replace_match edits the text and keeps the foreign mark.
  const { after } = apply(marked, [
    {
      op: "replace_match",
      node_id: nodeAddresses(marked, id)[0],
      match_text: "text",
      replacement: "words",
    },
  ]);
  assert.deepEqual(textMarks(after, id), [
    ["future", { underline: true }],
    [" words", {}],
  ]);
});

test("format_match adds, recolors and removes marks without touching text", () => {
  const { doc, id } = fixture("Highlight the launch date here.");
  const [node] = nodeAddresses(doc, id);
  const object = A.getObjectId(doc.blocks[id], "richText");
  let { after, result } = apply(doc, [
    {
      op: "format_match",
      node_id: node,
      match_text: "launch date",
      add: { highlight: "Green", strong: true },
    },
  ]);
  assert.deepEqual(result.edits, [{ op: "format_match", node_id: node, matched: 1 }]);
  assert.equal(A.getObjectId(after.blocks[id], "richText"), object);
  assert.equal(after.blocks[id].richText, doc.blocks[id].richText);
  assert.equal(
    projectPage(after).blocks[0].markdown,
    'Highlight the **<mark data-color="green">launch date</mark>** here.',
  );
  ({ after } = apply(after, [
    {
      op: "format_match",
      node_id: node,
      match_text: "launch",
      add: { highlight: "#FF8800" },
    },
    {
      op: "format_match",
      node_id: node,
      match_text: "date",
      remove: ["strong", "highlight"],
    },
  ]));
  assert.deepEqual(textMarks(after, id), [
    ["Highlight the ", {}],
    ["launch", { highlight: "#ff8800", strong: true }],
    [" ", { highlight: "green", strong: true }],
    ["date here.", {}],
  ]);
  validateRich(after.blocks[id]);
});

test("format_match links text and rejects unsafe or unknown marks", () => {
  const { doc, id } = fixture("See the docs for more.");
  const [node] = nodeAddresses(doc, id);
  const { after } = apply(doc, [
    {
      op: "format_match",
      node_id: node,
      match_text: "docs",
      add: { link: { href: "https://example.com/docs" } },
    },
  ]);
  assert.equal(
    projectPage(after).blocks[0].markdown,
    "See the [docs](https://example.com/docs) for more.",
  );
  const fail = (op, pattern) =>
    assert.throws(
      () => apply(A.clone(doc), [{ op: "format_match", node_id: node, ...op }]),
      pattern,
    );
  fail({ match_text: "docs", add: { link: { href: "javascript:alert(1)" } } }, /Invalid link/);
  fail({ match_text: "docs", add: { underline: true } }, /Unsupported rich mark/);
  fail({ match_text: "docs", add: { highlight: "teal" } }, /Invalid highlight/);
  fail({ match_text: "docs", add: { variant: "dark" } }, /variant/);
  fail(
    { match_text: "docs", add: { variant: "light" }, remove: ["color"] },
    /both added and removed/,
  );
  fail({ match_text: "docs", add: { color: "green", variant: "bright" } }, /variant/);
  fail({ match_text: "docs", add: { color: "light-green" } }, /Invalid color/);
  fail({ match_text: "docs", remove: ["variant"] }, /Unsupported rich mark/);
  fail({ match_text: "docs", add: { strong: "yes" } }, /true/);
  fail({ match_text: "docs" }, /add or remove/);
  fail({ match_text: "docs", add: { em: true }, remove: ["em"] }, /both added and removed/);
  fail({ match_text: "e", add: { em: true } }, /format_match found \d+ matches/);
});

test("format_match refuses code text, and stray code marks don't break reads", () => {
  const { doc, id } = fixture("```\nalpha\nbeta\n```");
  assert.throws(
    () =>
      apply(A.clone(doc), [
        {
          op: "format_match",
          node_id: nodeAddresses(doc, id)[0],
          match_text: "alpha",
          add: { highlight: "green" },
        },
      ]),
    /code block/,
  );
  // A mark another writer left on code text: the Page still projects.
  const marked = A.change(doc, (d) =>
    A.mark(d, textPath(id), { start: 1, end: 6, expand: "none" }, "strong", true),
  );
  assert.equal(projectPage(marked).blocks[0].markdown, "```\nalpha\nbeta\n```");
});

test("encoded spans name their marks in one fixed order, whatever the marks' ranks", () => {
  // The order stored spans had before PagesLink took Wordgard's link rank,
  // which draws a link around its other marks. Rank must never reorder what
  // is stored: node addresses and receipts compare encoded JSON. Marks this
  // build doesn't know sit together between code and highlight, in the order
  // they arrived.
  const BEFORE = ["strike", "em", "strong", "code"];
  const AFTER = ["color", "highlight", "link"];
  const values = {
    strike: true,
    em: true,
    strong: true,
    code: true,
    "x-foreign": 1,
    "y-foreign": "two",
    color: "red",
    highlight: "green",
    link: encodeMarkValue("link", { href: "https://example.com/" }),
  };
  const names = Object.keys(values);
  const known = [...BEFORE, ...AFTER];
  for (let bits = 1; bits < 1 << names.length; bits++) {
    const chosen = names.filter((_, index) => bits & (1 << index));
    for (const marks of [chosen, [...chosen].reverse()]) {
      const encoded = toMarks(
        fromMarks(Object.fromEntries(marks.map((name) => [name, values[name]]))),
      );
      const expected = [
        ...BEFORE.filter((name) => chosen.includes(name)),
        ...marks.filter((name) => !known.includes(name)),
        ...AFTER.filter((name) => chosen.includes(name)),
      ];
      assert.deepEqual(Object.keys(encoded), expected, marks.join(", "));
    }
  }
});

test("colored table changes retain their sign, highlights and bold without requiring a newer editor", () => {
  const source =
    '| Metric | Change |\n| --- | --- |\n| Revenue | **<mark data-color="yellow"><span data-text-color="green">+12%</span></mark>** |';
  const { doc, id } = fixture(source);
  assert.ok(markdownReproduces(doc.blocks[id]), blockMarkdown(doc.blocks[id]));
  assert.deepEqual(textMarks(doc, id).at(-1), [
    "+12%",
    { strong: true, highlight: "yellow", color: "green" },
  ]);
  assert.deepEqual(doc.schema?.features, fixture("plain").doc.schema?.features);
  assert.ok(!unsupportedMarkdown(source));
  for (const bad of ["#ffffff", "lime", "red;display:none"]) {
    assert.throws(() => decodeMarkValue("color", bad));
    assert.ok(unsupportedMarkdown('<span data-text-color="' + bad + '">x</span>'));
  }
});

test("light red text and red highlights round trip independently", () => {
  const source =
    '<span data-text-color="red" data-variant="light">−4%</span> <mark data-color="red">−12%</mark>';
  const { doc, id } = fixture(source);
  assert.deepEqual(textMarks(doc, id), [
    ["−4%", { color: "light-red" }],
    [" ", {}],
    ["−12%", { highlight: "red" }],
  ]);
  assert.equal(blockMarkdown(doc.blocks[id]), source);
  assert.ok(!unsupportedMarkdown(source));
  const { properties } = formatAddSchema();
  assert.deepEqual(properties.color.enum, TEXT_COLORS);
  assert.deepEqual(properties.variant.enum, ["light"]);
  assert.match("red", new RegExp(properties.highlight.pattern));
  assert.throws(() => decodeMarkValue("highlight", "light-red"));
});

test("muted and gray are distinct text colors that survive Markdown round trips", () => {
  const source =
    '<span data-text-color="gray">Label</span> <span data-text-color="gray" data-variant="light">Note</span>';
  const { doc, id } = fixture(source);
  assert.deepEqual(textMarks(doc, id), [
    ["Label", { color: "gray" }],
    [" ", {}],
    ["Note", { color: "muted" }],
  ]);
  assert.equal(blockMarkdown(doc.blocks[id]), source);
  assert.throws(() => decodeMarkValue("highlight", "muted"));
});

test("variant alone softens each hue and mutes only default text in the match", () => {
  const { doc, id } = fixture(
    'Before a<span data-text-color="green">b**c**</span><mark><span data-text-color="red">🌲</span></mark>d after',
  );
  const op = {
    op: "format_match",
    node_id: nodeAddresses(doc, id)[0],
    match_text: "abc🌲d",
    add: { variant: "light" },
  };
  const { after } = apply(doc, [op]);
  assert.deepEqual(textMarks(after, id), [
    ["Before ", {}],
    ["a", { color: "muted" }],
    ["b", { color: "light-green" }],
    ["c", { color: "light-green", strong: true }],
    ["🌲", { color: "light-red", highlight: "yellow" }],
    ["d", { color: "muted" }],
    [" after", {}],
  ]);
  assert.ok(markdownReproduces(after.blocks[id]));
  assert.deepEqual(textMarks(apply(after, [op]).after, id), textMarks(after, id));
});

test("variant alone uses each match's current color, including earlier edits in the batch", () => {
  const { doc, id } = fixture("go go go");
  const op = { op: "format_match", node_id: nodeAddresses(doc, id)[0], match_text: "go" };
  const { after } = apply(doc, [
    { ...op, occurrence: 1, add: { color: "green" } },
    { ...op, occurrence: 3, add: { color: "blue", variant: "light" } },
    { ...op, all: true, add: { variant: "light", highlight: "red" } },
  ]);
  assert.deepEqual(textMarks(after, id), [
    ["go", { color: "light-green", highlight: "red" }],
    [" ", {}],
    ["go", { color: "muted", highlight: "red" }],
    [" ", {}],
    ["go", { color: "light-blue", highlight: "red" }],
  ]);
});

test("relative color charges the mark budget per changed shade, independent of bold", () => {
  const { doc, id } = fixture(
    'a**b**<span data-text-color="green">c</span><span data-text-color="red" data-variant="light">d</span>',
  );
  const input = { match_text: "abcd", add: { variant: "light" } };
  const budget = { writes: 0 };
  planFormatMatch(doc, id, input, { budget });
  assert.equal(budget.writes, 2);
  assert.throws(
    () => planFormatMatch(doc, id, input, { budget: { writes: MAX_BATCH_MARK_WRITES - 1 } }),
    /split it/,
  );
});

test("each color and variant is one mark that can be reset without losing the hue", () => {
  for (const color of TEXT_COLORS) {
    const { doc, id } = fixture("**<mark>+4%</mark>**");
    const op = { op: "format_match", node_id: nodeAddresses(doc, id)[0], match_text: "+4%" };
    const light = apply(doc, [{ ...op, add: { color, variant: "light" } }]).after;
    const value = color === "gray" ? "muted" : "light-" + color;
    assert.deepEqual(textMarks(light, id), [
      ["+4%", { strong: true, highlight: "yellow", color: value }],
    ]);
    assert.ok(
      blockMarkdown(light.blocks[id]).includes(
        `<span data-text-color="${color}" data-variant="light">+4%</span>`,
      ),
    );
    assert.ok(markdownReproduces(light.blocks[id]));
    const base = apply(light, [{ ...op, add: { color } }]).after;
    assert.deepEqual(textMarks(base, id), [["+4%", { strong: true, highlight: "yellow", color }]]);
    const softened = apply(base, [{ ...op, add: { variant: "light" } }]).after;
    assert.deepEqual(textMarks(softened, id), textMarks(light, id));
    const cleared = apply(softened, [{ ...op, remove: ["color"] }]).after;
    assert.deepEqual(textMarks(cleared, id), [["+4%", { strong: true, highlight: "yellow" }]]);
  }
  for (const extra of [
    'data-variant="bold"',
    'data-variant=""',
    'data-variant="light" onclick="bad()"',
  ]) {
    assert.ok(unsupportedMarkdown(`<span data-text-color="red" ${extra}>−4%</span>`));
  }
});

test("format_match changes only the requested color and keeps old editors writable", () => {
  const { doc, id } = fixture("**+12%**");
  const op = { op: "format_match", node_id: nodeAddresses(doc, id)[0], match_text: "+12%" };
  const { after } = apply(doc, [{ ...op, add: { color: "Green" } }]);
  assert.deepEqual(after.schema?.features, doc.schema?.features);
  assert.equal(blockMarkdown(after.blocks[id]), '**<span data-text-color="green">+12%</span>**');
  const cleared = apply(after, [{ ...op, remove: ["color"] }]).after;
  assert.deepEqual(textMarks(cleared, id), [["+12%", { strong: true }]]);
});
