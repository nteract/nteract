import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./projects-fixture.mjs";
import { observeDirectMemberName, rememberDirectMemberName } from "./sharing.mjs";

test("only a recipient's provider name fills a bare active grant", () => {
  const principal = "user:test:member";
  const identity = { principal, accountDisplayName: "Recipient" };
  const record = (member) => ({
    acl: { revision: 3, members: { [principal]: { generation: 2, role: "viewer", ...member } } },
  });
  const bare = record();
  assert.deepEqual(observeDirectMemberName(bare, identity), record({ displayName: "Recipient" }));
  assert.deepEqual(
    observeDirectMemberName(record({ displayName: principal }), identity),
    record({ displayName: "Recipient" }),
  );
  assert.deepEqual(
    observeDirectMemberName(record({ displayName: "  " }), identity),
    record({ displayName: "Recipient" }),
  );
  for (const member of [
    { role: "none" },
    { displayName: "Directory name" },
    { email: "claimed@example.invalid" },
  ])
    assert.equal(observeDirectMemberName(record(member), identity), null);
  for (const accountDisplayName of [
    "",
    undefined,
    principal,
    "self@example.invalid",
    "self＠example.invalid",
    "x".repeat(129),
  ])
    assert.equal(
      observeDirectMemberName(bare, {
        principal,
        accountDisplayName,
        displayName: "Fallback",
        email: "claimed@example.invalid",
      }),
      null,
    );
  assert.equal(
    observeDirectMemberName(bare, { ...identity, principal: "user:test:elsewhere" }),
    null,
  );
});

test("a name write is optional and repeated reads of a named grant need no storage", async () => {
  const identity = { principal: "account:recipient", accountDisplayName: "Recipient" };
  const bare = { acl: { members: { [identity.principal]: { role: "viewer" } } } };
  let writes = 0;
  const storage = {
    async put() {
      writes++;
    },
    async sync() {
      if (writes === 1) throw Error("Storage unavailable");
    },
  };
  assert.equal(await rememberDirectMemberName(storage, "record", bare, identity), bare);
  const named = await rememberDirectMemberName(storage, "record", bare, identity);
  assert.equal(named.acl.members[identity.principal].displayName, "Recipient");
  assert.equal(await rememberDirectMemberName(storage, "record", named, identity), named);
  assert.equal(writes, 2);
});

for (const resource of ["page", "project"]) {
  test(`an explicit ${resource} open labels only its direct grant and leaves its revision and role intact`, async (t) => {
    const w = await world(t);
    const id =
      resource === "page"
        ? (await w.createPage({ title: "Shared" })).body.page_id
        : (await w.createProject("Shared")).project_id;
    const address = { [`${resource}_id`]: id };
    const change = (role, expected_revision) =>
      w.call("owner", `manage_${resource}_access`, {
        ...address,
        action: "set_role",
        principal: w.member,
        role,
        expected_revision,
        nonce: w.key(),
      });
    const roster = async () => (await w.call("owner", `get_${resource}_access`, address)).body;
    const memberOf = (value) =>
      resource === "page"
        ? value.members.find((m) => m.principal === w.member)
        : value.members[w.member];
    const revision = (value) => value.revision ?? value.access.revision;
    const open = () => w.call("member", resource === "page" ? "read_page" : "get_project", address);
    assert.equal((await change("viewer", 0)).status, 200);
    assert.equal(
      (await w.call("member", resource === "page" ? "list_pages" : "list_projects")).status,
      200,
    );
    assert.equal(memberOf(await roster()).displayName, undefined);
    assert.equal((await open()).status, 200);
    const named = await roster();
    assert.equal(memberOf(named).displayName, "Fixture Person");
    assert.equal(memberOf(named).role, "viewer");
    assert.equal(memberOf(named).email, undefined);
    assert.equal(revision(named), 1);
    assert.equal((await open()).status, 200);
    assert.deepEqual(await roster(), named);

    const [revoked] = await Promise.all([change(null, 1), open()]);
    assert.equal(revoked.status, 200);
    assert.equal(memberOf(await roster()), undefined);
    assert.notEqual((await open()).status, 200);
    assert.equal((await change("commenter", 2)).status, 200);
    assert.equal(memberOf(await roster()).role, "commenter");
  });
}

