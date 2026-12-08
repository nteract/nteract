import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  appendBlock,
  createPageData,
  initializePage,
  applyPageOperation,
  orderedBlockIds,
  projectPage,
  validateNodeInsertion,
} from "./page.ts";
import { textPath, validateRich } from "./richtext.ts";
import { documentFeatures } from "./schema-features.ts";
import { decode, encode, PagesDataframe } from "./wordgard-doc.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { nodeAddresses } from "./addresses.ts";

const pageId = "33333333-3333-4333-8333-333333333333";
const assetId = "d".repeat(64);
const src = `/api/pages/${pageId}/assets/${assetId}`;
const fresh = () =>
  A.change(A.from(createPageData({ pageId })), (doc) => initializePage(doc, "Intro"));
const edit = (doc, operations) => {
  let result;
  const next = A.change(A.clone(doc), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
};
// A new Page with `operations` in a block of their own after "Intro".
const ownBlock = (operations) => {
  const doc = fresh();
  let result;
  const next = A.change(A.clone(doc), (draft) => {
    const key = appendBlock(draft, "placeholder");
    const [placeholder] = nodeAddresses(draft, key);
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          ...operations.map((operation) => ({ ...operation, after_node_id: placeholder })),
          { op: "delete_node", node_id: placeholder },
        ],
      },
    });
  });
  return { doc: next, result };
};
const dataframe = (attrs = {}) => ({
  op: "insert_node",
  type: "dataframe",
  attrs: { asset_id: assetId, title: "Usage by day", ...attrs },
});

test("insert_node writes one dataframe marker in its own block and stamps the feature", () => {
  const { doc, result } = ownBlock([dataframe()]);
  const [, id] = orderedBlockIds(doc);
  assert.deepEqual(result.edits.slice(0, 1), [
    {
      op: "insert_node",
      nodes: nodeAddresses(doc, id),
      type: "dataframe",
      attrs: { asset_id: assetId, src, media_type: PARQUET_MEDIA_TYPE, title: "Usage by day" },
    },
  ]);
  const spans = A.spans(doc, textPath(id));
  assert.equal(spans.length, 1);
  assert.equal(String(spans[0].value.type), "dataframe");
  assert.equal(spans[0].value.isEmbed, false);
  assert.deepEqual(
    Object.fromEntries(Object.entries(spans[0].value.attrs).map(([k, v]) => [k, String(v)])),
    { src, media_type: PARQUET_MEDIA_TYPE, title: "Usage by day" },
  );
  for (const value of Object.values(spans[0].value.attrs))
    assert.equal(A.isImmutableString(value), true);
  validateRich(doc.blocks[id]);
  assert.ok(documentFeatures(doc).includes("dataframe"));
});

test("a dataframe reads back as a labeled link, never as a code block", () => {
  const { doc } = ownBlock([dataframe({ title: "Usage [by] day" })]);
  const block = projectPage(doc).blocks[1];
  assert.equal(block.markdown, `[Dataframe: Usage \\[by\\] day](${src})`);
  const untitled = ownBlock([dataframe({ title: undefined })]).doc;
  assert.equal(projectPage(untitled).blocks[1].markdown, `[Dataframe](${src})`);
});

test("the editor decodes and re-encodes a dataframe to the same marker", () => {
  const { doc } = ownBlock([dataframe()]);
  const [, id] = orderedBlockIds(doc);
  const spans = A.spans(doc, textPath(id));
  const decoded = decode(spans).doc;
  assert.equal(decoded.firstChild.type, PagesDataframe);
  assert.deepEqual(decoded.firstChild.param, {
    src,
    media_type: PARQUET_MEDIA_TYPE,
    title: "Usage by day",
  });
  const reencoded = encode(decoded);
  assert.equal(reencoded.length, 1);
  assert.equal(String(reencoded[0].value.type), "dataframe");
  // Writing the editor's spans back changes nothing.
  const after = A.change(A.clone(doc), (draft) =>
    A.updateSpans(draft, textPath(id), reencoded, { expand: "none" }),
  );
  assert.deepEqual(A.getHeads(after), A.getHeads(doc));
});

test("replace_nodes refuses a dataframe; delete_node removes it", () => {
  const { doc } = ownBlock([dataframe()]);
  const [, id] = orderedBlockIds(doc);
  const [node_id] = nodeAddresses(doc, id);
  assert.throws(
    () => edit(doc, [{ op: "replace_nodes", node_id, markdown: "gone" }]),
    (error) => error.code === "markdownless_node" && /no Markdown form/.test(error.message),
  );
  // Deleting the node is still allowed.
  const deleted = edit(doc, [{ op: "delete_node", node_id }]).doc;
  assert.equal(projectPage(deleted).blocks[1].markdown, "");
});

