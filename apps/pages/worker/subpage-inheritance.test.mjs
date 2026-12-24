import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILD_FORMATS, readableFormats } from "../model/document-types.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { APP_CLIENT_SECRET, startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";
import { encodeSocketAttachment } from "./hibernation.ts";
import worker, { Page } from "./index.ts";
import { world } from "./projects-fixture.mjs";

class Socket extends EventTarget {
  readyState = 1;
  closed = null;
  accept() {}
  send(data) {
    this.other.dispatchEvent(new MessageEvent("message", { data }));
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = { code, reason };
    this.other.closed = { code, reason };
    this.readyState = 3;
    this.other.readyState = 3;
    for (const socket of [this, this.other])
      socket.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

function installWebSocketPair(t) {
  const PreviousPair = globalThis.WebSocketPair;
  const PreviousResponse = globalThis.Response;
  globalThis.WebSocketPair = class WebSocketPair {
    constructor() {
      const a = new Socket();
      const b = new Socket();
      a.other = b;
      b.other = a;
      return { 0: a, 1: b };
    }
  };
  globalThis.Response = class extends PreviousResponse {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
        return;
      }
      super(body, init);
    }
  };
  t.after(() => {
    globalThis.WebSocketPair = PreviousPair;
    globalThis.Response = PreviousResponse;
  });
}

