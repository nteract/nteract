import test from "node:test";
import assert from "node:assert/strict";
import MarkdownIt from "markdown-it";

const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
const bestCpuMs = (run) => {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const start = cpuMs();
    run();
    best = Math.min(best, cpuMs() - start);
  }
  return best;
};
const calibrationMd = new MarkdownIt("commonmark", { html: false, linkify: false }).enable([
  "table",
  "strikethrough",
]);
const calibrationSource =
  "- An item with *emphasis*, **strong**, `code` and [a link](https://example.org).\n".repeat(2500);
let calibrationCpuMs;
const linearUnitMs = () =>
  (calibrationCpuMs ??= Math.max(
    bestCpuMs(() => calibrationMd.parse(calibrationSource, {})),
    5,
  ));
import * as A from "@automerge/automerge";
import { decode, Code } from "./wordgard-doc.ts";
import { readKind, readDescendants, readText, readVisibleText } from "./native-read.ts";
import {
  MATH_SYNTAX,
  exportMarkdown,
  pageSpans,
  parseAgentMarkdown,
  parseMarkdown,
  richDoc,
  setRichMarkdown,
  unsupportedMarkdown,
} from "./richtext.ts";
import { comment } from "./comments-test-support.mjs";
import { commentMarkdown, markdownCommentSpans } from "./comment-content.ts";
import {
  applyPageOperation,
  createPageData,
  initializePage,
  orderedBlockIds,
  projectPage,
} from "./page.ts";
import { nodeAddresses } from "./addresses.ts";
import { currentForm } from "./richtext-test-support.mjs";

// An agent comment that rendered as one opaque monospace block. Its prose
// mentions two dollar amounts, which the import gate read as inline math.
const BODY = [
  'Diagnosis (agent): your lines above are joined by line breaks inside one paragraph, not separate paragraphs. The Markdown export shows `\\` at each line end, which is a hard break. That explains both effects: `## ` only fires at the start of a paragraph, and "Heading 1" converts the whole paragraph because it\'s all one paragraph.',
  "",
  "In progress, one PR:",
  "- Find out whether you pressed Shift+Enter or whether plain Enter is making line breaks somewhere (that would be a bug).",
  "- `## ` after a line break splits the paragraph there and makes just that line a heading. Same for `- `, `1. `, `> ` and task items.",
  "- Block commands on one line of a multi-line paragraph convert just that line.",
  '- Typing `` `code` `` makes inline code. No auto-math, so "$30 and $25" stays as text.',
].join("\n");

// Native content as stored: parsed Markdown after the Automerge span round trip.
const nativeDoc = (markdown) => decode(pageSpans(parseMarkdown(markdown))).doc;
const kinds = (doc) => {
  const names = [];
  readDescendants(doc, (node) => {
    names.push(readKind(node));
  });
  return names;
};
const codeText = (doc) => {
  const values = [];
  readDescendants(doc, (node) => {
    if (node.isText && node.marks.some((mark) => mark.type === Code.type)) values.push(node.param);
  });
  return values;
};

function assertDiagnosisStructure(doc) {
  assert.ok(!kinds(doc).includes("raw"), "the body is native rich text, not opaque source");
  assert.ok(!kinds(doc).includes("code-block"), "no inline code span opens a code block");
  assert.deepEqual(doc.content.map(readKind), ["paragraph", "paragraph", "bullet-list"]);
  assert.equal(doc.content[2].content.length, 4);
  assert.deepEqual(codeText(doc), ["\\", "## ", "## ", "- ", "1. ", "> ", "`code`"]);
  assert.match(readText(doc.content[2].content[3]), /"\$30 and \$25" stays as text\.$/);
}

test("the agent diagnosis comment body imports as paragraphs, a list and inline code", () => {
  assertDiagnosisStructure(parseMarkdown(BODY));
});

test("the diagnosis body's Markdown export reimports to the same document", () => {
  const doc = parseMarkdown(BODY);
  const markdown = exportMarkdown(doc);
  assert.ok(parseMarkdown(markdown).eq(doc));
  assert.equal(exportMarkdown(parseMarkdown(markdown)), markdown);
});

