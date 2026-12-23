// Who a shared row says owns it, and the caller's role on it.
import assert from "node:assert/strict";
import test from "node:test";
import { attachOwners, listedOwnerName, listedRole, ownerKey } from "./listing-owners.ts";
import { recordProfilePicture } from "./profile-pictures.ts";
import { world } from "./projects-fixture.mjs";

const MEMBER_LISTINGS = { PAGES_E2E_ONLY: "true", PAGES_MEMBER_LISTINGS: "v1" };
const PICTURE = "https://avatars.example/rin.png";

async function setRole(w, target, principal, role) {
  const project = Boolean(target.project_id);
  const access = await w.call("owner", project ? "get_project_access" : "get_page_access", target);
  assert.equal(access.status, 200, JSON.stringify(access.body));
  const granted = await w.call("owner", project ? "manage_project_access" : "manage_page_access", {
    ...target,
    action: "set_role",
    principal,
    role,
    expected_revision: access.body.sharing_revision ?? access.body.revision ?? 0,
    nonce: w.key("role"),
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
}

async function sharedPage(w, title, role = "viewer") {
  const created = await w.createPage({ title });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await setRole(w, { page_id: created.body.page_id }, w.member, role);
  await w.settle();
  return created.body.page_id;
}

/** Rewrite a Page's host record, as an earlier build or another identity
 * provider would have left it. */
async function rewriteRecord(w, pageId, change) {
  const host = w.pages.get(pageId);
  change(host.metadata);
  await host.ctx.storage.put("host/document", host.metadata);
}

const shared = async (w, who = "member", args = {}) => {
  const listed = await w.call(who, "list_pages", { access: "shared", ...args });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  return listed.body.pages;
};

test("a shown owner name is a display name: never the principal, an email or nothing", () => {
  const principal = "user:kilo:rin";
  assert.equal(listedOwnerName("Rin Okafor", principal), "Rin Okafor");
  assert.equal(listedOwnerName("  Rin  ", principal), "Rin");
  assert.equal(listedOwnerName("x".repeat(400), principal).length, 256);
  for (const withheld of [principal, "rin@example.test", "Rin <rin@example.test>", "", "   ", 7])
    assert.equal(listedOwnerName(withheld, principal), null, String(withheld));
  assert.equal(listedOwnerName(undefined, principal), null);
});

test("a listed role is a grantable role", () => {
  for (const role of ["viewer", "commenter", "editor"]) assert.equal(listedRole(role), role);
  for (const role of ["owner", "none", "", undefined, 3]) assert.equal(listedRole(role), null);
});

test("an owner key is stable for one caller, differs by owner and by caller, and names nobody", async () => {
  const env = {};
  const key = await ownerKey(env, "user:kilo:ada", "user:kilo:rin");
  assert.equal(await ownerKey(env, "user:kilo:ada", "user:kilo:rin"), key);
  assert.notEqual(await ownerKey(env, "user:kilo:ada", "user:kilo:sol"), key);
  assert.notEqual(await ownerKey(env, "user:kilo:bea", "user:kilo:rin"), key);
  assert.match(key, /^[A-Za-z0-9_-]{16}$/);
  assert.ok(!key.includes("rin"));
});

test("a shared row names its owner and the caller's role; an owned row gains neither", async (t) => {
  const w = await world(t);
  const view = await sharedPage(w, "Plan", "viewer");
  const comment = await sharedPage(w, "Notes", "commenter");
  const edit = await sharedPage(w, "Draft", "editor");
  const rows = new Map((await shared(w)).map((page) => [page.page_id, page]));
  assert.equal(rows.get(view).role, "viewer");
  assert.equal(rows.get(comment).role, "commenter");
  assert.equal(rows.get(edit).role, "editor");
  const owner = rows.get(view).owner;
  assert.deepEqual(Object.keys(owner).sort(), ["key", "name"]);
  assert.equal(owner.name, "Fixture Person");
  // One owner, one key on every row, and nothing that names the account.
  for (const row of rows.values()) assert.deepEqual(row.owner, owner);
  assert.ok(!JSON.stringify([...rows.values()]).includes(w.owner));

  const owned = await w.call("owner", "list_pages", {});
  assert.equal(owned.body.pages.length, 3);
  for (const page of owned.body.pages) {
    assert.equal("owner" in page, false);
    assert.equal("role" in page, false);
  }
});

test("the HTTP listing and the MCP tool return the same owner and role", async (t) => {
  const w = await world(t);
  const pageId = await sharedPage(w, "Plan", "commenter");
  const [row] = await shared(w);
  assert.equal(row.page_id, pageId);
  const rest = await w.rest("member", "GET", "/api/pages?access=shared");
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.deepEqual(rest.body.pages[0].owner, row.owner);
  assert.equal(rest.body.pages[0].role, "commenter");
  const mcp = await w.mcp("member", "list_pages", { access: "shared" });
  assert.equal(mcp.isError, false);
  assert.deepEqual(mcp.body.pages[0].owner, row.owner);
  assert.equal(mcp.body.pages[0].role, "commenter");
});

test("a Page with no usable owner name lists with its role and no owner", async (t) => {
  const w = await world(t);
  const unnamed = await sharedPage(w, "Unnamed");
  const fallback = await sharedPage(w, "Fallback");
  const email = await sharedPage(w, "Email");
  const named = await sharedPage(w, "Named", "editor");
  await rewriteRecord(w, unnamed, (record) => delete record.ownerName);
  await rewriteRecord(w, fallback, (record) => (record.ownerName = w.owner));
  await rewriteRecord(w, email, (record) => (record.ownerName = "owner@example.test"));
  const rows = new Map((await shared(w)).map((page) => [page.page_id, page]));
  assert.equal(rows.size, 4);
  for (const pageId of [unnamed, fallback, email]) {
    assert.equal("owner" in rows.get(pageId), false, rows.get(pageId).title);
    assert.equal(rows.get(pageId).role, "viewer");
    assert.equal(rows.get(pageId).shared, true);
  }
  assert.equal(rows.get(named).owner.name, "Fixture Person");
  const body = JSON.stringify([...rows.values()]);
  assert.ok(!body.includes(w.owner) && !body.includes("owner@example.test"));
});

test("pictures are read once for a listing's distinct owners, and a missing one leaves the name", async (t) => {
  // Kilo sign-in: profile pictures come from pages_profile_pictures.
  const w = await world(t, { kilo: {} });
  assert.ok(w.env.PAGES_KILO_APP_URL);
  await sharedPage(w, "One");
  await sharedPage(w, "Two");
  await sharedPage(w, "Three");
  for (const page of await shared(w))
    assert.deepEqual(Object.keys(page.owner).sort(), ["key", "name"]);

  await recordProfilePicture(w.env.DB, w.owner, PICTURE);
  const reads = [];
  const prepare = w.env.DB.prepare.bind(w.env.DB);
  t.mock.method(w.env.DB, "prepare", (sql) => {
    if (/FROM pages_profile_pictures/.test(sql)) reads.push(sql);
    return prepare(sql);
  });
  const rows = await shared(w);
  assert.equal(rows.length, 3);
  for (const page of rows) assert.equal(page.owner.picture, PICTURE);
  assert.equal(reads.length, 1, "one read for three rows of one owner");
});

test("a picture store that fails or is absent never fails the listing", async () => {
  const pages = [{ page_id: "a" }, { page_id: "b" }, { page_id: "c" }];
  const sharers = new Map([
    ["a", { principal: "user:kilo:rin", name: "Rin Okafor" }],
    ["b", { principal: "user:kilo:sol", name: "Sol Marek" }],
  ]);
  const failing = {
    PAGES_KILO_APP_URL: "https://kilo.invalid",
    DB: {
      prepare() {
        throw Error("D1 is down");
      },
    },
  };
  for (const env of [failing, { PAGES_KILO_APP_URL: "https://kilo.invalid" }, {}]) {
    const listed = structuredClone(pages);
    await attachOwners(env, "user:kilo:ada", listed, sharers);
    assert.equal(listed[0].owner.name, "Rin Okafor");
    assert.equal(listed[1].owner.name, "Sol Marek");
    assert.notEqual(listed[0].owner.key, listed[1].owner.key);
    assert.equal("picture" in listed[0].owner, false);
    assert.equal("owner" in listed[2], false, "a row with no sharer is left alone");
  }
});

test("rows a Project owner's Catalog delegates carry the same owner and role as checked rows", async (t) => {
  const w = await world(t);
  Object.assign(w.env, MEMBER_LISTINGS);
  const { project_id } = await w.createProject();
  const root = await w.createPage({ title: "Root", project_id });
  const parent = root.body.page_id;
  const children = [];
  for (const title of ["Child 0", "Child 1"]) {
    const child = await w.createPage({ title, parent_id: parent });
    assert.equal(child.status, 200, JSON.stringify(child.body));
    children.push(child.body.page_id);
  }
  await setRole(w, { project_id }, w.member, "commenter");
  await w.settle();

  // Cold: every Page host answers its own check and offers its row.
  const cold = await w.call("member", "list_pages", { project_id, limit: 100 });
  assert.equal(cold.status, 200, JSON.stringify(cold.body));
  assert.equal(cold.body.pages.length, 3);
  await w.settle();

  // Warm: the owner's Catalog answers for the Pages, and no Page host runs.
  const asked = [];
  const get = w.env.PAGES.getByName.bind(w.env.PAGES);
  t.mock.method(w.env.PAGES, "getByName", (name) => {
    const stub = get(name);
    return {
      fetch(request) {
        asked.push(name);
        return stub.fetch(request);
      },
    };
  });
  const warm = await w.call("member", "list_pages", { project_id, limit: 100 });
  assert.deepEqual(asked, [], "every row was delegated");
  assert.deepEqual(warm.body, cold.body);
  for (const page of warm.body.pages) {
    assert.equal(page.owner.name, "Fixture Person");
    assert.equal(page.role, "commenter");
  }
  assert.equal(new Set(warm.body.pages.map((page) => page.owner.key)).size, 1);
  assert.ok(!JSON.stringify(warm.body.pages).includes(w.owner));

  // Under a parent, only the parent is checked, and its delegated children
  // carry the role that check reported.
  const under = await w.call("member", "list_pages", { parent_id: parent });
  assert.deepEqual(asked, [parent]);
  assert.deepEqual(under.body.pages.map((page) => page.page_id).sort(), [...children].sort());
  for (const page of under.body.pages) {
    assert.equal(page.owner.name, "Fixture Person");
    assert.equal(page.owner.key, warm.body.pages[0].owner.key);
    assert.equal(page.role, "commenter");
  }
});

test("a delegated row with no owner name lists without an owner", async (t) => {
  const w = await world(t);
  Object.assign(w.env, MEMBER_LISTINGS);
  const { project_id } = await w.createProject();
  const named = (await w.createPage({ title: "Named", project_id })).body.page_id;
  const unnamed = (await w.createPage({ title: "Unnamed", project_id })).body.page_id;
  await rewriteRecord(w, unnamed, (record) => delete record.ownerName);
  await setRole(w, { project_id }, w.member, "viewer");
  await w.settle();
  const cold = await w.call("member", "list_pages", { project_id });
  await w.settle();
  const asked = [];
  const get = w.env.PAGES.getByName.bind(w.env.PAGES);
  t.mock.method(w.env.PAGES, "getByName", (name) => (asked.push(name), get(name)));
  const warm = await w.call("member", "list_pages", { project_id });
  assert.deepEqual(asked, []);
  assert.deepEqual(warm.body, cold.body);
  const rows = new Map(warm.body.pages.map((page) => [page.page_id, page]));
  assert.equal(rows.get(named).owner.name, "Fixture Person");
  assert.equal("owner" in rows.get(unnamed), false);
  assert.equal(rows.get(unnamed).role, "viewer");
});
