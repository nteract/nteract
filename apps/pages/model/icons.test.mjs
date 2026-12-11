import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { projectReadContent } from "./read-content.ts";
import { documentFeatures } from "./schema-features.ts";
import { parseAgentMarkdown, parseMarkdown } from "./markdown-import.ts";
import { scanMarkdown } from "./markdown-scan.ts";
import { treeMarkdown as serializeMarkdown } from "./markdown-serializer.ts";
import { decode, encode } from "./wordgard-doc.ts";

const PAGE = "77777777-7777-4777-8777-777777777777";
const make = (markdown = "") =>
  A.change(A.from(createPageData({ pageId: PAGE, title: "Icons" })), (d) =>
    initializePage(d, markdown),
  );

test("inline icons round-trip through Markdown, Wordgard, and Automerge spans", () => {
  const source = [
    'Status: <Icon name="check-circle-2" color="success" /> Live, <Icon color="warning" name=\'alert-triangle\' /> Partial, <Icon name="database"/> SQL.',
    "",
    "| Check | Result |",
    "| --- | --- |",
    '| Auth | <Icon name="shield-check" color="success" /> Passed |',
    '| Sync | <Icon name="x-circle" color="destructive" /> Failed |',
  ].join("\n");

  const parsed = parseAgentMarkdown(source);
  const spans = encode(parsed);
  const decoded = decode(spans);
  assert.equal(decoded.lossy, false);
  const serialized = serializeMarkdown(decoded.doc);
  assert.equal(
    serialized,
    [
      'Status: <Icon name="circle-check" color="success" /> Live, <Icon name="triangle-alert" color="warning" /> Partial, <Icon name="database" /> SQL.',
      "",
      "| Check | Result |",
      "| --- | --- |",
      '| Auth | <Icon name="shield-check" color="success" /> Passed |',
      '| Sync | <Icon name="circle-x" color="destructive" /> Failed |',
    ].join("\n"),
  );
  // Second round-trip is identical.
  assert.equal(serializeMarkdown(decode(encode(parseAgentMarkdown(serialized))).doc), serialized);
});

test("leading bullet icons become list item markers and round-trip with set_node parity", () => {
  const md = [
    '- <Icon name="shield-check" color="success" /> Verified against production',
    '- <Icon name="alert-triangle" color="warning" /> Partial Q4 coverage',
    "- Standard bullet item",
  ].join("\n");

  let doc = make(md);
  assert.ok(documentFeatures(doc).includes("icons"), "stamps icons schema feature");

  const read1 = projectReadContent(doc, {});
  const listNode = read1.outline[0];
  assert.equal(listNode.type, "bullet-list");
  assert.equal(
    read1.blocks[0].markdown,
    [
      '- <Icon name="shield-check" color="success" /> Verified against production',
      '- <Icon name="triangle-alert" color="warning" /> Partial Q4 coverage',
      "- Standard bullet item",
    ].join("\n"),
  );

  // Reading individual list items reports node-entity icon & icon_color attrs.
  const itemIds = listNode.items.map((item) => item.node_id);
  assert.equal(itemIds.length, 3);
  const itemsRead = projectReadContent(doc, { node_ids: itemIds });
  assert.equal(itemsRead.nodes[0].icon, "shield-check");
  assert.equal(itemsRead.nodes[0].icon_color, "success");
  assert.equal(itemsRead.nodes[1].icon, "triangle-alert");
  assert.equal(itemsRead.nodes[1].icon_color, "warning");
  assert.equal(itemsRead.nodes[2].icon, undefined);

  // Node-entity set_node swaps a standard bullet to an icon marker without touching text.
  doc = A.change(doc, (d) =>
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "set_node",
            node_id: itemIds[2],
            attrs: { icon: "info", icon_color: "info" },
          },
        ],
      },
    }),
  );
  const afterSet = projectReadContent(doc, { node_ids: [itemIds[2]] });
  assert.equal(afterSet.nodes[0].icon, "info");
  assert.equal(afterSet.nodes[0].icon_color, "info");
  assert.equal(
    afterSet.nodes[0].markdown,
    '- <Icon name="info" color="info" /> Standard bullet item',
  );

  // Clearing icon via set_node also clears icon_color and restores a standard bullet.
  doc = A.change(doc, (d) =>
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "set_node",
            node_id: itemIds[0],
            attrs: { icon: null },
          },
        ],
      },
    }),
  );
  const afterClear = projectReadContent(doc, { node_ids: [itemIds[0]] });
  assert.equal(afterClear.nodes[0].icon, undefined);
  assert.equal(afterClear.nodes[0].icon_color, undefined);
  assert.equal(afterClear.nodes[0].markdown, "- Verified against production");
});

test("set_node stamps the icons feature when adding an icon to a baseline bullet list", () => {
  let doc = make("- Plain item");
  assert.ok(!documentFeatures(doc).includes("icons"));
  const listNode = projectReadContent(doc, {}).outline[0];
  doc = A.change(doc, (d) =>
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [
          { op: "set_node", node_id: listNode.items[0].node_id, attrs: { icon: "database" } },
        ],
      },
    }),
  );
  assert.ok(documentFeatures(doc).includes("icons"));
  assert.equal(orderedBlockIds(doc).length, 1);
});