test("Markdown never creates a dataframe", () => {
  const { doc } = ownBlock([
    {
      op: "insert_markdown",
      markdown: `[Dataframe: Usage](${src})\n\n\`\`\`dataframe\n{}\n\`\`\``,
    },
  ]);
  const [, id] = orderedBlockIds(doc);
  assert.equal(
    A.spans(doc, textPath(id)).some((span) => String(span.value?.type) === "dataframe"),
    false,
  );
  assert.equal(documentFeatures(doc).includes("dataframe"), false);
});

test("insert_node refuses malformed operations before touching the Page", () => {
  for (const op of [
    { op: "insert_node" },
    { op: "insert_node", type: "image", attrs: { asset_id: assetId } },
    { op: "insert_node", type: "dataframe", attrs: {} },
    { op: "insert_node", type: "dataframe", attrs: { asset_id: "x" } },
    dataframe({ media_type: "text/tab-separated-values" }),
    dataframe({ src: "https://example.com/x.parquet" }),
    dataframe({ title: "x".repeat(201) }),
    { ...dataframe(), extra: true },
    { ...dataframe(), after_node_id: 7 },
    { ...dataframe(), after_block_id: null },
  ]) {
    assert.throws(() => validateNodeInsertion(op), JSON.stringify(op));
    assert.throws(() => edit(fresh(), [op]), JSON.stringify(op));
  }
});

test("a bad dataframe attr is refused with a message naming the attr", () => {
  // The host answers these with invalid_edit_selector and this message
  // (worker/index.ts); the guide lists a field's bad value under that code.
  for (const [attrs, message] of [
    [{ title: "x".repeat(201) }, "A dataframe's title must be 200 characters or fewer"],
    [
      { media_type: "application/json" },
      "A dataframe's media_type must be one of application/vnd.apache.parquet, text/csv",
    ],
  ])
    assert.throws(() => validateNodeInsertion(dataframe(attrs)), { message });
});

test("insert_node takes a CSV dataframe, by asset or by source", () => {
  const { doc, result } = ownBlock([dataframe({ media_type: "text/csv" })]);
  assert.equal(result.edits[0].attrs.media_type, "text/csv");
  const [, id] = orderedBlockIds(doc);
  validateRich(doc.blocks[id]);
  const bound = edit(fresh(), [
    {
      op: "insert_node",
      type: "dataframe",
      attrs: { binding: { source_id: "cities" }, media_type: "text/csv", title: "Cities" },
    },
  ]);
  assert.equal(bound.result.edits[0].attrs.media_type, "text/csv");
});

test("a stored dataframe with a foreign src fails validation", () => {
  const { doc } = ownBlock([dataframe()]);
  const [, id] = orderedBlockIds(doc);
  const tampered = A.change(A.clone(doc), (draft) => {
    const spans = A.spans(draft, textPath(id));
    spans[0].value.attrs.src = new A.ImmutableString("https://example.com/x.parquet");
    A.updateSpans(draft, textPath(id), spans, { expand: "none" });
  });
  assert.throws(() => validateRich(tampered.blocks[id]), /Page asset path/);
});

const S = (value) => new A.ImmutableString(value);
const marker = (type, attrs = {}, parents = [], isEmbed = false) => ({
  type: "block",
  value: { type: S(type), parents: parents.map(S), attrs, isEmbed },
});
const dataframeMarker = (extra = {}, parents = []) =>
  marker(
    "dataframe",
    {
      src: S(src),
      media_type: S(PARQUET_MEDIA_TYPE),
      title: S("Usage by day"),
      ...extra,
    },
    parents,
  );
/** The text index of the block's first dataframe marker. */
const dataframeIndex = (doc, id) => {
  let at = 0;
  for (const span of A.spans(doc, textPath(id))) {
    if (span.type === "block" && String(span.value.type) === "dataframe") return at;
    at += span.type === "block" ? 1 : span.value.length;
  }
  return -1;
};
/** A block holding prose, a dataframe and more prose, as a browser drop makes. */
function mixed(spans = [dataframeMarker()]) {
  const doc = fresh();
  const [id] = orderedBlockIds(doc);
  const next = A.change(A.clone(doc), (draft) =>
    A.updateSpans(
      draft,
      textPath(id),
      [
        marker("paragraph"),
        { type: "text", value: "hello" },
        ...spans,
        marker("paragraph"),
        { type: "text", value: "world" },
      ],
      { expand: "none" },
    ),
  );
  return { doc: next, id };
}
const dataframes = (doc, id) =>
  A.spans(doc, textPath(id)).filter((span) => String(span.value?.type) === "dataframe");

