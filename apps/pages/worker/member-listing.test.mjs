import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import {
  delegationStep,
  emptyDelegations,
  LISTING_FENCE,
  LISTING_PATH,
  MAX_DELEGATED_ROWS,
  pageListingMachine,
  pageListingStep,
  receiveDelegation,
} from "./member-listing.ts";
import { Page } from "./page-host.ts";
import { world } from "./projects-fixture.mjs";

const FLAG = { PAGES_E2E_ONLY: "true", PAGES_MEMBER_LISTINGS: "v1" };
const STRANGER = "user:anaconda-fixture:stranger-user";

async function setRole(w, target, principal, role) {
  const isProject = Boolean(target.project_id && !target.page_id);
  const access = await w.call(
    "owner",
    isProject ? "get_project_access" : "get_page_access",
    target,
  );
  assert.equal(access.status, 200, JSON.stringify(access.body));
  const expected_revision = access.body.sharing_revision ?? access.body.revision ?? 0;
  const res = await w.call("owner", isProject ? "manage_project_access" : "manage_page_access", {
    ...target,
    action: "set_role",
    principal,
    role,
    expected_revision,
    nonce: w.key("role"),
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

async function tree(t, count = 3, env = FLAG) {
  const w = await world(t);
  Object.assign(w.env, env);
  const project = await w.createProject();
  const project_id = project.project_id;
  const parentPage = await w.createPage({ title: "Root", project_id });
  assert.equal(parentPage.status, 200, JSON.stringify(parentPage.body));
  const parent = parentPage.body.page_id;
  const children = [];
  for (let i = 0; i < count; i++) {
    const child = await w.createPage({ title: `Child ${i}`, parent_id: parent });
    assert.equal(child.status, 200, JSON.stringify(child.body));
    children.push(child.body.page_id);
  }
  await setRole(w, { project_id }, w.member, "viewer");
  await w.settle();
  return { w, project_id, parent, children };
}

function countFetches(t, w) {
  const calls = [];
  for (const [kind, ns] of [
    ["catalog", w.env.CATALOGS],
    ["page", w.env.PAGES],
    ["project", w.env.PROJECTS],
  ]) {
    const get = ns.getByName.bind(ns);
    t.mock.method(ns, "getByName", (name) => {
      const stub = get(name);
      return {
        fetch(request) {
          calls.push([kind, name, new URL(request.url).pathname]);
          return stub.fetch(request);
        },
      };
    });
  }
  return calls;
}

async function warm(w, args, who = "member") {
  const first = await w.call(who, "list_pages", args);
  assert.equal(first.status, 200);
  await w.settle();
  return first.body;
}

test("pageListingMachine covers every state and event with explicit guards", () => {
  const table = [
    ["owed", "offer", "owed", null],
    ["owed", "withdrawn", "free", null],
    ["owed", "socket", "owed", "withdraw before admitting sync socket"],
    ["free", "offer", "owed", null],
    ["free", "withdrawn", "free", null],
    ["free", "socket", "sync", null],
    ["sync", "offer", "sync", "sync socket active"],
    ["sync", "withdrawn", "sync", null],
    ["sync", "socket", "sync", null],
    ["owedSync", "offer", "owedSync", "hibernated socket present"],
    ["owedSync", "withdrawn", "sync", null],
    ["owedSync", "socket", "owedSync", "withdraw before admitting sync socket"],
  ];
  assert.equal(table.length, pageListingMachine.states.length * pageListingMachine.events.length);
  for (const [state, event, next, rejected] of table) {
    const res = pageListingMachine.step({ name: state }, { type: event });
    assert.equal(res.state.name, next, `${state}/${event} state`);
    assert.equal(res.rejected ?? null, rejected, `${state}/${event} rejected`);
    if (rejected) {
      assert.throws(() => pageListingStep(state, event), /page-member-listing/);
    } else {
      assert.equal(pageListingStep(state, event), next);
    }
  }
});

test("delegationStep fences offers, rotates on withdrawal, and bounds memory", () => {
  const row = (i) => ({
    page_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    title: `Page ${i}`,
    title_observed_at: "2026-01-01T00:00:00.000Z",
    content_updated_at: null,
  });
  let state = emptyDelegations();
  const initialFence = state.fence;
  // Mismatched fence is dropped.
  state = delegationStep(state, { type: "offer", fence: "wrong", rows: [row(1)] }, 2);
  assert.equal(state.rows.size, 0);
  // Matching fence installs rows and evicts oldest past maxRows.
  state = delegationStep(state, { type: "offer", fence: initialFence, rows: [row(1), row(2)] }, 2);
  assert.deepEqual([...state.rows.keys()], [row(1).page_id, row(2).page_id]);
  // Refreshing row(1) makes row(2) oldest, so adding row(3) evicts row(2).
  state = delegationStep(state, { type: "offer", fence: initialFence, rows: [row(1), row(3)] }, 2);
  assert.deepEqual([...state.rows.keys()], [row(1).page_id, row(3).page_id]);
  // Withdrawal deletes the row and rotates the fence so stale offers are rejected.
  state = delegationStep(state, { type: "withdraw", page_id: row(1).page_id, next: "fence-2" }, 2);
  assert.equal(state.fence, "fence-2");
  assert.deepEqual([...state.rows.keys()], [row(3).page_id]);
  state = delegationStep(state, { type: "offer", fence: initialFence, rows: [row(1)] }, 2);
  assert.equal(state.rows.has(row(1).page_id), false);
});

test("warm member listing skips delegated Page hosts for Project and parent filters", async (t) => {
  const { w, project_id, parent, children } = await tree(t, 50);
  const cold = await warm(w, { project_id, limit: 100 });
  assert.equal(cold.pages.length, 51);
  const calls = countFetches(t, w);
  const projectList = await w.call("member", "list_pages", { project_id, limit: 100 });
  assert.equal(projectList.status, 200);
  assert.deepEqual(projectList.body, cold);
  assert.equal(calls.filter(([kind]) => kind === "page").length, 0);
  assert.equal(calls.length, 4);

  calls.length = 0;
  const childList = await w.call("member", "list_pages", { parent_id: parent, limit: 100 });
  assert.equal(childList.status, 200);
  assert.deepEqual(childList.body.pages.map((page) => page.page_id).sort(), [...children].sort());
  // Only the parent Page itself is checked; its 50 children come from delegation.
  assert.deepEqual(
    calls.filter(([kind]) => kind === "page"),
    [["page", parent, "/internal/catalog"]],
  );
  assert.equal(calls.length, 7);
});

test("cold listing composes PR 5705 batching with delegation offers", async (t) => {
  const { w, project_id } = await tree(t, 10);
  const calls = countFetches(t, w);
  const cold = await w.call("member", "list_pages", { project_id, limit: 100 });
  assert.equal(cold.status, 200);
  assert.equal(cold.body.pages.length, 11);
  // Batched Project policy avoids per-Page location/policy fan-out during cold warm-up.
  const pageChecks = calls.filter(([k, , p]) => k === "page" && p === "/internal/catalog");
  const policyReads = calls.filter(([k, , p]) => k === "project" && p === "/internal/space/policy");
  assert.equal(pageChecks.length, 11);
  // One from owner memberRows + one from PR 5705 batched listing policy read (not 11).
  assert.equal(policyReads.length, 2);
  await w.settle();

  calls.length = 0;
  const hot = await w.call("member", "list_pages", { project_id, limit: 100 });
  assert.equal(hot.status, 200);
  assert.deepEqual(hot.body, cold.body);
  assert.equal(calls.filter(([kind]) => kind === "page").length, 0);
  assert.equal(calls.length, 4);
});

test("stays off without both experiment flags", async (t) => {
  for (const env of [{}, { PAGES_MEMBER_LISTINGS: "v1" }, { PAGES_E2E_ONLY: "true" }]) {
    const { w, project_id } = await tree(t, 3, env);
    await warm(w, { project_id });
    const calls = countFetches(t, w);
    const res = await w.call("member", "list_pages", { project_id });
    assert.equal(res.status, 200);
    assert.equal(calls.filter(([kind]) => kind === "page").length, 4);
  }
});

test("freshly created Page is free and does not withdraw on owner edit before any offer", async (t) => {
  const { w, children } = await tree(t, 1);
  const calls = countFetches(t, w);
  const read = await w.call("owner", "read_page", { page_id: children[0] });
  assert.equal(read.status, 200);
  const edit = await w.call("owner", "edit_page", {
    page_id: children[0],
    revision: read.body.revision,
    nonce: "fresh-edit",
    operations: [{ op: "set_title", title: "Edited Before Listing" }],
  });
  assert.equal(edit.status, 200);
  assert.equal(calls.filter(([, , path]) => path === LISTING_PATH).length, 0);
});

test("pure reads and unauthorized callers never withdraw delegation or leak existence", async (t) => {
  const { w, project_id, children } = await tree(t, 2);
  await warm(w, { project_id });

  const calls = countFetches(t, w);
  // Authorized pure reads keep the delegation warm and never rotate the fence.
  assert.equal((await w.call("member", "read_page", { page_id: children[0] })).status, 200);
  assert.equal(
    (await w.call("member", "list_page_comments", { page_id: children[0] })).status,
    200,
  );
  assert.equal((await w.call("owner", "get_page_access", { page_id: children[0] })).status, 200);
  // Unauthorized stranger hitting read/edit/delete/access must NOT withdraw.
  assert.equal((await w.call("stranger", "read_page", { page_id: children[0] })).status, 403);
  assert.equal(
    (
      await w.call("stranger", "edit_page", {
        page_id: children[0],
        revision: "r1",
        nonce: "stranger-e1",
        operations: [{ op: "set_title", title: "Hacked" }],
      })
    ).status,
    403,
  );
  assert.equal(
    (await w.call("stranger", "delete_page", { page_id: children[0], nonce: "stranger-d1" }))
      .status,
    403,
  );
  assert.equal((await w.call("stranger", "get_page_access", { page_id: children[0] })).status, 403);
  assert.equal(calls.filter(([, , path]) => path === LISTING_PATH).length, 0);

  // Delegation is still hot.
  calls.length = 0;
  const listed = await w.call("member", "list_pages", { project_id });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.pages.length, 3);
  assert.equal(calls.filter(([kind]) => kind === "page").length, 0);

  // Even during a delegation outage, reads succeed and strangers still get 403 (no 503 oracle).
  const get = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = get(name);
    return {
      fetch(request) {
        if (name === w.owner && new URL(request.url).pathname === LISTING_PATH)
          return Promise.resolve(new Response("down", { status: 503 }));
        return stub.fetch(request);
      },
    };
  });
  assert.equal((await w.call("member", "read_page", { page_id: children[0] })).status, 200);
  assert.equal((await w.call("stranger", "read_page", { page_id: children[0] })).status, 403);
  assert.equal(
    (await w.call("stranger", "delete_page", { page_id: children[0], nonce: "stranger-d2" }))
      .status,
    403,
  );
});

