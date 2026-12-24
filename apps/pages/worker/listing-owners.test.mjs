// Who a shared row says owns it, and the caller's role on it.
import assert from "node:assert/strict";
import test from "node:test";
import {
  attachOwners,
  listedOwnerName,
  listedRole,
  ownerKey,
  ownerPictureBounds,
  resetOwnerPictureCooldown,
} from "./listing-owners.ts";
import { isolateSetupTimeouts } from "./isolate-setup.ts";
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

/** GET /api/pages?access=shared with `key`. */
async function fetchListing(w, key) {
  const { default: worker } = await import("./index.ts");
  const response = await worker.fetch(
    new Request("https://pages.invalid/api/pages?access=shared", {
      headers: { authorization: `Bearer ${key}`, "x-pages-driver": "Projects test" },
    }),
    w.env,
  );
  assert.equal(response.status, 200);
  return response.json();
}

const shared = async (w, who = "member", args = {}) => {
  const listed = await w.call(who, "list_pages", { access: "shared", ...args });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  return listed.body.pages;
};

test("a shown owner name is a display name: never a principal, an address, a handle or nothing", () => {
  const principal = "user:kilo:rin";
  for (const shown of [
    "Rin Okafor",
    "Rin",
    "Zoë",
    "李 雷",
    "李雷",
    "rin okafor",
    "O'Neil-Marek, R.",
    "Jean-Luc",
    "J.R.",
    // Joiners that spell the name.
    "علی\u200cرضا کریمی",
  ])
    assert.equal(listedOwnerName(shown, principal), shown);
  assert.equal(listedOwnerName("  Rin  ", principal), "Rin");
  assert.equal(listedOwnerName(`Rin ${"x".repeat(400)}`, principal).length, 256);
  for (const withheld of [
    principal,
    // Another account's principal, and one longer than a shown name.
    "user:other:abc",
    `user:kilo:${"r".repeat(300)}`,
    "rin@example.test",
    "Rin <rin@example.test>",
    "rin＠example.test",
    // An address whose domain a cut to length would drop.
    `${"r".repeat(250)}.okafor@example.test`,
    // A login, a handle, a local part.
    "rin",
    "rin.okafor",
    "rin_42",
    "RinOkafor7",
    "rin+pages",
    "rin.okafor+notes",
    "zoë.okafor",
    "Rin.Okafor",
    "rin-okafor",
    // An at sign in another form, and a principal inside a longer name.
    "rin\ufe6bexample.test",
    "rin%40example.test",
    "Rin user:kilo:abc",
    "\u202eRin Okafor",
    "Rin\u0000Okafor",
    "",
    "   ",
    7,
    undefined,
  ])
    assert.equal(listedOwnerName(withheld, principal), null, JSON.stringify(withheld));
  const long = `user:kilo:${"r".repeat(300)}`;
  assert.equal(listedOwnerName(long, long), null, "a long principal is still the principal");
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
  // The owner is named on one row of this page, so all four list under them.
  for (const row of rows.values()) assert.deepEqual(row.owner, rows.get(named).owner);
  assert.equal(rows.get(named).owner.name, "Fixture Person");
  const body = JSON.stringify([...rows.values()]);
  assert.ok(!body.includes(w.owner) && !body.includes("owner@example.test"));

  // With no row that names them, the rows list with a role and no owner.
  await rewriteRecord(w, named, (record) => (record.ownerName = "fixture.person"));
  const bare = await shared(w);
  assert.equal(bare.length, 4);
  for (const page of bare) {
    assert.equal("owner" in page, false, page.title);
    assert.equal(page.shared, true);
    assert.ok(["viewer", "editor"].includes(page.role));
  }
  assert.ok(!JSON.stringify(bare).includes("fixture.person"));
});

