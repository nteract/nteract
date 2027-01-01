// What keeps a live table's people, its past values and its storage in bounds,
// over the real gateway, Page and Catalog hosts: who may share it, what a tab
// that catches up is sent, how many an account may have and how fast it may
// write, and what a purged Page leaves behind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TABLE_LEASE_MS } from "../shared/table-frames.ts";
import { sockets, tableWorld } from "./table-fixture.mjs";
import { newTableId } from "./table-tools.ts";

const text = (value) => JSON.stringify(value);
test("placing off a table that never existed answers not found, not a fault", async (t) => {
  const w = await tableWorld(t);
  const page = await w.page("A");
  const id = await newTableId("owner", "no-such-table");
  const answer = await w.api("owner", `/${id}/place`, { on: page, remove: true });
  assert.equal(answer.status, 404);
  assert.equal(answer.body.code, "table_not_found");
});

test("whoever can edit a table can show it on a Page of its root they can edit, and a reader can't", async (t) => {
  const w = await tableWorld(t);
  const [shared, second] = [await w.page("Shared"), await w.page("Second")];
  const table = await w.makeOk("owner", shared);
  await w.role(second, "editor");
  await w.role(shared, "viewer");
  const inserted = await w.insert("member", second, table);
  assert.deepEqual([inserted.status, inserted.body.code], [403, "table_read_only"]);
  const placed = await w.api("member", `/${table}/place`, { on: second });
  assert.deepEqual([placed.status, placed.body.code], [403, "table_read_only"]);
  // A create names its own table, never one that exists.
  const aimed = await w.edit("member", table, { page_id: second, title: "Mine" });
  assert.notEqual(aimed.status, 200);
  // An editor's agent may, with a key that can't manage sharing.
  await w.role(shared, "editor");
  assert.equal((await w.insert("member", second, table, false)).status, 200);
  await w.role(shared, "none");
  assert.equal((await w.read("member", table)).status, 404);
  assert.equal((await w.edit("member", table, { title: "Mine" })).status, 404);
  // The owner still shares the second Page with them, to read the table there.
  assert.equal((await w.read("member", table, { page_id: second })).body.can_write, false);
  await w.role(second, "none");
  assert.equal((await w.read("member", table, { page_id: second })).status, 404);
});

test("another Page shows a table live and read-only, for as long as it has a node for it", async (t) => {
  const w = await tableWorld(t);
  const [home, second] = [await w.page("Home"), await w.page("Second")];
  await w.role(second, "editor");
  const table = await w.makeOk("owner", home);
  assert.equal((await w.insert("owner", second, table, false)).status, 200);
  const here = { page_id: second };
  assert.equal((await w.read("member", table, here)).body.rows.length, 1);
  const refused = await w.edit("member", table, { ...here, title: "Mine" });
  assert.deepEqual([refused.status, refused.body.code], [403, "table_read_only"]);
  // The table itself isn't theirs to open.
  assert.equal((await w.read("member", table)).status, 404);
  assert.equal((await w.api("member", `/${table}/places`)).status, 404);
  const opened = sockets(t);
  const [hello] = (await w.watch(opened, "member", table, `?page=${second}`)).sent;
  assert.deepEqual([hello.can_write, hello.can_open, hello.placed], [false, false, true]);
  // An editor there may place a second node, and can't pass it on to a Page of theirs.
  assert.equal((await w.insert("member", second, table, false)).status, 200);
  const own = await w.page("Own", "member");
  assert.equal((await w.insert("member", own, table)).status, 404);
  // Told of the table and with no node for it, a Page shows nothing.
  const third = await w.page("Third");
  await w.role(third, "editor");
  assert.equal((await w.api("owner", `/${table}/place`, { on: third })).status, 200);
  assert.equal((await w.read("member", table, { page_id: third })).status, 404);
  assert.equal((await w.insert("member", third, table)).status, 404);
});