test("evicted lazy Page warms delegation via catalogFromRecord without booting Automerge", async (t) => {
  const { w, project_id, children } = await tree(t, 2);
  // First warm once so every Page has a stored title projection with PROJECTION_PENDING cleared.
  await warm(w, { project_id });

  // Simulate DO eviction of both children AND the owner Catalog over the same durable storage.
  w.catalog(w.owner).delegations = emptyDelegations();
  for (const id of children) {
    const previous = w.pages.get(id);
    const fresh = new Page(
      {
        id: { name: id },
        storage: previous.ctx.storage,
        blockConcurrencyWhile: (fn) => fn(),
        waitUntil: (promise) => w.jobs.push(promise),
        getWebSockets: () => [],
      },
      w.env,
    );
    await fresh.ready;
    assert.equal(fresh.startupState.name, "metadata");
    w.pages.set(id, fresh);
  }

  // Cold listing answers children from catalogFromRecord AND offers them without booting.
  const cold = await warm(w, { project_id });
  assert.equal(cold.pages.length, 3);
  for (const id of children) {
    assert.equal(w.pages.get(id).startupState.name, "metadata");
    assert.equal(w.pages.get(id).handle, undefined);
  }

  // Next listing is warm: 0 Page fetches.
  const calls = countFetches(t, w);
  const hot = await w.call("member", "list_pages", { project_id });
  assert.equal(hot.status, 200);
  assert.equal(hot.body.pages.length, 3);
  assert.equal(calls.filter(([kind]) => kind === "page").length, 0);
  assert.equal(calls.length, 4);
});

