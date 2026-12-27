import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILD_FORMATS } from "../model/document-types.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { pageAccess, pageRelation, restrictAccessDuringCommit } from "./access.ts";
import { NO_ACTOR_CHAIN, ancestorObject, decide } from "./authz.ts";
import { accessRows, listingRestricted } from "./catalog-index.ts";
import { Page } from "./index.ts";
import {
  SIGNED_IN_AUDIENCE_KEY,
  identityAudienceKeys,
  openedAudienceKey,
} from "./organization-access.ts";
import { DocumentPolicy } from "./policy.ts";
import {
  aclHasSharedAccess,
  inheritedFromSources,
  listingAncestors,
  listingProject,
  listingSnapshot,
} from "./project-access.ts";
import { world } from "./projects-fixture.mjs";
import { proposeSharingMutation, sharingProjection } from "./sharing.ts";
import { purgeImpact } from "./trash.ts";

const now = 1_800_000_000_000;
const namespace = "user:kilo";
const person = (name, extra = {}) => ({
  principal: `${namespace}:${name}`,
  namespace,
  canWrite: true,
  credentialKind: "oidc",
  expiresAt: now + 60_000,
  ...extra,
});
const owner = person("owner");
const reader = person("reader");
const link = (role = "viewer") => ({ namespace, role });
const page = (signedInLink, acl = {}) => ({
  pageId: "linked-page",
  owner: owner.principal,
  acl: { revision: 1, members: {}, invites: {}, ...(signedInLink && { signedInLink }), ...acl },
});
const set = (metadata, role, { identity = owner, env = {}, ...extra } = {}) =>
  proposeSharingMutation(
    metadata,
    identity,
    {
      action: "set_signed_in_link",
      role,
      expected_revision: metadata.acl.revision,
      nonce: `link-${metadata.acl.revision}-${role}`,
      ...extra,
    },
    now,
    env,
  );

test("a Page starts without a signed-in link; its owner sets Can view or Can comment and withdraws it", async () => {
  let metadata = page();
  assert.equal(pageAccess(metadata, reader, { now }).canRead, false);
  assert.equal((await sharingProjection(metadata, owner, {}, now)).signedInLink, null);
  for (const role of ["viewer", "commenter", null]) {
    const result = await set(metadata, role);
    assert.equal(result.receipt.revision, metadata.acl.revision + 1);
    assert.deepEqual(result.metadata.acl.signedInLink, role && link(role));
    assert.deepEqual(result.metadata.acl.members, {});
    metadata = result.metadata;
    assert.deepEqual(
      (await sharingProjection(metadata, owner, {}, now)).signedInLink,
      role && { role },
    );
  }
  assert.equal(pageAccess(metadata, reader, { now }).canRead, false);
});

test("a signed-in link refuses Can edit, a missing role and anyone but the owner", async () => {
  for (const role of ["editor", "owner", "none", "", undefined, true])
    await assert.rejects(set(page(link()), role), { status: 400 });
  await assert.rejects(set(page(link("commenter")), "viewer", { identity: reader }), {
    status: 403,
  });
  // A reader learns only its own access, not how the Page is shared.
  assert.deepEqual(Object.keys(await sharingProjection(page(link()), reader, {}, now)), ["access"]);
});

test("a Page has one link audience: a signed-in link neither replaces nor is replaced by another", async () => {
  const code = "link_audience_set";
  const organizationAccess = { id: "org-acme", name: "Acme Research", namespace, role: "viewer" };
  await assert.rejects(set(page(null, { organizationAccess }), "viewer"), { status: 409, code });
  const domainView = { domain: "anaconda.com", namespace, role: "viewer" };
  await assert.rejects(set(page(null, { domainView }), "viewer"), { status: 409, code });
  const env = {
    NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE: namespace,
    PAGES_COMPANY_VIEW_DOMAINS: "anaconda.com",
  };
  for (const args of [
    { action: "set_organization_access", organization_id: "org-acme" },
    { action: "set_domain_view", domain: "anaconda.com" },
  ])
    await assert.rejects(set(page(link()), "viewer", { env, ...args }), {
      status: 409,
      code,
      message: /anyone who signs in\. Choose Restricted/,
    });
});

