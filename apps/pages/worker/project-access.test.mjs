import assert from "node:assert/strict";
import { test } from "node:test";
import { pageAccess, pageGrant } from "./access.ts";
import { projectObject } from "./authz.ts";
import { DocumentPolicy, leaseExpiryError } from "./policy.ts";
import { projectUnavailable } from "./page-hibernation.ts";
import {
  listingSnapshot,
  PARENT_ACCESS_EMPTY,
  parentAccessStep,
  PROJECT_ACCESS_EMPTY,
  PROJECT_ACCESS_LEASE_MS,
  projectAccessStep,
  resolveInheritedAccess,
  resolveProjectAccess,
} from "./project-access.ts";

const now = 1000;
const identity = { principal: "user:member", expiresAt: 100000, canWrite: true };
const project = {
  space_id: "prj_00000000-0000-4000-8000-000000000001",
  owner: "user:owner",
  acl: { revision: 1, members: { "user:member": { role: "editor", generation: 1 } } },
};
const metadata = {
  pageId: "page",
  owner: "user:owner",
  acl: { revision: 0, members: {} },
  projectAccess: { ...projectObject(project), members: project.acl.members, valid_until: 16000 },
};

test("Project snapshot transitions fence revisions only within the same owner and placement", () => {
  const snapshot = metadata.projectAccess;
  const apply = (state, value, observed = state, owner = "user:owner") =>
    projectAccessStep(state, { snapshot: value, observed, owner });
  const first = apply(PROJECT_ACCESS_EMPTY, snapshot);
  const revoked = apply(first, { ...snapshot, revision: 2, members: {} });
  assert.equal(apply(revoked, snapshot, first), revoked);
  assert.equal(
    apply(revoked, snapshot),
    revoked,
    "even a later request cannot install an older owner revision",
  );
  const clear = apply(revoked, null);
  assert.equal(clear.name, "unavailable");
  assert.equal(clear.snapshot, null);
  assert.deepEqual(clear.fence, revoked.fence);
  assert.equal(apply(clear, snapshot, first), clear);
  assert.equal(
    apply(clear, revoked.snapshot, revoked),
    clear,
    "late equal revision cannot undo a cleared grant",
  );
  const other = apply(revoked, { ...snapshot, id: "prj-other", revision: 0 });
  assert.equal(other.snapshot.revision, 0, "another Project's revision is independent");
  assert.equal(
    apply(other, revoked.snapshot, revoked),
    other,
    "late old placement cannot replace another Project",
  );
  const otherOwner = apply(revoked, { ...snapshot, revision: 0 }, revoked, "user:other");
  assert.equal(otherOwner.fence.owner, "user:other");
  assert.equal(otherOwner.snapshot.revision, 0);
  assert.equal(apply(revoked, null, first), revoked, "a stale failure cannot erase newer evidence");
  const fresh = apply(clear, { ...revoked.snapshot, valid_until: 32000 });
  assert.equal(fresh.name, "available", "a new checked resolution may restore availability");
});

test("lease expiry classification preserves credential and domain proof deadlines", () => {
  const identity = { expiresAt: 61000 };
  assert.equal(leaseExpiryError(identity, 16000).code, "project_policy_unavailable");
  assert.equal(
    leaseExpiryError({ ...identity, domainAccess: { expiresAt: 5000 } }, 16000).code,
    "project_policy_unavailable",
    "an irrelevant expired domain proof must not expire a Project member's credential",
  );
  assert.equal(leaseExpiryError(identity, 61000).code, "credential_expired");
  assert.equal(
    leaseExpiryError({ ...identity, domainAccess: { expiresAt: 16000 } }, 16000).code,
    "credential_expired",
  );
  const renewed = { expiresAt: 121000 };
  assert.equal(leaseExpiryError(renewed, 76000).code, "project_policy_unavailable");
  assert.equal(leaseExpiryError(renewed, 121000).code, "credential_expired");
});

test("Project grants apply to content only and expire closed", () => {
  const access = pageAccess(metadata, identity, { now });
  assert.equal(access.source, "project");
  assert.equal(access.canWrite, true);
  assert.equal(access.canManageAccess, false);
  assert.equal(access.canDelete, false);
  assert.equal(pageAccess(metadata, identity, { now: 16000 }).canRead, false);
  assert.equal(
    pageAccess({ ...metadata, deleted: true, trash: {} }, identity, { now }).canRead,
    false,
  );
  assert.equal(pageAccess(metadata, { ...identity, canWrite: false }, { now }).canWrite, false);
});

test("direct grants survive Project revocation and never propagate to children", () => {
  const direct = {
    ...metadata,
    acl: { revision: 2, members: { "user:member": { role: "commenter", generation: 2 } } },
  };
  assert.equal(pageAccess(direct, identity, { now }).role, "editor");
  assert.equal(pageAccess(direct, identity, { now: 16000 }).role, "commenter");
  assert.equal(pageGrant(direct, identity.principal, 16000).generation, 2);
  assert.equal(
    pageAccess({ owner: "user:owner", parent_id: "page" }, identity, { now }).canRead,
    false,
  );
});