test("edit withdraws delegated title before changing it; failed withdrawal refuses the edit", async (t) => {
  const { w, project_id, children } = await tree(t, 2);
  await warm(w, { project_id });
  const read = await w.call("owner", "read_page", { page_id: children[0] });
  assert.equal(read.status, 200);

  let failWithdraw = true;
  const get = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = get(name);
    return {
      fetch(request) {
        if (failWithdraw && name === w.owner && new URL(request.url).pathname === LISTING_PATH)
          return Promise.resolve(new Response("down", { status: 503 }));
        return stub.fetch(request);
      },
    };
  });
  const refused = await w.call("owner", "edit_page", {
    page_id: children[0],
    revision: read.body.revision,
    nonce: "e1",
    operations: [{ op: "set_title", title: "Never Written" }],
  });
  assert.equal(refused.status, 503);
  assert.equal(
    (await w.call("owner", "read_page", { page_id: children[0] })).body.title,
    "Child 0",
  );

  failWithdraw = false;
  const edited = await w.call("owner", "edit_page", {
    page_id: children[0],
    revision: read.body.revision,
    nonce: "e2",
    operations: [{ op: "set_title", title: "Renamed" }],
  });
  assert.equal(edited.status, 200);
  const listed = await w.call("member", "list_pages", { project_id });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.pages.find((page) => page.page_id === children[0])?.title, "Renamed");
});