test("a lossy dataframe projection survives an adjacent text edit", () => {
  for (const attrs of [{ media_type: 42 }, { future: { nested: true } }]) {
    for (const readable of [false, true]) {
      const { doc, id } = mixed([...(readable ? [dataframeMarker()] : []), dataframeMarker(attrs)]);
      const frames = dataframes(doc, id);
      const object = A.getObjectId(doc.blocks[id], "richText");
      const cursor = A.getCursor(doc, textPath(id), dataframeIndex(doc, id));
      const { doc: after } = edit(doc, [
        {
          op: "replace_match",
          node_id: nodeAddresses(doc, id)[0],
          match_text: "hello",
          replacement: "hi",
        },
      ]);
      assert.deepEqual(dataframes(after, id), frames);
      assert.equal(A.getCursor(after, textPath(id), dataframeIndex(after, id)), cursor);
      assert.equal(A.getObjectId(after.blocks[id], "richText"), object);
    }
  }
});

test("replace_match and set_node beside a dataframe leave it unchanged", () => {
  const { doc, id } = mixed();
  const before = dataframes(doc, id);
  const { doc: after } = edit(doc, [
    {
      op: "replace_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "hello",
      replacement: "hi",
    },
    {
      op: "set_node",
      node_id: nodeAddresses(doc, id).at(-1),
      match_text: "world",
      type: "heading",
      attrs: { level: 2 },
    },
  ]);
  assert.deepEqual(dataframes(after, id), before);
  assert.equal(
    projectPage(after).blocks[0].markdown,
    `hi\n\n[Dataframe: Usage by day](${src})\n\n## world`,
  );
});

test("a later build's dataframe attrs and media type decode, encode and survive a rewrite", () => {
  const future = dataframeMarker({ media_type: S("text/csv"), view_id: S("v1") });
  const { doc, id } = mixed([future]);
  validateRich(doc.blocks[id]);
  const spans = A.spans(doc, textPath(id));
  const decoded = decode(spans).doc;
  const leaf = decoded.content.find((node) => node.type === PagesDataframe);
  assert.equal(leaf.param.view_id, "v1");
  assert.equal(leaf.param.media_type, "text/csv");
  const written = A.change(A.clone(doc), (draft) =>
    A.updateSpans(draft, textPath(id), encode(decoded), { expand: "none" }),
  );
  // Encode writes every attr back, unknown ones included.
  const plain = (spans) =>
    spans.map((span) =>
      Object.fromEntries(Object.entries(span.value.attrs).map(([k, v]) => [k, String(v)])),
    );
  assert.deepEqual(plain(dataframes(written, id)), plain(dataframes(doc, id)));
  const { doc: after } = edit(doc, [
    {
      op: "replace_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "hello",
      replacement: "hi",
    },
  ]);
  assert.deepEqual(dataframes(after, id), dataframes(doc, id));
});

test("a stored dataframe this build can't read projects a notice", () => {
  const { doc } = mixed([
    marker("dataframe", { src: S("https://evil.example/x.parquet"), media_type: S("x") }),
  ]);
  const markdown = projectPage(doc).blocks[0].markdown;
  assert.equal(markdown, "hello\n\n\\[Unsupported node: dataframe\\]\n\nworld");
  assert.doesNotMatch(markdown, /evil/);
});

test("a stored title with a newline reads back on one line and still round-trips", () => {
  const { doc, id } = mixed([
    marker("dataframe", {
      src: S(src),
      media_type: S(PARQUET_MEDIA_TYPE),
      title: S("Usage\nby day"),
    }),
  ]);
  const markdown = projectPage(doc).blocks[0].markdown;
  assert.equal(markdown, `hello\n\n[Dataframe: Usage by day](${src})\n\nworld`);
  const { doc: after } = edit(doc, [
    {
      op: "replace_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "hello",
      replacement: "hi",
    },
  ]);
  assert.deepEqual(dataframes(after, id), dataframes(doc, id));
});

test("a peer-written dataframe inside a table cell projects a notice", () => {
  const doc = fresh();
  const [id] = orderedBlockIds(doc);
  const cell = ["table", "table-row", "table-cell"];
  const next = A.change(A.clone(doc), (draft) =>
    A.updateSpans(
      draft,
      textPath(id),
      [
        marker("table", { columns: S("[]") }),
        marker("table-row", {}, ["table"]),
        marker("table-cell", {}, ["table", "table-row"]),
        { type: "text", value: "Af" },
        marker("dataframe", { src: S(src), media_type: S(PARQUET_MEDIA_TYPE) }, cell),
        { type: "text", value: "ter" },
      ],
      { expand: "none" },
    ),
  );
  const markdown = projectPage(next).blocks[0].markdown;
  assert.match(markdown, /Unsupported node: dataframe/);
  assert.doesNotMatch(markdown, /assets/);
  const decoded = decode(A.spans(next, textPath(id)));
  assert.equal(decoded.lossy, true);
});

