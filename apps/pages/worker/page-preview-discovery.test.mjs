import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createServerAppSession,
  oidcDatabase,
  randomSecret,
  sealServerSecret,
  SERVER_SESSION_COOKIE,
  serverSessionContext,
  serverSessionId,
} from "@nteract/session";
import worker from "./index.ts";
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
  assert.equal("previewHeads" in plain.body, false);

  const asked = await discover(f, "owner");
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  assert.deepEqual(asked.body.preview, expected(f));
  // The viewer keys the preview by the principal the host authenticated.
  assert.equal(asked.body.identity.principal, f.owner);
  // The preview adds to discovery; the rest of the answer is unchanged.
  const { preview: _preview, previewHeads, activity: _a, ...rest } = asked.body;
  assert.deepEqual(previewHeads, f.heads());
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
  assert.equal("previewHeads" in owner.body, false);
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

  // Browser cookie path: same-origin GET with no Origin header succeeds via withOwnOrigin;
  // cross-site / same-site fetch metadata is refused with 404.
  const origin = "https://pages.invalid";
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "project-preview-session-fixture-".repeat(2),
  });
  await oidcDatabase(w.env);
  const browserEnv = w.env;
  const token = randomSecret();
  const id = await serverSessionId(browserEnv, token);
  const context = serverSessionContext(browserEnv, origin);
  const now = Math.floor(Date.now() / 1000);
  const session = await createServerAppSession(
    browserEnv,
    {
      principal: w.owner,
      metadata: {
        provider: "oidc",
        principalNamespace: "user:anaconda-fixture",
        displayName: "Owner",
        email: "owner@example.invalid",
        emailVerified: true,
      },
    },
    id,
    now + 3600,
    now,
  );
  await browserEnv.DB.prepare(
    "INSERT INTO oidc_server_sessions (id,context,session_json,sealed,access_expires_at,idle_expires_at,absolute_expires_at) VALUES (?,?,?,?,?,?,?)",
  )
    .bind(
      id,
      context,
      JSON.stringify(session),
      await sealServerSecret(browserEnv, {}, `session:${id}:${context}`),
      now + 3600,
      now + 7200,
      now + 86400,
    )
    .run();
  const cookie = `${SERVER_SESSION_COOKIE}=${token}`;
  const browserSameOrigin = await worker.fetch(
    new Request(`${origin}/api/connect?project=${project.project_id}&sync=automerge&preview=1`, {
      method: "GET",
      headers: { cookie, "sec-fetch-site": "same-origin" },
    }),
    browserEnv,
  );
  assert.equal(browserSameOrigin.status, 200);
  const browserBody = await browserSameOrigin.json();
  assert.equal(browserBody.page_id, project.document_id);
  assert.equal(browserBody.preview.title, "Project Alpha");

  const browserSameSite = await worker.fetch(
    new Request(`${origin}/api/connect?project=${project.project_id}&sync=automerge&preview=1`, {
      method: "GET",
      headers: { cookie, "sec-fetch-site": "same-site" },
    }),
    browserEnv,
  );
  assert.equal(browserSameSite.status, 404);

  // Unclaimed invitee is refused with 404 without claiming the invite;
  // once they accept, they receive the preview as a member.
  const accessBefore = await w.call("owner", "get_project_access", {
    project_id: project.project_id,
  });
  assert.equal(accessBefore.status, 200, JSON.stringify(accessBefore.body));
  const invited = await w.call("owner", "manage_project_access", {
    project_id: project.project_id,
    action: "invite",
    email: "fixture@example.invalid",
    role: "viewer",
    expected_revision: accessBefore.body.revision,
    nonce: w.key(),
  });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));

  const unclaimedConnect = await w.rest(
    "member",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(unclaimedConnect.status, 404, JSON.stringify(unclaimedConnect.body));
  const accessStillPending = await w.call("owner", "get_project_access", {
    project_id: project.project_id,
  });
  assert.equal(accessStillPending.body.invites.length, 1);

  // Claim the invite via get_project, then member gets 200 + preview.
  const claimed = await w.call("member", "get_project", { project_id: project.project_id });
  assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
  const memberConnect = await w.rest(
    "member",
    "GET",
    `/api/connect?project=${project.project_id}&sync=automerge&preview=1`,
  );
  assert.equal(memberConnect.status, 200, JSON.stringify(memberConnect.body));
  assert.equal(memberConnect.body.page_id, project.document_id);
  assert.equal(memberConnect.body.identity.principal, w.member);
  assert.equal(memberConnect.body.preview.title, "Project Alpha");
});