test("direct grant, trash, Project revocation, and move all invalidate delegated rows", async (t) => {
  const { w, project_id, children } = await tree(t, 3);
  await warm(w, { project_id });

  // Direct Page grant withdraws and keeps that Page off delegation.
  await setRole(w, { page_id: children[0] }, STRANGER, "viewer");
  await w.settle();
  const calls = countFetches(t, w);
  assert.equal((await w.call("member", "list_pages", { project_id })).status, 200);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "page"),
    [["page", children[0], "/internal/catalog"]],
  );

  // Trash hides the Page immediately.
  assert.equal(
    (await w.call("owner", "delete_page", { page_id: children[1], nonce: "del-1" })).status,
    200,
  );
  const afterTrash = await w.call("member", "list_pages", { project_id });
  assert.equal(afterTrash.status, 200);
  assert.equal(
    afterTrash.body.pages.some((page) => page.page_id === children[1]),
    false,
  );

  // Move out of the Project hides the Page immediately.
  assert.equal(
    (
      await w.call("owner", "move_page", {
        page_id: children[2],
        project_id: null,
        nonce: "mv-1",
      })
    ).status,
    200,
  );
  const afterMove = await w.call("member", "list_pages", { project_id });
  assert.equal(afterMove.status, 200);
  assert.equal(
    afterMove.body.pages.some((page) => page.page_id === children[2]),
    false,
  );

  // Revoking Project membership fails closed immediately.
  await setRole(w, { project_id }, w.member, "none");
  const afterRevoke = await w.call("member", "list_pages", { project_id });
  assert.equal(afterRevoke.status, 404);
});

