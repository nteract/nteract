import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { componentFormattingWarning } from "./component-formatting-warning.ts";
import { markdownCommentSpans } from "./comment-content.ts";
import { unsupportedMarkdown } from "./markdown-scan.ts";
import { exportMarkdown, parseAgentMarkdown } from "./richtext.ts";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { nodeAddresses } from "./addresses.ts";
import { listItemsInBlock } from "./list-items.ts";
import { projectReadContent } from "./read-content.ts";

test("componentFormattingWarning stays silent for plain and losslessly mapped component wrappers", () => {
  for (const markdown of [
    "",
    "Plain prose with **bold** and *italic*",
    '<Stat channel="demo.count" />',
    '**<Stat channel="demo.count" />**',
    '**Before __<Stat channel="demo.count" />__ after**',
    '<span data-text-color="green"><Stat channel="demo.count" /></span>',
    '<span data-text-color="gray" data-variant="light"><Text channel="demo.team" /></span>',
    '**<span data-text-color="purple"><Text channel="demo.status" /></span>**',
    '<span data-text-color="blue"><Sparkline source="runs" column="pass" /></span>',
    '<span data-text-color="green">Status: <Stat channel="demo.count" color="destructive" /></span>',
    '`*<Stat channel="demo.count" />*`',
    'Note[^n]\n\n[^n]: two words\n    *<Stat channel="demo.count" />*',
  ]) {
    assert.equal(componentFormattingWarning(markdown), null, markdown);
  }
  assert.equal(componentFormattingWarning(undefined), null);
});

test("componentFormattingWarning reports dropped formatting and mapped attributes", () => {
  const warning = componentFormattingWarning(
    [
      '*<Stat channel="demo.count" />*',
      '***<Text channel="demo.status" />***',
      '<span data-text-color="green" data-variant="light"><Stat channel="demo.rate" /></span>',
      '**<Sparkline source="runs" column="pass" />**',
      '~~<mark data-color="yellow"><Stat channel="demo.score" /></mark>~~',
      '<span data-text-color="red"><User id="user:kilo:ada" /></span>',
    ].join("\n\n"),
  );
  assert.ok(warning);
  assert.equal(warning.code, "component_formatting_normalized");
  assert.equal(warning.components_truncated, undefined);
  assert.deepEqual(warning.components, [
    {
      component: "Stat",
      markup: '<Stat channel="demo.count" />',
      dropped: ["italic"],
    },
    {
      component: "Text",
      markup: '<Text channel="demo.status" />',
      dropped: ["italic"],
      mapped: ['weight="bold"'],
    },
    {
      component: "Stat",
      markup: '<Stat channel="demo.rate" />',
      dropped: ["light color variant"],
      mapped: ['color="success"'],
    },
    {
      component: "Sparkline",
      markup: '<Sparkline source="runs" column="pass" />',
      dropped: ["bold"],
    },
    {
      component: "Stat",
      markup: '<Stat channel="demo.score" />',
      dropped: ["strikethrough", "highlight"],
    },
    {
      component: "User",
      markup: '<User id="user:kilo:ada" />',
      dropped: ["text color"],
    },
  ]);
  assert.match(warning.suggested_action, /weight="bold"/);
});

test("componentFormattingWarning caps component count and markup preview length", () => {
  const longTag =
    '<Stat source="runs" column="pass" where="region=north-america-east-production-cluster" format="percent" />';
  const longWarn = componentFormattingWarning(`*${longTag}*`);
  assert.ok(longWarn);
  assert.equal(longWarn.components[0].markup.length, 81);
  assert.ok(longWarn.components[0].markup.endsWith("…"));

  // A surrogate pair straddling index 80 must back up one UTF-16 code unit so
  // serialized receipts stay valid UTF-8 JSON for Rust serde_json.
  const surrogateTag = `${'<Stat source="runs" column="pass" where="region='.padEnd(79, "a")}🟩" />`;
  const surrogateWarn = componentFormattingWarning(`*${surrogateTag}*`);
  assert.ok(surrogateWarn);
  const preview = surrogateWarn.components[0].markup;
  assert.equal(preview.isWellFormed(), true);
  assert.equal(preview.length, 80);
  assert.ok(preview.endsWith("…"));
  assert.doesNotMatch(JSON.stringify(surrogateWarn), /\\ud[89ab][0-9a-f]{2}/i);

  const many = Array.from({ length: 40 }, (_, i) => `*<Stat channel="c.${i}" />*`).join(" ");
  const capped = componentFormattingWarning(many);
  assert.ok(capped);
  assert.equal(capped.components.length, 32);
  assert.equal(capped.components_truncated, true);
});

