// In-place inserts through the whole host: edit_page with a top-level node's
// id as after_node_id, over MCP, with the revision rules every insert has.
import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { fixture, pageId } from "./trash-fixture.mjs";
import { ADDRESS_PATTERN } from "../model/addresses.ts";

const origin = "https://pages.invalid";
let nonces = 0;
const nonce = () => `in-place-${String(++nonces).padStart(4, "0")}-${crypto.randomUUID()}`;

async function session(t) {
  const f = await fixture(t, { env: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin } });
  let id = 0;
  const call = async (name, args, { ok = true } = {}) => {
    const response = await worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${f.tokens.owner}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: { page_id: pageId, ...args } },
        }),
      }),
      f.env,
    );
    assert.equal(response.status, 200, name);
    const { result } = await response.json();
    assert.equal(!result.isError, ok, `${name}: ${JSON.stringify(result.structuredContent)}`);
    return result.structuredContent;
  };
  return { f, call };
}

test("an insert after a node lands directly after it; receipts chain the next request", async (t) => {
  const { f, call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const [entry] = read.outline.entries;
  const written = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [
      {
        op: "replace_nodes",
        node_id: entry.node_id,
        markdown: "First.\n\nLast.",
      },
    ],
  });
  const [first, last] = written.result.edits[0].nodes;

  // One batch: two inserts after different nodes, applied in order.
  const batch = await call("edit_page", {
    revision: written.revision,
    nonce: nonce(),
    operations: [
      { op: "insert_markdown", markdown: "## Middle", after_node_id: first },
      { op: "insert_markdown", markdown: "Tail.", after_node_id: last },
    ],
  });
  for (const edit of batch.result.edits) {
    assert.deepEqual(Object.keys(edit).sort(), ["nodes", "op"]);
    for (const id of edit.nodes) assert.match(id, ADDRESS_PATTERN);
  }
  const middle = batch.result.edits[0].nodes[0];
  // The next request anchors on a node the last one inserted, with no read.
  const chained = await call("edit_page", {
    revision: batch.revision,
    nonce: nonce(),
    operations: [{ op: "insert_markdown", markdown: "Under the heading.", after_node_id: middle }],
  });
  const under = chained.result.edits[0].nodes[0];
  const after = await call("read_page", { projection: "markdown" });
  assert.equal(after.blocks.length, 1);
  assert.equal(
    after.blocks[0].markdown,
    "First.\n\n## Middle\n\nUnder the heading.\n\nLast.\n\nTail.",
  );
  const { outline } = await call("read_page", { include_content: false });
  assert.deepEqual(
    outline.entries.map((entry) => entry.node_id),
    [first, middle, under, last, batch.result.edits[1].nodes[0]],
  );
  const nodes = await call("read_page", { node_ids: [middle, under] });
  assert.deepEqual(
    nodes.nodes.map((node) => [node.node_id, node.type]),
    [
      [middle, "heading"],
      [under, "paragraph"],
    ],
  );
  // The block's key never reaches a result.
  const keys = Object.keys(f.page.handle.doc().blocks);
  for (const key of keys) assert.ok(!JSON.stringify([batch, chained]).includes(key));
});

test("an insert after a node applies past a changed revision while the node stands", async (t) => {
  const { call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const node = read.outline.entries[0].node_id;
  const after = (id, markdown) => ({ op: "insert_markdown", markdown, after_node_id: id });
  const moved = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [after(node, "One.")],
  });
  const one = moved.result.edits[0].nodes[0];
  // The Page moved past this revision, and the node it names still stands.
  const rebased = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [after(node, "Two.")],
  });
  assert.deepEqual(rebased.concurrency, {
    rebased: true,
    base_revision: read.revision,
    observed_revision: moved.revision,
  });
  // Directly after the node, ahead of what the other request put there.
  const { outline } = await call("read_page", { include_content: false });
  assert.deepEqual(
    outline.entries.slice(0, 3).map((entry) => entry.node_id),
    [node, rebased.result.edits[0].nodes[0], one],
  );
  // Page scope holds the same insert to the revision it read.
  const exact = await call(
    "edit_page",
    {
      revision: read.revision,
      nonce: nonce(),
      conflict_scope: "page",
      operations: [after(node, "Three.")],
    },
    { ok: false },
  );
  assert.equal(exact.code, "stale_revision", JSON.stringify(exact));
  // A node deleted since the read is named, with the revision to read at.
  const deleted = await call("edit_page", {
    revision: rebased.revision,
    nonce: nonce(),
    operations: [{ op: "delete_node", node_id: one }],
  });
  const gone = await call(
    "edit_page",
    { revision: moved.revision, nonce: nonce(), operations: [after(one, "Four.")] },
    { ok: false },
  );
  assert.equal(gone.code, "edit_conflict", JSON.stringify(gone));
  assert.deepEqual(gone.conflicts, [{ node_id: one, reason: "anchor_deleted" }]);
  assert.equal(gone.current_revision, deleted.revision);
  // An id made after the revision named is no anchor a read there gave.
  const unread = await call(
    "edit_page",
    { revision: read.revision, nonce: nonce(), operations: [after(one, "Five.")] },
    { ok: false },
  );
  assert.equal(unread.code, "stale_revision", JSON.stringify(unread));
});