test("any signed-in account of the namespace gets the link's role, and nothing else does", () => {
  const flags = (access) =>
    ["canRead", "canComment", "canWrite", "canManageAccess", "canDelete"].filter(
      (name) => access[name],
    );
  for (const [role, expected] of [
    ["viewer", ["canRead"]],
    ["commenter", ["canRead", "canComment"]],
  ]) {
    const access = pageAccess(page(link(role)), reader, { now });
    assert.equal(access.role, role);
    assert.equal(access.source, "link");
    assert.equal(access.generation, 0);
    assert.deepEqual(flags(access), expected);
  }
  for (const stranger of [
    undefined,
    null,
    {},
    { ...reader, principal: undefined },
    { ...reader, principal: "*", namespace: undefined },
    { ...reader, expiresAt: now },
    { ...reader, principal: "user:other:reader", namespace: "user:other" },
    { ...reader, principal: "user:kilometre:reader", namespace: "user:kilometre" },
    { ...reader, principal: `${namespace}:other:reader`, namespace: `${namespace}:other` },
    { ...reader, namespace: undefined },
    { ...reader, principal: "anonymous:session", namespace: "anonymous" },
  ])
    assert.equal(pageAccess(page(link("commenter")), stranger, { now }).canRead, false);
  // A stored grant this build doesn't understand grants nothing.
  for (const bad of [
    link("editor"),
    link("owner"),
    { namespace },
    { role: "viewer" },
    { namespace: "", role: "viewer" },
  ])
    assert.equal(pageAccess(page(bad), reader, { now }).canRead, false);
  const policy = new DocumentPolicy({ metadata: () => page(link()), now: () => now });
  assert.equal(policy.leaseExpiresAt(reader), reader.expiresAt);
  assert.throws(() => policy.account(reader, "comment"), /Commenting is not allowed/);
  assert.throws(() => policy.account(reader, true), /read-only/);
});

test("`user:*` reaches people only through a Page's viewer and commenter relations", () => {
  const anyone = [{ type: "user", id: "*" }];
  const someone = [{ type: "user", id: owner.principal }];
  const principal = { id: reader.principal, expires_at: now + 1000, can_write: true };
  const capabilities = (object) =>
    decide(principal, NO_ACTOR_CHAIN, { id: "x", lifecycle: "active", ...object }, now)
      .capabilities;
  const inherited = (relation) => ({
    type: "page",
    relations: { owner: someone, parent: [{ type: "page", id: "parent" }] },
    ancestors: [{ type: "page", id: "parent", relations: { [relation]: anyone } }],
  });
  assert.deepEqual(capabilities({ type: "page", relations: { viewer: anyone } }), ["read"]);
  assert.deepEqual(capabilities(inherited("viewer")), ["read"]);
  assert.deepEqual(capabilities(inherited("editor")), []);
  for (const relation of ["owner", "editor"])
    assert.deepEqual(capabilities({ type: "page", relations: { [relation]: anyone } }), []);
  for (const relation of ["owner", "editor", "commenter", "viewer"]) {
    const relations = { [relation]: anyone };
    assert.deepEqual(capabilities({ type: "project", relations }), []);
    const container = { type: "project", id: "prj", relations };
    const placed = { project: [{ type: "project", id: "prj" }] };
    assert.deepEqual(capabilities({ type: "page", relations: placed, container }), []);
  }
});

test("a direct grant wins over the link, and a removed member stays out", () => {
  const as = (row) =>
    pageAccess(page(link("commenter"), { members: { [reader.principal]: row } }), reader, { now });
  assert.equal(as({ role: "editor", generation: 1 }).role, "editor");
  assert.equal(as({ role: "none", generation: 2 }).canRead, false);
});

test("the link discloses nothing about a trashed or deleted Page", () => {
  const trashed = { ...page(link()), deleted: true, trash: { trashedAt: "2026-12-01T00:00:00Z" } };
  for (const metadata of [trashed, { ...trashed, purged: true }]) {
    assert.equal(pageAccess(metadata, reader, { now }).canRead, false);
    assert.equal(pageRelation(metadata, reader.principal), "none");
  }
  assert.equal(pageRelation(page(link()), reader.principal), "none");
  assert.deepEqual(purgeImpact(page(link("commenter")), null, null, "Plan").signed_in_link, {
    role: "commenter",
  });
});

test("while a change commits, readers hold only what both grants allow", () => {
  const during = (before, after) =>
    pageAccess(restrictAccessDuringCommit(page(before), page(after)), reader, { now }).role;
  assert.equal(during(null, link()), "none", "a new link waits for durability");
  assert.equal(during(link("commenter"), null), "none", "a withdrawal applies at once");
  assert.equal(during(link("commenter"), link("viewer")), "viewer");
  assert.equal(during(link("viewer"), link("commenter")), "viewer");
});

test("a parent's link counts as sharing and reaches sub-pages, also through a listing's compact copy", () => {
  const parent = { ...page(link("commenter")), pageId: "parent" };
  assert.equal(aclHasSharedAccess(parent.acl), true);
  assert.equal(aclHasSharedAccess(page().acl), false);
  const { invites: _invites, ...ancestor } = ancestorObject({
    page_id: "parent",
    owner: owner.principal,
    acl: parent.acl,
  });
  const child = { ...page(), pageId: "child" };
  const access = pageAccess({ ...child, parentAccess: [ancestor] }, reader, { now });
  assert.equal(access.role, "commenter");
  assert.equal(access.source, "parent");
  assert.deepEqual(
    inheritedFromSources([ancestor]).map((source) => source.signedInLink),
    [{ role: "commenter" }],
  );
  const parents = listingAncestors(parent, [], reader.principal);
  const project = listingProject(null, reader.principal, {
    scan: "scan",
    owner: owner.principal,
    parents,
    validUntil: Date.now() + 60_000,
  });
  const body = JSON.parse(JSON.stringify({ page_id: "child", project }));
  const snapshot = listingSnapshot(body, child, reader.principal, null);
  const live = { ...reader, expiresAt: Date.now() + 60_000 };
  assert.equal(pageAccess({ ...child, parentAccess: snapshot.parents }, live).role, "commenter");
});