test("Project write authority ends with its lease", () => {
  let clock = now;
  const policy = new DocumentPolicy({ metadata: () => metadata, now: () => clock });
  policy.account(identity, true);
  clock = 16000;
  assert.throws(() => policy.account(identity, true));
});

test("unrelated Project ACL revisions preserve existing author generation", () => {
  const changed = { ...metadata, projectAccess: { ...metadata.projectAccess, revision: 999 } };
  assert.equal(
    pageGrant(changed, identity.principal, now).generation,
    pageGrant(metadata, identity.principal, now).generation,
  );
});

test("a new grant cannot combine with placement observed before a move", async () => {
  // The move is seen between the two location reads: no snapshot, try again.
  let reads = 0;
  const env = {
    CATALOGS: {
      getByName: () => ({
        fetch: async () =>
          Response.json({ complete: true, space_id: ++reads === 1 ? project.space_id : null }),
      }),
    },
    PROJECTS: { getByName: () => ({ fetch: async () => Response.json(project) }) },
  };
  await assert.rejects(resolveProjectAccess(env, metadata, now), {
    code: "project_policy_unavailable",
  });
});

test("without a current Project snapshot, a direct viewer grant reads but can't write", () => {
  let current = {
    ...metadata,
    acl: { revision: 1, members: { [identity.principal]: { role: "viewer", generation: 1 } } },
  };
  const policy = new DocumentPolicy({ metadata: () => current, now: () => now });
  const fresh = current.projectAccess;
  for (const projectAccess of [null, { ...fresh, valid_until: now }]) {
    current = { ...current, projectAccess };
    assert.equal(policy.account(identity).role, "viewer");
    assert.throws(() => policy.account(identity, true));
  }
  current = { ...current, projectAccess: fresh };
  assert.equal(policy.account(identity, true).canWrite, true);
});

test("Project snapshots come only from complete owner Catalog placement", async () => {
  const env = {
    CATALOGS: {
      getByName: (owner) => ({
        fetch: async () => {
          assert.equal(owner, metadata.owner);
          return Response.json({ complete: true, space_id: project.space_id });
        },
      }),
    },
    PROJECTS: { getByName: () => ({ fetch: async () => Response.json(project) }) },
  };
  const snapshot = await resolveProjectAccess(env, metadata, now);
  assert.equal(snapshot.valid_until, now + PROJECT_ACCESS_LEASE_MS);
  assert.equal(snapshot.id, project.space_id);
  env.CATALOGS.getByName = () => ({
    fetch: async () => Response.json({ complete: false, space_id: project.space_id }),
  });
  assert.equal(await resolveProjectAccess(env, metadata, now), null);
});

const near = "00000000-0000-4000-8000-0000000000a1";
const root = "00000000-0000-4000-8000-0000000000a2";
const ancestor = (id, revision, location = "under-root") => ({
  type: "page",
  id,
  owner: "user:owner",
  revision,
  location,
  members: {},
  valid_until: 16000,
});
const chain = (nearRevision, rootRevision, location) => [
  ancestor(near, nearRevision, location),
  ancestor(root, rootRevision, location),
];
const stepParents = (state, parents, observed = state, owner = "user:owner") =>
  parentAccessStep(state, { parents, observed, owner });

test("ancestor snapshots install from empty, replace what they observed and clear to a fence", () => {
  const first = stepParents(PARENT_ACCESS_EMPTY, chain(1, 1));
  assert.equal(first.name, "available");
  assert.deepEqual(first.fence.revisions, { [near]: 1, [root]: 1 });

  const renewed = chain(1, 1).map((entry) => ({ ...entry, valid_until: 32000 }));
  assert.equal(stepParents(first, renewed).parents[0].valid_until, 32000);

  const cleared = stepParents(first, []);
  assert.equal(cleared.name, "unavailable");
  assert.deepEqual(cleared.parents, []);
  assert.deepEqual(cleared.fence, first.fence, "a cleared chain keeps its fence");
  assert.equal(stepParents(cleared, chain(0, 1)), cleared, "the fence outlives the grant");
  assert.equal(stepParents(cleared, chain(1, 1), first), cleared, "a late read cannot re-grant");
  assert.equal(stepParents(cleared, chain(1, 1)).name, "available");
  assert.deepEqual(stepParents(PARENT_ACCESS_EMPTY, []).parents, []);
});

