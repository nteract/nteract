import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import {
  CALLOUT_DEFAULT_ICON,
  CALLOUT_TONES,
  calloutOpenTag,
  normalizeCalloutIcon,
  normalizeCalloutTone,
  parseCalloutOpenTag,
  resolvedCalloutIcon,
  validCalloutAttrs,
} from "./callout-catalog.ts";
import { applyPageOperation, createPageData, initializePage, orderedBlockIds } from "./page.ts";
import { blockMarkdown } from "./richtext-page.ts";
import { Paragraph, decode, encode } from "./wordgard-doc.ts";
const textPath = (id) => ["blocks", id, "richText"];
import { parseMarkdown } from "./markdown-import.ts";
import { exportMarkdown as treeMarkdown } from "./markdown-serializer.ts";
import { scanMarkdown } from "./markdown-scan.ts";
import { documentFeatures } from "./schema-features.ts";
import { projectReadContent } from "./read-content.ts";
import { validateRichSpans } from "./richtext-spans.ts";
import { pagePreview } from "./page-preview.ts";
import { Leaf } from "wordgard/doc";

function makePage(markdown) {
  let doc = A.from(createPageData({ pageId: "callout_test", title: "Callouts" }));
  doc = A.change(doc, (draft) => initializePage(draft, markdown));
  return doc;
}

function editPage(doc, operations) {
  return A.change(A.clone(doc), (draft) =>
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations } }),
  );
}

test("callout-catalog validates tones, icons, and opening tags", () => {
  for (const tone of CALLOUT_TONES) {
    assert.equal(normalizeCalloutTone(tone), tone);
    assert.equal(normalizeCalloutTone(`  ${tone.toUpperCase()} `), tone);
    assert.ok(CALLOUT_DEFAULT_ICON[tone]);
  }
  assert.equal(normalizeCalloutTone("purple"), null);
  assert.equal(normalizeCalloutIcon("flame"), "flame");
  assert.equal(normalizeCalloutIcon("none"), "none");
  assert.equal(normalizeCalloutIcon("not-a-real-icon"), null);
  assert.deepEqual(validCalloutAttrs({ tone: "neutral" }), {});
  assert.deepEqual(validCalloutAttrs({ tone: "warning", icon: "flame" }), {
    tone: "warning",
    icon: "flame",
  });
  assert.equal(validCalloutAttrs({ tone: "warning", extra: "1" }), null);
  assert.equal(resolvedCalloutIcon("warning"), "triangle-alert");
  assert.equal(resolvedCalloutIcon("warning", "flame"), "flame");
  assert.equal(resolvedCalloutIcon("warning", "none"), null);

  assert.equal(calloutOpenTag({}), "<Callout>");
  assert.equal(calloutOpenTag({ tone: "neutral" }), "<Callout>");
  assert.equal(calloutOpenTag({ tone: "warning" }), '<Callout tone="warning">');
  assert.equal(
    calloutOpenTag({ tone: "info", icon: "sparkles" }),
    '<Callout tone="info" icon="sparkles">',
  );
  assert.equal(calloutOpenTag({ icon: "none" }), '<Callout icon="none">');

  assert.deepEqual(parseCalloutOpenTag("<Callout>"), {});
  assert.deepEqual(parseCalloutOpenTag('<Callout tone="neutral">'), {});
  assert.deepEqual(parseCalloutOpenTag("<Callout icon='sparkles' tone='accent'>"), {
    tone: "accent",
    icon: "sparkles",
  });
  assert.deepEqual(parseCalloutOpenTag('<Callout icon="none">'), { icon: "none" });
  assert.equal(parseCalloutOpenTag("<Callout />"), null);
  assert.equal(parseCalloutOpenTag('<Callout tone="purple">'), null);
  assert.equal(parseCalloutOpenTag('<Callout icon="missing-icon">'), null);
  assert.equal(parseCalloutOpenTag('<Callout foo="bar">'), null);
  assert.equal(parseCalloutOpenTag('<Callout tone="info" tone="warning">'), null);
});