test("manage_page_comment add with body_format markdown stores the diagnosis as native rich text", () => {
  const page = A.change(
    A.from({
      page_id: "comments",
      title: "Test",
      blocks: { one: { markdown: "A passage", position: "a0" } },
    }),
    currentForm,
  );
  const { comments, result: ids } = comment(
    page,
    A.from({ threads: {} }),
    {
      action: "add",
      block_id: "one",
      selected_text: "passage",
      body: BODY,
      body_format: "markdown",
    },
    { principal: "fixture", displayName: "Agent", driver: "MCP" },
  );
  const message = comments.threads[ids.thread_id].messages[ids.message_id];
  const stored = richDoc(message);
  assertDiagnosisStructure(stored);
  assert.ok(decode(markdownCommentSpans(BODY)).doc.eq(stored));
  // The Markdown projection reimports to the stored native content.
  assert.ok(decode(markdownCommentSpans(commentMarkdown(message))).doc.eq(stored));
});

test("create_page and replace_nodes store the diagnosis as native rich text", () => {
  let doc = A.change(A.from(createPageData({ pageId: "page_fixture", title: "Test" })), (d) =>
    initializePage(d, BODY),
  );
  const id = orderedBlockIds(doc)[0];
  assertDiagnosisStructure(richDoc(doc.blocks[id]));
  doc = A.change(doc, (d) => setRichMarkdown(d, id, "Placeholder"));
  doc = A.change(doc, (d) =>
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [{ op: "replace_nodes", node_id: nodeAddresses(doc, id)[0], markdown: BODY }],
      },
    }),
  );
  assertDiagnosisStructure(richDoc(doc.blocks[id]));
  const projected = projectPage(doc).blocks[0].markdown;
  assert.ok(nativeDoc(projected).eq(richDoc(doc.blocks[id])));
});

// Dollar signs in prose are currency unless they delimit math: an opening `$`
// is followed by a non-space, and a closing `$` follows a non-space and is not
// followed by a digit.
for (const [label, source] of [
  ["two prices in one line", "No auto-math, so $30 and $25 stay as text."],
  ["a million-dollar idea", "That's a $1,000,000 idea."],
  ["a price range", "Budget $5-$10 per seat."],
  ["prices separated by spaces", "Between $5 and $10."],
  ["a trailing dollar sign", "It costs 30 $ or 25 $."],
  ["scale-suffix range", "Projected $10M–$20M over five years."],
  ["trailing currency year suffix", "Buildout AV is $1.516B (2025$) and $3.25B later."],
  ["trailing year-$ at end of block", "Buildout AV in 2025$"],
  ["trailing year-$ with closing punctuation", "Ref {2025$}, (2025$), 2025$; 2025$: 2025$! 2025$?"],
  ["bn and mm currency suffixes", "Raised $2.4bn and $1.2mm across funds."],
  ["percent-adjacent currency", "Save $50% off, $60 later."],
]) {
  test(`currency is prose: ${label}`, () => {
    const doc = parseMarkdown(source);
    assert.deepEqual(kinds(doc), ["paragraph", "text"]);
    assert.equal(readText(doc), source);
    assert.equal(exportMarkdown(doc), source);
  });
}

test("currency with bold emphasis and trailing year-$ does not open inline math (T25)", () => {
  const table = [
    "| Metric | Timeline |",
    "| --- | --- |",
    "| **Assessed-Value (AV) Timeline** | **$1.516B** buildout AV (2025$); **$3.25B** by Yr 20 (FY 2045-46); **$7.48B** by Yr 50 (FY 2075-76) |",
  ].join("\n");
  assert.equal(unsupportedMarkdown(table), null);
  const doc = parseAgentMarkdown(table);
  assert.ok(!kinds(doc).includes("inline-math"), "currency table row must not produce inline-math");
  assert.ok(
    readText(doc).includes(
      "$1.516B buildout AV (2025$); $3.25B by Yr 20 (FY 2045-46); $7.48B by Yr 50 (FY 2075-76)",
    ),
    "bold delimiters must not be swallowed into literal text",
  );
  assert.ok(!readText(doc).includes("**"), "no raw ** left in visible text");
  assert.ok(parseAgentMarkdown(exportMarkdown(doc)).eq(doc));

  for (const prose of [
    "Between **$10** and **$20** per seat.",
    "Totals (**$1.516B** in 2025$) rose to **$3.25B**.",
    "**$1.516B**(2025$) and **$3.25B**.",
    "Cost ($10M) vs ($20M).",
    "*$1.2M* in Year 1 (2025$) and *$2.4M* in Year 2.",
    "~~$500K~~ **$750K** (2025$).",
    "Measured in 2025$, costs rose from $10M to $15M.",
    "$1.5B's buildout (2025$) and $1.5B\u2019s value.",
    '"$10M" in Year 1 and "$20M" in Year 2.',
    "Bracketed [2025$] and [$10M] stay prose.",
  ]) {
    assert.equal(unsupportedMarkdown(prose), null, prose);
    const parsed = parseAgentMarkdown(prose);
    assert.ok(!kinds(parsed).includes("inline-math"), prose);
    assert.ok(!readText(parsed).includes("**"), prose);
    assert.ok(parseAgentMarkdown(exportMarkdown(parsed)).eq(parsed), prose);
  }
});