test("a reader's listing row appears once they open the Page and goes when the link does", () => {
  const metadata = page(link("commenter"));
  const access = pageAccess(metadata, reader, { now });
  assert.equal(openedAudienceKey(metadata, reader, access), SIGNED_IN_AUDIENCE_KEY);
  assert.ok(identityAudienceKeys(reader, now).includes(SIGNED_IN_AUDIENCE_KEY));
  assert.equal(accessRows(metadata, {}).rows.length, 1);
  assert.deepEqual(
    accessRows(metadata, {}, { principal: reader.principal, domain: SIGNED_IN_AUDIENCE_KEY })
      .rows[1],
    {
      principal: reader.principal,
      role: "viewer",
      source: "domain_opened",
      domain: SIGNED_IN_AUDIENCE_KEY,
    },
  );
  assert.equal(listingRestricted(metadata, page(), {}), true);
});

class Socket extends EventTarget {
  readyState = 1;
  closed = null;
  accept() {}
  send(data) {
    this.other.dispatchEvent(new MessageEvent("message", { data }));
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    for (const socket of [this, this.other]) {
      socket.closed = { code, reason };
      socket.readyState = 3;
    }
    for (const socket of [this, this.other])
      socket.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

function installSockets(t) {
  const { WebSocketPair: pair, Response: response } = globalThis;
  globalThis.WebSocketPair = class {
    constructor() {
      const [a, b] = [new Socket(), new Socket()];
      a.other = b;
      b.other = a;
      return { 0: a, 1: b };
    }
  };
  globalThis.Response = class extends response {
    constructor(body, init) {
      super(init?.status === 101 ? null : body, init?.status === 101 ? { status: 200 } : init);
      if (init?.status !== 101) return;
      Object.defineProperty(this, "status", { value: 101 });
      this.webSocket = init.webSocket;
    }
  };
  t.after(() => Object.assign(globalThis, { WebSocketPair: pair, Response: response }));
}

test("through the worker: a stranger opens a linked Page and its sub-page, and Restricted closes them out live", async (t) => {
  installSockets(t);
  const w = await world(t);
  const parent = (await w.createPage({ title: "Trip plan" })).body.page_id;
  const child = (await w.createPage({ title: "Packing", parent_id: parent })).body.page_id;
  const read = (page_id) => w.call("member", "read_page", { page_id });
  const setLink = (role, expected_revision) =>
    w.call("owner", "manage_page_access", {
      page_id: parent,
      action: "set_signed_in_link",
      role,
      expected_revision,
      nonce: w.key(),
    });
  assert.equal((await read(parent)).status, 403);
  assert.equal((await setLink("editor", 0)).status, 400);
  const opened = await setLink("viewer", 0);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  await w.settle();
  assert.equal((await read(parent)).status, 200);
  assert.equal((await read(child)).status, 200);
  await w.settle();
  const listed = await w.call("member", "list_pages", {});
  assert.ok(listed.body.pages.some((entry) => entry.page_id === parent));

  const openSocket = async (pageId) => {
    const host = new Page(
      {
        id: { name: pageId },
        storage: w.page(pageId).ctx.storage,
        blockConcurrencyWhile: (run) => run(),
        waitUntil: () => {},
        getWebSockets: () => [],
      },
      w.env,
    );
    await host.ready;
    w.pages.set(pageId, host);
    const response = await host.fetch(
      new Request(
        `https://pages.invalid/api/sync?sync=automerge&formats=${BUILD_FORMATS}&schema_features=${BUILD_FEATURES.join(",")}&presence_id=p1&page_id=${pageId}`,
        {
          headers: {
            upgrade: "websocket",
            authorization: `Bearer ${w.token("member")}`,
            "x-pages-driver": "Browser",
          },
        },
      ),
    );
    assert.equal(response.status, 101);
    t.after(() => response.webSocket.close());
    return response.webSocket;
  };
  const sockets = [await openSocket(parent), await openSocket(child)];
  assert.deepEqual(
    sockets.map((socket) => socket.closed),
    [null, null],
  );

  assert.equal((await setLink("none", 1)).status, 200);
  await w.settle();
  assert.deepEqual(
    sockets.map((socket) => socket.closed),
    [
      { code: 4409, reason: "access_changed" },
      { code: 4409, reason: "access_changed" },
    ],
  );
  assert.equal((await read(parent)).status, 403);
  assert.equal((await read(child)).status, 403);
});
