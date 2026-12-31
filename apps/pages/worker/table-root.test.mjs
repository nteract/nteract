// A live table stays in its root: the Project it belongs to, or its owner's Pages in
// no Project (table-host.ts). Over the real gateway, Page, Project and Catalog hosts,
// with people in two Kilo organizations.
import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { PROJECT_ACCESS_LEASE_MS } from "./project-access.ts";
import { sockets, tableWorld } from "./table-fixture.mjs";

const acme = Object.freeze({ id: "org-acme", name: "Acme Research" });
const other = Object.freeze({ id: "org-other", name: "Other Guild" });
const text = (value) => JSON.stringify(value);
const STRANGER = "user:kilo:stranger-person";
/** Longer than any answer about access or place is kept. */
const LATER = PROJECT_ACCESS_LEASE_MS + 1;

/** The owner's Project, which Acme's members can edit, with a Page that shows a table.
 * The stranger is in another organization. */
async function world(t) {
  const w = await tableWorld(t, { kilo: { owner: [acme], member: [acme], stranger: [other] } });
  const { project_id } = await w.createProject("Acme only");
  const page = await w.page("Inside", "owner", { project_id });
  const shared = await w.call("owner", "manage_project_access", {
    project_id,
    action: "set_organization_access",
    organization_id: acme.id,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shared.status, 200, text(shared.body));
  const table = await w.makeOk("owner", page, {
    title: "Payroll",
    upsert_rows: [{ row_id: "a", cells: { name: "Confidential" } }],
  });
  assert.equal((await w.insert("owner", page, table, false)).status, 200);
  const move = async (page_id, to) => {
    const args = { page_id, project_id: to, nonce: w.key() };
    const moved = await w.call("owner", "move_page", args, true);
    assert.equal(moved.status, 200, text(moved.body));
  };
  return { ...w, project_id, inside: page, table, move };
}
const refusal = ({ status, body }) => [status, body.code];
const OUTSIDE = [403, "table_outside_project"];

test("someone in another organization gets nothing from any route", async (t) => {
  const w = await world(t);
  const { table, inside, project_id } = w;
  assert.match(text((await w.read("member", table)).body), /Confidential/);
  const own = await w.page("The stranger's own", "stranger");
  const answers = [
    await w.read("stranger", table),
    await w.read("stranger", table, { page_id: inside }),
    await w.read("stranger", table, { page_id: own }),
    await w.read("stranger", table, { project_id }),
    await w.read("stranger", table, { history: 5 }),
    await w.call("stranger", "read_table", { page_id: inside }),
    await w.call("stranger", "read_table", { project_id }),
    await w.edit("stranger", table, { title: "Taken" }),
    await w.edit("stranger", table, { page_id: own, title: "Taken" }),
    await w.edit("stranger", table, { undo: 1 }),
    await w.call("stranger", "delete_table", { table_id: table, action: "preview" }),
    await w.insert("stranger", own, table, false),
    await w.make("stranger", inside),
  ];
  const args = { on: own, page_id: inside, action: "preview", title: "Taken", nonce: "n" };
  for (const path of ["", "/read", "/place", "/places", "/delete"])
    answers.push(await w.api("stranger", `/${table}${path}`, args));
  for (const format of ["parquet", "arrow"]) {
    const { status } = await worker.fetch(
      new Request(`https://pages.invalid/api/tables/${table}/rows.${format}?page_id=${inside}`, {
        headers: await w.credential("stranger", "", "", true),
      }),
      w.env,
    );
    answers.push({ status, body: {} });
  }
  for (const [at, { status, body }] of answers.entries()) {
    assert.ok([403, 404].includes(status), `${at}: ${status} ${text(body)}`);
    assert.doesNotMatch(text(body), /Confidential|Payroll|Acme/);
  }
  const { sent } = await w.watch(sockets(t), "stranger", table, `?page=${inside}`);
  assert.deepEqual(
    sent.map(({ t: type, code }) => [type, code]),
    [["refused", "table_not_found"]],
  );
});

test("nobody shows a Project's table outside it, its owner included", async (t) => {
  const w = await world(t);
  const { table, project_id } = w;
  const another = (await w.createProject("Another")).project_id;
  const places = [
    ["member", await w.page("The member's own", "member")],
    ["owner", await w.page("The owner's loose Page")],
    ["owner", await w.page("In another Project", "owner", { project_id: another })],
  ];
  for (const [who, page_id] of places) {
    const inserted = await w.insert(who, page_id, table, false);
    assert.deepEqual(refusal(inserted), OUTSIDE);
    assert.deepEqual(refusal(await w.api(who, `/${table}/place`, { on: page_id })), OUTSIDE);
    assert.doesNotMatch(text((await w.call(who, "read_page", { page_id })).body), /tbl_/);
  }
  // Its editors show it on any Page of the Project.
  const second = await w.page("Second", "owner", { project_id });
  assert.equal((await w.insert("member", second, table, false)).status, 200);
});

test("someone removed from the organization has no way left to the table", async (t) => {
  const w = await world(t);
  const { table, inside } = w;
  const own = await w.page("The member's own", "member");
  assert.deepEqual(refusal(await w.insert("member", own, table, false)), OUTSIDE);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  w.organizations("member", []);
  assert.equal((await w.call("member", "list_projects", {})).status, 200);
  t.mock.timers.tick(LATER);
  for (const args of [{}, { page_id: own }, { page_id: inside }])
    assert.equal((await w.read("member", table, args)).status, 404, text(args));
});

test("a Page moved out of the Project stops showing its tables, and shows them again when it is back", async (t) => {
  const w = await world(t);
  const { table, project_id } = w;
  const shown = await w.page("Shown", "owner", { project_id });
  assert.equal((await w.insert("owner", shown, table, false)).status, 200);
  await w.role(shown, "viewer", STRANGER);
  const reads = async () => (await w.read("stranger", table, { page_id: shown })).status;
  assert.equal(await reads(), 200, "the owner shared this Page of the Project with them");
  const another = (await w.createProject("Another")).project_id;
  const titles = async (id) => {
    await w.settle();
    const { status, body } = await w.call("owner", "list_pages", { project_id: id });
    assert.equal(status, 200, text(body));
    return body.pages.flatMap(({ tables = [] }) => tables.map(({ title }) => title));
  };
  assert.deepEqual(await titles(project_id), ["Payroll", "Payroll"]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const [to, status] of [
    [null, 404],
    [another, 404],
    [project_id, 200],
  ]) {
    await w.move(shown, to);
    t.mock.timers.tick(LATER);
    assert.equal(await reads(), status, `in ${to}`);
    if (to === another) assert.deepEqual(await titles(another), [], "nor is it named there");
  }
  // Its owner can still open the table, and is told the Page doesn't show it.
  await w.move(shown, null);
  t.mock.timers.tick(LATER);
  const [hello] = (await w.watch(sockets(t), "owner", table, `?page=${shown}`)).sent;
  assert.deepEqual([hello.t, hello.can_open, hello.placed], ["hello", true, false]);
  assert.deepEqual(refusal(await w.insert("owner", shown, table, false)), OUTSIDE);
});

test("a Project's listing names a table that belongs to one of its Pages, for its owner and its members", async (t) => {
  const w = await world(t);
  const { project_id } = w;
  const page = await w.page("Guests", "owner", { project_id });
  await w.role(page, "editor", STRANGER);
  // They can't edit the Project, so the table is the Page's.
  const table = await w.makeOk("stranger", page, { title: "Guest list" });
  assert.equal((await w.insert("owner", w.inside, table, false)).status, 200);
  const named = async (who) => {
    await w.settle();
    const { status, body } = await w.call(who, "list_pages", { project_id });
    assert.equal(status, 200, text(body));
    return Object.fromEntries(
      body.pages.map(({ title, tables = [] }) => [title, tables.map((held) => held.title)]),
    );
  };
  for (const who of ["owner", "member"])
    assert.deepEqual(
      await named(who),
      { Guests: ["Guest list"], Inside: ["Guest list", "Payroll"] },
      who,
    );
  await w.move(page, null);
  for (const who of ["owner", "member"])
    assert.deepEqual(await named(who), { Inside: ["Payroll"] }, who);
});

test("a loose Page's table shows on its owner's other loose Pages, and on nobody else's", async (t) => {
  const w = await world(t);
  const [home, second] = [await w.page("Home"), await w.page("Second")];
  const table = await w.makeOk("owner", home);
  await w.role(home, "editor");
  await w.role(second, "viewer", STRANGER);
  assert.equal((await w.insert("owner", second, table, false)).status, 200);
  assert.equal((await w.read("stranger", table, { page_id: second })).status, 200);
  const own = await w.page("The member's own", "member");
  assert.deepEqual(refusal(await w.insert("member", own, table, false)), OUTSIDE);
  assert.deepEqual(refusal(await w.insert("owner", w.inside, table, false)), OUTSIDE);
  // A table goes with the Page it belongs to.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await w.move(home, w.project_id);
  t.mock.timers.tick(LATER);
  assert.equal((await w.read("stranger", table, { page_id: second })).status, 404);
  assert.equal((await w.insert("owner", w.inside, table, false)).status, 200);
});

test("when nobody can say where a Page is, it shows nothing, and the home's people go on", async (t) => {
  const w = await world(t);
  const { table, project_id } = w;
  const shown = await w.page("Shown", "owner", { project_id });
  assert.equal((await w.insert("owner", shown, table, false)).status, 200);
  await w.role(shown, "viewer", STRANGER);
  const host = w.objects.get(table).host;
  host.env = {
    ...host.env,
    CATALOGS: {
      getByName: () => ({ fetch: async () => Response.json({ error: "Down" }, { status: 503 }) }),
    },
  };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + LATER });
  assert.deepEqual(refusal(await w.read("stranger", table, { page_id: shown })), [
    503,
    "table_unavailable",
  ]);
  assert.equal((await w.read("member", table, { page_id: shown })).status, 200);
  assert.equal((await w.edit("member", table, { page_id: shown, title: "Ours" })).status, 200);
});