test("invalid icon names, colors, props, wrapped icons, and disallowed tags are refused on agent writes", () => {
  assert.throws(
    () => parseAgentMarkdown('Bad <Icon name="totally-fake-icon" /> here.'),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "invalid-icon",
  );
  assert.throws(
    () => parseAgentMarkdown('Bad <Icon name="info" color="purple" /> here.'),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "invalid-icon",
  );
  assert.throws(
    () => parseAgentMarkdown('Bad <Icon name="info" size="16" /> here.'),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "invalid-icon",
  );
  assert.throws(
    () => parseAgentMarkdown('Bad <Icon color="info" /> here.'),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "invalid-icon",
  );
  assert.throws(
    () => parseAgentMarkdown('**<Icon name="info" />**'),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "wrapped-icon",
  );
  assert.throws(
    () => parseAgentMarkdown('[<Icon name="info" />](https://example.com)'),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "wrapped-icon",
  );
  // Disallowed HTML/JSX tags still fail as html and list the allowlisted components.
  assert.throws(
    () => parseAgentMarkdown("<Badge>New</Badge>"),
    (err) =>
      err.code === "unsupported_markdown" &&
      err.details.unsupported.construct === "html" &&
      err.message.includes("<Icon") &&
      err.message.includes("<mark"),
  );
  assert.throws(
    () => parseAgentMarkdown("<Icon></Icon>"),
    (err) => err.code === "unsupported_markdown" && err.details.unsupported.construct === "html",
  );
  assert.throws(
    () => parseAgentMarkdown("<Icon/>"),
    (err) =>
      err.code === "unsupported_markdown" && err.details.unsupported.construct === "invalid-icon",
  );
  // Comment-body scans (includeMath: true) still refuse <Icon /> as html since comments disable icons.
  assert.equal(
    scanMarkdown('Check <Icon name="info" />', null, { includeMath: true }).found[0]?.construct,
    "html",
  );
  // Code spans keep <Icon ... /> as literal code.
  assert.equal(
    serializeMarkdown(parseAgentMarkdown('Use `<Icon name="info" />` in prose.')),
    'Use `<Icon name="info" />` in prose.',
  );
  // Lossy human import keeps invalid icon syntax as literal text without throwing.
  const literal = serializeMarkdown(parseMarkdown('Literal <Icon name="not-real" /> text.'));
  assert.equal(literal, 'Literal \\<Icon name="not-real" /> text.');

  // Escaping `<` keeps literal `<Icon ... />` text intact across round-trips on agent writes.
  const escapedSource = 'Show \\<Icon name="database" /> and \\<Icon name="not-real" /> literally.';
  const escaped = parseAgentMarkdown(escapedSource);
  assert.equal(serializeMarkdown(escaped), escapedSource);
  assert.equal(serializeMarkdown(parseAgentMarkdown(serializeMarkdown(escaped))), escapedSource);
});

test("set_node refuses invalid icon names and icon_color without an icon", () => {
  const doc = make("- Plain item");
  const itemId = projectReadContent(doc, {}).outline[0].items[0].node_id;
  assert.throws(
    () =>
      A.change(A.clone(doc), (d) =>
        applyPageOperation(d, {
          operation: "edit_page",
          arguments: {
            operations: [{ op: "set_node", node_id: itemId, attrs: { icon: "not-real" } }],
          },
        }),
      ),
    /curated Lucide/,
  );
  assert.throws(
    () =>
      A.change(A.clone(doc), (d) =>
        applyPageOperation(d, {
          operation: "edit_page",
          arguments: {
            operations: [{ op: "set_node", node_id: itemId, attrs: { icon_color: "success" } }],
          },
        }),
      ),
    /icon_color requires an icon/,
  );
});

test("wordgard-doc decodes orphan icon_color and unknown list-item icons tolerantly without losing prose", () => {
  const S = (v) => new A.ImmutableString(v);
  const orphanColor = [
    {
      type: "block",
      value: { type: S("unordered-list-item"), parents: [], attrs: { icon_color: S("warning") } },
    },
    { type: "text", value: "Still readable after concurrent clear" },
  ];
  const decodedOrphan = decode(orphanColor);
  assert.equal(decodedOrphan.lossy, false);
  assert.equal(serializeMarkdown(decodedOrphan.doc), "- Still readable after concurrent clear");

  const newerCatalog = [
    {
      type: "block",
      value: {
        type: S("unordered-list-item"),
        parents: [],
        attrs: { icon: S("future-icon-2027"), icon_color: S("success") },
      },
    },
    { type: "text", value: "Newer build icon degrades to bullet" },
  ];
  const decodedNewer = decode(newerCatalog);
  assert.equal(decodedNewer.lossy, false);
  assert.equal(serializeMarkdown(decodedNewer.doc), "- Newer build icon degrades to bullet");
});