test("a read-only credential lists the same owner and the account's role", async (t) => {
  const w = await world(t);
  await sharedPage(w, "Plan", "editor");
  const [row] = await shared(w);
  // The fixture's `reader` key is the owner's; give the member a read-only one.
  const key = w.auth.apiKey({ userId: "member-user", scopes: ["cloud:read"] });
  const response = await w.rest("member", "GET", "/api/pages?access=shared");
  assert.deepEqual(response.body.pages[0].owner, row.owner);
  const readOnly = await fetchListing(w, key);
  assert.deepEqual(readOnly.pages[0].owner, row.owner);
  assert.equal(readOnly.pages[0].role, "editor");
  assert.ok(!JSON.stringify(readOnly.pages).includes(w.owner));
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

test("a picture store that stalls costs one listing a short wait, then none until it cools", async (t) => {
  t.after(resetOwnerPictureCooldown);
  resetOwnerPictureCooldown();
  t.mock.method(console, "error", () => {});
  const bounds = { ...ownerPictureBounds };
  t.after(() => Object.assign(ownerPictureBounds, bounds));
  Object.assign(ownerPictureBounds, { timeout: 20, cooldown: 60_000 });
  // The store's own setup gives up soon after, so its timer ends with the test.
  const setup = { ...isolateSetupTimeouts };
  t.after(() => Object.assign(isolateSetupTimeouts, setup));
  Object.assign(isolateSetupTimeouts, { wait: 60, attempt: 60 });
  let reads = 0;
  const env = {
    PAGES_KILO_APP_URL: "https://kilo.invalid",
    // Every statement, however it is run, never answers.
    DB: {
      prepare() {
        reads += 1;
        const statement = {
          bind: () => statement,
          all: () => new Promise(() => {}),
          run: () => new Promise(() => {}),
          first: () => new Promise(() => {}),
        };
        return statement;
      },
      batch: () => new Promise(() => {}),
      exec: () => new Promise(() => {}),
    },
  };
  const sharers = new Map([["a", { principal: "user:kilo:rin", name: "Rin Okafor" }]]);
  const list = async () => {
    const pages = [{ page_id: "a" }];
    const began = Date.now();
    await attachOwners(env, "user:kilo:ada", pages, sharers);
    return { page: pages[0], took: Date.now() - began };
  };
  const first = await list();
  assert.equal(first.page.owner.name, "Rin Okafor");
  assert.equal("picture" in first.page.owner, false);
  assert.ok(first.took >= 15 && first.took < 500, `the first listing waited ${first.took} ms`);
  assert.ok(reads > 0);
  const asked = reads;
  const second = await list();
  assert.equal(second.page.owner.name, "Rin Okafor");
  assert.equal(reads, asked, "a cooling store is not asked again");
});

test("a slow picture read that then succeeds ends the cooldown it started", async (t) => {
  t.after(resetOwnerPictureCooldown);
  resetOwnerPictureCooldown();
  t.mock.method(console, "error", () => {});
  const bounds = { ...ownerPictureBounds };
  t.after(() => Object.assign(ownerPictureBounds, bounds));
  Object.assign(ownerPictureBounds, { timeout: 20, cooldown: 60_000 });
  const rin = "user:kilo:rin";
  const w = await world(t, { kilo: {} });
  await recordProfilePicture(w.env.DB, rin, PICTURE);
  // The store's first statement answers after the deadline, as a cold
  // isolate's schema setup can.
  const prepare = w.env.DB.prepare.bind(w.env.DB);
  let slow = Promise.resolve();
  w.env.DB.prepare = (sql) => {
    const statement = prepare(sql);
    const all = statement.all?.bind(statement);
    const bind = statement.bind.bind(statement);
    const held = (bound) => {
      const run = bound.all.bind(bound);
      bound.all = async (...args) => {
        await slow;
        return run(...args);
      };
      return bound;
    };
    statement.bind = (...args) => held(bind(...args));
    if (all) held(statement);
    return statement;
  };
  const sharers = new Map([["a", { principal: rin, name: "Rin Okafor" }]]);
  const list = async () => {
    const pages = [{ page_id: "a" }];
    await attachOwners(w.env, "user:kilo:ada", pages, sharers);
    return pages[0].owner;
  };
  let release;
  slow = new Promise((resolve) => (release = resolve));
  assert.deepEqual(Object.keys(await list()), ["key", "name"], "the slow read gave no picture");
  assert.deepEqual(Object.keys(await list()), ["key", "name"], "and the store is cooling");
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await list()).picture, PICTURE, "the store answered, so the next listing reads");
});