test("a table made in a Project belongs to the Project, for whoever can edit it", async (t) => {
  const w = await tableWorld(t);
  const { project_id } = await w.createProject("Lab");
  const page = await w.page("Inside", "owner", { project_id });
  await w.role(page, "editor");
  const table = await w.makeOk("owner", page);
  await w.insert("owner", page, table);
  const { places } = (await w.api("owner", `/${table}/places`)).body;
  assert.deepEqual(
    places.map((place) => [place.project_id, place.page_id === page, place.home === true]),
    [
      [project_id, false, true],
      [null, true, false],
    ],
  );
  // Someone with that Page alone reads it there. Their own table is the Page's.
  assert.equal((await w.read("member", table)).status, 404);
  assert.equal((await w.read("member", table, { page_id: page })).body.can_write, false);
  const guest = await w.makeOk("member", page, { title: "Guest" });
  assert.equal((await w.edit("member", guest, { title: "Theirs" })).status, 200);
  const at = async () => (await w.call("owner", "get_project_access", { project_id })).body;
  const set = await w.call("owner", "manage_project_access", {
    project_id,
    action: "set_role",
    principal: w.member,
    role: "editor",
    expected_revision: (await at()).access?.revision ?? 0,
    nonce: w.key(),
  });
  assert.equal(set.status, 200, text(set.body));
  assert.equal((await w.edit("member", table, { title: "Ours" })).status, 200);
  // It is the Project's with no Page showing it, and outlives the Page.
  const listed = async () => {
    const { body } = await w.call("owner", "read_table", { project_id });
    return body.tables.map(({ title }) => title);
  };
  assert.deepEqual(await listed(), ["Ours"]);
  await w.trash(page);
  assert.equal((await w.purge(page)).status, 200);
  await w.settle();
  assert.deepEqual(await listed(), ["Ours"]);
  assert.equal((await w.read("owner", guest)).status, 404);
  assert.equal(await w.slots(), 1);
});

test("delete_node takes the table off that Page once its last node is gone", async (t) => {
  const w = await tableWorld(t);
  const [first, second] = [await w.page("First"), await w.page("Second")];
  await w.role(second, "editor");
  const table = await w.makeOk("owner", first);
  const nodes = async (pageId) => {
    const { body } = await w.call("owner", "read_page", { page_id: pageId, outline: "nodes" });
    return {
      revision: body.revision,
      ids: body.outline.entries
        .filter(({ type }) => type === "dataframe")
        .map(({ node_id }) => node_id),
    };
  };
  const drop = async (who, pageId, id, { person = true, nonce = w.key(), revision } = {}) =>
    w.call(
      who,
      "edit_page",
      {
        page_id: pageId,
        revision: revision ?? (await nodes(pageId)).revision,
        nonce,
        operations: [{ op: "delete_node", node_id: id }],
      },
      person,
    );
  const outcome = ({ status, body }) => [status, body.unshared_tables];
  const place = async () => {
    assert.equal((await w.insert("owner", second, table)).status, 200);
    return (await nodes(second)).ids.at(-1);
  };
  const seen = async () => (await w.read("member", table, { page_id: second })).status;

  // An editor of the Page may, whatever they can do to the table.
  let node = await place();
  assert.equal(await seen(), 200);
  assert.deepEqual(outcome(await drop("member", second, node, { person: false })), [200, [table]]);
  assert.equal(await seen(), 404);
  assert.equal((await w.insert("member", second, table)).status, 404, "and can't put it back");

  // One node of two leaves it there; the last takes it off.
  const other = await place();
  node = await place();
  assert.deepEqual(outcome(await drop("owner", second, node)), [200, undefined]);
  assert.equal(await seen(), 200);
  const { revision } = await nodes(second);
  const nonce = w.key();
  w.tableFaults.set("/internal/table/place", "before");
  assert.equal((await drop("owner", second, other, { nonce, revision })).status, 503);
  w.tableFaults.clear();
  assert.deepEqual(outcome(await drop("owner", second, other, { nonce, revision })), [
    200,
    [table],
  ]);
  assert.equal(await seen(), 404);
  assert.equal((await w.read("owner", table)).status, 200);
  // Sent once more after the table is back, the same edit takes nothing off.
  await place();
  assert.deepEqual(outcome(await drop("owner", second, other, { nonce, revision })), [
    200,
    undefined,
  ]);
  assert.equal(await seen(), 200);

  // It never leaves the Page it belongs to.
  await w.insert("owner", first, table);
  const last = (await nodes(first)).ids.at(-1);
  assert.deepEqual(outcome(await drop("owner", first, last)), [200, undefined]);
  assert.equal((await w.read("owner", table)).status, 200);
});

