// Deleting a live table: by its owner (table-host.ts), and with the last Page it
// is on, whose preview names it (page-tables.ts). Over the real gateway, Page,
// Project and Catalog hosts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { migrateQuotaRules, resetPageQuotaCache } from "./page-quota.ts";
import { tableSurveyBounds } from "./page-tables.ts";
import { sockets, tableWorld } from "./table-fixture.mjs";
import { PAGE_GONE_PATH, PAGE_LEAVING_PATH, TABLE_LEAVING_MS } from "./table-access.ts";

const text = (value) => JSON.stringify(value);
const names = (list) => list.map(({ title }) => title);
const limitTo = async (w, principal, limit) => {
  await migrateQuotaRules(w.db);
  await w.db
    .prepare(
      "INSERT OR REPLACE INTO pages_quota_rules (match_kind, match_value, page_limit, note, updated_at) VALUES ('principal', ?, ?, NULL, 0)",
    )
    .bind(principal, limit)
    .run();
  resetPageQuotaCache(w.db);
};
const EMPTY = { rows: 0, columns: 0, log: 0, log_parts: 0, receipts: 0, places: 0 };
/** The member's Page, with the world's owner as `role` on it. */
const theirs = async (w, title, role = "editor") => {
  const id = await w.page(title, "member");
  const revision = { at: 0 };
  const as = async (value) => {
    const set = await w.call("member", "manage_page_access", {
      page_id: id,
      action: "set_role",
      principal: w.owner,
      role: value,
      expected_revision: revision.at++,
      nonce: w.key(),
    });
    assert.equal(set.status, 200, text(set.body));
  };
  await as(role);
  return { id, as };
};

test("only the owner deletes a table, by the tool or the browser's route", async (t) => {
  const w = await tableWorld(t);
  const shared = await w.page("Shared");
  await w.role(shared, "editor");
  const table = await w.makeOk("member", shared);
  // The member made it, edits it, and owns another Page it is on.
  const other = await theirs(w, "Theirs");
  assert.equal((await w.insert("owner", other.id, table)).status, 200);
  const preview = await w.call("owner", "delete_table", { table_id: table, action: "preview" });
  assert.equal(preview.status, 200, text(preview.body));
  const { title, row_count, page_count, preview_token } = preview.body;
  assert.deepEqual([title, row_count, page_count], ["Runs", 1, 2]);
  const every = async (who, expected) => {
    for (const body of [{ action: "preview" }, { action: "confirm", preview_token, nonce: "n" }]) {
      const tool = await w.call(who, "delete_table", { table_id: table, ...body });
      const route = await w.api(who, `/${table}/delete`, body);
      for (const { status, body: answer } of [tool, route])
        assert.deepEqual([status, answer.code], expected, text(answer));
    }
  };
  await every("member", [403, "table_delete_forbidden"]);
  await w.role(shared, "viewer");
  await every("member", [403, "table_delete_forbidden"]);
  // Off both Pages, they are told what anyone is told of no table at all.
  await w.role(shared, "none");
  assert.equal(
    (await w.api("owner", `/${table}/place`, { on: other.id, remove: true })).status,
    200,
  );
  await every("member", [404, "table_not_found"]);
  const none = await w.call("member", "delete_table", {
    table_id: `tbl_${"0".repeat(32)}`,
    action: "preview",
  });
  const lost = await w.call("member", "delete_table", { table_id: table, action: "preview" });
  assert.deepEqual([none.status, none.body], [lost.status, lost.body]);
  assert.equal((await w.read("owner", table)).status, 200);
});