test("a picture store that fails or is absent never fails the listing", async (t) => {
  t.after(resetOwnerPictureCooldown);
  resetOwnerPictureCooldown();
  const pages = [{ page_id: "a" }, { page_id: "b" }, { page_id: "c" }, { page_id: "d" }];
  const sharers = new Map([
    ["a", { principal: "user:kilo:rin", name: "Rin Okafor" }],
    ["b", { principal: "user:kilo:sol", name: "Sol Marek" }],
    // An owner no row names.
    ["d", { principal: "user:kilo:tam", name: null }],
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
    assert.equal("owner" in listed[3], false, "an owner nobody names is not listed");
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
  // A Project's listing checks its Pages against the Project's grant alone,
  // so no row claims a role, checked or delegated.
  for (const page of warm.body.pages) {
    assert.equal(page.owner.name, "Fixture Person");
    assert.equal("role" in page, false);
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

test("a grant on an ancestor Page shows under that Page, and a Project's listing claims no role", async (t) => {
  for (const env of [{}, MEMBER_LISTINGS]) {
    const w = await world(t);
    Object.assign(w.env, env);
    const { project_id } = await w.createProject();
    const root = (await w.createPage({ title: "Root", project_id })).body.page_id;
    const child = (await w.createPage({ title: "Child", parent_id: root })).body.page_id;
    await setRole(w, { project_id }, w.member, "viewer");
    await setRole(w, { page_id: root }, w.member, "editor");
    await w.settle();
    for (const pass of ["cold", "warm"]) {
      const project = await w.call("member", "list_pages", { project_id });
      assert.equal(project.status, 200, JSON.stringify(project.body));
      assert.equal(project.body.pages.length, 2);
      for (const page of project.body.pages) assert.equal("role" in page, false, pass);
      const under = await w.call("member", "list_pages", { parent_id: root });
      assert.deepEqual(
        under.body.pages.map((page) => [page.page_id, page.role]),
        [[child, "editor"]],
        pass,
      );
      await w.settle();
    }
  }
});

test("a role decided while an ancestor Page's policy is unread is not listed", async (t) => {
  const w = await world(t);
  const root = (await w.createPage({ title: "Root" })).body.page_id;
  const child = (await w.createPage({ title: "Child", parent_id: root })).body.page_id;
  await setRole(w, { page_id: child }, w.member, "viewer");
  await setRole(w, { page_id: root }, w.member, "editor");
  await w.settle();
  // The child's own check, with no parent listing to carry the ancestors.
  const row = async () => (await shared(w)).find((page) => page.page_id === child);
  assert.equal((await row()).role, "editor");
  // The child's read of its parent's policy fails; its own grant still admits.
  let outage = true;
  const getByName = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (name) => {
    const stub = getByName(name);
    return {
      fetch: async (request, init) =>
        outage && name === root && new URL(request.url).pathname === "/internal/page/policy"
          ? Response.json({ error: "Injected outage" }, { status: 503 })
          : stub.fetch(request, init),
    };
  };
  const partial = await row();
  assert.ok(partial, "the Page's own grant still lists it");
  assert.equal("role" in partial, false, "a floor is not shown as the role");
  assert.equal(partial.owner.name, "Fixture Person");
  outage = false;
  assert.equal((await row()).role, "editor");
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
  // Named on one row of the page, the owner is named on both.
  assert.deepEqual(rows.get(unnamed).owner, rows.get(named).owner);
  // The named Page already delegated its name; a fresh world has neither.
  const bare = await world(t);
  Object.assign(bare.env, MEMBER_LISTINGS);
  const other = await bare.createProject();
  const page = (await bare.createPage({ title: "Unnamed", project_id: other.project_id })).body
    .page_id;
  await rewriteRecord(bare, page, (record) => delete record.ownerName);
  await setRole(bare, { project_id: other.project_id }, bare.member, "viewer");
  await bare.settle();
  for (const pass of ["cold", "warm"]) {
    const listed = await bare.call("member", "list_pages", { project_id: other.project_id });
    assert.equal(listed.body.pages.length, 1, pass);
    assert.equal("owner" in listed.body.pages[0], false, pass);
    await bare.settle();
  }
});