test("the owner sees and removes every Page that shows it, and others learn only how many", async (t) => {
  const w = await tableWorld(t);
  const first = await w.page("Mine");
  await w.role(first, "viewer");
  const table = await w.makeOk("owner", first);
  const other = await w.page("Other");
  await w.role(other, "editor");
  assert.equal((await w.insert("owner", other, table)).status, 200);
  const hidden = await w.page("Hidden");
  assert.equal((await w.insert("owner", hidden, table)).status, 200);

  const listed = await w.api("owner", `/${table}/places`);
  assert.equal(listed.body.owner, true);
  assert.deepEqual(
    listed.body.places.map(({ page_id, title, home }) => [page_id, title, home]),
    [
      [first, "Mine", true],
      [other, "Other", undefined],
      [hidden, "Hidden", undefined],
    ],
  );
  // Anyone else learns only that there are Pages they can't open.
  const seen = await w.api("member", `/${table}/places`);
  assert.deepEqual(
    [seen.body.owner, seen.body.places.map(({ page_id }) => page_id), seen.body.hidden],
    [false, [first, other], 1],
  );
  // Stopping it takes edit access to the Page or to the table.
  const off = (who, on) => w.api(who, `/${table}/place`, { on, remove: true });
  assert.equal((await off("member", hidden)).body.code, "table_read_only");
  assert.equal((await off("owner", hidden)).status, 200);
  assert.equal((await off("owner", other)).status, 200);
  await w.role(first, "none");
  assert.equal((await w.read("member", table, { page_id: other })).status, 404);
});

