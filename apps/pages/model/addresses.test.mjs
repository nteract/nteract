// Addresses: one id names a top-level node or an image anywhere in
// a Page, and resolves by comparing strings against ids minted from the live
// document. A caller's id never reaches Automerge.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  appendBlock as appendPageBlock,
  applyPageOperation,
  createPageData,
  initializePage,
  orderedBlockIds,
} from "./page.ts";
import { positionForInsertion } from "./order.ts";
import { textPath } from "./richtext.ts";
import { projectReadContent } from "./read-content.ts";
import { nodeIds } from "./node-ids.ts";
import { imageIds } from "./image-ids.ts";
import { guardCommentIntent } from "./comment-guard.ts";
import {
  ADDRESS_PATTERN,
  MAX_ADDRESS,
  addressIndex,
  nodeAddressAt,
  resolveAddress,
} from "./addresses.ts";

const pageId = "66666666-6666-4666-8666-666666666666";
const S = (value) => new A.ImmutableString(value);
const BLOCKS = [
  "Intro ![chart](https://example.org/a.png) words\n\n## Plan",
  "- one\n- two\n\n> quoted",
  "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n---\n\nClosing words",
];

function page(blocks = BLOCKS) {
  let doc = A.from(createPageData({ pageId, title: "Addresses" }));
  doc = A.change(doc, (draft) => {
    initializePage(draft, blocks[0]);
    for (const markdown of blocks.slice(1)) appendPageBlock(draft, markdown);
  });
  return { doc, keys: orderedBlockIds(doc) };
}
/** An insert_markdown that puts `markdown` into `doc` as a new block. */
const appendBlock = (doc, markdown) => {
  appendPageBlock(doc, markdown);
};
function edit(doc, operations) {
  return A.change(A.clone(doc), (draft) => {
    applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
}
/** Node `nodeId`'s index and range in block `key`, read from its spans. */
function rangeOf(doc, key, nodeId) {
  const ids = nodeIds(doc, key);
  const index = ids.findIndex((entry) => entry.id === nodeId);
  return { index, start: ids[index].at, end: ids[index].end };
}
const nodesOf = (doc, key) => nodeIds(doc, key).map((entry) => entry.id);
const typeOf = (doc, nodeId) =>
  projectReadContent(doc, { include_content: false }).outline.find(
    (entry) => entry.node_id === nodeId,
  ).type;

// Every getCursorPosition call on any document's backend, through the
// slim and full entry points alike: both reach the wasm prototype.
const spied = { getCursorPosition: [], spans: [] };
const backend = Object.getPrototypeOf(A.getBackend(A.init()));
const originals = {};
before(() => {
  for (const name of Object.keys(spied)) {
    originals[name] = backend[name];
    backend[name] = function (...args) {
      spied[name].push(args);
      return originals[name].apply(this, args);
    };
  }
});
after(() => Object.assign(backend, originals));

/** resolveAddress, checking that the id it was handed reached no
 * getCursorPosition call. */
function resolve(index, id) {
  spied.getCursorPosition.length = 0;
  try {
    return resolveAddress(index, id);
  } finally {
    assert.deepEqual(spied.getCursorPosition, [], `getCursorPosition ran resolving ${id}`);
  }
}
const notFound = (index, id) =>
  assert.throws(
    () => resolve(index, id),
    (error) => error.code === "node_not_found",
    String(id),
  );

test("every kind of address resolves to the block that holds it", () => {
  const { doc, keys } = page();
  const index = addressIndex(doc);
  const types = new Set();
  let images = 0;
  for (const key of keys) {
    notFound(index, A.getObjectId(doc.blocks[key]));
    assert.equal(nodeAddressAt(doc, key), nodesOf(doc, key)[0]);
    for (const [at, nodeId] of nodesOf(doc, key).entries()) {
      types.add(typeOf(doc, nodeId));
      assert.deepEqual(resolve(index, nodeId), {
        kind: "node",
        key,
        ...rangeOf(doc, key, nodeId),
      });
      assert.equal(resolve(index, nodeId).index, at);
    }
    for (const { id, at, index: span } of imageIds(doc, key)) {
      images++;
      assert.deepEqual(resolve(index, id), { kind: "image", key, at, index: span });
    }
  }
  assert.deepEqual([...types].sort(), [
    "blockquote",
    "bullet-list",
    "heading",
    "horizontal-rule",
    "paragraph",
    "table",
  ]);
  assert.equal(images, 1);
  assert.equal(nodeAddressAt(doc, "missing-block"), null);
});

test("nodeAddressAt maps internal block keys and UTF-16 offsets to top-level node ids", () => {
  const { doc, keys } = page();
  const [intro, plan] = nodesOf(doc, keys[0]);
  assert.equal(nodeAddressAt(doc, keys[0]), intro);
  const planAt = doc.blocks[keys[0]].richText.indexOf("Plan");
  assert.equal(nodeAddressAt(doc, keys[0], planAt), plan);
  assert.equal(nodeAddressAt(doc, keys[0], 999_999), plan);
});

test("ids are distinct across blocks, nodes and images, with two writers at once", () => {
  const { doc: base } = page();
  // Two clones change once each from the same heads, so their ops share
  // counters and differ only by actor.
  const left = A.change(A.clone(base, { actor: "0a".repeat(16) }), (draft) => {
    appendBlock(draft, "Left ![l](https://example.org/l.png)\n\n## Left");
  });
  const right = A.change(A.clone(base, { actor: "0b".repeat(16) }), (draft) => {
    appendBlock(draft, "Right ![r](https://example.org/r.png)\n\n## Right");
  });
  const doc = A.merge(A.clone(left), right);
  const keys = orderedBlockIds(doc);
  assert.equal(keys.length, BLOCKS.length + 2);
  const named = [];
  for (const key of keys) {
    named.push(["block", key, A.getObjectId(doc.blocks[key])]);
    named.push(["text", key, A.getObjectId(doc.blocks[key], "richText")]);
    for (const nodeId of nodesOf(doc, key)) named.push(["node", key, nodeId]);
    for (const { id } of imageIds(doc, key)) named.push(["image", key, id]);
  }
  const ids = named.map(([, , id]) => id);
  assert.equal(new Set(ids).size, ids.length);
  const counters = new Map();
  for (const id of ids) {
    const [counter, actor] = id.split("@");
    counters.set(counter, new Set([...(counters.get(counter) ?? []), actor]));
  }
  assert.ok(
    [...counters.values()].some((actors) => actors.size > 1),
    "two ids share a counter",
  );
  const index = addressIndex(doc);
  for (const [kind, key, id] of named) {
    if (kind === "text" || kind === "block") notFound(index, id);
    else assert.deepEqual([resolve(index, id).kind, resolve(index, id).key], [kind, key]);
  }
});

test("a deleted node, a deleted block and its nodes, and a cursor off a marker name nothing", () => {
  const { doc, keys } = page();
  const [first, second, third] = keys;
  const heading = nodesOf(doc, first)[1];
  const quote = nodesOf(doc, second)[1];
  // A cursor at a text character in one block names no node, here or in
  // another block.
  notFound(addressIndex(doc), A.getCursor(doc, textPath(third), 3));

  const withoutNode = edit(doc, [{ op: "delete_node", node_id: heading }]);
  notFound(addressIndex(withoutNode), heading);
  assert.equal(resolve(addressIndex(withoutNode), nodesOf(doc, first)[0]).key, first);

  const withoutBlock = A.change(A.clone(doc), (draft) => {
    delete draft.blocks[second];
  });
  const index = addressIndex(withoutBlock);
  for (const id of nodesOf(doc, second)) notFound(index, id);
  assert.equal(resolve(index, nodesOf(doc, third)[0]).key, third);

  // One writer deletes the block while another edits a node in it.
  const deleted = A.change(A.clone(doc, { actor: "0a".repeat(16) }), (draft) => {
    delete draft.blocks[second];
  });
  const typed = edit(A.clone(doc, { actor: "0b".repeat(16) }), [
    { op: "replace_match", node_id: quote, match_text: "quoted", replacement: "quoted more" },
  ]);
  const merged = A.merge(A.clone(deleted), typed);
  assert.equal(Object.hasOwn(merged.blocks, second), false);
  notFound(addressIndex(merged), quote);
});

test("peer edits and moves preserve untouched node ids across blocks", () => {
  const { doc, keys } = page();
  const [first, second] = keys;
  const nodes = nodesOf(doc, second);
  const moved = A.change(A.clone(doc), (draft) => {
    draft.blocks[second].position = positionForInsertion(draft, null, second);
  });
  assert.equal(orderedBlockIds(moved)[0], second);
  const loaded = A.load(A.save(moved));
  const peer = edit(A.clone(doc, { actor: "0c".repeat(16) }), [
    {
      op: "replace_match",
      node_id: nodesOf(doc, first)[0],
      match_text: "Intro",
      replacement: "Opening",
    },
  ]);
  const merged = A.merge(A.clone(moved), peer);
  for (const later of [moved, loaded, merged]) {
    assert.deepEqual(nodesOf(later, second), nodes);
    assert.equal(resolve(addressIndex(later), nodes[0]).key, second);
  }
});

test("a node's id outlives edits inside and before it, a retype, a move, save and load", () => {
  const { doc, keys } = page();
  const [first, , third] = keys;
  const closing = nodesOf(doc, third).at(-1);
  const plan = nodesOf(doc, first)[1];
  const at = (later, id) => {
    const { kind, key, index } = resolve(addressIndex(later), id);
    return { kind, key, index };
  };
  const expected = (key, index) => ({ kind: "node", key, index });
  let later = edit(doc, [
    { op: "replace_match", node_id: closing, match_text: "Closing", replacement: "Final" },
    {
      op: "replace_match",
      node_id: nodesOf(doc, third)[0],
      match_text: "1",
      replacement: "one hundred",
    },
    { op: "replace_match", node_id: plan, match_text: "Plan", replacement: "Plan for Q4" },
    {
      op: "replace_match",
      node_id: nodesOf(doc, first)[0],
      match_text: "Intro",
      replacement: "Opening",
    },
  ]);
  assert.deepEqual(at(later, closing), expected(third, 2));
  assert.deepEqual(at(later, plan), expected(first, 1));
  later = edit(later, [
    { op: "set_node", node_id: closing, match_text: "Final", type: "heading", attrs: { level: 2 } },
  ]);
  assert.equal(typeOf(later, closing), "heading");
  assert.deepEqual(at(later, closing), expected(third, 2));
  later = A.change(A.clone(later), (draft) => {
    draft.blocks[third].position = positionForInsertion(draft, null, third);
  });
  assert.equal(orderedBlockIds(later)[0], third);
  assert.deepEqual(at(later, closing), expected(third, 2));
  later = A.load(A.save(later));
  assert.deepEqual(at(later, closing), expected(third, 2));
  assert.deepEqual(at(later, plan), expected(first, 1));
});

test("an id that is not an address is refused, and one that names nothing is not found", () => {
  const { doc } = page();
  const index = addressIndex(doc);
  const actor = A.getActorId(doc);
  const overLong = "1@" + "a".repeat(MAX_ADDRESS - 1);
  assert.equal(overLong.length, 193);
  for (const id of [undefined, null, 7, {}, "", "garbage", "1@ABC", "@ab", "1@", overLong]) {
    assert.throws(
      () => resolve(index, id),
      (error) => error.code === undefined && /node_id must be/.test(error.message),
      String(id),
    );
  }
  assert.equal(MAX_ADDRESS, 192);
  // 192 characters is in shape and names nothing.
  notFound(index, "1@" + "a".repeat(MAX_ADDRESS - 2));
  notFound(index, `999999@${actor}`);
});

test("no caller id reaches getCursorPosition, for a cursor from another block or a deleted marker", () => {
  const { doc, keys } = page();
  const heading = nodesOf(doc, keys[0])[1];
  const gone = edit(doc, [{ op: "delete_node", node_id: heading }]);
  spied.getCursorPosition.length = 0;
  const index = addressIndex(gone);
  for (const id of [heading, A.getCursor(doc, textPath(keys[1]), 2), `5@${A.getActorId(doc)}`])
    assert.throws(() => resolveAddress(index, id), { code: "node_not_found" });
  for (const key of keys) for (const id of nodesOf(gone, key)) resolveAddress(index, id);
  assert.deepEqual(spied.getCursorPosition, []);
});

test("an index works on a draft, and after a write once the block is forgotten", () => {
  const { doc, keys } = page();
  const [first, second] = keys;
  const [opening, heading] = nodesOf(doc, first);
  A.change(A.clone(doc), (draft) => {
    const index = addressIndex(draft);
    assert.deepEqual(resolve(index, nodesOf(draft, second)[0]), {
      kind: "node",
      key: second,
      ...rangeOf(draft, second, nodesOf(draft, second)[0]),
    });
    assert.equal(resolve(index, heading).key, first);
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          { op: "delete_node", node_id: heading },
          {
            op: "insert_markdown",
            markdown: "## Added",
            after_node_id: opening,
          },
        ],
      },
    });
    index.forget(first);
    notFound(index, heading);
    const addedNode = nodesOf(draft, first)[1];
    assert.deepEqual(resolve(index, addedNode), {
      kind: "node",
      key: first,
      ...rangeOf(draft, first, addedNode),
    });
  });
});

