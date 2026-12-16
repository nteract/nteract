// Pasted content never becomes a node Pages doesn't know: Markdown-looking
// text and HTML Pages has no node for stay as editable text in ordinary
// paragraphs.
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import * as A from "@automerge/automerge";
import { Leaf, parse, serialize, Slice } from "wordgard/doc";
import { GardState, Transaction } from "wordgard/state";
import { tables } from "wordgard/table";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import { blockMarkdown, parseAgentMarkdown, textPath, validateRich } from "../model/richtext.ts";
import { markdownCommentSpans } from "../model/comment-content.ts";
import { markdownlessNode } from "../model/richtext-spans.ts";
import {
  createWordgardBinding,
  wordgardListJoins,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import { pastedSlice } from "./dataframe-copy.ts";
import { pageNodes } from "./wordgard-page-config.ts";
import { pasteWholeTables } from "./wordgard-tables.ts";
import { pasteStrikethroughTags } from "./wordgard-shortcuts.ts";
import { Wordgard } from "wordgard/editor";
import {
  decode,
  encode,
  schema,
  HorizontalRule,
  PagesUnknownBlock,
  Strikethrough,
  Aside,
  BulletList,
  Paragraph,
  PagesHighlight,
  PagesTextColor,
  PagesView,
  elements,
  pastedCommentHTML,
  pastedPageHTML,
} from "./wordgard-model.ts";

const hasOpaque = (doc) => {
  let found = false;
  doc.iterate((node) => {
    found ||= node.type === PagesUnknownBlock;
  });
  return found;
};

function fixture(markdown = "Start") {
  let doc = A.change(A.from(createPageData({ pageId: "page_fixture", title: "Paste" })), (d) =>
    initializePage(d, markdown),
  );
  const id = orderedBlockIds(doc)[0];
  const replica = {
    get doc() {
      return doc;
    },
    change(fn) {
      doc = A.change(doc, fn);
    },
    observeChange: () => () => {},
  };
  const binding = createWordgardBinding(replica, id);
  return { binding, id, replica, markdown: () => blockMarkdown(doc.blocks[id]) };
}

function paste(f, insert) {
  const state = GardState.create({
    doc: f.binding.current.doc,
    config: [GardState.schemaElement.of(schema.elements)],
  });
  // The end of the first paragraph's text.
  const end = state.doc.content[0].length - 1;
  f.binding.applyEditorTransaction(
    state.update({ changes: { from: end, insert, fit: true }, userEvent: "input.paste" }),
  );
  validateRich(f.replica.doc.blocks[f.id]);
  const stored = decode(A.spans(f.replica.doc, textPath(f.id))).doc;
  assert.ok(!hasOpaque(stored));
  return stored;
}

test("pasted plain text with math, HTML and Markdown syntax stays literal and editable", () => {
  const f = fixture();
  const text = " $x + 1$ <div>~~not struck~~</div> \\frac{a}{b}";
  const stored = paste(f, Slice.of([Leaf.text(text)]));
  assert.equal(stored.content[0].textContent(), `Start${text}`);
  // The projection escapes it, so an agent may write it back.
  assert.doesNotThrow(() => parseAgentMarkdown(f.markdown()));
  f.binding.destroy();
});

test("pasted HTML keeps its text: strikethrough and rules are native, other tags are text", (t) => {
  const dom = new JSDOM();
  t.after(() => dom.window.close());
  const state = GardState.create({
    config: [GardState.schemaElement.of(schema.elements), pasteStrikethroughTags],
  });
  // The editor's clipboard path: HTML filters, then the schema's parse rules.
  const html = state
    .facet(Wordgard.clipboardInputHTMLFilter)
    .reduce(
      (value, filter) => filter(value, state),
      '<p>a <del>gone</del> <s>s</s> <strike>t</strike> <span style="text-decoration: line-through">u</span></p>' +
        "<hr><p>$x$ <math><mi>y</mi></math> <custom-el>c</custom-el></p><div>block div</div>",
    );
  dom.window.document.body.innerHTML = html;
  const pasted = parse(schema, dom.window.document.body);
  assert.ok(!hasOpaque(pasted));
  assert.ok(pasted.content.some((node) => node.type === HorizontalRule.type));
  const struck = [];
  pasted.iterate((node) => {
    if (node.isText && Strikethrough.isInSet(node.marks)) struck.push(node.param);
  });
  assert.deepEqual(struck, ["gone", "s", "t", "u"]);
  assert.match(pasted.textContent(), /\$x\$ y c/);
  assert.ok(decode(encode(pasted)).doc.eq(pasted));
});

test("a pasted aside reads as the notice and its content, and refuses a Markdown rewrite", (t) => {
  // The shape of an HTML reference page's aside example: an article
  // paragraph with a side note between paragraphs.
  const dom = new JSDOM();
  t.after(() => dom.window.close());
  dom.window.document.body.innerHTML =
    "<article><p>Main text.</p><aside><p>A side note, set apart.</p></aside>" +
    "<p>More main text.</p></article>";
  const pasted = parse(schema, dom.window.document.body);
  assert.ok(pasted.content.some((node) => node.type === Aside.type));
  const f = fixture();
  paste(f, Slice.of(pasted.content));
  const markdown = f.markdown();
  assert.match(markdown, /\\\[Unsupported node: aside\\\]\n\nA side note, set apart\./);
  assert.match(markdown, /More main text\./);
  assert.equal(markdownlessNode(f.replica.doc.blocks[f.id]), "aside");
  f.binding.destroy();
});

// HTML from outside Pages pastes no aside, in a Page block and in the
// comment composer: its paragraphs and lists land in place.
test("a pasted aside from outside Pages unwraps to its blocks, in the body and the composer", (t) => {
  const dom = new JSDOM();
  t.after(() => dom.window.close());
  const parser = new dom.window.DOMParser();
  const html =
    "<p>Before.</p><aside><p>A note.</p><ul><li>one</li><li>two</li></ul></aside><p>After.</p>";
  const read = (filtered) => {
    const body = dom.window.document.createElement("body");
    body.innerHTML = filtered;
    return parse(schema, body);
  };
  for (const [where, filtered] of [
    ["body", pastedPageHTML(html, "page_fixture", parser)],
    ["composer", pastedCommentHTML(html, parser)],
  ]) {
    const pasted = read(filtered);
    let asides = 0;
    pasted.iterate((node) => {
      if (node.type === Aside.type) asides++;
    });
    assert.equal(asides, 0, where);
    assert.deepEqual(
      pasted.content.map((node) => node.type),
      [Paragraph.type, Paragraph.type, BulletList.type, Paragraph.type],
      where,
    );
    assert.equal(pasted.content[1].textContent(), "A note.", where);
  }
  // An aside copied inside Pages carries its attribute and pastes back.
  const copied = serialize(
    schema.doc([Aside.create([Paragraph.create([Leaf.text("kept")])])]),
  ).toDOM(dom.window.document);
  const own = copied.firstChild.outerHTML;
  assert.match(own, /data-pages-aside/);
  for (const filtered of [
    pastedPageHTML(own, "page_fixture", parser),
    pastedCommentHTML(own, parser),
  ])
    assert.equal(read(filtered).content[0].type, Aside.type);
});

// An aside's bare text keeps a block boundary when it unwraps: each run of
// its text and inline children becomes a paragraph of its own.
test("an unwrapped aside keeps its text apart from the blocks around it", (t) => {
  const dom = new JSDOM();
  t.after(() => dom.window.close());
  const parser = new dom.window.DOMParser();
  const read = (filtered) => {
    const body = dom.window.document.createElement("body");
    body.innerHTML = filtered;
    return parse(schema, body).content.map((node) => [node.type, node.textContent()]);
  };
  const p = (text) => [Paragraph.type, text];
  for (const [html, expected] of [
    ["<aside>first</aside><aside>second</aside>", [p("first"), p("second")]],
    ["<p>a</p><aside>note</aside><p>b</p>", [p("a"), p("note"), p("b")]],
    ["<aside>lead <em>x</em><p>para</p>tail</aside>", [p("lead x"), p("para"), p("tail")]],
    ["<aside><aside>inner</aside>outer</aside>", [p("inner"), p("outer")]],
  ])
    for (const [where, filtered] of [
      ["body", pastedPageHTML(html, "page_fixture", parser)],
      ["composer", pastedCommentHTML(html, parser)],
    ])
      assert.deepEqual(read(filtered), expected, `${where}: ${html}`);
});

// A view copies as a figure naming it. A Page block pastes it back as the
// node; the comment composer, which can't hold one, pastes its text.
test("a copied view pastes into a Page block as the node and into a comment as text", (t) => {
  const dom = new JSDOM();
  t.after(() => dom.window.close());
  const parser = new dom.window.DOMParser();
  const html = serialize(schema.doc([PagesView.of({ view_id: "daily" })])).toDOM(
    dom.window.document,
  ).firstChild.outerHTML;
  assert.match(html, /data-pages-view/);
  assert.match(html, /data-view-id="daily"/);
  const read = (filtered) => {
    const body = dom.window.document.createElement("body");
    body.innerHTML = filtered;
    return parse(schema, body).content;
  };
  const [block] = read(pastedPageHTML(html, "page_fixture", parser));
  assert.equal(block.type, PagesView);
  assert.deepEqual(block.param, { view_id: "daily" });
  const [comment] = read(pastedCommentHTML(html, parser));
  assert.equal(comment.type, Paragraph.type);
  assert.equal(comment.textContent(), "daily");
  // A figure whose view id isn't one pastes as nothing it can't read.
  const forged = html.replace('data-view-id="daily"', 'data-view-id="Not An Id"');
  assert.notEqual(read(pastedPageHTML(forged, "page_fixture", parser))[0]?.type, PagesView);
});

test("comment Markdown from an agent refuses math and HTML, as a Page body's does", () => {
  const spans = markdownCommentSpans("Text and ~~gone~~");
  assert.ok(spans.some((span) => span.type === "text" && span.marks?.strike));
  assert.throws(() => markdownCommentSpans("Math $x$"), { code: "unsupported_markdown" });
  assert.throws(() => markdownCommentSpans("<b>tag</b>"), { code: "unsupported_markdown" });
});

test("a Page equation pasted into a comment keeps its LaTeX as text", () => {
  const dom = new JSDOM("");
  const parser = new dom.window.DOMParser();
  const html =
    '<p>Try <span data-pages-tex="x^2">preview</span></p><div data-pages-tex="a=b">preview</div>';
  const parsed = parser.parseFromString(pastedCommentHTML(html, parser), "text/html");
  assert.equal(parsed.querySelector("[data-pages-tex]"), null);
  assert.equal(parsed.body.textContent, "Try x^2a=b");
});

// The clipboard HTML Google Docs writes: one wrapper that turns bold off,
// styled spans in every paragraph, a nested list as a sibling of the item
// above it, and paragraphs inside list items and table cells.
const docsSpan = (text, style = "") =>
  `<span style="font-size:11pt;font-weight:400;white-space:pre-wrap;${style}">${text}</span>`;
const docsP = (inner) => `<p dir="ltr" style="line-height:1.38;">${inner}</p>`;
const docsLi = (text, level = 1) =>
  `<li dir="ltr" aria-level="${level}">${docsP(docsSpan(text)).replace("<p", '<p role="presentation"')}</li>`;
const docsCopy = (inner) =>
  `<meta charset='utf-8'><b style="font-weight:normal;" id="docs-internal-guid-1">${inner}</b>` +
  '<br class="Apple-interchange-newline">';

/** Paste `html` over the selection as the editor does: its HTML filters,
 * its parse, its corrections, then each transaction through the binding. */
// `back` puts the caret that many positions before the end of the text.
function pasteHTML(t, html, { start = "", back = 0 } = {}) {
  const dom = new JSDOM();
  t.after(() => dom.window.close());
  const parser = new dom.window.DOMParser();
  const f = fixture(start);
  t.after(() => f.binding.destroy());
  let state = GardState.create({
    doc: f.binding.current.doc,
    config: [
      ...pageNodes(),
      tables({ cellContent: "inline", cellSpanning: false }),
      GardState.schemaElement.of(elements),
      wordgardListStarts,
      wordgardListJoins,
      pasteWholeTables,
    ],
  });
  let end = 1;
  state.doc.iterate((node, pos) => {
    if (node.isText) end = pos + node.length;
  });
  end -= back;
  state = state.update({ selection: { anchor: end } }).state;
  const slice = pastedSlice(state, pastedPageHTML(html, "page_fixture", parser), {
    document: dom.window.document,
    filters: state.facet(Wordgard.clipboardInputFilter.reader),
  });
  for (const tr of Transaction.append(
    state.update({ changes: { from: end, insert: slice, fit: true }, userEvent: "input.paste" }),
  )) {
    f.binding.applyEditorTransaction(tr);
    state = tr.state;
  }
  validateRich(f.replica.doc.blocks[f.id]);
  const stored = decode(A.spans(f.replica.doc, textPath(f.id))).doc;
  assert.ok(stored.eq(state.doc), `the Page holds the editor's tree: ${state.doc}`);
  assert.ok(!hasOpaque(stored));
  return stored;
}
const listShape = (doc) =>
  doc.content
    // The copy's closing <br> pastes as a paragraph holding a break.
    .filter((node) => node.textContent().trim())
    .map((node) => [node.type === Paragraph.type ? "p" : node.name, node.content.length]);

// Pages stores no boundary between two lists of one type, so they paste as
// one list. Before the correction these pastes were refused whole.
test("Google Docs lists side by side paste as one list", (t) => {
  for (const [label, html, expected] of [
    ["two bullet lists", `<ul>${docsLi("a")}</ul><ul>${docsLi("b")}</ul>`, [["BulletList", 2]]],
    [
      "two ordered lists",
      `<ol>${docsLi("a")}</ol><ol start="2">${docsLi("b")}</ol>`,
      [["OrderedList", 2]],
    ],
    [
      "a checklist then bullets",
      `<ul><li role="checkbox" aria-checked="false">${docsP(docsSpan("todo"))}</li></ul><ul>${docsLi("b")}</ul>`,
      [["BulletList", 2]],
    ],
    [
      "bullets then numbers stay two lists",
      `<ul>${docsLi("a")}</ul><ol>${docsLi("b")}</ol>`,
      [
        ["BulletList", 1],
        ["OrderedList", 1],
      ],
    ],
    [
      "lists a paragraph apart stay two lists",
      `<ul>${docsLi("a")}</ul>${docsP(docsSpan("between"))}<ul>${docsLi("b")}</ul>`,
      [
        ["BulletList", 1],
        ["p", 1],
        ["BulletList", 1],
      ],
    ],
  ]) {
    const stored = pasteHTML(t, docsCopy(html));
    assert.deepEqual(listShape(stored), expected, label);
  }
});

// Docs writes a nested list beside the item it belongs under. Pasted after
// text, the first item joins that text and the rest lands as lists.
test("a Google Docs nested list pastes into an empty Page and after text", (t) => {
  const html = docsCopy(
    `<ul>${docsLi("a")}<ul>${docsLi("b", 2)}<ul>${docsLi("c", 3)}</ul>${docsLi("d", 2)}</ul>${docsLi("e")}</ul>`,
  );
  for (const start of ["", "Start", "# Head"]) {
    const stored = pasteHTML(t, html, { start });
    assert.match(stored.textContent(), /a.*b.*c.*d.*e/s, start);
    let lists = 0;
    stored.content.forEach((node) => {
      if (node.type === BulletList.type) lists++;
    });
    assert.equal(lists, 1, `one top-level list after "${start}": ${stored}`);
  }
});

// A Page cell holds inline content. A Docs cell's paragraphs and list items
// each keep a line of their own.
test("a Google Docs table keeps each cell's paragraphs and list items on their own lines", (t) => {
  const td = (inner) => `<td style="vertical-align:top;">${inner}</td>`;
  const stored = pasteHTML(
    t,
    docsCopy(
      `<h3>${docsSpan("Heading")}</h3><div dir="ltr" align="left"><table><colgroup><col width="120" /><col width="340" /></colgroup><tbody>` +
        `<tr>${td(docsP(docsSpan("Key", "font-weight:700;")))}${td(docsP(docsSpan("Notes", "font-weight:700;")))}</tr>` +
        `<tr>${td(docsP(docsSpan("one")))}${td(
          docsP(docsSpan("First:", "font-weight:700;")) +
            `<ul>${docsLi("alpha")}${docsLi("beta")}</ul>` +
            docsP(docsSpan("Second:")) +
            `<ul>${docsLi("gamma")}</ul>`,
        )}</tr></tbody></table></div>`,
    ),
  );
  const table = stored.content.find((node) => node.name === "Table");
  assert.ok(table, String(stored));
  const notes = table.content[1].content[1];
  assert.deepEqual(
    notes.content.filter((node) => node.isText).map((node) => node.param),
    ["First:", "alpha", "beta", "Second:", "gamma"],
  );
  assert.equal(notes.content.filter((node) => !node.isText).length, 4, "a break between lines");
});

// Docs draws a diagram as a table with cells that span. Each cell lands in
// the column it started in, and the rows stay one width.
test("a Google Docs table with spanning cells pastes as an aligned grid", (t) => {
  const td = (inner, spans = "") => `<td ${spans}>${docsP(docsSpan(inner))}</td>`;
  const stored = pasteHTML(
    t,
    docsCopy(
      `<h2>${docsSpan("")}</h2><table><tbody>` +
        `<tr>${td("a")}${td("b")}${td("tall", 'rowspan="3"')}</tr>` +
        `<tr>${td("c")}${td("d")}</tr>` +
        `<tr>${td("wide", 'colspan="2"')}</tr>` +
        "</tbody></table>",
    ),
  );
  const table = stored.content.find((node) => node.name === "Table");
  assert.deepEqual(
    table.content.map((row) => row.content.map((cell) => cell.textContent())),
    [
      ["a", "b", "tall"],
      ["c", "d", ""],
      ["wide", "", ""],
    ],
  );
  // The empty heading before the table pasted as nothing.
  assert.equal(stored.content[0], table);
});

// A copy that starts with a table is read open down to its first cell.
// After text, the table still pastes whole, below the paragraph.
test("a table at the start of a paste keeps its first cell after text", (t) => {
  const html = docsCopy(
    `<div dir="ltr"><table><tbody><tr><td>${docsP(docsSpan("a"))}</td><td>${docsP(docsSpan("b"))}</td></tr>` +
      `<tr><td>${docsP(docsSpan("c"))}</td><td>${docsP(docsSpan("d"))}</td></tr></tbody></table></div>`,
  );
  const cells = (doc) => {
    const table = doc.content.find((node) => node.name === "Table");
    return table?.content.map((row) => row.content.map((cell) => cell.textContent()));
  };
  const grid = [
    ["a", "b"],
    ["c", "d"],
  ];
  for (const start of ["", "Start", "# Head"]) {
    const stored = pasteHTML(t, html, { start });
    assert.deepEqual(cells(stored), grid, `after "${start}": ${stored}`);
    if (start) assert.equal(stored.content[0].textContent(), start.replace("# ", ""), start);
  }
  // Text from a single cell has no table to keep: it joins the paragraph.
  const one = pasteHTML(
    t,
    docsCopy(`<table><tbody><tr><td>${docsP(docsSpan(" only"))}</td></tr></tbody></table>`),
    {
      start: "Start",
    },
  );
  assert.equal(cells(one), undefined);
  assert.match(one.textContent(), /^Start only/);
});

test("Pages text colors survive HTML paste and arbitrary styles stay out", (t) => {
  const stored = pasteHTML(
    t,
    '<p><span data-text-color="green">+12%</span> <span data-text-color="green" data-variant="light">+4%</span> <span data-text-color="red" data-variant="unknown">bad</span> <span data-text-color="red;background:lime">bad</span></p>',
  );
  const runs = [];
  stored.iterate((node) => {
    if (node.isText) runs.push([node.param, PagesTextColor.isInSet(node.marks)?.value ?? null]);
  });
  assert.deepEqual(runs, [
    ["+12%", "green"],
    [" ", null],
    ["+4%", "light-green"],
    [" bad bad", null],
  ]);
});

test("a Google Docs highlight pastes as a highlight in its color", (t) => {
  const stored = pasteHTML(
    t,
    docsCopy(
      docsP(
        docsSpan("marked", "font-weight:700;background-color:#00ff00;") +
          docsSpan(" and plain", "background-color:transparent;"),
      ),
    ),
  );
  const colors = [];
  stored.iterate((node) => {
    if (node.isText) colors.push([node.param, PagesHighlight.isInSet(node.marks)?.value ?? null]);
  });
  assert.deepEqual(colors, [
    ["marked", "#00ff00"],
    [" and plain", null],
  ]);
});

// A closed row is one token in the slice, with its cells inside it.
test("a one-column table at the start of a paste keeps its first row after text", (t) => {
  const stored = pasteHTML(
    t,
    docsCopy(
      `<table><tbody><tr><td>${docsP(docsSpan("a"))}</td></tr><tr><td>${docsP(docsSpan("b"))}</td></tr></tbody></table>`,
    ),
    { start: "Start" },
  );
  assert.equal(stored.content[0].textContent(), "Start");
  assert.deepEqual(
    stored.content[1].content.map((row) => row.content.map((cell) => cell.textContent())),
    [["a"], ["b"]],
  );
});

// A copy that is only a table is open at its end as well as its start.
test("a table pasted in the middle of a paragraph leaves the text after it outside", (t) => {
  const stored = pasteHTML(
    t,
    "<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>",
    { start: "Hello world", back: 5 },
  );
  const table = stored.content.find((node) => node.name === "Table");
  assert.deepEqual(
    table.content.map((row) => row.content.map((cell) => cell.textContent())),
    [
      ["a", "b"],
      ["c", "d"],
    ],
  );
  assert.deepEqual(
    stored.content.filter((node) => node !== table).map((node) => node.textContent()),
    ["Hello ", "world"],
  );
});

// The filters that reshape another app's HTML leave a Page's own copy alone.
test("HTML copied from a Page passes the paste filters unchanged", () => {
  const dom = new JSDOM();
  const copied =
    '<p wg-content="true">Before</p><h2></h2><table><tbody><tr><th>a</th><th>b</th></tr><tr><td>c</td><td>d</td></tr></tbody></table>' +
    '<p><mark data-highlight="custom" style="--pages-highlight-custom: #00ff00">marked</mark></p>';
  assert.equal(pastedPageHTML(copied, "page_fixture", new dom.window.DOMParser()), copied);
  dom.window.close();
});
