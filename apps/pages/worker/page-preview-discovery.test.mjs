import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, pageId, trashArgs } from "./trash-fixture.mjs";
import { world } from "./projects-fixture.mjs";

const discover = (f, who, query = "&preview=1") =>
  f.pageCall(who, `/api/connect?page=${pageId}${query}`);
const expected = (f) => ({
  title: "Launch plan",
  blocks: [{ id: f.blockId, content: [["p", {}, "We ship on Friday."]] }],
  truncated: false,
});

test("discovery carries the Page's read-only preview only when asked", async (t) => {
  const f = await fixture(t);
  const plain = await discover(f, "owner", "");
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal("preview" in plain.body, false);

  const asked = await discover(f, "owner");
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.preview, expected(f));
  // The viewer keys the preview by the principal the host authenticated.
  assert.equal(asked.body.identity.principal, f.owner);
  // The preview adds to discovery; the rest of the answer is unchanged.
  const { preview: _preview, activity: _a, ...rest } = asked.body;
  const { activity: _b, ...before } = plain.body;
  assert.deepEqual(rest, before);
});

test("the preview follows the reader's access: granted, revoked, never granted", async (t) => {
  const f = await fixture(t);
  // The member's grant shows the same preview, under the member's principal.
  const granted = await discover(f, "member");
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  assert.equal(granted.body.identity.principal, f.member);
  assert.deepEqual(granted.body.preview, expected(f));

  const revoke = await f.pageCall("owner", "/internal/access", {
    action: "set_role",
    principal: f.member,
    role: null,
    expected_revision: 1,
    nonce: "revoke-member-preview",
  });
  assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
  const revoked = await discover(f, "member");
  assert.equal(revoked.status, 403);
  assert.equal(revoked.body.code, "page_access_denied");
  assert.equal("preview" in revoked.body, false);
  assert.equal(JSON.stringify(revoked.body).includes("We ship on Friday."), false);

  const stranger = await discover(f, "stranger");
  assert.equal(stranger.status, 403);
  assert.equal(stranger.body.code, "page_access_denied");
  assert.equal(JSON.stringify(stranger.body).includes("We ship on Friday."), false);

  // The owner still reads it, so the refusals above are about access.
  assert.deepEqual((await discover(f, "owner")).body.preview, expected(f));
});

test("a Page in Trash gets no preview, even for the owner who can read it", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await discover(f, "owner")).body.preview, expected(f));
  assert.equal((await f.catalogCall("owner", "delete_page", trashArgs(f))).status, 200);
  const owner = await discover(f, "owner");
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.ok(owner.body.trash, "the owner's discovery says the Page is in Trash");
  assert.equal("preview" in owner.body, false);
  const member = await discover(f, "member");
  assert.equal(member.status, 403);
  assert.equal(member.body.code, "page_trashed");
  assert.equal("preview" in member.body, false);
});

test("gateway /api/connect?project=<prj_id> returns preview for authorized readers and enforces admission rules", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Project Alpha");
  const read = await w.call("owner", "read_page", { project_id: project.project_id });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  const edited = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.body.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Project overview text." }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));

  // Authorized owner gets discovery with preview for the Project's content document.
  const ownerConnect = await w.rest(
    "owner",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(ownerConnect.status, 200, JSON.stringify(ownerConnect.body));
  assert.equal(ownerConnect.body.page_id, project.document_id);
  assert.equal(ownerConnect.body.identity.principal, w.owner);
  assert.equal(ownerConnect.body.preview.title, "Project Alpha");
  assert.ok(
    JSON.stringify(ownerConnect.body.preview.blocks).includes("Project overview text."),
    JSON.stringify(ownerConnect.body.preview),
  );

  // Unauthorized reader is refused with 404 and sees no preview.
  const strangerConnect = await w.rest(
    "stranger",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(strangerConnect.status, 404, JSON.stringify(strangerConnect.body));
  assert.equal("preview" in strangerConnect.body, false);
  assert.equal(JSON.stringify(strangerConnect.body).includes("Project overview text."), false);

  // Missing project returns 404.
  const missingConnect = await w.rest(
    "owner",
    "GET",
    "/api/connect?project=prj_00000000-0000-4000-8000-000000000099&sync=automerge&preview=1",
  );
  assert.equal(missingConnect.status, 404, JSON.stringify(missingConnect.body));

  // Invalid project ID returns 400.
  const invalidConnect = await w.rest(
    "owner",
    "GET",
    "/api/connect?project=not-a-project&sync=automerge&preview=1",
  );
  assert.equal(invalidConnect.status, 400, JSON.stringify(invalidConnect.body));

  // Both page and project present returns 400.
  const bothConnect = await w.rest(
    "owner",
    "GET",
    `/api/connect?page=${project.document_id}&project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(bothConnect.status, 400, JSON.stringify(bothConnect.body));

  // /api/sync and /api/saved still strictly require page=<uuid>.
  const syncProject = await w.rest("owner", "GET", `/api/sync?project=${project.project_id}`);
  assert.equal(syncProject.status, 400, JSON.stringify(syncProject.body));
  const savedProject = await w.rest("owner", "POST", `/api/saved?project=${project.project_id}`);
  assert.equal(savedProject.status, 400, JSON.stringify(savedProject.body));
});