test("a table an editor makes is the Page owner's, and the editor's removal ends their access", async (t) => {
  const w = await tableWorld(t);
  const shared = await w.page("Shared");
  await w.role(shared, "editor");
  const table = await w.makeOk("member", shared);
  assert.equal((await w.api("member", `/${table}/places`)).body.owner, false);
  assert.equal((await w.api("owner", `/${table}/places`)).body.owner, true);
  const opened = sockets(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const socket = await w.watch(opened, "member", table);
  assert.equal(socket.sent.at(-1).t, "ready");
  await w.role(shared, "none");
  assert.equal((await w.read("member", table)).status, 404);
  t.mock.timers.tick(TABLE_LEASE_MS);
  const before = socket.sent.length;
  assert.equal((await w.edit("owner", table, { title: "Later" })).status, 200);
  assert.equal(socket.sent.length, before);
  assert.ok(socket.closed);
});

test("taking a table off a Page closes the sockets that Page admitted at once", async (t) => {
  const w = await tableWorld(t);
  const [first, second] = [await w.page("First"), await w.page("Second")];
  await w.role(second, "viewer");
  const table = await w.makeOk("owner", first);
  assert.equal((await w.insert("owner", second, table)).status, 200);
  const socket = await w.watch(sockets(t), "member", table, `?page=${second}`);
  assert.equal(socket.sent.at(-1).t, "ready");
  assert.equal((await w.api("owner", `/${table}/place`, { on: second, remove: true })).status, 200);
  assert.ok(socket.closed);
});

test("a tab that catches up is sent what the table holds now, and nothing it has lost", async (t) => {
  const w = await tableWorld(t);
  const shared = await w.page("Shared");
  const table = await w.makeOk("owner", shared, {
    columns: [{ column_id: "name" }, { column_id: "pay" }],
    upsert_rows: [
      { row_id: "a", cells: { name: "A", pay: "secret-1" } },
      { row_id: "b", cells: { name: "secret-2" } },
    ],
  });
  const edits = [
    { patch_rows: [{ row_id: "a", cells: { name: "secret-3" } }] },
    { patch_rows: [{ row_id: "a", cells: { name: "Now" } }] },
    { title: "secret-4" },
    { title: "Pay" },
    { upsert_rows: [{ row_id: "temp-row", cells: { name: "secret-5" } }] },
    { delete_rows: ["temp-row", "b"] },
    { columns: [{ column_id: "gone", name: "secret-6" }] },
    { delete_columns: ["gone", "pay"] },
  ];
  for (const edit of edits) assert.equal((await w.edit("owner", table, edit)).status, 200);
  await w.role(shared, "viewer");
  const opened = sockets(t);
  for (let since = 0; since <= edits.length + 1; since++) {
    const { sent } = await w.watch(opened, "member", table, `?since=${since}`);
    assert.doesNotMatch(text(sent), /secret/, `since ${since}`);
    assert.equal(sent.at(-1).seq, edits.length + 1);
    // A row this tab could have held is named as gone. One made and deleted
    // since isn't named at all.
    assert.equal(/temp-row/.test(text(sent)), since === 6, `since ${since}`);
  }
  for (const args of [{}, { history: 50 }, { describe: true }])
    assert.doesNotMatch(text((await w.read("member", table, args)).body), /secret|temp-row/);
  // Its owner could undo the deletion, and is told what it took.
  assert.match(text((await w.read("owner", table, { history: 50 })).body), /secret-5/);
  // Someone who may write learns none of it from a refusal or a receipt.
  await w.role(shared, "editor");
  const nonce = w.key();
  for (const edit of [
    { patch_rows: [{ row_id: "a", cells: { name: "x" }, expected: { name: "Old" } }] },
    { patch_rows: [{ row_id: "b", cells: { name: "x" } }] },
    { title: "Pay", nonce },
    { title: "Pay", nonce },
  ])
    assert.doesNotMatch(text((await w.edit("member", table, edit)).body), /secret/);
});

const limitTo = (w, principal, limit) =>
  w.db
    .prepare(
      "INSERT OR REPLACE INTO pages_quota_rules (match_kind, match_value, page_limit, note, updated_at) VALUES ('principal', ?, ?, NULL, 0)",
    )
    .bind(principal, limit)
    .run();
async function limited(t, limit) {
  const w = await tableWorld(t);
  const { migrateQuotaRules, resetPageQuotaCache } = await import("./page-quota.ts");
  const page = await w.page("Tables");
  await migrateQuotaRules(w.db);
  const set = async (value) => {
    await limitTo(w, w.owner, value);
    resetPageQuotaCache(w.db);
  };
  await set(limit);
  return { ...w, on: page, set };
}

test("an account has as many tables as Pages, counted apart, and concurrent makes can't pass it", async (t) => {
  const w = await limited(t, 3);
  const made = await Promise.all(Array.from({ length: 6 }, () => w.make("owner", w.on)));
  assert.equal(made.filter(({ status }) => status === 200).length, 3);
  const refused = made.find(({ status }) => status !== 200);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "table_quota_exceeded");
  assert.deepEqual([refused.body.limit, refused.body.count], [3, 3]);
  assert.match(refused.body.error, /delete a table/i, "says what to do next");
  assert.equal(await w.slots(), 3);
  // Pages have their own room: one of three is used.
  await w.page("Another");
  // Lowering the limit leaves the tables there are.
  await w.set(0);
  const [first] = made.filter(({ status }) => status === 200);
  assert.equal((await w.edit("owner", first.body.table_id, { title: "Still here" })).status, 200);
  assert.equal((await w.make("owner", w.on)).body.code, "table_quota_exceeded");
});