test("an owner's deletion takes everything, wherever the table is, and frees one slot", async (t) => {
  const w = await tableWorld(t);
  const [first, open] = [await w.page("First"), await w.page("Open")];
  const other = await theirs(w, "Secret plans");
  const kept = await w.makeOk("owner", first);
  const table = await w.makeOk("owner", first);
  assert.equal((await w.insert("owner", other.id, table)).status, 200);
  // Neither closed Page nor one in Trash is in the way.
  await other.as("none");
  await w.trash(first);
  await limitTo(w, w.owner, 0);
  assert.equal((await w.make("owner", open)).body.code, "table_quota_exceeded");
  const nonce = w.key();
  const preview = await w.call("owner", "delete_table", { table_id: table, action: "preview" });
  const args = {
    table_id: table,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce,
  };
  const gone = await w.call("owner", "delete_table", args);
  assert.deepEqual([gone.status, gone.body], [200, { ok: true, table_id: table, deleted: true }]);
  await w.settle();
  assert.deepEqual(w.stored(table), EMPTY);
  assert.deepEqual(
    w.objects
      .get(table)
      .storage.rows("SELECT key FROM meta")
      .map(({ key }) => key),
    ["life"],
  );
  assert.equal(await w.slots(), 1);
  // The same request again is the same answer, from storage alone.
  w.reopen(table);
  assert.deepEqual((await w.call("owner", "delete_table", args)).body, gone.body);
  const changed = await w.call("owner", "delete_table", { ...args, preview_token: "x" });
  assert.equal(changed.body.code, "nonce_conflict");
  assert.equal((await w.remove("owner", table)).body.code, "table_deleted");
  await w.ring(table);
  assert.equal(await w.slots(), 1, "the other table keeps its slot");
  assert.equal((await w.read("owner", kept)).status, 200);
});

test("a preview the table has moved on from deletes nothing, and row edits don't matter", async (t) => {
  const w = await tableWorld(t);
  const [first, second] = [await w.page("First"), await w.page("Second")];
  const table = await w.makeOk("owner", first);
  const stale = async (between) => {
    const { status, body } = await w.remove("owner", table, { between });
    assert.deepEqual([status, body.code], [409, "purge_preview_invalid"], text(body));
    assert.equal((await w.read("owner", table)).status, 200);
  };
  await stale(() => w.insert("owner", second, table));
  await stale(() => w.api("owner", `/${table}/place`, { on: second, remove: true }));
  await stale(() => w.edit("owner", table, { title: "Renamed" }));
  const call = (args) =>
    w.call("owner", "delete_table", { table_id: table, action: "confirm", ...args });
  assert.equal((await call({ nonce: "a" })).body.code, "purge_preview_required");
  assert.equal(
    (await call({ nonce: "a", preview_token: "pp1.a.b" })).body.code,
    "purge_preview_invalid",
  );
  // Another table's token names another table.
  const twin = await w.makeOk("owner", first, { title: "Renamed" });
  const { body } = await w.call("owner", "delete_table", { table_id: twin, action: "preview" });
  assert.equal(
    (await call({ nonce: "b", preview_token: body.preview_token })).body.code,
    "purge_preview_invalid",
  );
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await stale(() => t.mock.timers.tick(11 * 60_000));
  const row = { upsert_rows: [{ row_id: "z", cells: { name: "Z" } }] };
  const gone = await w.remove("owner", table, { between: () => w.edit("owner", table, row) });
  assert.equal(gone.status, 200, text(gone.body));
});

test("people who could open a deleted table are told, on every route, and nobody else", async (t) => {
  const w = await tableWorld(t);
  const [shared, before] = [await w.page("Shared"), await w.page("Before")];
  await w.role(shared, "editor");
  const table = await w.makeOk("owner", shared);
  assert.equal((await w.insert("owner", before, table)).status, 200);
  assert.equal((await w.api("owner", `/${table}/place`, { on: before, remove: true })).status, 200);
  const opened = sockets(t);
  const tabs = [await w.watch(opened, "member", table), await w.watch(opened, "owner", table)];
  assert.equal((await w.remove("owner", table)).status, 200);
  for (const tab of tabs) {
    assert.deepEqual(tab.sent.at(-1), { t: "deleted" });
    assert.ok(tab.closed);
  }
  for (const who of ["member", "owner"]) {
    const page = who === "member" ? shared : undefined;
    const tried = [
      await w.read(who, table),
      await w.edit(who, table, { title: "Back" }),
      await w.edit(who, table, { undo: 1 }),
      await w.api(who, `/${table}/places`),
      await w.api(who, `/${table}/place`, { on: shared }),
      await w.call(who, "delete_table", { table_id: table, action: "preview" }),
    ];
    for (const { status, body } of tried)
      assert.deepEqual([status, body.code], [410, "table_deleted"], text(body));
    const { sent } = await w.watch(opened, who, table, page ? `?page=${page}` : "");
    assert.deepEqual([sent[0].t, sent[0].code], ["refused", "table_deleted"]);
  }
  const listed = await w.call("owner", "read_table", { page_id: shared });
  assert.ok(listed.body.tables.every((entry) => entry.deleted === true));
  await w.role(shared, "none");
  assert.equal((await w.read("member", table)).body.code, "table_not_found");
  // A Page the table had left says nothing of it.
  await w.role(before, "viewer");
  assert.equal((await w.read("member", table, { page_id: before })).status, 404);
  assert.deepEqual(w.stored(table), EMPTY);
});