test("an index reads each block once, and only as far as the id it is looking for", () => {
  const { doc, keys } = page();
  const [opening] = nodesOf(doc, keys[0]);
  const [list] = nodesOf(doc, keys[1]);
  const index = addressIndex(doc);
  spied.spans.length = 0;

  resolve(index, opening);
  assert.deepEqual(
    keys.map((key) => index.isIndexed(key)),
    [true, false, false],
  );
  assert.equal(spied.spans.length, 1);
  resolve(index, opening);
  assert.equal(spied.spans.length, 1);

  resolve(index, list);
  assert.deepEqual(
    keys.map((key) => index.isIndexed(key)),
    [true, true, false],
  );
  assert.equal(spied.spans.length, 2);

  index.forget(keys[0]);
  assert.equal(index.isIndexed(keys[0]), false);
  assert.equal(index.isIndexed(keys[1]), true);
});

test("unmarked text and a node this build can't place index without throwing", () => {
  // The block's first node deleted while a peer types into it leaves
  // unmarked text before "Second".
  const { doc: base, keys } = page([
    "Intro words\n\nSecond",
    "| a | b |\n| --- | --- |\n| After | 2 |\n\n## Heading",
  ]);
  const [plain, table] = keys;
  const deleted = edit(A.clone(base, { actor: "0a".repeat(16) }), [
    { op: "delete_node", node_id: nodesOf(base, plain)[0] },
  ]);
  const typed = edit(A.clone(base, { actor: "0b".repeat(16) }), [
    {
      op: "replace_match",
      node_id: nodesOf(base, plain)[0],
      match_text: "words",
      replacement: "words typed",
    },
  ]);
  let doc = A.merge(A.clone(deleted), typed);
  assert.equal(A.spans(doc, textPath(plain))[0].type, "text");
  assert.equal(nodeIds(doc, plain)[0].id, null);
  // A node from a newer build inside a table cell.
  doc = A.change(doc, (draft) =>
    A.splitBlock(draft, textPath(table), draft.blocks[table].richText.indexOf("After") + 2, {
      type: S("future-chart"),
      parents: [S("table"), S("table-row"), S("table-cell")],
      attrs: {},
      isEmbed: false,
    }),
  );
  assert.throws(() => nodeIds(doc, table), /can't place/);

  const index = addressIndex(doc);
  notFound(index, `999999@${A.getActorId(doc)}`);
  assert.deepEqual(
    keys.map((key) => index.isIndexed(key)),
    [true, true],
  );
  for (const key of keys) notFound(index, A.getObjectId(doc.blocks[key]));
  const second = nodeIds(doc, plain)[1].id;
  assert.deepEqual(resolve(index, second), {
    kind: "node",
    key: plain,
    ...rangeOf(doc, plain, second),
  });
  // The table's marker is still stored, but a block holding a node this
  // build can't place gives its nodes no addresses.
  notFound(index, nodesOf(base, table)[0]);
});

/** applyPageOperation's result for one edit_page batch, and the document
 * after it. */
function editResult(doc, operations) {
  let result;
  const next = A.change(A.clone(doc), (draft) => {
    result = applyPageOperation(draft, { operation: "edit_page", arguments: { operations } });
  });
  return { doc: next, result };
}
const refusedKind = (doc, operation, pattern) =>
  assert.throws(
    () => edit(doc, [operation]),
    (error) =>
      error.code === "wrong_address_kind" && error.status === 400 && pattern.test(error.message),
    JSON.stringify(operation),
  );

test("every operation refuses an id of the wrong kind, naming what takes it", () => {
  const { doc, keys } = page();
  const [paragraph, heading] = nodesOf(doc, keys[0]);
  const [{ id: image }] = imageIds(doc, keys[0]);
  for (const operation of [
    { op: "replace_nodes", node_id: image, markdown: "x" },
    { op: "delete_node", node_id: image },
    { op: "move_nodes", node_id: image, after_node_id: null },
    { op: "move_nodes", node_id: nodesOf(doc, keys[1])[0], after_node_id: image },
  ])
    refusedKind(doc, operation, /takes a node's id/);
  // An insert takes a top-level node's id; an inline image is not one.
  for (const operation of [
    { op: "insert_markdown", markdown: "x", after_node_id: image },
    { op: "insert_node", ...dataframe, after_node_id: image },
    { op: "insert_image", asset_id: ASSET, alt: "", after_node_id: image },
  ])
    refusedKind(
      doc,
      operation,
      new RegExp(
        `^This id names an image; set_image changes it; to insert after it, name the node that holds it\\. ${operation.op} takes a node's id from the outline${operation.op === "insert_markdown" ? ", or a table row's id from a table's rows field, or a list item's id from a list's items field" : ""} as after_node_id\\.$`,
      ),
    );
  refusedKind(
    doc,
    { op: "set_image", node_id: heading, alt: "x" },
    /^This id names a heading; delete_node removes it, replace_nodes rewrites it, move_nodes moves it, and an insert's after_node_id puts new content after it\. set_image takes an image's id/,
  );
  refusedKind(doc, { op: "delete_node", node_id: image }, /names an image; set_image changes it/);
  refusedKind(
    doc,
    { op: "set_image", node_id: paragraph, alt: "x" },
    /set_image takes an image's id/,
  );
  for (const operation of [
    { op: "replace_match", replacement: "x" },
    { op: "format_match", add: { strong: true } },
    { op: "set_node", type: "paragraph" },
  ])
    refusedKind(
      doc,
      { ...operation, node_id: image, match_text: "Intro" },
      new RegExp(`${operation.op} takes a node's id`),
    );
  // A wrong kind anywhere refuses the batch before any operation runs.
  assert.throws(
    () =>
      edit(doc, [
        { op: "set_title", title: "Changed" },
        { op: "delete_node", node_id: image },
      ]),
    { code: "wrong_address_kind" },
  );
  assert.throws(
    () => edit(doc, [{ op: "delete_node", node_id: A.getObjectId(doc.blocks[keys[0]]) }]),
    { code: "node_not_found" },
  );
});
const ASSET = "a".repeat(64);
const pick = (entry, names) => Object.fromEntries(names.map((name) => [name, entry[name]]));
const dataframe = { type: "dataframe", attrs: { asset_id: "b".repeat(64) } };

test("old address fields are refused like any field an operation doesn't take", () => {
  const { doc, keys } = page();
  const [paragraph] = nodesOf(doc, keys[0]);
  for (const operation of [
    { op: "delete_node", block_id: keys[0] },
    {
      op: "replace_match",
      node_id: paragraph,
      node_index: 0,
      match_text: "Intro",
      replacement: "x",
    },
    { op: "insert_markdown", markdown: "x", after_block_id: keys[0] },
    { op: "set_image", node_id: imageIds(doc, keys[0])[0].id, image_id: "1@ab", alt: "x" },
    { op: "insert_image", asset_id: ASSET, alt: "", after_block_id: null },
    { op: "insert_node", ...dataframe, after_block_id: null },
  ])
    assert.throws(
      () => edit(doc, [operation]),
      /does not take|requires/,
      JSON.stringify(operation),
    );
  // A block's key is not an address.
  assert.throws(() => edit(doc, [{ op: "delete_node", node_id: keys[0] }]), /node_id must be/);
});

test("a node's id scopes a text operation to that node", () => {
  const { doc, keys } = page(["Alpha one\n\nBeta one\n\nGamma one"]);
  const [, beta, gamma] = nodesOf(doc, keys[0]);
  assert.throws(
    () =>
      edit(doc, [{ op: "replace_match", node_id: beta, match_text: "Missing", replacement: "1" }]),
    /found 0 matches/,
  );
  const { doc: after, result } = editResult(doc, [
    { op: "replace_match", node_id: beta, match_text: "one", replacement: "two" },
    { op: "format_match", node_id: gamma, match_text: "Gamma", add: { strong: true } },
    { op: "set_node", node_id: beta, match_text: "two", type: "heading", attrs: { level: 2 } },
  ]);
  assert.deepEqual(result.edits, [
    { op: "replace_match", node_id: beta, matched: 1 },
    { op: "format_match", node_id: gamma, matched: 1 },
    { op: "set_node", node_id: beta, matched: 1 },
  ]);
  assert.equal(
    projectReadContent(after, {}).blocks[0].markdown,
    "Alpha one\n\n## Beta two\n\n**Gamma** one",
  );
  // An occurrence counts matches inside the node.
  const counted = edit(doc, [
    { op: "replace_match", node_id: beta, match_text: "e", occurrence: 1, replacement: "E" },
  ]);
  assert.match(projectReadContent(counted, {}).blocks[0].markdown, /^Alpha one\n\nBEta one/);
});

test("results name what each operation addressed, by id", () => {
  const { doc, keys } = page();
  const [paragraph, heading] = nodesOf(doc, keys[0]);
  const [{ id: image }] = imageIds(doc, keys[0]);
  const [list, quote] = nodesOf(doc, keys[1]);
  const [closing] = nodesOf(doc, keys[2]).slice(-1);
  const { doc: after, result } = editResult(doc, [
    { op: "delete_node", node_id: heading },
    { op: "set_image", node_id: image, alt: "A chart" },
    { op: "replace_nodes", node_id: list, through_node_id: quote, markdown: "One\n\n## Two" },
    { op: "move_nodes", node_id: closing, after_node_id: null },
    { op: "set_title", title: "Renamed" },
  ]);
  assert.deepEqual(result.edits, [
    { op: "delete_node", node_id: heading, type: "heading" },
    { op: "set_image", node_id: image },
    {
      op: "replace_nodes",
      node_id: list,
      through_node_id: quote,
      nodes: nodesOf(after, keys[1]),
    },
    { op: "move_nodes", nodes: [nodesOf(after, keys[0])[0]] },
  ]);
  assert.equal(nodesOf(after, keys[1]).length, 2);
  assert.equal(nodesOf(after, keys[0])[1], paragraph);
  // No block key reaches a result.
  const text = JSON.stringify(result);
  for (const key of keys) assert.ok(!text.includes(key), key);
});

test("inserts return the new ids, and the next request uses them with no read", () => {
  const { doc, keys } = page();
  const { doc: first, result } = editResult(doc, [
    {
      op: "insert_markdown",
      markdown: "## New\n\nBody text",
      after_node_id: nodesOf(doc, keys[0]).at(-1),
    },
    { op: "insert_image", asset_id: ASSET, alt: "Picture", after_node_id: null },
    { op: "insert_node", ...dataframe },
  ]);
  const [markdown, picture, table] = result.edits;
  assert.deepEqual(markdown, {
    op: "insert_markdown",
    nodes: nodesOf(first, keys[0]).slice(-2),
  });
  assert.equal(markdown.nodes.length, 2);
  assert.deepEqual(picture, {
    op: "insert_image",
    nodes: [nodesOf(first, keys[0])[0]],
    image: imageIds(first, keys[0])[0].id,
    asset_id: ASSET,
    asset_url: `/api/pages/${pageId}/assets/${ASSET}`,
    alt: "Picture",
  });
  assert.deepEqual(nodesOf(first, keys[0]).slice(1, -2), nodesOf(doc, keys[0]));
  assert.equal(table.node_id, undefined);
  assert.equal(table.type, "dataframe");
  assert.deepEqual(pick(table, ["op", "nodes"]), {
    op: "insert_node",
    nodes: [nodesOf(first, keys[2]).at(-1)],
  });
  assert.deepEqual(nodesOf(first, keys[2]).slice(0, -1), nodesOf(doc, keys[2]));
  for (const id of [...markdown.nodes, ...picture.nodes, picture.image, ...table.nodes])
    assert.match(id, ADDRESS_PATTERN);
  // The next request, built from the result alone.
  const { doc: second, result: next } = editResult(first, [
    { op: "replace_match", node_id: markdown.nodes[1], match_text: "Body", replacement: "Changed" },
    { op: "set_image", node_id: picture.image, alt: "Retitled" },
    {
      op: "move_nodes",
      node_id: markdown.nodes[0],
      through_node_id: markdown.nodes[1],
      after_node_id: null,
    },
    { op: "insert_markdown", markdown: "After the image", after_node_id: picture.nodes[0] },
    { op: "delete_node", node_id: table.nodes[0] },
  ]);
  assert.equal(next.edits.length, 5);
  assert.equal(Object.hasOwn(next.edits[2], "removed_block"), false);
  assert.deepEqual(orderedBlockIds(second), keys);
  const blocks = projectReadContent(second, {}).blocks;
  assert.match(
    blocks[0]?.markdown,
    /^## New\n\nChanged text\n\n!\[Retitled\]\([^)]*\)\n\nAfter the image\n\nIntro /,
  );
  assert.deepEqual(nodesOf(second, keys[2]), nodesOf(doc, keys[2]));
});

test("ids resolve again after each operation, so a batch can address what moved", () => {
  const { doc, keys } = page(["First\n\nSecond\n\nThird"]);
  const [, second, third] = nodesOf(doc, keys[0]);
  const after = edit(doc, [
    {
      op: "replace_match",
      node_id: second,
      match_text: "Second",
      replacement: "A much longer second",
    },
    { op: "delete_node", node_id: second },
    { op: "replace_match", node_id: third, match_text: "Third", replacement: "Last" },
  ]);
  assert.equal(projectReadContent(after, {}).blocks[0].markdown, "First\n\nLast");
  assert.throws(
    () =>
      edit(doc, [
        { op: "delete_node", node_id: second, through_node_id: third },
        { op: "delete_node", node_id: third },
      ]),
    { code: "node_not_found" },
  );
});

test("no caller id reaches getCursorPosition through an edit batch", () => {
  const { doc, keys } = page();
  const foreign = A.getCursor(doc, textPath(keys[1]), 2);
  for (const node_id of [foreign, `5@${A.getActorId(doc)}`, "1@" + "a".repeat(190)]) {
    spied.getCursorPosition.length = 0;
    assert.throws(
      () => edit(doc, [{ op: "replace_match", node_id, match_text: "Intro", replacement: "x" }]),
      { code: "node_not_found" },
    );
    assert.equal(
      spied.getCursorPosition.some((args) => args.includes(node_id)),
      false,
    );
  }
});

test("comments accept outline.entries[].node_id and refuse block object ids", () => {
  const { doc, keys } = page();
  const [paragraph] = nodesOf(doc, keys[0]);
  assert.throws(
    () => edit(doc, [{ op: "delete_node", node_id: A.getObjectId(doc.blocks[keys[0]]) }]),
    (error) => error.code === "node_not_found",
  );
  // A non-passage comment given a top-level outline node_id resolves to its parent block.
  const guarded = guardCommentIntent(doc, "manage_page_comment", {
    action: "add",
    node_id: paragraph,
    body: "Note on this paragraph",
  });
  assert.equal(guarded.block_id, keys[0]);
});

test("mixed passage edits keep node addresses accurate and refresh image span indexes for set_image", () => {
  const { doc, keys } = page(["Intro ![chart](https://example.org/a.png) tail\n\nSecond line"]);
  const [first, second] = nodesOf(doc, keys[0]);
  const [image] = imageIds(doc, keys[0]);
  // Formatting "tr" splits the text span before the inline image, and
  // lengthening "Intro" shifts both the image and the second paragraph.
  const after = edit(doc, [
    { op: "format_match", node_id: first, match_text: "tr", add: { strong: true } },
    { op: "replace_match", node_id: first, match_text: "In", replacement: "Extended In" },
    { op: "replace_match", node_id: second, match_text: "Second", replacement: "Updated" },
    { op: "set_image", node_id: image.id, alt: "Refreshed chart" },
  ]);
  const md = projectReadContent(after, {}).blocks[0].markdown;
  assert.match(
    md,
    /Extended In\*\*tr\*\*o !\[Refreshed chart\]\(https:\/\/example\.org\/a\.png\) tail/,
  );
  assert.match(md, /\n\nUpdated line$/);
});