test("insert_markdown and replace_nodes carry component_formatting_normalized warnings in receipts", () => {
  let doc = A.change(A.from(createPageData({ pageId: "p", title: "Demo" })), (draft) =>
    initializePage(draft, "First paragraph"),
  );
  const [firstNodeId] = nodeAddresses(doc, orderedBlockIds(doc)[0]);

  let result;
  doc = A.change(doc, (draft) => {
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "insert_markdown",
            markdown: '***<Stat channel="demo.count" />***',
            after_node_id: firstNodeId,
          },
          {
            op: "replace_nodes",
            node_id: firstNodeId,
            markdown: '3. **<Sparkline source="runs" column="pass" />**',
          },
        ],
      },
    });
  });
  const [inserted, replaced] = result.edits;
  assert.equal(inserted.warnings?.length, 1);
  assert.equal(inserted.warnings[0].code, "component_formatting_normalized");
  assert.deepEqual(inserted.warnings[0].components, [
    {
      component: "Stat",
      markup: '<Stat channel="demo.count" />',
      dropped: ["italic"],
      mapped: ['weight="bold"'],
    },
  ]);
  assert.deepEqual(
    replaced.warnings?.map(({ code }) => code),
    ["list_numbers_reset", "component_formatting_normalized"],
  );
});

test("list-item insert_markdown carries component_formatting_normalized without list_numbers_reset", () => {
  let doc = A.change(A.from(createPageData({ pageId: "p-list", title: "List" })), (draft) =>
    initializePage(draft, "1. First\n2. Second"),
  );
  const firstItemId = listItemsInBlock(doc, orderedBlockIds(doc)[0]).items[0].id;
  assert.ok(firstItemId);

  let result;
  doc = A.change(doc, (draft) => {
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "insert_markdown",
            markdown: '4. *<Stat channel="demo.count" />*',
            after_node_id: firstItemId,
          },
        ],
      },
    });
  });
  assert.deepEqual(
    result.edits[0].warnings?.map(({ code }) => code),
    ["component_formatting_normalized"],
  );
  assert.deepEqual(result.edits[0].warnings[0].components, [
    {
      component: "Stat",
      markup: '<Stat channel="demo.count" />',
      dropped: ["italic"],
    },
  ]);
});

test("mixed formatting around components survives projectReadContent -> replace_nodes with text and marks intact", () => {
  for (const { name, input, expectedMarkdown } of [
    {
      name: "nested bold with inner italic tail",
      input: '**Before __<Stat channel="c" />__ *old* price**',
      expectedMarkdown: '**Before** <Stat channel="c" weight="bold" /> ***old* price**',
    },
    {
      name: "strikethrough with inner bold tail",
      input: '~~was <Stat channel="c" /> **old** price~~',
      expectedMarkdown: '~~was~~ <Stat channel="c" /> ~~**old** price~~',
    },
    {
      name: "bold punctuation inside strikethrough before word stays right-flanking",
      input: "**~~Note:~~**~~text~~",
      expectedMarkdown: "**~~Note:~~**~~text~~",
    },
    {
      name: "bold parens inside strikethrough before word stays right-flanking",
      input: "**~~(a)~~**~~b~~",
      expectedMarkdown: "**~~(a)~~**~~b~~",
    },
    {
      name: "CJK punctuation inside bold+strikethrough stays right-flanking",
      input: "**~~注意：~~**~~文字~~",
      expectedMarkdown: "**~~注意：~~**~~文字~~",
    },
  ]) {
    let doc = A.change(A.from(createPageData({ pageId: "p-rt", title: "Roundtrip" })), (draft) =>
      initializePage(draft, input),
    );
    const firstBlockId = orderedBlockIds(doc)[0];
    const [nodeId] = nodeAddresses(doc, firstBlockId);
    const read1 = projectReadContent(doc).blocks[0].markdown;
    assert.equal(read1, expectedMarkdown, `${name}: initial projection`);

    const spansBefore = A.spans(doc, ["blocks", firstBlockId]);
    const marksBefore = A.marks(doc, ["blocks", firstBlockId]).map(
      ({ start, end, name: markName, value }) => ({ start, end, name: markName, value }),
    );

    doc = A.change(doc, (draft) => {
      applyPageOperation(draft, {
        operation: "edit_page",
        arguments: {
          operations: [{ op: "replace_nodes", node_id: nodeId, markdown: read1 }],
        },
      });
    });

    const read2 = projectReadContent(doc).blocks[0].markdown;
    assert.equal(read2, expectedMarkdown, `${name}: write-back projection stays identical`);
    const replacedBlockId = orderedBlockIds(doc)[0];
    assert.deepEqual(
      A.spans(doc, ["blocks", replacedBlockId]),
      spansBefore,
      `${name}: visible text and component spans stay identical after replace_nodes`,
    );
    assert.deepEqual(
      A.marks(doc, ["blocks", replacedBlockId]).map(({ start, end, name: markName, value }) => ({
        start,
        end,
        name: markName,
        value,
      })),
      marksBefore,
      `${name}: marks stay identical after replace_nodes`,
    );
  }
});