test("a synced dataframe naming another Page's asset reads as a notice", () => {
  const foreign = `/api/pages/44444444-4444-4444-8444-444444444444/assets/${"e".repeat(64)}`;
  const { doc, id } = mixed([
    marker("dataframe", { src: S(foreign), media_type: S(PARQUET_MEDIA_TYPE), title: S("Theirs") }),
  ]);
  const markdown = projectPage(doc).blocks[0].markdown;
  assert.equal(markdown, "hello\n\n\\[Unsupported node: dataframe\\]\n\nworld");
  assert.doesNotMatch(markdown, /44444444/);
  // replace_match beside it still works, and leaves it alone.
  const { doc: after } = edit(doc, [
    {
      op: "replace_match",
      node_id: nodeAddresses(doc, id)[0],
      match_text: "hello",
      replacement: "hi",
    },
  ]);
  assert.deepEqual(dataframes(after, id), dataframes(doc, id));
});

test("a dataframe's outline entry carries its attrs in insert_node's receipt shape", async () => {
  const { projectReadContent } = await import("./read-content.ts");
  const { doc, result } = edit(fresh(), [dataframe()]);
  const entry = projectReadContent(doc, {}).outline.find((item) => item.type === "dataframe");
  assert.deepEqual(entry.attrs, result.edits[0].attrs);
});

test("an unreadable dataframe exposes none of its stored attrs in typed reads", async () => {
  const { projectReadContent, nodeFields } = await import("./read-content.ts");
  const { projectReadChanges } = await import("./read-changes.ts");
  const base = fresh();
  const id = orderedBlockIds(base)[0];
  const heads = A.getHeads(base);
  const otherPage = `/api/pages/44444444-4444-4444-8444-444444444444/assets/${assetId}`;
  for (const stored of ["https://evil.example/x.parquet", otherPage]) {
    const next = A.change(A.clone(base), (draft) =>
      A.splitBlock(draft, textPath(id), draft.blocks[id].richText.length, {
        type: new A.ImmutableString("dataframe"),
        parents: [],
        attrs: {
          src: new A.ImmutableString(stored),
          media_type: new A.ImmutableString(PARQUET_MEDIA_TYPE),
        },
        isEmbed: false,
      }),
    );
    // richDoc reads it as a notice paragraph, so no dataframe entry exists.
    const outline = projectReadContent(next, {}).outline;
    assert.equal(
      outline.find((item) => item.type === "dataframe"),
      undefined,
      stored,
    );
    assert.ok(!JSON.stringify(outline).includes(stored), stored);
    const changes = projectReadChanges(next, { since_heads: heads, comments: "none" }).changes;
    assert.ok(!JSON.stringify(changes).includes(stored), stored);
    // The backstop, if such a node ever reaches nodeFields.
    const { PagesDataframe } = await import("./wordgard-doc.ts");
    const node = PagesDataframe.of({ src: stored, media_type: PARQUET_MEDIA_TYPE });
    assert.deepEqual(nodeFields(node, { pageId }), { readable: false }, stored);
  }
});

test("a peer-written dataframe's title reads back normalized and bounded", async () => {
  const { projectReadContent } = await import("./read-content.ts");
  const { DATAFRAME_TITLE_MAX } = await import("../shared/dataset-assets.ts");
  const base = fresh();
  const id = orderedBlockIds(base)[0];
  const next = A.change(A.clone(base), (draft) =>
    A.splitBlock(draft, textPath(id), draft.blocks[id].richText.length, {
      type: new A.ImmutableString("dataframe"),
      parents: [],
      attrs: {
        src: new A.ImmutableString(src),
        media_type: new A.ImmutableString(PARQUET_MEDIA_TYPE),
        title: new A.ImmutableString(`  ${"t".repeat(DATAFRAME_TITLE_MAX + 50)}  `),
      },
      isEmbed: false,
    }),
  );
  const entry = projectReadContent(next, {}).outline.find((item) => item.type === "dataframe");
  assert.equal(entry.attrs.title.length, DATAFRAME_TITLE_MAX);
  assert.equal(entry.attrs.title.trim(), entry.attrs.title);
});
