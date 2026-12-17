import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  breakPastedCellBlocks,
  dropEmptyPastedHeadings,
  highlightDocsBackgrounds,
  normalizePastedHTML,
  squarePastedTables,
} from "./clipboard-html.ts";

const { DOMParser } = new JSDOM("").window;
const normalize = (html) => normalizePastedHTML(html, new DOMParser());

test("b and i from Word and web pages become strong and em", () => {
  assert.equal(
    normalize(`<p class=MsoNormal><b><span>Word bold</span></b> plain <i>it</i></p>`),
    `<p class="MsoNormal"><strong><span>Word bold</span></strong> plain <em>it</em></p>`,
  );
  assert.equal(
    normalize(`<b class="x" data-y="1">a</b>`),
    `<strong class="x" data-y="1">a</strong>`,
  );
  // Nested renames keep their content and order.
  assert.equal(normalize(`<b>x <i>y</i> z</b>`), `<strong>x <em>y</em> z</strong>`);
});

test("a Google Docs wrapper that turns bold off stays unbolded", () => {
  const html = `<b style="font-weight:normal;" id="docs-internal-guid-1"><p><span style="font-weight:700;">Bold</span> plain</p></b>`;
  const out = normalize(html);
  assert.ok(!out.includes("<strong"), out);
  assert.ok(out.includes(`<span style="font-weight:700;">Bold</span>`), out);
  assert.ok(!normalize(`<i style="font-style: normal">x</i>`).includes("<em"));
  assert.ok(normalize(`<b style="font-weight: 400">x</b>`).startsWith("<b"));
});

test("HTML without b or i is returned unchanged", () => {
  const html = `<p>Plain <strong>strong</strong> <em>em</em> <br> <blockquote>q</blockquote></p>`;
  assert.equal(normalize(html), html);
  assert.equal(normalize("<body><big>not bold</big></body>"), "<body><big>not bold</big></body>");
});

test("Word list paragraphs become bulleted, ordered, and nested lists", () => {
  const bullets =
    `<p class=MsoListParagraphCxSpFirst style='mso-list:l0 level1 lfo1'><![if !supportLists]>` +
    `<span style='font-family:Symbol'>·<span>&nbsp;&nbsp; </span></span><![endif]>one</p>` +
    `<p class=MsoListParagraphCxSpLast style='mso-list:l0 level1 lfo1'><![if !supportLists]>` +
    `<span style='font-family:Symbol'>·</span><![endif]>two</p>`;
  assert.match(normalize(bullets), /<ul>\s*<li>[^<]*one<\/li>\s*<li>[^<]*two<\/li>\s*<\/ul>/);

  // Ordered lists, newlines between paragraphs, mso-list:Ignore markers, nested
  // levels (including Courier New 'o' sub-bullets), and inline <b> formatting.
  const ordered =
    `<p class=MsoListParagraphCxSpFirst style='mso-list:l1 level1 lfo2'>` +
    `<span style='mso-list:Ignore'>1.<span>&nbsp;</span></span><b>first</b></p>\n` +
    `<p class=MsoListParagraphCxSpMiddle style='mso-list:l1 level2 lfo2'>` +
    `<![if !supportLists]><span style='font-family:"Courier New"'>o<span>&nbsp;</span></span><![endif]>nested</p>\n` +
    `<p class=MsoListParagraphCxSpLast style='mso-list:l1 level1 lfo2'>` +
    `<span style='mso-list:Ignore'>2.<span>&nbsp;</span></span>second</p>`;
  assert.equal(
    normalize(ordered),
    `<ol><li><strong>first</strong><ul><li>nested</li></ul></li><li>second</li></ol>`,
  );

  // Separate runs with a normal paragraph between them stay two lists.
  const split =
    `<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><![if !supportLists]><span>·</span><![endif]>a</p>` +
    `<p class=MsoNormal>between</p>` +
    `<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><![if !supportLists]><span>·</span><![endif]>b</p>`;
  assert.equal(
    normalize(split),
    `<ul><li>a</li></ul><p class="MsoNormal">between</p><ul><li>b</li></ul>`,
  );
});

