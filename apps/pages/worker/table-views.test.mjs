// A view or a dataframe that reads a live table shows it on its Page, as the
// table's own node does (page-tables.ts tablesOn).
import assert from "node:assert/strict";
import { test } from "node:test";
import { tableWorld } from "./table-fixture.mjs";

const VEGA_LITE = "application/vnd.vegalite.v6+json";
const text = (value) => JSON.stringify(value);
const chart = (id, extra = {}) => ({
  op: "set_view",
  view_id: "runs",
  view_revision: null,
  title: "Runs",
  media_type: VEGA_LITE,
  spec: { data: { name: "runs" }, mark: "bar", encoding: { x: { field: "Name" } } },
  data: { runs: { source_id: id, ...extra } },
});
const node = { op: "insert_node", type: "view", attrs: { view_id: "runs" } };

/** A table on a Page the member can't open, and a Page of theirs to read. */
async function world(t) {
  const w = await tableWorld(t);
  const [home, second] = [await w.page("Home"), await w.page("Second")];
  await w.role(second, "viewer");
  const table = await w.makeOk("owner", home);
  const change = async (who, page_id, ...operations) => {
    const { body } = await w.call(who, "read_page", { page_id });
    return w.call(who, "edit_page", {
      page_id,
      revision: body.revision,
      nonce: w.key(),
      operations,
    });
  };
  const reads = async (who = "member") => (await w.read(who, table, { page_id: second })).status;
  return { w, home, second, table, change, reads };
}

test("a placed view shows its table to the Page's readers, until it is taken off", async (t) => {
  const { w, second, table, change, reads } = await world(t);
  const set = await change("owner", second, chart(table));
  assert.equal(set.status, 200, text(set.body));
  assert.equal(await reads(), 404, "a view that isn't on the Page shows nothing");
  assert.equal((await change("owner", second, node)).status, 200);
  const read = await w.read("member", table, { page_id: second });
  assert.deepEqual([read.status, read.body.can_write], [200, false]);
  const listed = await w.call("member", "read_table", { page_id: second });
  assert.deepEqual(
    listed.body.tables.map(({ table_id }) => table_id),
    [table],
  );
  const { body } = await w.call("owner", "read_page", { page_id: second, outline: "nodes" });
  const { node_id } = body.outline.entries.find(({ type }) => type === "view");
  assert.equal((await change("owner", second, { op: "delete_node", node_id })).status, 200);
  assert.equal(await reads(), 404);
  // Put back, it needs no sharing again.
  assert.equal((await change("owner", second, node)).status, 200);
  assert.equal(await reads(), 200);
});

test("only someone who can edit a table can give a view of it to other people", async (t) => {
  const { w, home, second, table, change } = await world(t);
  const own = await w.page("The member's own", "member");
  const unseen = await change("member", own, chart(table));
  assert.deepEqual([unseen.status, unseen.body.code], [404, "table_not_found"]);
  await w.role(home, "viewer");
  const reader = await change("member", own, chart(table));
  assert.deepEqual([reader.status, reader.body.code], [403, "table_read_only"]);
  const frame = {
    op: "insert_node",
    type: "dataframe",
    attrs: { binding: { source_id: table } },
  };
  assert.equal((await change("member", own, frame)).status, 403);
  await w.role(home, "editor");
  // On a Page of the table's root, and on no other.
  for (const operation of [chart(table), frame]) {
    const { status, body } = await change("member", own, operation);
    assert.deepEqual([status, body.code], [403, "table_outside_project"]);
  }
  await w.role(second, "editor");
  assert.equal((await change("member", second, chart(table))).status, 200);
  assert.equal((await change("member", second, frame)).status, 200);
});

test("a dataframe shows its table, and deleting it takes the table off", async (t) => {
  const { w, second, table, change, reads } = await world(t);
  const made = await change("owner", second, {
    op: "insert_node",
    type: "dataframe",
    attrs: { binding: { source_id: table }, title: "Runs" },
  });
  assert.equal(made.status, 200, text(made.body));
  assert.equal(await reads(), 200);
  const { body } = await w.call("owner", "read_page", { page_id: second, outline: "nodes" });
  const { node_id } = body.outline.entries.find(({ type }) => type === "dataframe");
  const gone = await change("owner", second, { op: "delete_node", node_id });
  assert.deepEqual([gone.status, gone.body.unshared_tables], [200, [table]], text(gone.body));
  assert.equal(await reads(), 404);
});

test("a live table is refused where only a file will do", async (t) => {
  const { second, table, change } = await world(t);
  const pinned = await change("owner", second, chart(table, { revision: "1" }));
  assert.deepEqual([pinned.status, pinned.body.code], [400, "invalid_view"]);
  const module = await change("owner", second, {
    op: "set_view",
    view_id: "code",
    view_revision: null,
    title: "Code",
    module: { source_id: table },
  });
  assert.deepEqual([module.status, module.body.code], [400, "invalid_view"]);
  const frame = await change("owner", second, {
    op: "insert_node",
    type: "dataframe",
    attrs: { binding: { source_id: table, revision: "1" } },
  });
  assert.equal(frame.status, 400);
});