test("crossing marks that must reopen expel leading whitespace before reopening", () => {
  let doc = A.change(A.from(createPageData({ pageId: "p-cross", title: "Cross" })), (draft) =>
    initializePage(draft, "ab price"),
  );
  const blockId = orderedBlockIds(doc)[0];
  const [nodeId] = nodeAddresses(doc, blockId);
  doc = A.change(doc, (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          { op: "format_match", node_id: nodeId, match_text: "ab", add: { em: true } },
          { op: "format_match", node_id: nodeId, match_text: "b price", add: { strong: true } },
        ],
      },
    });
  });
  const read1 = projectReadContent(doc).blocks[0].markdown;
  assert.equal(read1, "*a**b*** **price**");
  doc = A.change(doc, (draft) => {
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations: [{ op: "replace_nodes", node_id: nodeId, markdown: read1 }] },
    });
  });
  assert.equal(projectReadContent(doc).blocks[0].markdown, "*a**b*** **price**");
});

test("wrapped inline math in Page prose normalizes cleanly with warnings while links and comments still refuse", () => {
  assert.equal(componentFormattingWarning("Plain $x$ and $5 currency."), null);
  assert.equal(componentFormattingWarning("`**$x$**`"), null);

  const boldWarn = componentFormattingWarning("**$x$**");
  assert.ok(boldWarn);
  assert.equal(boldWarn.code, "component_formatting_normalized");
  assert.deepEqual(boldWarn.components, [{ component: "Math", markup: "$x$", dropped: ["bold"] }]);
  assert.match(boldWarn.suggested_action, /Inline math/);

  const keyPath = "**Key path ($A \\to B$):**";
  const keyPathWarn = componentFormattingWarning(keyPath);
  assert.ok(keyPathWarn);
  assert.deepEqual(keyPathWarn.components, [
    { component: "Math", markup: "$A \\to B$", dropped: ["bold"] },
  ]);

  const parsed = parseAgentMarkdown(keyPath);
  assert.equal(parsed.firstChild.content.length, 3);
  assert.equal(parsed.firstChild.content[0].param, "Key path (");
  assert.ok(parsed.firstChild.content[0].marks.some((mark) => mark.type.name === "Strong"));
  assert.equal(parsed.firstChild.content[1].type.name, "PagesInlineMath");
  assert.equal(parsed.firstChild.content[1].param, "A \\to B");
  assert.equal(parsed.firstChild.content[1].marks.length, 0);
  assert.equal(parsed.firstChild.content[2].param, "):");
  assert.ok(parsed.firstChild.content[2].marks.some((mark) => mark.type.name === "Strong"));

  const exported = exportMarkdown(parsed);
  assert.equal(exported, "**Key path (**$A \\to B$**):**");
  assert.ok(parseAgentMarkdown(exported).eq(parsed));

  let doc = A.change(A.from(createPageData({ pageId: "p-math", title: "Math" })), (draft) =>
    initializePage(draft, "Lead"),
  );
  const [firstNodeId] = nodeAddresses(doc, orderedBlockIds(doc)[0]);
  let result;
  doc = A.change(doc, (draft) => {
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "insert_markdown",
            markdown: keyPath,
            after_node_id: firstNodeId,
          },
        ],
      },
    });
  });
  assert.equal(result.edits[0].warnings?.length, 1);
  assert.equal(result.edits[0].warnings[0].code, "component_formatting_normalized");
  assert.deepEqual(result.edits[0].warnings[0].components, [
    { component: "Math", markup: "$A \\to B$", dropped: ["bold"] },
  ]);
  const insertedMarkdown = projectReadContent(doc)
    .blocks.map((block) => block.markdown)
    .join("\n\n");
  assert.equal(insertedMarkdown, "Lead\n\n**Key path (**$A \\to B$**):**");

  // Linked math and comments still refuse.
  assert.equal(unsupportedMarkdown("[$x$](https://example.com)")?.construct, "wrapped-math");
  assert.equal(unsupportedMarkdown("[**$x$**](https://example.com)")?.construct, "wrapped-math");
  assert.throws(
    () => markdownCommentSpans("**$x$**"),
    (error) =>
      error?.code === "unsupported_markdown" && error.details?.unsupported?.construct === "math",
  );
});