// A Page cell holds inline content only, so each block in a pasted cell
// becomes a line of it.
test("blocks in a pasted table cell become lines", () => {
  const lines = (html) => breakPastedCellBlocks(html, new DOMParser());
  const cell = (inner) => `<table><tbody><tr><td>${inner}</td></tr></tbody></table>`;
  assert.equal(
    lines(cell("<p><b>Label:</b></p><ul><li><p>one</p></li><li>two</li></ul><p>Other:</p>")),
    cell("<b>Label:</b><br>one<br>two<br>Other:"),
  );
  // Text beside a block is a line of its own; empty blocks add none.
  assert.equal(
    lines(cell("lead <em>x</em><p>para</p><p></p> <div>tail</div>")),
    cell("lead <em>x</em><br>para<br>tail"),
  );
  // Spacing written as an empty paragraph adds no line; an image is a line.
  assert.equal(
    lines(cell('<p>a</p><p><span></span></p><p> </p><p><img src="x.png"></p><p>b</p>')),
    cell('a<br><img src="x.png"><br>b'),
  );
  // A header cell reads the same way.
  assert.match(lines("<table><tr><th><p>a</p><p>b</p></th></tr></table>"), /<th>a<br>b<\/th>/);
});

test("a single cell copied from Docs keeps its inline formatting without a table", () => {
  const lines = (html) => breakPastedCellBlocks(html, new DOMParser());
  const docs = (body) => `<b id="docs-internal-guid-1">${body}</b>`;
  const text = "<strong> one</strong><br>two";
  const table = `<table><tbody><tr><td>${text}</td></tr></tbody></table>`;
  assert.equal(lines(docs(table)), docs(`<p>${text}</p>`));
  const wrapped = docs(`\n<div dir="ltr">${table}</div>\n`);
  assert.equal(lines(wrapped), docs(`\n<div dir="ltr"><p>${text}</p></div>\n`));
  const empty = docs(table.replace(text, ""));
  assert.equal(lines(empty), empty);
  // A table in a larger copy, or one copied from Pages, stays a table.
  assert.equal(lines(docs("<p>before</p>" + table)), docs("<p>before</p>" + table));
  const multiple = docs(table) + docs(table).replace("guid-1", "guid-2");
  assert.equal(lines(multiple), multiple);
  const own = table.replace("<table>", '<table wg-content="true">');
  assert.equal(lines(own), own);
});

test("cells with inline content, and cells holding a table, are left alone", () => {
  const lines = (html) => breakPastedCellBlocks(html, new DOMParser());
  for (const html of [
    "<p>no table</p><ul><li>a</li></ul>",
    "<table><tbody><tr><td>a<br><span>b</span></td><td></td></tr></tbody></table>",
  ])
    assert.equal(lines(html), html);
  const nested = lines(
    "<table><tbody><tr><td><table><tbody><tr><td><p>a</p><p>b</p></td></tr></tbody></table></td></tr></tbody></table>",
  );
  assert.match(nested, /<td><table>/);
  assert.match(nested, /<td>a<br>b<\/td>/);
});

test("a Google Docs highlight becomes a custom-color mark, and only in a Docs copy", () => {
  const highlight = (html) => highlightDocsBackgrounds(html, new DOMParser());
  const docs = (inner) => `<b style="font-weight:normal;" id="docs-internal-guid-1">${inner}</b>`;
  const out = highlight(
    docs(
      '<p><span style="font-weight:700;background-color:#00ff00;">one</span>' +
        '<span style="background-color:transparent;"> plain</span>' +
        '<span style="background-color:rgb(255, 153, 0);">two</span>' +
        '<span style="background-color:#ffffff;">page</span></p>',
    ),
  );
  assert.match(
    out,
    /<mark data-highlight="custom" style="--pages-highlight-custom: #00ff00">one<\/mark>/,
  );
  assert.match(out, /--pages-highlight-custom: #ff9900">two<\/mark>/);
  assert.equal(out.match(/<mark/g).length, 2, out);
  // Another page's span background is styling, not a highlight.
  const web = '<p><span style="background-color:#00ff00;">themed</span></p>';
  assert.equal(highlight(web), web);
});

// A Page table has no spanning cells: every position a pasted cell covered
// gets a cell, so later cells keep their columns.
test("a spanning cell becomes one cell and empty cells for the rest it covered", () => {
  const square = (html) => squarePastedTables(html, new DOMParser());
  const grid = (html) => {
    const doc = new DOMParser().parseFromString(square(html), "text/html");
    assert.equal(doc.querySelector("[colspan], [rowspan]"), null);
    return [...doc.querySelectorAll("tr")].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    );
  };
  const table = (rows) => `<table><tbody>${rows}</tbody></table>`;
  // Columns: a row-wide cell under a row of three.
  assert.deepEqual(
    grid(table('<tr><td>a</td><td>b</td><td>c</td></tr><tr><td colspan="3">wide</td></tr>')),
    [
      ["a", "b", "c"],
      ["wide", "", ""],
    ],
  );
  // Rows: a last-column cell three rows tall, and a first-column one two tall.
  assert.deepEqual(
    grid(
      table(
        '<tr><td>a</td><td>b</td><td rowspan="3">tall</td></tr>' +
          "<tr><td>c</td><td>d</td></tr><tr><td>e</td><td>f</td></tr>",
      ),
    ),
    [
      ["a", "b", "tall"],
      ["c", "d", ""],
      ["e", "f", ""],
    ],
  );
  assert.deepEqual(grid(table('<tr><td rowspan="2">tall</td><td>b</td></tr><tr><td>d</td></tr>')), [
    ["tall", "b"],
    ["", "d"],
  ]);
  // Both at once, in the middle, with a header cell.
  assert.deepEqual(
    grid(
      table(
        '<tr><th>a</th><th colspan="2" rowspan="2">block</th><th>d</th></tr>' +
          "<tr><td>e</td><td>h</td></tr>",
      ),
    ),
    [
      ["a", "block", "", "d"],
      ["e", "", "", "h"],
    ],
  );
  // A rowspan that runs past the last row stops there.
  assert.deepEqual(grid(table('<tr><td rowspan="9">a</td><td>b</td></tr>')), [["a", "b"]]);
});