test("a deletion that is cut short finishes by the table's alarm", async (t) => {
  const w = await tableWorld(t);
  const table = await w.makeOk("owner", await w.page("Only"));
  const { storage } = w.objects.get(table);
  const seen = [];
  const arm = storage.setAlarm;
  storage.setAlarm = (at) => {
    seen.push(JSON.parse(storage.rows("SELECT value FROM meta WHERE key = 'life'")[0].value).name);
    return arm(at);
  };
  const get = w.env.CATALOGS.getByName;
  w.env.CATALOGS.getByName = (id) => ({
    fetch: (request, init) =>
      new URL(request.url).pathname === "/internal/table-slot"
        ? Promise.resolve(Response.json({ error: "Down" }, { status: 503 }))
        : get(id).fetch(request, init),
  });
  assert.equal((await w.remove("owner", table)).status, 200);
  await w.settle();
  assert.equal(seen[0], "live", "armed before the step it backs");
  assert.deepEqual(w.stored(table), EMPTY);
  assert.equal((await w.read("owner", table)).body.code, "table_deleted");
  assert.ok(storage.alarmAt > 0);
  w.env.CATALOGS.getByName = get;
  assert.equal(await w.slots(), 1);
  w.reopen(table);
  await w.ring(table);
  assert.equal(await w.slots(), 0);
  assert.equal(storage.alarmAt, null);
  assert.equal((await w.read("owner", table)).body.code, "table_deleted");
});

test("nothing late brings a deleted table back or frees another's slot", async (t) => {
  const w = await tableWorld(t);
  const [on, other] = [await w.page("On"), await w.page("Other")];
  const create = {
    page_id: on,
    nonce: w.key(),
    title: "Runs",
    columns: [{ column_id: "name" }],
  };
  const made = await w.call("owner", "edit_table", create);
  const table = made.body.table_id;
  const kept = await w.makeOk("owner", on);
  assert.equal((await w.remove("owner", table)).status, 200);
  await w.settle();
  const again = await w.call("owner", "edit_table", create);
  assert.deepEqual([again.status, again.body.code], [410, "table_deleted"]);
  assert.equal((await w.insert("owner", other, table)).body.code, "table_deleted");
  const late = await w.env.TABLES.getByName(table).fetch(
    new Request(`https://pages.internal${PAGE_GONE_PATH}`, {
      method: "POST",
      body: text({ page_id: on }),
    }),
  );
  assert.equal(late.status, 200);
  await w.settle();
  assert.equal(await w.slots(), 1);
  // The Page still lists it, and is purged as if it didn't.
  await w.trash(on);
  const { token, tables } = await w.doomed(on);
  assert.deepEqual(names(tables.deleted), ["Runs"]);
  assert.deepEqual(
    tables.deleted.map(({ table_id }) => table_id),
    [kept],
  );
  assert.equal((await w.confirm(on, token)).status, 200);
  await w.settle();
  assert.equal(await w.slots(), 0);
  assert.equal((await w.pages.get(on).ctx.storage.list({ prefix: "host/table/" })).size, 0);
});

