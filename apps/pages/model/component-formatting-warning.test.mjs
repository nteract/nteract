import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { componentFormattingWarning } from "./component-formatting-warning.ts";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { nodeAddresses } from "./addresses.ts";
import { listItemsInBlock } from "./list-items.ts";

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