test("multi-line and single-line <Callout> Markdown round-trip cleanly across all tones", () => {
  for (const tone of CALLOUT_TONES) {
    const open = tone === "neutral" ? "<Callout>" : `<Callout tone="${tone}">`;
    const md = `${open}\nBody for ${tone}.\n</Callout>`;
    assert.deepEqual(scanMarkdown(md).found, []);
    const tree = parseMarkdown(md);
    assert.equal(treeMarkdown(tree), md);
  }

  // Single-line shorthand normalizes to canonical multi-line output.
  const single = '<Callout tone="info" icon="sparkles">Short **bold** note</Callout>';
  assert.deepEqual(scanMarkdown(single).found, []);
  assert.equal(
    treeMarkdown(parseMarkdown(single)),
    '<Callout tone="info" icon="sparkles">\nShort **bold** note\n</Callout>',
  );

  // Explicit tone="neutral" canonicalizes to <Callout>.
  assert.equal(
    treeMarkdown(parseMarkdown('<Callout tone="neutral">\nPlain note\n</Callout>')),
    "<Callout>\nPlain note\n</Callout>",
  );

  // Empty callout normalizes to a valid empty paragraph inside the container.
  assert.equal(treeMarkdown(parseMarkdown("<Callout>\n</Callout>")), "<Callout>\n</Callout>");
});

test("<Callout> holds rich nested blocks, code fences containing </Callout>, and nested callouts", () => {
  const md = [
    '<Callout tone="warning" icon="flame">',
    "**Watch burn rate**",
    "",
    "Runway hits zero in month 7.",
    "",
    "- Trim Q3 spend",
    "",
    "- [ ] Review vendor contracts",
    "",
    "```md",
    "<Callout>",
    "Literal closing tag inside code fence:",
    "</Callout>",
    "```",
    "",
    '<Callout tone="info">',
    "Nested detail.",
    "</Callout>",
    "</Callout>",
  ].join("\n");

  assert.deepEqual(scanMarkdown(md).found, []);
  const doc = makePage(md);
  const id = orderedBlockIds(doc)[0];
  assert.equal(blockMarkdown(doc.blocks[id], doc.page_id), md);

  // Also works inside a blockquote and inside a list item.
  const insideQuote = '> <Callout tone="success">\n> Shipped.\n> </Callout>';
  assert.deepEqual(scanMarkdown(insideQuote).found, []);
  assert.equal(treeMarkdown(parseMarkdown(insideQuote)), insideQuote);

  const insideList = '- Item\n\n  <Callout tone="accent">\n  Extra note\n  </Callout>';
  assert.deepEqual(scanMarkdown(insideList).found, []);
  assert.equal(treeMarkdown(parseMarkdown(insideList)), insideList);
  A.free(doc);
});

test("literal <Callout> text escapes on serialization and invalid callout syntax is refused", () => {
  const literalDoc = {
    content: [
      Paragraph.create([Leaf.text('<Callout tone="info">')]),
      Paragraph.create([Leaf.text("</Callout>")]),
    ],
  };
  const serialized = treeMarkdown(literalDoc);
  assert.equal(serialized, '\\<Callout tone="info">\n\n\\</Callout>');

  for (const bad of [
    "<Callout>\nNever closed",
    '<Callout tone="purple">\nBad tone\n</Callout>',
    '<Callout icon="nonexistent-icon">\nBad icon\n</Callout>',
    '<Callout foo="bar">\nUnknown attr\n</Callout>',
    "<Callout />",
    "<Callout><div>Raw HTML inside single-line</div></Callout>",
    "<Callout>\n<div>Raw HTML inside multi-line</div>\n</Callout>",
  ]) {
    assert.ok(scanMarkdown(bad).found.length > 0, `expected refusal for: ${bad}`);
  }

  // Comments do not allow <Callout> blocks.
  const inComment = scanMarkdown(
    '<Callout tone="info">\nNo callouts in comments\n</Callout>',
    undefined,
    { commentBody: true },
  );
  assert.ok(inComment.found.length > 0);
});

test("callout stamps schema feature, decodes future attrs tolerantly, and validates on admission", () => {
  const doc = makePage('<Callout tone="warning">\nWatch burn.\n</Callout>');
  assert.ok(documentFeatures(doc).includes("callout"));

  // Tolerant decode: a stored future tone/icon degrades to default without lossy notice.
  const id = orderedBlockIds(doc)[0];
  const futureDoc = A.change(A.clone(doc), (draft) => {
    const spans = A.spans(draft, textPath(id));
    spans[0].value.attrs = {
      tone: new A.ImmutableString("future-tone"),
      icon: new A.ImmutableString("future-icon"),
    };
    A.updateSpans(draft, textPath(id), spans);
  });
  const decoded = decode(A.spans(futureDoc, textPath(id)));
  assert.equal(decoded.lossy, false);
  assert.equal(treeMarkdown(decoded.doc), "<Callout>\nWatch burn.\n</Callout>");

  // Admission rejects invalid stored callout attributes.
  assert.throws(() => validateRichSpans(A.spans(futureDoc, textPath(id))), /Invalid callout/);

  // Round-trip encode/decode preserves valid attrs byte-cleanly.
  const validSpans = A.spans(doc, textPath(id));
  const reEncoded = encode(decode(validSpans).doc);
  assert.equal(String(reEncoded[0].value.type), "callout");
  assert.equal(String(reEncoded[0].value.attrs.tone), "warning");

  A.free(doc);
  A.free(futureDoc);
});

