import { applyPageOperation } from "./page.mjs";
import { nodeAddresses } from "./addresses.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { textPath, blockMarkdown } from "./richtext.mjs";
import { richFromSource } from "./richtext-test-support.mjs";

function fixture(markdown, extra = { future: "opaque", enabled: false, count: 2, empty: null }) {
  return A.change(A.from({ blocks: { one: { markdown } } }), (d) => {
    richFromSource(d, "one");
    const spans = A.spans(d, textPath("one"));
    for (const span of spans)
      if (span.type === "block" && String(span.value.type) === "image")
        Object.assign(span.value.attrs, extra);
    A.updateSpans(d, textPath("one"), spans);
  });
}
const attrs = (doc) =>
  A.spans(doc, textPath("one"))
    .filter((s) => s.type === "block" && String(s.value.type) === "image")
    .map((s) => s.value.attrs);
const image = '![Diagram](https://example.com/image.png "Title")';
function append(doc, markdown = "After") {
  const after_node_id = nodeAddresses(doc, "one").at(-1);
  return A.change(doc, (draft) =>
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: { operations: [{ op: "insert_markdown", after_node_id, markdown }] },
    }),
  );
}
test("opaque images do not turn ordinary dataframe-like links into dataframe nodes", () => {
  const link = `[Dataframe: report](/api/pages/11111111-1111-4111-8111-111111111111/assets/${"a".repeat(64)})`;
  for (const extra of [{}, { future: "x" }]) {
    const doc = fixture(image, extra);
    const markdown = `${blockMarkdown(doc.blocks.one)}\n\n${link}`;
    const changed = append(doc, link);
    assert.equal(blockMarkdown(changed.blocks.one), markdown);
    assert.deepEqual(attrs(changed), attrs(doc));
    assert.ok(
      !A.spans(changed, textPath("one")).some(
        (s) => s.type === "block" && String(s.value.type) === "dataframe",
      ),
    );
  }
});
test("Node insertion preserves opaque image attrs in paragraphs, headings, quotes, lists and tables", () => {
  for (const source of [
    image,
    `## ${image}`,
    `> ${image}`,
    `- ${image}`,
    `> - ${image}`,
    `| A |\n| --- |\n| ${image} |`,
  ]) {
    const doc = fixture(source);
    const changed = append(doc);
    assert.deepEqual(attrs(changed), attrs(doc), source);
  }
});