test("an edit, a share, a purge or a second deletion that meets a deletion loses cleanly", async (t) => {
  const w = await tableWorld(t);
  const [on, other] = [await w.page("On"), await w.page("Other")];
  const get = w.env.PAGES.getByName;
  /** Run `during` as a Page answers a table's question, once. */
  const meet = (during, when = () => true) => {
    let armed = true;
    w.env.PAGES.getByName = (id) => ({
      fetch: async (request, init) => {
        const { pathname } = new URL(request.url);
        const asked = pathname === "/internal/table-access" && when(await request.clone().json());
        const answer = await get(id).fetch(request, init);
        if (armed && asked) {
          armed = false;
          await during();
        }
        return answer;
      },
    });
  };
  const deleting = (table) => async () =>
    assert.equal((await w.remove("owner", table)).status, 200);
  const edited = await w.makeOk("owner", on);
  meet(deleting(edited));
  assert.equal((await w.edit("owner", edited, { title: "Late" })).body.code, "table_deleted");
  const shared = await w.makeOk("owner", on);
  meet(deleting(shared), (body) => "hold" in body);
  const place = await w.api("owner", `/${shared}/place`, { on: other });
  assert.equal(place.body.code, "table_deleted", text(place.body));
  w.env.PAGES.getByName = get;
  for (const id of [edited, shared]) assert.deepEqual(w.stored(id), EMPTY);
  // Two confirms at once: one deletes, and the other is told so.
  const twice = await w.makeOk("owner", on);
  const nonces = [w.key(), w.key()];
  const { body } = await w.call("owner", "delete_table", { table_id: twice, action: "preview" });
  const confirm = (nonce) =>
    w.call("owner", "delete_table", {
      table_id: twice,
      action: "confirm",
      preview_token: body.preview_token,
      nonce,
    });
  const [a, same, b] = await Promise.all([
    confirm(nonces[0]),
    confirm(nonces[0]),
    confirm(nonces[1]),
  ]);
  assert.deepEqual([a.status, same.status, b.status].sort(), [200, 200, 410]);
  // Its Page purged between the preview and the confirm takes the table first.
  const purged = await w.makeOk("owner", other);
  const last = await w.remove("owner", purged, {
    between: async () => {
      await w.trash(other);
      assert.equal((await w.purge(other)).status, 200);
    },
  });
  assert.equal(last.status, 404, text(last.body));
  await w.settle();
  assert.equal(await w.slots(), 0);
});

test("a purge preview names the tables that go, and says which stay", async (t) => {
  const w = await tableWorld(t);
  const [on, other, plain] = [await w.page("On"), await w.page("Other"), await w.page("No tables")];
  const make = (title) => w.makeOk("owner", on, { title });
  const [goes, stays, left, removed] = [
    await make("Goes"),
    await make("Stays"),
    await make("Left"),
    await make("Removed"),
  ];
  for (const id of [stays, left]) assert.equal((await w.insert("owner", other, id)).status, 200);
  assert.equal((await w.api("owner", `/${left}/place`, { on, remove: true })).status, 200);
  assert.equal((await w.remove("owner", removed)).status, 200);
  await w.trash(on);
  const { token, tables } = await w.doomed(on);
  assert.deepEqual(tables, {
    deleted: [{ table_id: goes, title: "Goes" }],
    deleted_total: 1,
    staying: [{ table_id: stays, title: "Stays", pages: 2 }],
    staying_total: 1,
    unchecked_total: 0,
  });
  assert.equal((await w.confirm(on, token)).status, 200);
  await w.settle();
  assert.equal((await w.read("owner", goes)).status, 404);
  for (const id of [stays, left]) assert.equal((await w.read("owner", id)).status, 200);
  await w.trash(plain);
  assert.equal(
    "live_tables" in
      (await w.call("owner", "purge_page", { page_id: plain, action: "preview" })).body,
    false,
  );
});

test("a purge is refused when the tables that go have changed since the preview", async (t) => {
  const w = await tableWorld(t);
  const [on, other] = [await w.page("On"), await w.page("Other")];
  const table = await w.makeOk("owner", on);
  assert.equal((await w.insert("owner", other, table)).status, 200);
  await w.trash(on);
  const before = await w.doomed(on);
  assert.deepEqual([before.tables.deleted_total, before.tables.staying_total], [0, 1]);
  await w.trash(other);
  const refused = async (token) => {
    const { status, body } = await w.confirm(on, token);
    assert.deepEqual([status, body.code], [409, "purge_preview_invalid"], text(body));
    await w.settle();
    assert.equal((await w.read("owner", table)).status, 200);
  };
  assert.equal((await w.purge(other)).status, 200);
  await w.settle();
  await refused(before.token);
  const now = await w.doomed(on);
  assert.equal(now.tables.deleted_total, 1);
  assert.equal((await w.confirm(on, now.token)).status, 200);
  await w.settle();
  assert.equal(await w.slots(), 0);
});