test("a table an editor makes takes the owner's slot, and a refusal hides the owner's count", async (t) => {
  const w = await limited(t, 1);
  await w.role(w.on, "editor");
  await w.makeOk("member", w.on);
  assert.deepEqual([await w.slots(), await w.slots(w.member)], [1, 0]);
  const refused = await w.make("member", w.on);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "table_owner_quota_exceeded");
  assert.deepEqual([refused.body.limit, "count" in refused.body], [1, false]);
});

test("a create sent again takes one slot, and one that fails or is refused takes none", async (t) => {
  const w = await limited(t, 2);
  const nonce = w.key();
  const first = await w.makeOk("owner", w.on, { nonce });
  assert.equal(await w.makeOk("owner", w.on, { nonce }), first);
  assert.equal(await w.slots(), 1);
  const bad = await w.make("owner", w.on, { columns: [{ column_id: "x", type: "money" }] });
  assert.equal(bad.status, 400);
  assert.equal(await w.slots(), 1);
  // The Page answers, and then can't be reached for the step after the slot.
  const get = w.env.PAGES.getByName;
  let asked = 0;
  w.env.PAGES.getByName = (id) => ({
    fetch: (request, init) =>
      new URL(request.url).pathname === "/internal/table-access" && ++asked > 1
        ? Promise.resolve(Response.json({ error: "Down" }, { status: 503 }))
        : get(id).fetch(request, init),
  });
  const again = w.key();
  assert.equal((await w.make("owner", w.on, { nonce: again })).status, 503);
  w.env.PAGES.getByName = get;
  const [half] = [...w.objects.keys()].slice(-1);
  assert.notEqual(half, first);
  assert.equal(await w.slots(), 2, "kept while a retry may finish it");
  // Nobody retries, so the object gives the slot back by itself.
  t.mock.timers.enable({ apis: ["Date"], now: w.objects.get(half).storage.alarmAt });
  await w.ring(half);
  assert.equal(await w.slots(), 1);
  assert.equal(
    await w.makeOk("owner", w.on, { nonce: again }),
    half,
    "and a late retry still works",
  );
  assert.equal(await w.slots(), 2);
});

test("every new edit is charged, and a replay is not", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Busy");
  const table = await w.makeOk("owner", on);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const nonce = w.key();
  const first = await w.edit("owner", table, { title: "T0", nonce });
  assert.equal(first.status, 200);
  const answers = [];
  for (let n = 1; n <= 300; n++) answers.push(await w.edit("owner", table, { title: `T${n}` }));
  const refused = answers.find(({ status }) => status !== 200);
  assert.ok(refused, "300 edits in a moment are not all taken");
  assert.ok(answers.findIndex(({ status }) => status !== 200) >= 100, "room for a burst of work");
  assert.equal(refused.status, 429);
  assert.equal(refused.body.code, "table_rate_limited");
  assert.equal(refused.body.retryable, true);
  assert.ok(refused.body.retry_after_ms > 0);
  assert.deepEqual((await w.edit("owner", table, { title: "T0", nonce })).body, first.body);
  t.mock.timers.tick(refused.body.retry_after_ms);
  assert.equal((await w.edit("owner", table, { title: "After" })).status, 200);
});

test("too many rows at once is refused with how long to wait, and the wait works", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Looping");
  const table = await w.makeOk("owner", on, { upsert_rows: [] });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const write = (n) =>
    w.edit("owner", table, {
      upsert_rows: Array.from({ length: 2_000 }, (_, i) => ({
        row_id: `r${i}`,
        cells: { name: `v${n}` },
      })),
    });
  for (let n = 1; n <= 5; n++) assert.equal((await write(n)).status, 200);
  const { status, body } = await write(6);
  assert.deepEqual([status, body.code, body.retryable], [429, "table_rate_limited", true]);
  assert.match(body.error, /Nothing was written/);
  assert.equal(body.retry_after_ms, 12_000);
  t.mock.timers.tick(body.retry_after_ms);
  assert.equal((await write(6)).status, 200);
});