test("tables without spans are returned unchanged, and an inner table keeps its own rows", () => {
  const square = (html) => squarePastedTables(html, new DOMParser());
  const plain =
    '<table><tbody><tr><td colspan="1" rowspan="1">a</td><td>b</td></tr></tbody></table>';
  assert.equal(square(plain), plain);
  const doc = new DOMParser().parseFromString(
    square(
      '<table><tbody><tr><td colspan="2">outer</td></tr><tr><td><table><tbody><tr><td>in</td></tr></tbody></table></td><td>x</td></tr></tbody></table>',
    ),
    "text/html",
  );
  const outer = doc.querySelector("table");
  assert.deepEqual(
    [...outer.querySelectorAll("tr")]
      .filter((row) => row.closest("table") === outer)
      .map((row) => row.children.length),
    [2, 2],
  );
  assert.equal(doc.querySelectorAll("table table td").length, 1);
});

test("a heading with nothing to read is dropped from a Google Docs paste", () => {
  const drop = (html) => dropEmptyPastedHeadings(html, new DOMParser());
  const docs = (inner) => `<b style="font-weight:normal;" id="docs-internal-guid-1">${inner}</b>`;
  assert.equal(
    drop(docs("<h1>Title</h1><hr><h2><span></span></h2><h2> </h2><h2>Next</h2><p></p>")),
    docs("<h1>Title</h1><hr><h2>Next</h2><p></p>"),
  );
  const image = docs('<h2><img src="x.png"></h2>');
  assert.equal(drop(image), image);
  // An empty heading in any other copy, a Page's included, is kept.
  assert.equal(drop("<p>a</p><h2></h2>"), "<p>a</p><h2></h2>");
});

test("spans stay inside their row group, fill ragged rows, and are bounded", () => {
  const grid = (html) => {
    const doc = new DOMParser().parseFromString(
      squarePastedTables(html, new DOMParser()),
      "text/html",
    );
    return [...doc.querySelectorAll("tr")].map((row) =>
      [...row.children].map((cell) => `${cell.tagName === "TH" ? "#" : ""}${cell.textContent}`),
    );
  };
  // A header cell's rowspan stops at the end of thead.
  assert.deepEqual(
    grid(
      '<table><thead><tr><th rowspan="2">h</th><th>i</th></tr></thead>' +
        "<tbody><tr><td>a</td><td>b</td></tr></tbody></table>",
    ),
    [
      ["#h", "#i"],
      ["a", "b"],
    ],
  );
  // A short row still gets a cell under a tall last column, and the gap before it.
  assert.deepEqual(
    grid(
      '<table><tbody><tr><td>a</td><td>b</td><td rowspan="2">tall</td></tr><tr><td>c</td></tr></tbody></table>',
    ),
    [
      ["a", "b", "tall"],
      ["c", "", ""],
    ],
  );
  // A leading zero is still a span; zero, a negative and a word are one cell.
  assert.deepEqual(
    grid(
      '<table><tbody><tr><td colspan="02">w</td></tr><tr><td colspan="0">x</td><td colspan="-3">y</td></tr><tr><td colspan="many">z</td><td>q</td></tr></tbody></table>',
    ),
    [
      ["w", ""],
      ["x", "y"],
      ["z", "q"],
    ],
  );
  // One cell spans at most a hundred positions, and one table gains at most ten thousand cells.
  assert.equal(
    grid('<table><tbody><tr><td colspan="5000">w</td></tr></tbody></table>')[0].length,
    100,
  );
  const wide = '<td colspan="100" rowspan="100">w</td>'.repeat(20);
  const rows = grid(`<table><tbody>${`<tr>${wide}</tr>`.repeat(20)}</tbody></table>`);
  assert.ok(rows.flat().length <= 10_000 + 400);
});