test("set_node, replace_match, and format_match edit Callouts in place and keep node_id", () => {
  let doc = makePage('<Callout tone="info">\nRunway is healthy.\n\nKeep monitoring.\n</Callout>');
  const read1 = projectReadContent(doc, {});
  const node = read1.outline[0];
  assert.equal(node.type, "callout");
  assert.deepEqual(node.attrs, { tone: "info" });
  const calloutId = node.node_id;

  // set_node by node_id alone (no match_text): change tone and set custom icon.
  doc = editPage(doc, [
    { op: "set_node", node_id: calloutId, attrs: { tone: "warning", icon: "flame" } },
  ]);
  const read2 = projectReadContent(doc, {});
  assert.equal(read2.outline[0].node_id, calloutId);
  assert.deepEqual(read2.outline[0].attrs, { tone: "warning", icon: "flame" });

  // Hide icon with icon: "none", then reset to tone default with icon: null, and tone: "neutral".
  doc = editPage(doc, [{ op: "set_node", node_id: calloutId, attrs: { icon: "none" } }]);
  assert.deepEqual(projectReadContent(doc, {}).outline[0].attrs, {
    tone: "warning",
    icon: "none",
  });
  doc = editPage(doc, [
    { op: "set_node", node_id: calloutId, attrs: { tone: "neutral", icon: null } },
  ]);
  assert.deepEqual(projectReadContent(doc, {}).outline[0].attrs, { tone: "neutral" });

  // set_node with match_text on first paragraph also updates the Callout in place.
  doc = editPage(doc, [
    {
      op: "set_node",
      node_id: calloutId,
      match_text: "Runway is healthy.",
      attrs: { tone: "destructive" },
    },
  ]);
  assert.deepEqual(projectReadContent(doc, {}).outline[0].attrs, { tone: "destructive" });

  // replace_match and format_match edit prose inside the Callout without disturbing it.
  doc = editPage(doc, [
    {
      op: "replace_match",
      node_id: calloutId,
      match_text: "healthy",
      replacement: "7 months",
    },
    {
      op: "format_match",
      node_id: calloutId,
      match_text: "7 months",
      add: { strong: true },
    },
  ]);
  const id = orderedBlockIds(doc)[0];
  assert.equal(
    blockMarkdown(doc.blocks[id], doc.page_id),
    '<Callout tone="destructive">\nRunway is **7 months**.\n\nKeep monitoring.\n</Callout>',
  );
  assert.equal(projectReadContent(doc, {}).outline[0].node_id, calloutId);
  A.free(doc);
});

test("read_page annotated projection annotates channel components inside <Callout> without escaping tags", () => {
  const md =
    '<Callout tone="warning">\nRunway: <Stat channel="runway.months" /> months <Badge channel="runway.status" />\n</Callout>';
  const doc = makePage(md);
  const projected = projectReadContent(
    doc,
    { projection: "annotated" },
    {
      live: {
        display(component) {
          if (component.attrs.channel === "runway.months") return { display: "7" };
          if (component.attrs.channel === "runway.status")
            return { display: { text: "Critical", color: "destructive" } };
          return { display: null };
        },
      },
    },
  );
  const body = projected.nodes[0].annotated_markdown;
  assert.equal(
    body,
    '<Callout tone="warning">\nRunway: <Stat channel="runway.months" /><!-- display: "7" --> months <Badge channel="runway.status" /><!-- display: {"text":"Critical","color":"destructive"} -->\n</Callout>',
  );
  A.free(doc);
});

test("pagePreview emits data-pages-callout markup for first-paint parity", () => {
  const doc = makePage('<Callout tone="success" icon="sparkles">\nAll clear.\n</Callout>');
  const preview = pagePreview(doc);
  assert.deepEqual(preview.blocks[0].content[0], [
    "div",
    {
      "data-pages-callout": "true",
      "data-callout-tone": "success",
      "data-callout-icon": "sparkles",
    },
    ["div", { "data-callout-content": "true" }, ["p", {}, "All clear."]],
  ]);
  A.free(doc);
});