test("Trash keeps a table, and purging its last Page deletes it and frees its slot", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Only");
  const nonce = w.key();
  const table = await w.makeOk("owner", on, { nonce });
  await w.trash(on);
  await w.settle();
  assert.equal((await w.edit("owner", table, { title: "x" })).status, 403, "read-only in Trash");
  const restored = await w.call("owner", "restore_page", { page_id: on, nonce: w.key() });
  assert.equal(restored.status, 200);
  assert.equal((await w.read("owner", table)).body.rows[0].cells.name, "A");
  assert.equal(await w.slots(), 1);
  await w.trash(on);
  assert.equal((await w.purge(on)).status, 200);
  await w.settle();
  assert.deepEqual(
    w.stored(table),
    { rows: 0, columns: 0, log: 0, log_parts: 0, receipts: 0, places: 0 },
    "nothing of it is left",
  );
  assert.equal(await w.slots(), 0);
  // Neither a late edit nor the create sent again brings it back.
  assert.equal((await w.edit("owner", table, { title: "x" })).status, 404);
  const other = await w.page("Other");
  const late = await w.make("owner", other, { nonce });
  assert.equal(late.body.code, "table_deleted", text(late.body));
  assert.equal((await w.insert("owner", other, table)).status, 404);
  assert.equal(await w.slots(), 0);
});

test("a table goes with the Page it belongs to, and not with one that shows it", async (t) => {
  const w = await tableWorld(t);
  const [home, second] = [await w.page("Home"), await w.page("Second")];
  const table = await w.makeOk("owner", home);
  const off = await w.api("owner", `/${table}/place`, { on: home, remove: true });
  assert.deepEqual([off.status, off.body.home], [200, true], "it never leaves its home");
  assert.equal((await w.insert("owner", second, table)).status, 200);
  await w.trash(second);
  assert.equal((await w.purge(second)).status, 200);
  await w.settle();
  assert.equal((await w.edit("owner", table, { title: "Kept" })).status, 200);
  const { body } = await w.api("owner", `/${table}/places`);
  assert.deepEqual(
    body.places.map(({ page_id }) => page_id),
    [home],
  );
  const third = await w.page("Third");
  assert.equal((await w.insert("owner", third, table)).status, 200);
  await w.trash(home);
  assert.equal((await w.purge(home)).status, 200);
  await w.settle();
  assert.equal((await w.read("owner", table, { page_id: third })).status, 404);
  assert.equal(await w.slots(), 0);
});

test("a purge that can't reach a table is finished by the Page's alarm", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Only");
  const table = await w.makeOk("owner", on);
  await w.trash(on);
  for (const fault of ["before", "lost"]) {
    w.tableFaults.set("/internal/table/page-gone", fault);
    if (fault === "before")
      assert.equal((await w.purge(on)).status, 200, "the purge isn't held up");
    else await w.ringPage(on);
    await w.settle();
    assert.ok(w.pages.get(on).ctx.storage.alarmAt > Date.now(), "still owed");
  }
  w.tableFaults.clear();
  await w.ringPage(on);
  await w.settle();
  assert.equal(w.stored(table).rows, 0);
  assert.equal(await w.slots(), 0);
  assert.equal(w.pages.get(on).ctx.storage.alarmAt, null, "nothing left to wake for");
  assert.equal((await w.pages.get(on).ctx.storage.list({ prefix: "host/table/" })).size, 0);
});

test("a purge cut before its tables are told arms the alarm first", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Only");
  const table = await w.makeOk("owner", on);
  await w.trash(on);
  const host = w.pages.get(on);
  t.mock.method(host, "releaseTables", async () => {
    throw Error("The object was evicted here");
  });
  assert.ok((await w.purge(on)).status >= 500);
  host.releaseTables.mock.restore();
  // A new object over the same storage, that nobody sends the purge again to.
  host.pendingLifecycle = undefined;
  host.deletionFinished = undefined;
  assert.ok(host.ctx.storage.alarmAt > 0);
  await w.ringPage(on);
  await w.settle();
  assert.deepEqual([w.stored(table).rows, await w.slots()], [0, 0]);
});