test("target scope refuses an insert, and a join refusal leaves the Page as it was", async (t) => {
  const { call } = await session(t);
  const read = await call("read_page", { include_content: false });
  const node = read.outline.entries[0].node_id;
  const moved = await call("edit_page", {
    revision: read.revision,
    nonce: nonce(),
    operations: [{ op: "insert_markdown", markdown: "One.", after_node_id: node }],
  });
  const scoped = await call(
    "edit_page",
    {
      revision: moved.revision,
      nonce: nonce(),
      conflict_scope: "target",
      operations: [{ op: "insert_markdown", markdown: "Two.", after_node_id: node }],
    },
    { ok: false },
  );
  assert.equal(scoped.code, "invalid_edit_selector");
  // A join refusal leaves the Page as it was.
  const listed = await call("edit_page", {
    revision: moved.revision,
    nonce: nonce(),
    operations: [{ op: "insert_markdown", markdown: "- a", after_node_id: node }],
  });
  const list = listed.result.edits[0].nodes[0];
  const joined = await call(
    "edit_page",
    {
      revision: listed.revision,
      nonce: nonce(),
      operations: [
        { op: "set_title", title: "Changed" },
        { op: "insert_markdown", markdown: "- b", after_node_id: list },
      ],
    },
    { ok: false },
  );
  assert.equal(joined.code, "nodes_would_join");
  const after = await call("read_page", { include_content: false });
  assert.equal(after.revision, listed.revision);
  assert.notEqual(after.title, "Changed");
});

test("MCP can recolor one cell in an inserted table without changing text or other marks", async (t) => {
  const { call } = await session(t);
  const initial = await call("read_page", { include_content: false });
  const markdown = [
    "| Metric | Change | Prior |",
    "| --- | --- | --- |",
    "| Revenue | **+12%** | +12% |",
    '| Returns | <span data-text-color="red">-4%</span> | 0% |',
  ].join("\n");
  await call("edit_page", {
    revision: initial.revision,
    nonce: nonce(),
    operations: [
      { op: "insert_markdown", after_node_id: initial.outline.entries[0].node_id, markdown },
    ],
  });
  let page = await call("read_page", { projection: "markdown" });
  const table = page.outline.entries.find((entry) => entry.type === "table");
  const rows = await call("read_page", { node_ids: table.rows.map((row) => row.node_id) });
  assert.equal(rows.nodes[0].cells[0], "Metric");
  const revenue = rows.nodes.find((row) => row.cells[0] === "Revenue");
  const target = { op: "format_match", node_id: revenue.node_id, column: "Change" };
  const format = (marks, options) =>
    call(
      "edit_page",
      {
        revision: page.revision,
        nonce: nonce(),
        operations: [{ ...target, ...marks }],
      },
      options,
    );
  const original = page.blocks[0].markdown;
  assert.ok(original.includes(markdown));
  for (const add of [
    { color: "green" },
    { color: "green", variant: "light" },
    { color: "green" },
    { color: "blue" },
    { color: "gray" },
    { color: "gray", variant: "light" },
    { color: "red", variant: "light" },
  ]) {
    await format({ add });
    page = await call("read_page", { projection: "markdown" });
    assert.equal(
      page.blocks[0].markdown,
      original.replace(
        "+12%",
        `<span data-text-color="${add.color}"${add.variant ? ' data-variant="light"' : ""}>+12%</span>`,
      ),
    );
  }
  await format({ remove: ["color"], add: { highlight: "red" } });
  page = await call("read_page", { projection: "markdown" });
  assert.equal(
    page.blocks[0].markdown,
    original.replace("+12%", '<mark data-color="red">+12%</mark>'),
  );
  await format({ remove: ["highlight"] });
  page = await call("read_page", { projection: "markdown" });
  assert.equal(page.blocks[0].markdown, original);
  for (const [base, expected] of [
    [null, "gray"],
    ["green", "green"],
  ]) {
    if (base) {
      await format({ add: { color: base } });
      page = await call("read_page", { projection: "markdown" });
    }
    await format({ add: { variant: "light" } });
    page = await call("read_page", { projection: "markdown" });
    assert.equal(
      page.blocks[0].markdown,
      original.replace(
        "+12%",
        `<span data-text-color="${expected}" data-variant="light">+12%</span>`,
      ),
    );
    await format({ remove: ["color"] });
    page = await call("read_page", { projection: "markdown" });
  }
  for (const add of [
    { variant: "dark" },
    { color: "muted" },
    { color: "green", variant: "dark" },
  ]) {
    const failure = await format({ add }, { ok: false });
    assert.equal(failure.error_reason, "field_invalid");
    assert.equal(failure.field, "add");
  }
  await format({ add: { color: "#ffffff" } }, { ok: false });
  assert.equal((await call("read_page", { projection: "markdown" })).blocks[0].markdown, original);
});