test("turning off the flag still accepts withdrawals from previously marked Pages", async (t) => {
  const { w, project_id, children } = await tree(t, 1);
  await warm(w, { project_id });
  assert.equal(w.catalog(w.owner).delegations.rows.has(children[0]), true);

  // Disable the flag on live objects; owner edit must still succeed and withdraw.
  w.env.PAGES_MEMBER_LISTINGS = undefined;
  const read = await w.call("owner", "read_page", { page_id: children[0] });
  const edited = await w.call("owner", "edit_page", {
    page_id: children[0],
    revision: read.body.revision,
    nonce: "off-edit",
    operations: [{ op: "set_title", title: "Flag Off Title" }],
  });
  assert.equal(edited.status, 200);
  assert.equal(w.catalog(w.owner).delegations.rows.has(children[0]), false);
});

test("sync socket withdraws before admission and fails closed when withdrawal fails", async (t) => {
  const { w, project_id, children } = await tree(t, 1);
  await warm(w, { project_id });

  const sync = () =>
    w.env.PAGES.getByName(children[0]).fetch(
      new Request("https://pages.invalid/api/sync", {
        headers: { authorization: `Bearer ${w.token("owner")}`, upgrade: "websocket" },
      }),
    );

  let failWithdraw = true;
  const get = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = get(name);
    return {
      fetch(request) {
        if (failWithdraw && name === w.owner && new URL(request.url).pathname === LISTING_PATH)
          return Promise.resolve(new Response("down", { status: 503 }));
        return stub.fetch(request);
      },
    };
  });
  assert.equal((await sync()).status, 503);

  failWithdraw = false;
  const page = w.pages.get(children[0]);
  t.mock.method(page, "connect", () => new Response("connected", { status: 200 }));
  assert.equal((await sync()).status, 200);
  // The Page withdrew and stays off delegation for this host life.
  const calls = countFetches(t, w);
  assert.equal((await w.call("member", "list_pages", { project_id })).status, 200);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "page"),
    [["page", children[0], "/internal/catalog"]],
  );
});

test("in-flight cold offer overtaken by a withdrawal is dropped by the rotated fence", async (t) => {
  const { w, project_id, children } = await tree(t, 1);
  const read = await w.call("owner", "read_page", { page_id: children[0] });
  let releaseOffer;
  let sawOffer;
  const offering = new Promise((resolve) => (sawOffer = resolve));
  const paused = new Promise((resolve) => (releaseOffer = resolve));
  const get = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = get(name);
    return {
      async fetch(request) {
        if (name === w.owner && new URL(request.url).pathname === LISTING_PATH) {
          const text = await request.text();
          if (JSON.parse(text).type === "offer") {
            sawOffer();
            await paused;
          }
          return stub.fetch(new Request(request.url, { method: request.method, body: text }));
        }
        return stub.fetch(request);
      },
    };
  });

  const cold = w.call("member", "list_pages", { project_id });
  await offering;
  const edited = await w.call("owner", "edit_page", {
    page_id: children[0],
    revision: read.body.revision,
    nonce: "race-1",
    operations: [{ op: "set_title", title: "After Race" }],
  });
  assert.equal(edited.status, 200);
  releaseOffer();
  assert.equal((await cold).status, 200);

  const listed = await w.call("member", "list_pages", { project_id });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.pages.find((page) => page.page_id === children[0])?.title, "After Race");
});