test("two Pages purged at once can't each say the other keeps the table", async (t) => {
  const w = await tableWorld(t);
  const [on, other] = [await w.page("On"), await w.page("Other")];
  const table = await w.makeOk("owner", on);
  assert.equal((await w.insert("owner", other, table)).status, 200);
  await w.trash(on);
  await w.trash(other);
  const [first, second] = [await w.doomed(on), await w.doomed(other)];
  assert.deepEqual([first.tables.staying_total, second.tables.staying_total], [1, 1]);
  // The table can't be told of the first purge yet.
  w.tableFaults.set(PAGE_GONE_PATH, "before");
  assert.equal((await w.confirm(on, first.token)).status, 200);
  const held = await w.confirm(other, second.token);
  assert.equal(held.body.code, "purge_preview_invalid", text(held.body));
  const now = await w.doomed(other);
  assert.equal(now.tables.deleted_total, 1);
  assert.equal(
    (await w.api("owner", `/${table}/place`, { on: other, remove: true })).body.code,
    "table_last_place",
  );
  assert.equal((await w.read("owner", table)).status, 200);
});

test("a purge that is refused, or fails for good, doesn't leave its Page marked", async (t) => {
  const w = await tableWorld(t);
  const [on, other] = [await w.page("On"), await w.page("Other")];
  const table = await w.makeOk("owner", on);
  assert.equal((await w.insert("owner", other, table)).status, 200);
  await w.trash(on);
  await w.trash(other);
  assert.equal((await w.confirm(on, "pp1.a.b")).body.code, "purge_preview_invalid");
  await w.settle();
  assert.equal((await w.doomed(other)).tables.staying_total, 1);
  // One that was never taken back runs out.
  const mark = (page_id) =>
    w.env.TABLES.getByName(table).fetch(
      new Request(`https://pages.internal${PAGE_LEAVING_PATH}`, {
        method: "POST",
        body: text({ page_id, mark: "leave" }),
      }),
    );
  await mark(on);
  assert.equal((await w.doomed(other)).tables.deleted_total, 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + TABLE_LEAVING_MS + 1 });
  assert.equal((await w.doomed(other)).tables.staying_total, 1);
});

test("a table that can't be asked is counted, and answers for itself before the purge", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("On");
  const table = await w.makeOk("owner", on);
  await w.trash(on);
  w.tableFaults.set(PAGE_LEAVING_PATH, "before");
  const blind = await w.doomed(on);
  assert.deepEqual([blind.tables.deleted, blind.tables.unchecked_total], [[], 1]);
  w.tableFaults.clear();
  // It can be asked now, and would go, which the preview didn't say.
  assert.equal((await w.confirm(on, blind.token)).body.code, "purge_preview_invalid");
  assert.equal((await w.read("owner", table)).status, 200);
  // Still out of reach, a person who was told so may go on.
  w.tableFaults.set(PAGE_LEAVING_PATH, "before");
  const told = await w.doomed(on);
  assert.equal((await w.confirm(on, told.token)).status, 200);
  await w.settle();
  assert.equal(await w.slots(), 0);
});

test("a preview names a bounded number of tables and counts the rest, within its time", async (t) => {
  const w = await tableWorld(t);
  const on = await w.page("On");
  const { storage } = w.pages.get(on).ctx;
  const ids = Array.from({ length: 60 }, (_, at) => `tbl_${at.toString(16).padStart(32, "0")}`);
  for (const id of ids) await storage.put(`host/table/${id}`, { at: 0 });
  await w.trash(on);
  const get = w.env.TABLES.getByName;
  t.after(() => (w.env.TABLES.getByName = get));
  w.env.TABLES.getByName = () => ({
    fetch: async () => Response.json({ on: true, goes: true, title: "T", pages: 1 }),
  });
  const { tables } = await w.doomed(on);
  assert.deepEqual([tables.deleted.length, tables.deleted_total], [50, 60]);
  const bounds = { ...tableSurveyBounds };
  t.after(() => Object.assign(tableSurveyBounds, bounds));
  Object.assign(tableSurveyBounds, { answerMs: 20, totalMs: 30 });
  w.env.TABLES.getByName = () => ({ fetch: () => new Promise(() => {}) });
  const started = Date.now();
  assert.equal((await w.doomed(on)).tables.unchecked_total, 60);
  assert.ok(Date.now() - started < 1_000);
});