for (const resource of ["page", "project"]) {
  test(`an owner can revoke while a ${resource} recipient's first name write is pending`, async (t) => {
    const w = await world(t);
    const id =
      resource === "page"
        ? (await w.createPage({ title: "Shared" })).body.page_id
        : (await w.createProject("Shared")).project_id;
    const address = { [`${resource}_id`]: id };
    const update = (role, expected_revision) =>
      w.call("owner", `manage_${resource}_access`, {
        ...address,
        action: "set_role",
        principal: w.member,
        role,
        expected_revision,
        nonce: w.key(),
      });
    assert.equal((await update("viewer", 0)).status, 200);
    const host = resource === "page" ? w.page(id) : w.projects.get(id);
    const storage = host.ctx.storage;
    const original = storage.put.bind(storage);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.mock.method(storage, "put", async (key, record) => {
      if (
        record?.acl?.revision === 1 &&
        record.acl.members[w.member]?.displayName === "Fixture Person"
      ) {
        started.resolve();
        await release.promise;
      }
      return original(key, record);
    });
    const open =
      resource === "page"
        ? w.rest("member", "GET", `/api/connect?page=${id}&sync=automerge`)
        : w.call("member", "read_page", address);
    // A refused open must fail this test rather than leave the gate waiting.
    await Promise.race([
      started.promise,
      open.then((result) => assert.fail(`open returned ${result.status} without recording a name`)),
    ]);
    const revoke = update(null, 1);
    release.resolve();
    assert.equal((await open).status, 200);
    assert.equal((await revoke).status, 200);
    const after = (await w.call("owner", `get_${resource}_access`, address)).body;
    assert.equal(after.revision ?? after.access.revision, 2);
    assert.equal(
      Object.values(after.members).some((member) => member.displayName === "Fixture Person"),
      false,
    );
  });
}

test("only a Page owner can label an existing direct grant; labels confer no access", async (t) => {
  const w = await world(t);
  const { page_id } = (await w.createPage({ title: "Shared" })).body;
  const change = (who, action, revision, fields) =>
    w.call(who, "manage_page_access", {
      page_id,
      principal: w.member,
      action,
      expected_revision: revision,
      nonce: w.key(),
      ...fields,
    });
  const label = (who, revision, value) =>
    change(who, "set_member_label", revision, { label: value });
  assert.equal((await label("owner", 0, "River")).status, 404);
  assert.equal((await change("owner", "set_role", 0, { role: "viewer" })).status, 200);
  assert.equal((await label("member", 1, "River")).status, 403);
  assert.equal((await label("owner", 0, "River")).status, 409);
  for (const invalid of [null, "private@example.invalid", "name\u202e", "x".repeat(129)])
    assert.equal((await label("owner", 1, invalid)).status, 400);
  const result = await label("owner", 1, "  River  ");
  assert.equal(result.status, 200);
  const [row] = result.body.members;
  assert.equal(row.ownerLabel, "River");
  assert.equal(row.displayName, undefined);
  assert.equal(row.role, "viewer");
  assert.equal(row.generation, 1);
  assert.equal((await w.call("member", "get_page_access", { page_id })).body.members, undefined);
  assert.equal((await label("owner", 2, "")).body.members[0].ownerLabel, undefined);
  assert.equal((await label("owner", 3, "River")).status, 200);
  assert.equal((await change("owner", "set_role", 4, { role: "none" })).status, 200);
  assert.equal((await label("owner", 5, "Former member")).status, 404);
  const regrant = await change("owner", "set_role", 5, { role: "viewer" });
  assert.equal(regrant.body.members[0].ownerLabel, undefined);
});