test("concurrent move during cold batched listing aborts offer delivery", async (t) => {
  const { w, project_id, children } = await tree(t, 2);
  const ownerCatalog = w.catalog(w.owner);
  let moved = false;
  let offersSent = 0;
  const getCatalog = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = getCatalog(name);
    return {
      async fetch(request) {
        if (name === w.owner && new URL(request.url).pathname === LISTING_PATH) {
          const text = await request.text();
          if (JSON.parse(text).type === "offer") offersSent++;
          return stub.fetch(new Request(request.url, { method: request.method, body: text }));
        }
        return stub.fetch(request);
      },
    };
  });
  const getPage = w.env.PAGES.getByName.bind(w.env.PAGES);
  t.mock.method(w.env.PAGES, "getByName", (id) => {
    const stub = getPage(id);
    return {
      async fetch(request) {
        const res = await stub.fetch(request);
        if (!moved && id === children[0] && new URL(request.url).pathname === "/internal/catalog") {
          moved = true;
          await w.call("owner", "move_page", {
            page_id: children[1],
            project_id: null,
            nonce: "mid-scan-mv",
          });
        }
        return res;
      },
    };
  });

  const listed = await w.call("member", "list_pages", { project_id });
  assert.equal(listed.status, 200);
  assert.equal(
    listed.body.pages.some((page) => page.page_id === children[1]),
    false,
  );
  // The first batched scan was invalidated by the move, so its offers were discarded;
  // the unbatched retry only offered the remaining pages (never children[1]).
  assert.equal(ownerCatalog.delegations.rows.has(children[1]), false);
  assert.equal(offersSent <= 1, true);
});

test("pending Project invitations bypass delegated rows so claim runs", async (t) => {
  const { w, project_id } = await tree(t, 2);
  await warm(w, { project_id });
  const access = await w.call("owner", "get_project_access", { project_id });
  assert.equal(
    (
      await w.call("owner", "manage_project_access", {
        project_id,
        action: "invite",
        email: "invitee@example.com",
        role: "viewer",
        expected_revision: access.body.revision,
        nonce: "inv-stranger",
      })
    ).status,
    200,
  );
  const calls = countFetches(t, w);
  assert.equal((await w.call("member", "list_pages", { project_id })).status, 200);
  assert.equal(
    calls.filter(([kind, , path]) => kind === "page" && path === "/internal/catalog").length,
    3,
  );
});

test("failed policy lookup cannot reuse a previous member decision", async (t) => {
  const { w, project_id, children } = await tree(t, 1);
  await warm(w, { project_id });
  // Settle a direct Project read on one Page so its fallback outage surfaces as 503.
  assert.equal((await w.call("member", "read_page", { page_id: children[0] })).status, 200);
  const get = w.env.PROJECTS.getByName.bind(w.env.PROJECTS);
  t.mock.method(w.env.PROJECTS, "getByName", (id) => ({
    fetch(request) {
      if (new URL(request.url).pathname === "/internal/space/policy") throw Error("outage");
      return get(id).fetch(request);
    },
  }));
  const response = await w.call("member", "list_pages", { project_id });
  assert.equal(response.status, 503);
});

test("parent direct grant without Project membership lists inherited children but never the Project, while combined grant still delegates", async (t) => {
  const { w, project_id, parent, children } = await tree(t, 2);
  await warm(w, { parent_id: parent });
  await setRole(w, { page_id: parent }, STRANGER, "viewer");
  await w.settle();

  // Stranger has a direct grant on parent: inherits access to parent's children,
  // but still cannot list the enclosing Project.
  const strangerList = await w.call("stranger", "list_pages", { parent_id: parent });
  assert.equal(strangerList.status, 200);
  assert.deepEqual(
    strangerList.body.pages.map((page) => page.page_id).sort(),
    [...children].sort(),
  );
  assert.equal((await w.call("stranger", "list_pages", { project_id })).status, 404);

  // Member has Project membership AND parent now has a direct ACL: member still gets
  // delegated children because parent's `listing.member` still confirms Project membership.
  const calls = countFetches(t, w);
  const memberList = await w.call("member", "list_pages", { parent_id: parent });
  assert.equal(memberList.status, 200);
  assert.equal(memberList.body.pages.length, children.length);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "page"),
    [["page", parent, "/internal/catalog"]],
  );
});