async function grantPageRole(w, pageId, principal, role, expectedRevision = 0) {
  const result = await w.call("owner", "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal,
    role,
    expected_revision: expectedRevision,
    nonce: w.key(),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}

/** A real Page host over `pageId`'s storage that accepts hibernating sockets.
 * `accepted` holds the sockets that survived an eviction. */
async function realHost(w, pageId, accepted = []) {
  const host = new Page(
    {
      id: { name: pageId },
      storage: w.page(pageId).ctx.storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: () => {},
      getWebSockets: () => accepted.filter((s) => s.readyState === 1),
      acceptWebSocket: (ws) => {
        ws.serializeAttachment = (a) => {
          ws._attachment = a;
        };
        ws.deserializeAttachment = () => ws._attachment;
        accepted.push(ws);
      },
    },
    w.env,
  );
  await host.ready;
  w.pages.set(pageId, host);
  return host;
}

async function connect(w, host, pageId, presenceId, who = "member") {
  const res = await host.fetch(
    new Request(
      `https://pages.invalid/api/sync?sync=automerge&formats=${BUILD_FORMATS}&schema_features=${BUILD_FEATURES.join(",")}&presence_id=${presenceId}&page_id=${pageId}`,
      {
        headers: {
          upgrade: "websocket",
          authorization: `Bearer ${w.token(who)}`,
          "x-pages-driver": "Browser",
        },
      },
    ),
  );
  assert.equal(res.status, 101);
  return res.webSocket;
}

async function openSocket(w, pageId, presenceId) {
  const host = await realHost(w, pageId);
  return connect(w, host, pageId, presenceId);
}

/** Answer ancestor policy reads of `pageId` with `status()`, or normally while
 * it returns undefined. */
function failPolicy(w, pageId, status) {
  const getByName = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (name) => {
    const stub = getByName(name);
    return {
      fetch: async (request, init) => {
        const failed =
          name === pageId && new URL(request.url).pathname === "/internal/page/policy" && status();
        return failed
          ? Response.json({ error: "Injected outage" }, { status: failed })
          : stub.fetch(request, init);
      },
    };
  };
}

const stranger = "user:anaconda-fixture:stranger-user";

/** A sub-page in a Project. `member` edits it through the Project, and
 * `stranger` only through its parent Page. */
async function projectTree(w) {
  const { project_id } = await w.createProject();
  const parent = (await w.createPage({ project_id })).body.page_id;
  const child = (await w.createPage({ parent_id: parent })).body.page_id;
  const shared = await w.call("owner", "manage_project_access", {
    project_id,
    action: "set_role",
    principal: w.member,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  await grantPageRole(w, parent, stranger, "editor", 0);
  await w.settle();
  return { parent, child };
}

test("sub-pages inherit direct grants across multiple levels, list children, and keep share/move/delete owner-only", async (t) => {
  const w = await world(t);
  const root = (await w.createPage({ title: "Guide" })).body;
  const child = (await w.createPage({ title: "Chapter 1", parent_id: root.page_id })).body;
  const grandchild = (await w.createPage({ title: "Appendix", parent_id: child.page_id })).body;

  // Before sharing root, member cannot read any Page in the tree.
  assert.equal((await w.call("member", "read_page", { page_id: grandchild.page_id })).status, 403);

  // Share root with member as editor.
  await grantPageRole(w, root.page_id, w.member, "editor", 0);

  // Member can read and edit grandchild, and list sub-pages under root and child.
  const readGrandchild = await w.call("member", "read_page", { page_id: grandchild.page_id });
  assert.equal(readGrandchild.status, 200, JSON.stringify(readGrandchild.body));

  const edited = await w.call("member", "edit_page", {
    page_id: grandchild.page_id,
    revision: readGrandchild.body.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Inherited edit works." }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  const rootChildren = await w.call("member", "list_pages", { parent_id: root.page_id });
  assert.equal(rootChildren.status, 200);
  assert.deepEqual(
    rootChildren.body.pages.map((p) => p.page_id),
    [child.page_id],
  );

  const childChildren = await w.call("member", "list_pages", { parent_id: child.page_id });
  assert.equal(childChildren.status, 200);
  assert.deepEqual(
    childChildren.body.pages.map((p) => p.page_id),
    [grandchild.page_id],
  );

  // Inherited editor cannot share, delete, move, or create sub-pages under a non-Project Page.
  assert.equal(
    (
      await w.call("member", "manage_page_access", {
        page_id: grandchild.page_id,
        action: "set_role",
        principal: w.other,
        role: "viewer",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    403,
  );
  assert.equal(
    (await w.call("member", "delete_page", { page_id: grandchild.page_id, nonce: w.key() })).status,
    403,
  );
  assert.equal(
    (
      await w.call("member", "move_page", {
        page_id: grandchild.page_id,
        project_id: null,
        nonce: w.key(),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await w.call("member", "create_page", {
        title: "Unauthorized sub-page",
        parent_id: child.page_id,
        nonce: w.key(),
      })
    ).status,
    404,
  );

  // Owner get_access on grandchild reports shared ancestor in inheritedFrom.
  const ownerAccess = await w.call("owner", "get_page_access", { page_id: grandchild.page_id });
  assert.equal(ownerAccess.status, 200);
  assert.equal(ownerAccess.body.inheritedFrom?.length, 1);
  assert.equal(ownerAccess.body.inheritedFrom[0].page_id, root.page_id);
  assert.equal(ownerAccess.body.inheritedFrom[0].title, "Guide");
  assert.equal(ownerAccess.body.inheritedFrom[0].members, 1);

  // Root Page omits inheritedFrom.
  const rootAccess = await w.call("owner", "get_page_access", { page_id: root.page_id });
  assert.equal(rootAccess.body.inheritedFrom, undefined);
});

test("pending email invitation on a parent Page is claimed when opening a sub-page directly", async (t) => {
  const w = await world(t);
  const parent = (await w.createPage({ title: "Shared Parent" })).body;
  const child = (await w.createPage({ title: "Sub-page", parent_id: parent.page_id })).body;

  const invited = await w.call("owner", "manage_page_access", {
    page_id: parent.page_id,
    action: "invite",
    email: "fixture@example.invalid",
    role: "commenter",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));

  // Member opens the child directly without ever opening the parent.
  const readChild = await w.call("member", "read_page", { page_id: child.page_id });
  assert.equal(readChild.status, 200, JSON.stringify(readChild.body));

  // Commenter role is active on child (canComment true, canWrite false) and editing is denied.
  const memberAccess = await w.call("member", "get_page_access", { page_id: child.page_id });
  assert.equal(memberAccess.status, 200, JSON.stringify(memberAccess.body));
  assert.equal(memberAccess.body.access.role, "commenter");
  assert.equal(memberAccess.body.access.source, "parent");
  assert.equal(memberAccess.body.access.canComment, true);
  assert.equal(memberAccess.body.access.canWrite, false);
  const editDenied = await w.call("member", "edit_page", {
    page_id: child.page_id,
    revision: readChild.body.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Nope" }],
  });
  assert.equal(editDenied.status, 403);

  // The invitation on the parent is now claimed and converted to a member row.
  const parentAccess = await w.call("owner", "get_page_access", { page_id: parent.page_id });
  assert.equal(parentAccess.body.invites.length, 0);
  assert.equal(parentAccess.body.members.length, 1);
  assert.equal(parentAccess.body.members[0].role, "commenter");
});

test("moving a Page under a shared parent grants subtree access, moving out revokes it, and direct grants survive", async (t) => {
  const w = await world(t);
  const sharedParent = (await w.createPage({ title: "Shared Hub" })).body;
  const draft = (await w.createPage({ title: "Draft" })).body;
  const draftChild = (await w.createPage({ title: "Draft Detail", parent_id: draft.page_id })).body;

  await grantPageRole(w, sharedParent.page_id, w.member, "viewer", 0);
  // Give member a direct grant ONLY on draftChild (not draft).
  await grantPageRole(w, draftChild.page_id, w.member, "commenter", 0);

  assert.equal((await w.call("member", "read_page", { page_id: draft.page_id })).status, 403);

  // Move draft under sharedParent: member immediately gains viewer access to draft.
  const moveIn = await w.asPerson("owner", "move_page", {
    page_id: draft.page_id,
    parent_id: sharedParent.page_id,
    nonce: w.key(),
  });
  assert.equal(moveIn.status, 200, JSON.stringify(moveIn.body));
  assert.equal((await w.call("member", "read_page", { page_id: draft.page_id })).status, 200);

  // Move draft back out to Your items: inherited access on draft ends, direct grant on draftChild survives.
  const moveOut = await w.asPerson("owner", "move_page", {
    page_id: draft.page_id,
    project_id: null,
    nonce: w.key(),
  });
  assert.equal(moveOut.status, 200, JSON.stringify(moveOut.body));
  await w.settle();
  assert.equal((await w.call("member", "read_page", { page_id: draft.page_id })).status, 403);
  assert.equal((await w.call("member", "read_page", { page_id: draftChild.page_id })).status, 200);
});

test("revoking on a parent or moving a sub-page out closes live inherited sync sockets with 4409", async (t) => {
  installWebSocketPair(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = await world(t);
  const parentA = (await w.createPage({ title: "Parent A" })).body;
  const child1 = (await w.createPage({ title: "Child 1", parent_id: parentA.page_id })).body;
  const child2 = (await w.createPage({ title: "Child 2", parent_id: parentA.page_id })).body;

  await grantPageRole(w, parentA.page_id, w.member, "editor", 0);

  const sock1 = await openSocket(w, child1.page_id, "p1");
  const sock2 = await openSocket(w, child2.page_id, "p2");
  t.after(() => {
    sock1.close();
    sock2.close();
  });

  // Move child1 out of parentA -> sock1 closes with 4409 access_changed while sock2 stays open.
  const moved = await w.call("owner", "move_page", {
    page_id: child1.page_id,
    project_id: null,
    nonce: w.key(),
  });
  assert.equal(moved.status, 200);
  await w.settle();
  assert.equal(sock1.closed?.code, 4409);
  assert.equal(sock1.closed?.reason, "access_changed");
  assert.equal(sock2.closed, null);

  // Revoke member on parentA -> sock2 closes with 4409 access_changed.
  await grantPageRole(w, parentA.page_id, w.member, "none", 1);
  await w.settle();
  assert.equal(sock2.closed?.code, 4409);
  assert.equal(sock2.closed?.reason, "access_changed");
});

/** A world whose owner has one OAuth token that may share and one that may not. */
async function oauthWorld(t) {
  const origin = "https://pages.invalid";
  const authsu = await startLocalAuthsu({ appOrigin: origin, appClientSecret: APP_CLIENT_SECRET });
  t.after(() => authsu.close());
  const ownerPerson = { id: "owner-1", name: "Owner", email: "owner@example.invalid" };
  const memberPerson = { id: "member-1", name: "Member", email: "member@example.invalid" };
  const ownerFull = authsu.appToken(ownerPerson, {
    agentId: "agent-full",
    scope: "pages:read pages:write pages:share",
  }).token;
  const ownerWriteOnly = authsu.appToken(ownerPerson, {
    agentId: "agent-write",
    scope: "pages:read pages:write",
  }).token;
  const memberPrincipal = `user:authsu:${memberPerson.id}`;
  const w = await world(t, {
    authsu: {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
      NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
      PAGES_AUTHSU_URL: authsu.origin,
      PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
      NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-subpage-test-secret-".repeat(3),
    },
  });
  const callAs = async (token, operation, args = {}) => {
    const response = await worker.fetch(
      new Request(`${origin}/api/tools`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-pages-driver": "OAuth test",
        },
        body: JSON.stringify({ operation, arguments: args }),
      }),
      w.env,
    );
    return { status: response.status, body: await response.json() };
  };
  return { w, callAs, ownerFull, ownerWriteOnly, memberPerson, memberPrincipal, authsu };
}

test("OAuth token without pages:share is blocked from moving a Page into a shared Project or under a shared parent", async (t) => {
  const { w, callAs, ownerFull, ownerWriteOnly, memberPrincipal } = await oauthWorld(t);

  const privateParent = (
    await callAs(ownerFull, "create_page", { title: "Private Parent", nonce: w.key() })
  ).body;
  const sharedParent = (
    await callAs(ownerFull, "create_page", { title: "Shared Parent", nonce: w.key() })
  ).body;
  const privateProject = (
    await callAs(ownerFull, "create_project", { title: "Private Project", nonce: w.key() })
  ).body;
  const sharedProject = (
    await callAs(ownerFull, "create_project", { title: "Shared Project", nonce: w.key() })
  ).body;
  const target = (await callAs(ownerFull, "create_page", { title: "Secret Notes", nonce: w.key() }))
    .body;

  assert.equal(
    (
      await callAs(ownerFull, "manage_page_access", {
        page_id: sharedParent.page_id,
        action: "set_role",
        principal: memberPrincipal,
        role: "viewer",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callAs(ownerFull, "manage_project_access", {
        project_id: sharedProject.project_id,
        action: "set_role",
        principal: memberPrincipal,
        role: "viewer",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    200,
  );

  // Write-only OAuth token CAN move under a private parent and into a private Project.
  assert.equal(
    (
      await callAs(ownerWriteOnly, "move_page", {
        page_id: target.page_id,
        parent_id: privateParent.page_id,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callAs(ownerWriteOnly, "move_page", {
        page_id: target.page_id,
        project_id: privateProject.project_id,
        nonce: w.key(),
      })
    ).status,
    200,
  );

  // Write-only OAuth token CANNOT move under a shared parent or into a shared Project.
  const blockedParent = await callAs(ownerWriteOnly, "move_page", {
    page_id: target.page_id,
    parent_id: sharedParent.page_id,
    nonce: w.key(),
  });
  assert.equal(blockedParent.status, 403);
  assert.equal(blockedParent.body.code, "oauth_insufficient_scope");

  const blockedProject = await callAs(ownerWriteOnly, "move_page", {
    page_id: target.page_id,
    project_id: sharedProject.project_id,
    nonce: w.key(),
  });
  assert.equal(blockedProject.status, 403);
  assert.equal(blockedProject.body.code, "oauth_insufficient_scope");

  // A shared grandparent counts, though the immediate parent holds no grants.
  const nested = (
    await callAs(ownerFull, "create_page", {
      title: "Nested",
      parent_id: sharedParent.page_id,
      nonce: w.key(),
    })
  ).body;
  const moveUnderNested = () =>
    callAs(ownerWriteOnly, "move_page", {
      page_id: target.page_id,
      parent_id: nested.page_id,
      nonce: w.key(),
    });
  assert.equal((await moveUnderNested()).body.code, "oauth_insufficient_scope");

  // Sharing that can't be read refuses the move, whatever the host answers.
  let outage;
  failPolicy(w, sharedParent.page_id, () => outage);
  for (outage of [503, 404]) {
    const unknown = await moveUnderNested();
    assert.equal(unknown.status, 503, `policy answered ${outage}`);
    assert.equal(unknown.body.code, "move_policy_unavailable");
    assert.equal(unknown.body.retryable, true);
  }
  outage = undefined;

  // Token WITH pages:share CAN move under the shared parent, and write-only CAN move it back out.
  assert.equal(
    (
      await callAs(ownerFull, "move_page", {
        page_id: target.page_id,
        parent_id: sharedParent.page_id,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await callAs(ownerWriteOnly, "move_page", {
        page_id: target.page_id,
        project_id: null,
        nonce: w.key(),
      })
    ).status,
    200,
  );
});

test("zero-boot /internal/page/policy reads parent ACL without booting Automerge and refuses external callers", async (t) => {
  const w = await world(t);
  const parent = (await w.createPage({ title: "Cold Parent" })).body;
  const child = (await w.createPage({ title: "Child", parent_id: parent.page_id })).body;
  await grantPageRole(w, parent.page_id, w.member, "viewer", 0);

  // Replace parent DO instance with a fresh cold Page DO over the same storage.
  const previous = w.pages.get(parent.page_id);
  const cold = new Page(
    {
      id: { name: parent.page_id },
      storage: previous.ctx.storage,
      blockConcurrencyWhile: (fn) => fn(),
      waitUntil: (p) => w.jobs.push(p),
      getWebSockets: () => [],
    },
    w.env,
  );
  await cold.ready;
  w.pages.set(parent.page_id, cold);
  assert.equal(cold.handle, undefined, "parent starts cold");

  // External caller with Authorization header is rejected on /internal/page/policy.
  const external = await cold.fetch(
    new Request("https://pages.invalid/internal/page/policy", {
      method: "POST",
      headers: { authorization: `Bearer ${w.token("owner")}` },
      body: JSON.stringify({ owner: w.owner, page_id: parent.page_id }),
    }),
  );
  assert.equal(external.status, 403);

  // Reading child succeeds via parent inheritance WITHOUT booting parent's Automerge handle.
  assert.equal((await w.call("member", "read_page", { page_id: child.page_id })).status, 200);
  assert.equal(cold.handle, undefined, "parent stayed cold during ancestor policy read");
});

test("an unreadable ancestor keeps Project members in and tells parent-only readers to retry", async (t) => {
  const w = await world(t);
  const { parent, child } = await projectTree(w);
  const read = (who) => w.call(who, "read_page", { page_id: child });
  assert.equal((await read("member")).status, 200);
  assert.equal((await read("stranger")).status, 200);

  let outage;
  failPolicy(w, parent, () => outage);
  for (outage of [503, 404]) {
    assert.equal((await read("member")).status, 200, `ancestor answered ${outage}`);
    const unknown = await read("stranger");
    assert.equal(unknown.status, 503, JSON.stringify(unknown.body));
    assert.equal(unknown.body.code, "project_policy_unavailable");
    const access = await w.call("owner", "get_page_access", { page_id: child });
    assert.equal(access.status, 200);
    assert.equal(access.body.inheritedFrom, undefined);
    assert.equal(access.body.inheritedFromUnavailable, true);
  }
  outage = undefined;
  assert.equal((await read("stranger")).status, 200);
  const access = await w.call("owner", "get_page_access", { page_id: child });
  assert.equal(access.body.inheritedFrom.length, 1);
  assert.equal(access.body.inheritedFromUnavailable, undefined);
});

test("during an ancestor outage Project sockets renew while parent-bound sockets retry, then expire", async (t) => {
  installWebSocketPair(t);
  const w = await world(t);
  const { parent, child } = await projectTree(w);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const host = await realHost(w, child);
  const viaProject = await connect(w, host, child, "p1", "member");
  const viaParent = await connect(w, host, child, "p2", "stranger");
  t.after(() => {
    viaProject.close();
    viaParent.close();
  });
  // An API key's identity expires with the lease here. Outlive it, as a browser
  // session does, so the lease is what bounds each socket.
  for (const conn of host.plain.host.connections())
    conn.identity = { ...conn.identity, expiresAt: Date.now() + 3_600_000 };
  const bound = () =>
    Object.fromEntries(
      [...host.plain.host.connections()]
        .filter((conn) => !conn.trusted && !conn.closed)
        .map((conn) => [conn.identity.principal, conn.expiresAt]),
    );
  const before = bound();
  assert.equal(host.nextProjectLeaseDeadline(), Math.min(before[w.member], before[stranger]));

  let outage = 503;
  failPolicy(w, parent, () => outage);
  t.mock.timers.tick(30_000);
  await assert.rejects(host.renewProjectLease(), { code: "project_policy_unavailable" });
  const during = bound();
  assert.ok(during[w.member] > before[w.member], "the Project lease moved on");
  assert.equal(during[stranger], before[stranger], "the ancestor lease did not");
  assert.equal(host.nextProjectLeaseDeadline(), before[stranger]);

  // With no room for another retry, renewal continues for the Project alone.
  t.mock.timers.tick(before[stranger] - Date.now() - 3_000);
  const next = await host.renewProjectLease();
  assert.equal(next, bound()[w.member]);
  assert.ok(next > before[stranger]);

  outage = undefined;
  await host.renewProjectLease();
  assert.ok(bound()[stranger] > before[stranger], "a recovered ancestor renews its sockets");
  assert.equal(viaParent.closed, null);

  outage = 503;
  t.mock.timers.tick(bound()[stranger] - Date.now() + 1);
  assert.deepEqual(viaParent.closed, { code: 4503, reason: "project_lease_expired" });
});

test("a host restarted during an ancestor outage keeps Project sockets and closes parent-bound ones to retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const w = await world(t);
  const { parent, child } = await projectTree(w);
  // Two hibernated browser sockets admitted as editors before the restart.
  const now = Date.now();
  const accepted = [];
  const hibernated = async (who, principal) => {
    const { access } = (await w.call(who, "get_page_access", { page_id: child })).body;
    assert.equal(access.role, "editor");
    const ws = new Socket();
    ws.other = new Socket();
    ws.other.other = ws;
    const attachment = encodeSocketAttachment({
      senderId: `sender-${accepted.length}`,
      started: now,
      expiresAt: now + 30_000,
      reauthAt: now + 60_000,
      projectBound: true,
      features: BUILD_FEATURES,
      formats: readableFormats(),
      access: { ...access, trashed: false },
      identity: { principal, canWrite: true, expiresAt: now + 3_600_000 },
      sessionCheck: {
        entries: [{ kid: "kid", id: "session" }],
        origin: "https://pages.invalid",
      },
      usageState: { name: "open", nextAt: now + 30_000 },
      pageId: child,
    });
    assert.ok(attachment);
    ws.serializeAttachment = () => {};
    ws.deserializeAttachment = () => attachment;
    accepted.push(ws);
    return ws;
  };
  const viaProject = await hibernated("member", w.member);
  const viaParent = await hibernated("stranger", stranger);
  t.after(() => {
    viaProject.close();
    viaParent.close();
  });
  failPolicy(w, parent, () => 503);
  const restarted = await realHost(w, child, accepted);
  await restarted.documentReady();
  await restarted.ensureRehydrated();
  assert.equal(viaProject.closed, null);
  assert.deepEqual(viaParent.closed, { code: 4503, reason: "project_lease_expired" });
});

test("a parent's access change reaches sub-pages while the owner's Catalog queue is busy", async (t) => {
  const w = await world(t);
  const parent = (await w.createPage({})).body.page_id;
  const child = (await w.createPage({ parent_id: parent })).body.page_id;
  await w.settle();
  let pushed;
  const notified = new Promise((resolve) => (pushed = resolve));
  const getByName = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (name) => {
    const stub = getByName(name);
    return {
      fetch: (request, init) => {
        if (new URL(request.url).pathname === "/internal/project-access-changed") pushed(name);
        return stub.fetch(request, init);
      },
    };
  };
  let release;
  const held = w.catalog().queue(() => new Promise((resolve) => (release = resolve)));
  t.after(() => release());
  const answer = await w.catalog().fetch(
    new Request("https://pages.internal/internal/page/access-changed", {
      method: "POST",
      body: JSON.stringify({ page_id: parent }),
    }),
  );
  assert.deepEqual(await answer.json(), { ok: true, notified: 1 });
  assert.equal(await notified, child);
  release();
  await held;
});

test("OAuth token without pages:share can't restore a Page into a shared location", async (t) => {
  const { w, callAs, ownerFull, ownerWriteOnly, memberPerson, memberPrincipal, authsu } =
    await oauthWorld(t);
  const member = authsu.appToken(memberPerson, {
    agentId: "agent-member",
    scope: "pages:read pages:write",
  }).token;
  const create = async (args) =>
    (await callAs(ownerFull, "create_page", { title: "Page", nonce: w.key(), ...args })).body
      .page_id;
  const trash = async (page_id) => {
    const result = await callAs(ownerWriteOnly, "delete_page", { page_id, nonce: w.key() });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  const restore = (page_id, token = ownerWriteOnly, nonce = w.key()) =>
    callAs(token, "restore_page", { page_id, nonce });
  const share = async (operation, target) => {
    const shared = await callAs(ownerFull, operation, {
      ...target,
      action: "set_role",
      principal: memberPrincipal,
      role: "viewer",
      expected_revision: 0,
      nonce: w.key(),
    });
    assert.equal(shared.status, 200, JSON.stringify(shared.body));
  };
  const read = async (page_id) => (await callAs(member, "read_page", { page_id })).status;

  const root = await create();
  const parent = await create({ parent_id: root });
  const child = await create({ parent_id: parent });
  const { project_id } = (
    await callAs(ownerFull, "create_project", { title: "Project", nonce: w.key() })
  ).body;
  const inProject = await create({ project_id });

  // Private destinations restore, and the same request replays.
  for (const page of [child, inProject]) {
    await trash(page);
    const nonce = w.key();
    assert.equal((await restore(page, ownerWriteOnly, nonce)).status, 200);
    assert.equal((await restore(page, ownerWriteOnly, nonce)).status, 200);
  }

  // Both destinations gain a reader while the Page is in Trash: one through a
  // grandparent, one through the Project.
  for (const page of [child, inProject]) await trash(page);
  await share("manage_page_access", { page_id: root });
  await share("manage_project_access", { project_id });
  for (const page of [child, inProject]) {
    const nonce = w.key();
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await restore(page, ownerWriteOnly, nonce);
      assert.equal(refused.status, 403, JSON.stringify(refused.body));
      assert.equal(refused.body.code, "oauth_insufficient_scope");
    }
    await w.settle();
    assert.notEqual(await read(page), 200);
    const inTrash = await callAs(ownerFull, "list_pages", { in_trash: true });
    assert.ok(inTrash.body.pages.some((entry) => entry.page_id === page));
  }

  // Unreadable sharing is not private.
  let outage = 503;
  failPolicy(w, root, () => outage);
  for (outage of [503, 404]) {
    const unknown = await restore(child);
    if (outage === 503) {
      assert.equal(unknown.status, 503, JSON.stringify(unknown.body));
      assert.equal(unknown.body.code, "project_policy_unavailable");
      assert.equal(unknown.body.retryable, true);
    } else assert.equal(unknown.status, 503);
  }
  outage = undefined;

  // A credential that may share restores both, and the reader sees them.
  for (const page of [child, inProject]) {
    assert.equal((await restore(page, ownerFull)).status, 200);
    await w.settle();
    assert.equal(await read(page), 200);
  }
});

test("an API key can't share a Page by moving or restoring it into a shared place", async (t) => {
  const w = await world(t);
  const create = async (args) =>
    (await w.call("owner", "create_page", { title: "Page", nonce: w.key(), ...args })).body.page_id;
  const move = (page_id, destination, send = w.call) =>
    send("owner", "move_page", { page_id, nonce: w.key(), ...destination });
  const restore = (page_id, send = w.call) =>
    send("owner", "restore_page", { page_id, nonce: w.key() });
  const ok = async (result) => {
    const { status, body } = await result;
    assert.equal(status, 200, JSON.stringify(body));
  };
  const refused = async (result) => {
    const { status, body } = await result;
    assert.equal(status, 403, JSON.stringify(body));
    assert.equal(body.code, "sharing_not_allowed");
  };
  const memberReads = async (page_id) =>
    (await w.call("member", "read_page", { page_id })).status === 200;

  const parent = await create();
  const { project_id } = (
    await w.call("owner", "create_project", { title: "Project", nonce: w.key() })
  ).body;
  const child = await create({ parent_id: parent });
  const loose = await create();

  // Private places stay open to a key.
  for (const destination of [{ parent_id: parent }, { project_id }, { project_id: null }])
    await ok(move(loose, destination));
  await ok(w.call("owner", "delete_page", { page_id: child, nonce: w.key() }));
  await ok(restore(child));

  const inProject = await create({ project_id });
  for (const page_id of [child, inProject])
    await ok(w.call("owner", "delete_page", { page_id, nonce: w.key() }));
  const grant = {
    action: "set_role",
    principal: w.member,
    role: "viewer",
    expected_revision: 0,
  };
  await ok(w.call("owner", "manage_page_access", { page_id: parent, ...grant, nonce: w.key() }));
  await ok(w.call("owner", "manage_project_access", { project_id, ...grant, nonce: w.key() }));

  await refused(move(loose, { parent_id: parent }));
  await refused(move(loose, { project_id }));
  await refused(restore(child));
  await refused(restore(inProject));
  assert.equal(await memberReads(loose), false);

  // The person can do both, and a key can still move a Page back out.
  await ok(restore(child, w.asPerson));
  await ok(move(loose, { parent_id: parent }, w.asPerson));
  assert.equal(await memberReads(loose), true);
  assert.equal(await memberReads(child), true);
  // Reordering inside the shared place adds no reader, so a key may.
  await ok(move(loose, { parent_id: parent, position: "first" }));
  await ok(move(loose, { project_id: null }));
  assert.equal(await memberReads(loose), false);
});