test("purging a Page names only tables its owner could read there", async (t) => {
  const w = await tableWorld(t);
  const mine = await w.page("Mine");
  const table = await w.makeOk("owner", mine, { title: "Payroll" });
  const other = await theirs(w, "Theirs");
  assert.equal((await w.insert("owner", other.id, table)).status, 200);
  assert.equal(
    (await w.api("owner", `/${table}/place`, { on: other.id, remove: true })).status,
    200,
  );
  await w.trash(other.id, "member");
  const { tables } = await w.doomed(other.id, "member");
  assert.equal(tables, undefined, "it was taken off their Page");
  for (const path of [PAGE_LEAVING_PATH, PAGE_GONE_PATH]) {
    const { status } = await w.env.TABLES.getByName(table).fetch(
      new Request(`https://pages.internal${path}`, {
        method: "POST",
        headers: await w.credential("member", "", "", true),
        body: text({ page_id: mine }),
      }),
    );
    assert.equal(status, 403, path);
  }
});

test("deleting a Project names the tables its content takes, and is refused when they change", async (t) => {
  const w = await tableWorld(t);
  const project = await w.createProject("Lab");
  const other = await w.page("Other");
  const table = await w.makeOk("owner", undefined, { project_id: project.project_id });
  assert.equal((await w.insert("owner", other, table)).status, 200);
  const run = (args) =>
    w.call("owner", "delete_project", { project_id: project.project_id, ...args });
  const confirm = (token) => run({ action: "confirm", preview_token: token, nonce: w.key() });
  const before = await run({ action: "preview" });
  assert.equal(before.status, 200, text(before.body));
  assert.deepEqual(names(before.body.live_tables.staying), ["Runs"]);
  assert.equal((await w.api("owner", `/${table}/place`, { on: other, remove: true })).status, 200);
  const refused = await confirm(before.body.preview_token);
  assert.equal(refused.body.code, "purge_preview_invalid", text(refused.body));
  assert.equal((await w.read("owner", table)).status, 200);
  const now = await run({ action: "preview" });
  assert.deepEqual(names(now.body.live_tables.deleted), ["Runs"]);
  assert.equal((await confirm(now.body.preview_token)).status, 200);
  await w.settle();
  assert.equal(await w.slots(), 0);
});

test("Empty Trash can ask about many Pages, as their owner only, and writes nothing", async (t) => {
  const w = await tableWorld(t);
  const [on, other, plain, live] = [
    await w.page("On"),
    await w.page("Other"),
    await w.page("Plain"),
    await w.page("Live"),
  ];
  const table = await w.makeOk("owner", on);
  assert.equal((await w.insert("owner", other, table)).status, 200);
  for (const id of [on, other, plain]) await w.trash(id);
  const keys = async (id) => [...(await w.pages.get(id).ctx.storage.list()).keys()].sort();
  const before = await keys(plain);
  const page_ids = [on, other, plain, live];
  const { status, body } = await w.api("owner", "/trash", { page_ids });
  assert.equal(status, 200, text(body));
  assert.deepEqual(
    body.pages.map(
      ({ live_tables: tables }) => tables && [tables.staying[0].pages, tables.deleted],
    ),
    [[2, []], [2, []], undefined, undefined],
  );
  assert.deepEqual(await keys(plain), before);
  const asked = await w.api("member", "/trash", { page_ids });
  assert.doesNotMatch(text(asked.body), /Runs|live_tables/);
  assert.equal((await w.api("owner", "/trash", { page_ids: Array(26).fill(on) })).status, 400);
});

test("a refused delete_project confirm clears leaving marks on tables that also sit on another Page", async (t) => {
  const w = await tableWorld(t);
  const project = await w.createProject("Lab");
  const other = await w.page("Other");
  const table = await w.makeOk("owner", undefined, { project_id: project.project_id });
  assert.equal((await w.insert("owner", other, table)).status, 200);
  const refused = await w.call("owner", "delete_project", {
    project_id: project.project_id,
    action: "confirm",
    preview_token: "pp1.bad.token",
    nonce: w.key(),
  });
  assert.equal(refused.status, 409, text(refused.body));
  // Clearing the mark means `other` is not blocked by `table_last_place`.
  const unplaced = await w.api("owner", `/${table}/place`, { on: other, remove: true });
  assert.equal(unplaced.status, 200, text(unplaced.body));
});