test("hibernated socket keeps withdrawal obligation and refuses offers", async (t) => {
  const { w, children } = await tree(t, 1);
  const previous = w.pages.get(children[0]);
  const restarted = new Page(
    {
      id: { name: children[0] },
      storage: previous.ctx.storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: (promise) => w.jobs.push(promise),
      getWebSockets: () => [{ deserializeAttachment: () => null, close() {} }],
    },
    w.env,
  );
  await restarted.ready;
  assert.equal(restarted.listingState, "owedSync");
  w.pages.set(children[0], restarted);

  const check = await restarted.fetch(
    new Request("https://pages.invalid/internal/catalog", {
      method: "POST",
      headers: {
        authorization: `Bearer ${w.token("member")}`,
        [LISTING_FENCE]: "00000000-0000-4000-8000-000000000001",
      },
      body: "{}",
    }),
  );
  assert.equal(check.status, 200);
  assert.equal(check.headers.get(LISTING_FENCE), null);

  let withdrew = false;
  const get = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = get(name);
    return {
      fetch(request) {
        if (name === w.owner && new URL(request.url).pathname === LISTING_PATH) withdrew = true;
        return stub.fetch(request);
      },
    };
  });
  const access = await w.call("owner", "get_page_access", { page_id: children[0] });
  assert.equal(access.status, 200);
  assert.equal(withdrew, false);
  await setRole(w, { page_id: children[0] }, STRANGER, "viewer");
  assert.equal(withdrew, true);
  assert.equal(restarted.listingState, "sync");
});

test("unmarked pre-flag Pages never delegate and mix safely with delegated siblings", async (t) => {
  const { w, project_id, parent } = await tree(t, 2, {});
  w.env.PAGES_E2E_ONLY = "true";
  w.env.PAGES_MEMBER_LISTINGS = "v1";
  const created = await w.createPage({ title: "Marked", parent_id: parent });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const marked = created.body.page_id;
  await w.settle();
  await warm(w, { project_id });

  const calls = countFetches(t, w);
  const listed = await w.call("member", "list_pages", { project_id });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.pages.length, 4);
  const checked = calls.filter(([kind]) => kind === "page").map(([, id]) => id);
  assert.equal(checked.includes(marked), false);
  assert.equal(checked.length, 3);
});