test("a slot the Catalog didn't give back is asked for again by the table's alarm", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Only");
  const table = await w.makeOk("owner", on);
  await w.trash(on);
  const get = w.env.CATALOGS.getByName;
  w.env.CATALOGS.getByName = (id) => ({
    fetch: (request, init) =>
      new URL(request.url).pathname === "/internal/table-slot"
        ? Promise.resolve(Response.json({ error: "Down" }, { status: 503 }))
        : get(id).fetch(request, init),
  });
  assert.equal((await w.purge(on)).status, 200);
  await w.settle();
  assert.equal(w.stored(table).rows, 0, "the rows don't wait for the slot");
  await w.ring(table);
  assert.ok(w.objects.get(table).storage.alarmAt > 0);
  w.env.CATALOGS.getByName = get;
  assert.equal(await w.slots(), 1);
  // Evicted in between: storage alone says what is owed.
  w.reopen(table);
  await w.ring(table);
  assert.equal(await w.slots(), 0);
  assert.equal(w.objects.get(table).storage.alarmAt, null);
});

test("a create or a share that a purge overtakes leaves nothing behind", async (t) => {
  const w = await tableWorld(t);
  const [kept, doomed] = [await w.page("Kept"), await w.page("Doomed")];
  const table = await w.makeOk("owner", kept);
  const get = w.env.PAGES.getByName;
  /** Delete `doomed` for good just after it has recorded a table. */
  const overtake = () => {
    let armed = true;
    w.env.PAGES.getByName = (id) => ({
      fetch: async (request, init) => {
        const isHold =
          armed &&
          id === doomed &&
          new URL(request.url).pathname === "/internal/table-access" &&
          "hold" in (await request.clone().json());
        const answer = await get(id).fetch(request, init);
        if (isHold) {
          armed = false;
          await w.trash(doomed);
          assert.equal((await w.purge(doomed)).status, 200);
        }
        return answer;
      },
    });
  };
  overtake();
  const made = await w.make("owner", doomed);
  assert.equal(made.status, 403, text(made.body));
  await w.settle();
  assert.equal(await w.slots(), 1, "only the first table's");
  const orphan = [...w.objects.keys()].at(-1);
  assert.notEqual(orphan, table);
  assert.equal((await w.read("owner", orphan)).status, 404);
  assert.equal(w.stored(orphan).rows, 0);
});

test("a share that a purge overtakes doesn't count the Page", async (t) => {
  const w = await tableWorld(t);
  const [kept, doomed] = [await w.page("Kept"), await w.page("Doomed")];
  const table = await w.makeOk("owner", kept);
  const get = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (id) => ({
    fetch: async (request, init) => {
      const hold =
        id === doomed &&
        new URL(request.url).pathname === "/internal/table-access" &&
        "hold" in (await request.clone().json());
      const answer = await get(id).fetch(request, init);
      if (hold) {
        await w.trash(doomed);
        assert.equal((await w.purge(doomed)).status, 200);
      }
      return answer;
    },
  });
  assert.equal((await w.api("owner", `/${table}/place`, { on: doomed })).status, 404);
  w.env.PAGES.getByName = get;
  const { body } = await w.api("owner", `/${table}/places`);
  assert.deepEqual(
    body.places.map(({ page_id }) => page_id),
    [kept],
  );
  assert.equal((await w.read("owner", table)).status, 200);
});

test("deleting a Project deletes the tables on its own content", async (t) => {
  const w = await tableWorld(t);
  const project = await w.createProject("Lab");
  const made = await w.call("owner", "edit_table", {
    project_id: project.project_id,
    nonce: w.key(),
    title: "Runs",
    columns: [{ column_id: "name" }],
  });
  assert.equal(made.status, 200, text(made.body));
  assert.equal(await w.slots(), 1);
  const preview = await w.call("owner", "delete_project", {
    project_id: project.project_id,
    action: "preview",
  });
  const gone = await w.call("owner", "delete_project", {
    project_id: project.project_id,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: w.key(),
  });
  assert.equal(gone.status, 200, text(gone.body));
  await w.settle();
  assert.equal(await w.slots(), 0);
  assert.equal(w.stored(made.body.table_id).columns, 0);
});