test("trailing currency year-$ and bold currency preserve neighbouring inline math", () => {
  for (const mixed of [
    "Buildout AV (2025$) grows at $r = 0.04$.",
    "Measured in 2025$, growth is ($x$).",
    "(2025$) and ($x$)",
    "Total **$3.25B** by Yr 20 ($r = 0.04$).",
    "Cost ($10) and ($x$ per unit).",
  ]) {
    assert.equal(unsupportedMarkdown(mixed), null, mixed);
    const doc = parseAgentMarkdown(mixed);
    assert.ok(kinds(doc).includes("inline-math"), mixed);
    assert.ok(parseAgentMarkdown(exportMarkdown(doc)).eq(doc), mixed);
  }
});

for (const [source, expected] of [
  ["The value is $x + 1$.", "inline-math"],
  ["$2k + 1$", "inline-math"],
  ["$2m - 1$", "inline-math"],
  ["$2b + c$", "inline-math"],
  ["$3t^2$", "inline-math"],
  ["$2 * 3$", "inline-math"],
  ["$1, 2, 3$", "inline-math"],
  ["$50\\%$", "inline-math"],
  ["$(2025)$", "inline-math"],
  ["$100\\text{ m}$", "inline-math"],
  ["$`10M to 20M`$", "inline-math"],
  ["$`2b x`$", "inline-math"],
  ["$$\n\\frac{a}{b}\n$$", "display-math"],
  ["$$\na = 1\n\nb = 2\n$$", "display-math"],
  ["$$x^2$$", "display-math"],
  ["```math\n\\frac{a}{b}\n\ny\n```", "display-math"],
  ["\\begin{aligned}\nx &= 2 \\\\\nd &= 32\n\\end{aligned}", "display-math"],
  ["\\begin{aligned}\nx &= 2 \\\\\n\nd &= 32\n\\end{aligned}", "display-math"],
  [
    "\\begin{aligned}\n\\begin{aligned}\nx &= 1\n\\end{aligned} \\\\\ny &= 2\n\\end{aligned}",
    "display-math",
  ],
  ["\\[\n\\frac{a}{b}\n\\]", "display-math"],
  ["\\[\na = 1\n\nb = 2\n\\]", "display-math"],
  ["$`x^2`$2", "inline-math"],
  ["$a$$b$", "inline-math"],
  ["It costs $5 ($x$ per unit).", "inline-math"],
  ["Price \\$5, $x$", "inline-math"],
  ["I spent $5 and $10 to test $x^2$.", "inline-math"],
]) {
  test("equation round trip: " + source, () => {
    const doc = parseAgentMarkdown(source);
    assert.ok(kinds(doc).includes(expected));
    assert.ok(parseAgentMarkdown(exportMarkdown(doc)).eq(doc));
  });
}

test("equations preserve neighbouring currency, normalize prose formatting, and refuse linked math", () => {
  const mixed = parseAgentMarkdown("It costs $5 ($x$ per unit).");
  assert.equal(mixed.firstChild.firstChild.param, "It costs $5 (");
  assert.equal(mixed.firstChild.content[1].param, "x");
  assert.equal(unsupportedMarkdown("**$x$**"), null);
  assert.equal(unsupportedMarkdown("[$x$](https://example.com)")?.construct, "wrapped-math");
  const boldMath = parseAgentMarkdown("**Key path ($A \\to B$):**");
  assert.equal(boldMath.firstChild.content.length, 3);
  assert.equal(boldMath.firstChild.content[0].param, "Key path (");
  assert.equal(boldMath.firstChild.content[1].param, "A \\to B");
  assert.equal(boldMath.firstChild.content[2].param, "):");
  const exported = exportMarkdown(boldMath);
  assert.equal(exported, "**Key path (**$A \\to B$**):**");
  assert.ok(parseAgentMarkdown(exported).eq(boldMath));
  assert.doesNotThrow(() => parseMarkdown("$a`b$<b>`"));
});