test("title-projection drift withdraws stale delegation on /internal/lifecycle-state and POST /api/saved", async (t) => {
  const { w, project_id, children } = await tree(t, 2);
  await warm(w, { project_id });
  const ownerCatalog = w.catalog(w.owner);
  assert.equal(ownerCatalog.delegations.rows.get(children[0])?.title, "Child 0");
  assert.equal(ownerCatalog.delegations.rows.get(children[1])?.title, "Child 1");

  // Simulate title drift (e.g. browser Automerge flush before cacheTitle() / projection mark):
  // the document's title diverges from the stored projection while delegation still holds the old title.
  const page0 = w.pages.get(children[0]);
  await page0.handle.update((doc) =>
    A.change(doc, (d) => {
      d.title = "Drifted Lifecycle";
    }),
  );
  page0.titleProjection = {
    name: "pending",
    record: { title: "Child 0", observed_at: "2026-01-01T00:00:00.000Z" },
    storage: { name: "stored" },
    delivery: { name: "needed" },
  };
  const lifecycleRes = await w.env.PAGES.getByName(children[0]).fetch(
    new Request("https://pages.invalid/internal/lifecycle-state", { method: "POST", body: "{}" }),
  );
  assert.equal(lifecycleRes.status, 200);
  assert.equal(ownerCatalog.delegations.rows.has(children[0]), false);

  const page1 = w.pages.get(children[1]);
  await page1.handle.update((doc) =>
    A.change(doc, (d) => {
      d.title = "Drifted Saved";
    }),
  );
  const savedRes = await w.env.PAGES.getByName(children[1]).fetch(
    new Request("https://pages.invalid/api/saved", {
      method: "POST",
      headers: {
        authorization: `Bearer ${w.token("owner")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ heads: A.getHeads(page1.handle.doc()) }),
    }),
  );
  assert.equal(savedRes.status, 200);
  assert.equal(ownerCatalog.delegations.rows.has(children[1]), false);

  const listed = await w.call("member", "list_pages", { project_id });
  assert.equal(listed.status, 200);
  assert.equal(
    listed.body.pages.find((page) => page.page_id === children[0])?.title,
    "Drifted Lifecycle",
  );
  assert.equal(
    listed.body.pages.find((page) => page.page_id === children[1])?.title,
    "Drifted Saved",
  );
});

test("filtered batched listing with zero matching rows still confirms scan before delivering offers", async (t) => {
  const { w, project_id, children } = await tree(t, 2);
  const ownerCatalog = w.catalog(w.owner);
  let moved = false;
  let offersSent = 0;
  const getCatalog = w.env.CATALOGS.getByName.bind(w.env.CATALOGS);
  t.mock.method(w.env.CATALOGS, "getByName", (name) => {
    const stub = getCatalog(name);
    return {
      async fetch(request) {
        if (name === w.owner && new URL(request.url).pathname === LISTING_PATH) {
          const text = await request.text();
          if (JSON.parse(text).type === "offer") offersSent++;
          return stub.fetch(new Request(request.url, { method: request.method, body: text }));
        }
        return stub.fetch(request);
      },
    };
  });
  const getPage = w.env.PAGES.getByName.bind(w.env.PAGES);
  t.mock.method(w.env.PAGES, "getByName", (id) => {
    const stub = getPage(id);
    return {
      async fetch(request) {
        const res = await stub.fetch(request);
        if (!moved && id === children[0] && new URL(request.url).pathname === "/internal/catalog") {
          moved = true;
          await w.call("owner", "move_page", {
            page_id: children[1],
            project_id: null,
            nonce: "filtered-mid-scan-mv",
          });
        }
        return res;
      },
    };
  });

  const listed = await w.call("member", "list_pages", { project_id, query: "NoMatchingTitle" });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.pages, []);
  assert.equal(offersSent, 0);
  assert.equal(ownerCatalog.delegations.rows.size, 0);
});

test("empty Project and leaf parent skip /internal/space/policy in memberRows", async (t) => {
  const w = await world(t);
  Object.assign(w.env, FLAG);
  const { project_id } = await w.createProject();
  await setRole(w, { project_id }, w.member, "viewer");
  await w.settle();

  const calls = countFetches(t, w);
  const empty = await w.call("member", "list_pages", { project_id });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.pages, []);
  assert.equal(
    calls.filter(([k, , p]) => k === "project" && p === "/internal/space/policy").length,
    0,
  );
});

test("receiveDelegation rejects oversize offers and restarted ACL/trashed Pages skip withdrawal", async (t) => {
  const { w, children } = await tree(t, 2);
  const ownerCatalog = w.catalog(w.owner);
  const oversize = Array.from({ length: MAX_DELEGATED_ROWS + 1 }, (_, i) => ({
    page_id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    title: `P ${i}`,
    title_observed_at: "2026-01-01T00:00:00.000Z",
    content_updated_at: null,
  }));
  assert.throws(
    () =>
      receiveDelegation(ownerCatalog, {
        owner: w.owner,
        type: "offer",
        fence: ownerCatalog.delegations.fence,
        rows: oversize,
      }),
    /Invalid listing offer/,
  );

  // Give children[0] a direct ACL and trash children[1], then restart both over durable storage.
  await setRole(w, { page_id: children[0] }, STRANGER, "viewer");
  assert.equal(
    (await w.call("owner", "delete_page", { page_id: children[1], nonce: "del-restart" })).status,
    200,
  );
  for (const id of children) {
    const previous = w.pages.get(id);
    const restarted = new Page(
      {
        id: { name: id },
        storage: previous.ctx.storage,
        blockConcurrencyWhile: (fn) => fn(),
        waitUntil: (promise) => w.jobs.push(promise),
        getWebSockets: () => [],
      },
      w.env,
    );
    await restarted.ready;
    assert.equal(restarted.listingState, "free");
  }
});