test("only another host may use the slot and page-gone routes", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Only");
  const table = await w.makeOk("owner", on);
  const headers = await w.credential("member", "", "", true);
  const gone = await w.env.TABLES.getByName(table).fetch(
    new Request("https://pages.internal/internal/table/page-gone", {
      method: "POST",
      headers,
      body: text({ page_id: on }),
    }),
  );
  const slot = await w.catalog().fetch(
    new Request("https://pages.internal/internal/table-slot", {
      method: "POST",
      headers,
      body: text({ action: "release", table_id: table, claim: "x" }),
    }),
  );
  assert.deepEqual([gone.status, slot.status], [403, 403]);
  assert.equal((await w.api("owner", `/${table}/page-gone`, { page_id: on })).status, 404);
  assert.equal((await w.read("owner", table)).status, 200);
});

test("a limit sent as an argument is refused", async (t) => {
  const w = await limited(t, 0);
  const made = await w.make("owner", w.on, { page_limit: 1_000 });
  assert.equal(made.body.code, "invalid_arguments");
});

test("nobody but the owner learns that a table is on a Page they can't open", async (t) => {
  const w = await tableWorld(t);
  const [shared, secret, elsewhere] = [
    await w.page("Shared"),
    await w.page("Secret"),
    await w.page("Elsewhere"),
  ];
  await w.role(shared, "editor");
  const table = await w.makeOk("owner", shared);
  assert.equal((await w.insert("owner", secret, table)).status, 200);
  const opened = sockets(t);
  const probe = async (on) => {
    const { status, body } = await w.api("member", `/${table}/place`, { on, check: true });
    const { sent } = await w.watch(opened, "member", table, `?page=${on}`);
    return [status, body.code, sent[0].placed];
  };
  assert.deepEqual(await probe(secret), await probe(elsewhere));
  assert.deepEqual(await probe(shared), [200, undefined, true]);
  const { sent } = await w.watch(opened, "owner", table, `?page=${secret}`);
  assert.equal(sent[0].placed, true);
});

test("a share whose Page didn't answer keeps no room", async (t) => {
  const w = await tableWorld(t);
  const [first, second] = [await w.page("First"), await w.page("Second")];
  const table = await w.makeOk("owner", first);
  const get = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (id) => ({
    fetch: (request, init) =>
      id === second
        ? Promise.resolve(Response.json({ error: "Down" }, { status: 503 }))
        : get(id).fetch(request, init),
  });
  assert.equal((await w.api("owner", `/${table}/place`, { on: second })).status, 503);
  assert.equal(w.stored(table).places, 1);
});

test("every alarm is armed before the step it backs, and a deleted Page's outlives a failed read", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("Only");
  const table = await w.makeOk("owner", on);
  const { storage } = w.objects.get(table);
  const lives = [];
  const arm = storage.setAlarm;
  storage.setAlarm = (at) => {
    lives.push(JSON.parse(storage.rows("SELECT value FROM meta WHERE key = 'life'")[0].value).name);
    return arm(at);
  };
  await w.trash(on);
  w.tableFaults.set("/internal/table/page-gone", "before");
  assert.equal((await w.purge(on)).status, 200);
  const page = w.pages.get(on);
  // Asking for the next alarm doesn't push one that is armed back.
  const due = await page.tablesDueAt();
  page.scheduledAlarmAt = due;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 1_000 });
  assert.equal(await page.tablesDueAt(), due);
  t.mock.timers.tick(120_000);
  t.mock.method(page, "releaseTables", async () => {
    throw Error("storage read failed");
  });
  await assert.rejects(w.ringPage(on));
  assert.ok(page.ctx.storage.alarmAt > Date.now(), "armed before it is needed");
  page.releaseTables.mock.restore();
  w.tableFaults.clear();
  await w.ringPage(on);
  await w.settle();
  assert.equal(lives[0], "live");
  assert.equal(await w.slots(), 0);
});