test("a late ancestor read installs only a newer revision of the same placement", () => {
  const before = stepParents(PARENT_ACCESS_EMPTY, chain(1, 1));
  const revoked = stepParents(before, chain(2, 1));
  for (const [label, late] of [
    ["older", chain(1, 1)],
    ["equal", chain(2, 1)],
    ["newer root, older parent", chain(1, 2)],
    ["another placement", chain(3, 3, "moved")],
    ["no ancestors", []],
  ])
    assert.equal(stepParents(revoked, late, before), revoked, label);
  assert.deepEqual(stepParents(revoked, chain(2, 2), before).fence.revisions, {
    [near]: 2,
    [root]: 2,
  });
  // A read that observed the current state still cannot lower any revision.
  assert.equal(stepParents(revoked, chain(1, 2)), revoked);
});

test("another placement or owner supersedes the ancestor state it observed", () => {
  const before = stepParents(PARENT_ACCESS_EMPTY, chain(5, 5));
  const moved = stepParents(before, [ancestor(root, 5, "under-root-directly")]);
  assert.deepEqual(moved.fence.revisions, { [root]: 5 });
  assert.equal(stepParents(moved, chain(6, 6), before), moved, "the old placement arrives late");
  assert.equal(stepParents(before, chain(0, 0), before, "user:other").fence.owner, "user:other");
});

test("a listing's ancestor rows are refused below the host's fence or when malformed", () => {
  const row = { id: near, revision: 3, member: { role: "viewer", generation: 1 } };
  const body = (parents) => ({
    page_id: "page",
    project: {
      scan: "scan",
      owner: "user:owner",
      principal: identity.principal,
      space_id: null,
      revision: 0,
      member: null,
      valid_until: Date.now() + 10_000,
      parents,
    },
  });
  const read = (parents, revision, owner = "user:owner") =>
    listingSnapshot(body(parents), metadata, identity.principal, null, {
      owner,
      location: "scan",
      revisions: { [near]: revision },
    });
  assert.equal(read([row], 3).parents[0].id, near);
  assert.equal(read([row], 2).parents.length, 1);
  assert.equal(read([row], 4), undefined, "the host has seen a newer ACL");
  assert.equal(read([row], 4, "user:other").parents.length, 1);
  assert.deepEqual(read([], 4), { project: null, parents: [] });
  for (const parents of [undefined, [null], [{ ...row, id: "" }], [{ ...row, revision: -1 }]])
    assert.equal(read(parents, 0), undefined, JSON.stringify(parents));
});

test("an unreadable ancestor withholds ancestor grants and leaves the Project's", async (t) => {
  t.mock.method(console, "error", () => {});
  const location = {
    complete: true,
    state: "active",
    page_id: "page",
    space_id: project.space_id,
    ancestors: [near, root],
  };
  const policy = (page_id) => Response.json({ page_id, owner: "user:owner", acl: { revision: 1 } });
  const env = (answerRoot) => ({
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json(location) }) },
    PROJECTS: { getByName: () => ({ fetch: async () => Response.json(project) }) },
    PAGES: {
      getByName: (id) => ({ fetch: async () => (id === root ? answerRoot() : policy(id)) }),
    },
  });
  const healthy = await resolveInheritedAccess(
    env(() => policy(root)),
    metadata,
    now,
  );
  assert.deepEqual(
    healthy.parents.map(({ id }) => id),
    [near, root],
  );
  assert.equal(healthy.parentsUnavailable, undefined);
  for (const answer of [
    () => new Response(null, { status: 503 }),
    () => new Response(null, { status: 404 }),
    () => new Response("not json"),
    () => {
      throw Error("host reset");
    },
  ]) {
    const partial = await resolveInheritedAccess(env(answer), metadata, now);
    assert.equal(partial.project.id, project.space_id);
    assert.deepEqual(partial.parents, []);
    assert.equal(partial.parentsUnavailable, true);
  }
});

test("a caller this request saw removed from the Project is refused, not told to retry", () => {
  const snapshot = (members, revision) => ({
    ...projectObject({ ...project, acl: { revision, members } }),
    members,
    valid_until: 16000,
  });
  const member = project.acl.members;
  const host = (resolved) => ({
    metadata: { ...metadata, projectAccess: undefined },
    projectAccessState: { name: "available", snapshot: snapshot(member, 1), fence: null },
    parentAccessState: PARENT_ACCESS_EMPTY,
    projectAccessResolutions: new WeakMap([[identity, { parents: [], ...resolved }]]),
  });
  const caller = { ...identity, expiresAt: Date.now() + 60_000 };
  const ask = (resolved) => {
    const state = host(resolved);
    state.projectAccessResolutions.set(caller, { parents: [], ...resolved });
    return projectUnavailable(state, caller);
  };
  const partial = { unavailable: false, parentsUnavailable: true };
  assert.equal(ask({ ...partial, snapshot: snapshot({}, 2) }), false);
  assert.equal(ask({ ...partial, snapshot: snapshot(member, 2) }), true);
  assert.equal(ask({ unavailable: true, snapshot: null }), true, "nothing read: last known");
});