test("GFM/Jupyter display math rules handle blank lines, unclosed fences, and mixed prose safely", () => {
  // Blank lines inside $$...$$ export cleanly as $$...$$ and round-trip.
  const blankInside = parseAgentMarkdown("$$\na = 1\n\nb = 2\n$$");
  assert.equal(exportMarkdown(blankInside), "$$\na = 1\n\nb = 2\n$$");

  // Unclosed $$ never swallows subsequent paragraphs.
  const unclosed = parseMarkdown("$$\na = 1\n\nb = 2");
  assert.ok(!kinds(unclosed).includes("display-math"));

  // Blank-only $$ stays literal.
  const blankOnly = parseMarkdown("$$\n\n$$");
  assert.ok(!kinds(blankOnly).includes("display-math"));

  // Mixed prose around bare TeX or \[...\] stays a paragraph.
  for (const prose of [
    "Before \\begin{align}x &= y\\end{align} after",
    "Before \\[ x \\] after",
    "\\[ x \\] trailing",
    "\\[view: daily\\]",
  ]) {
    const parsed = parseMarkdown(prose);
    assert.ok(!kinds(parsed).includes("display-math"), prose);
  }

  // A `$$` line inside a fenced code block never terminates an earlier unclosed `$$`.
  const codeFenceNotCloser = parseAgentMarkdown("$$\na\n```\n$$\n```\nc");
  assert.ok(!kinds(codeFenceNotCloser).includes("display-math"));
  assert.ok(kinds(codeFenceNotCloser).includes("code-block"));

  // Display math containing a `$$` line round-trips via a ```math fence.
  const dollarLine = parseAgentMarkdown("```math\nx\n$$\ny\n```");
  assert.ok(kinds(dollarLine).includes("display-math"));
  const exportedDollarLine = exportMarkdown(dollarLine);
  assert.match(exportedDollarLine, /^```math\n/);
  assert.equal(exportMarkdown(parseAgentMarkdown(exportedDollarLine)), exportedDollarLine);

  // Empty ```math fence imports as an empty display-math block and round-trips.
  const emptyMath = parseAgentMarkdown("```math\n```");
  assert.ok(kinds(emptyMath).includes("display-math"));
  assert.equal(exportMarkdown(emptyMath), "```math\n```");

  // Unclosed Jupyter `\[` or `\begin{aligned}` with blank lines never swallows following prose,
  // and a closer inside a fenced code block cannot close an earlier opener.
  for (const unclosedJupyter of [
    "\\[\na = 1\n\nb = 2",
    "\\begin{aligned}\nx &= 1\n\nFollowing prose",
    "\\[\na\n```\n\\]\n```\nc",
    "\\begin{aligned}\nx &= 1\n```\n\\end{aligned}\n```\nc",
    "\\[\n\n\\]",
    "\\[\nx\n\\]\ntrailing prose",
    "\\begin{aligned}\nx &= 1\n\\end{aligned}\ntrailing prose",
  ]) {
    const parsed = parseMarkdown(unclosedJupyter);
    assert.ok(!kinds(parsed).includes("display-math"), unclosedJupyter);
  }

  // Adversarial unclosed `\[` / `\begin{aligned}` runs (with and without trailing code fence) stay linear.
  const jupyterCpu = bestCpuMs(() => {
    parseMarkdown("\\[\n".repeat(2000));
    parseMarkdown("\\begin{aligned}\n".repeat(2000));
    parseMarkdown("\\[\nx\n\n".repeat(1000) + "```\n\\]\n```");
  });
  const jupyterBudget = 12 * linearUnitMs();
  assert.ok(
    jupyterCpu < jupyterBudget,
    `unclosed Jupyter openers: ${jupyterCpu.toFixed(1)} ms CPU, budget ${jupyterBudget.toFixed(1)} ms (calibration ${linearUnitMs().toFixed(1)} ms)`,
  );
});

test("display math finds its closing delimiter in the current Markdown block", () => {
  const quoted = parseAgentMarkdown("$$\nx\n$$\n\n> $$\n> y\n> $$");
  assert.deepEqual(quoted.content.map(readKind), ["display-math", "blockquote"]);
  assert.deepEqual(quoted.content[1].content.map(readKind), ["display-math"]);
  assert.equal(readText(quoted.content[1].content[0]), "y");

  const afterCode = parseMarkdown("    ~~~\n\n$$\nx\n$$");
  assert.deepEqual(afterCode.content.map(readKind), ["code-block", "display-math"]);
  assert.equal(readText(afterCode.content[1]), "x");
});

test("TeX lines that resemble Markdown fences survive export and import", () => {
  for (const line of ["~~~", "```"]) {
    const tex = "x\n" + line + "\ny";
    const exported = exportMarkdown(parseAgentMarkdown("````math\n" + tex + "\n````"));
    const imported = parseAgentMarkdown(exported);
    assert.deepEqual(imported.content.map(readKind), ["display-math"]);
    assert.equal(readVisibleText(imported.content[0]), tex);
  }
});

// The math gate runs on every agent write. Unclosed delimiters followed by
// long runs of spaces and dollars must not backtrack quadratically.
test("the math gate stays linear on unclosed delimiters", () => {
  const sources = [
    `$a${" a".repeat(100000)} `,
    `$$${" a $".repeat(100000)}`,
    "$ ".repeat(100000),
    `$a${" ".repeat(200000)}$`,
  ];
  const cpu = bestCpuMs(() => {
    for (const source of sources) parseMarkdown(source);
  });
  const budget = 30 * linearUnitMs();
  assert.ok(
    cpu < budget,
    `unclosed delimiters: ${cpu.toFixed(1)} ms CPU, budget ${budget.toFixed(1)} ms (calibration ${linearUnitMs().toFixed(1)} ms)`,
  );
});

test("the math pattern stays linear on runs of line breaks and spaces", () => {
  const sources = [
    "\r".repeat(200000),
    "\n".repeat(200000),
    `${"\r\n \t\v\f".repeat(40000)}x`,
    `$a${" \r".repeat(100000)}`,
    `$$${"\r$".repeat(100000)}`,
    `${"\r\u00a0\ufeff\u3000".repeat(50000)}x`,
    `${"\n\u2028".repeat(100000)}x`,
    `${"\u2029 \u3000".repeat(70000)}x`,
  ];
  const cpu = bestCpuMs(() => {
    for (const source of sources) MATH_SYNTAX.test(source);
  });
  const budget = 15 * linearUnitMs();
  assert.ok(
    cpu < budget,
    `line breaks and spaces: ${cpu.toFixed(1)} ms CPU, budget ${budget.toFixed(1)} ms (calibration ${linearUnitMs().toFixed(1)} ms)`,
  );
});

// CommonMark code spans: backslashes are literal, a run of N backticks closes
// only on another run of N, and one leading and trailing space is stripped
// when both are present. None of them opens a block-level fence.
for (const [label, source, code] of [
  ["backslash is literal", "Ends with `\\` here.", ["\\"]],
  ["backslash before the closing backtick", "Path `C:\\` and more `text`.", ["C:\\", "text"]],
  ["double backticks wrap a backtick span", "Typing `` `code` `` works.", ["`code`"]],
  ["double backticks without padding", "A ``x`y`` span.", ["x`y"]],
  ["trailing space is content", "Type `## ` first.", ["## "]],
  ["only-space content is kept", "A `  ` gap.", ["  "]],
  ["triple backticks inline", "Inline ```fence``` text.", ["fence"]],
  ["list markers as code", "Same for `- `, `1. `, `> `.", ["- ", "1. ", "> "]],
]) {
  test(`inline code span: ${label}`, () => {
    const doc = parseMarkdown(source);
    assert.deepEqual(doc.content.map(readKind), ["paragraph"]);
    assert.deepEqual(codeText(doc), code);
    assert.ok(parseMarkdown(exportMarkdown(doc)).eq(doc), exportMarkdown(doc));
  });
}

test("an inline code span on one line never opens a fence for later lines", () => {
  const source = "First `` ` `` line\n\n- `\\`\n- `` `code` ``\n\nLast paragraph";
  const doc = parseMarkdown(source);
  assert.deepEqual(doc.content.map(readKind), ["paragraph", "bullet-list", "paragraph"]);
  assert.deepEqual(codeText(doc), ["`", "\\", "`code`"]);
  assert.ok(parseMarkdown(exportMarkdown(doc)).eq(doc));
});
