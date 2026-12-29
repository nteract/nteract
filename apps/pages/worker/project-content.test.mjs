import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import worker from "./index.ts";
import { newCommentsDoc } from "../model/comments-test-support.mjs";
import { nodeAddresses } from "../model/addresses.ts";
import { stampFeatures } from "../model/schema-features.ts";
import { world } from "./projects-fixture.mjs";
import { headsFor } from "./revisions.ts";
import { PROJECT_CONTENT_OPERATIONS } from "./project-content.ts";
import { tools } from "../mcp.ts";

// The Projects fixture stubs native transport. Supply mutable document handles
// for journal tests; record-admission behavior has its own integration suite.
function writableContent(w, project) {
  const page = w.page(project.document_id);
  let doc = A.change(page.handle.doc(), (draft) => stampFeatures(draft, ["comments-doc"]));
  let comments = newCommentsDoc();
  page.handle = {
    doc: () => doc,
    async update(fn) {
      doc = fn(doc);
    },
    broadcast() {},
  };
  page.commentsHandle = {
    doc: () => comments,
    async update(fn) {
      comments = fn(comments);
    },
    broadcast() {},
  };
  page.backend = undefined;
  page.admission = undefined;
  page.flush = () => page.ctx.storage.sync();
}

const alias = (args, projectId) =>
  Object.fromEntries(
    Object.entries(args).map(([key, value]) =>
      key === "page_id" ? ["project_id", projectId] : [key, value],
    ),
  );
const grant = (w, project, role, direct = false, expected_revision = 0) =>
  w.call("owner", direct ? "manage_page_access" : "manage_project_access", {
    ...(direct ? { page_id: project.document_id } : { project_id: project.project_id }),
    action: "set_role",
    principal: w.member,
    role,
    expected_revision,
    nonce: w.key(),
  });

test("content descriptors accept exactly one selector without changing placement tools", () => {
  for (const tool of tools) {
    if (PROJECT_CONTENT_OPERATIONS.has(tool.name)) {
      assert.ok(tool.inputSchema.properties.project_id, tool.name);
      assert.ok(!tool.inputSchema.required.includes("page_id"), tool.name);
      assert.equal(tool.inputSchema.oneOf, undefined);
    } else assert.equal(tool.inputSchema.oneOf, undefined, tool.name);
  }
  assert.ok(
    tools.find((tool) => tool.name === "move_page").inputSchema.required.includes("page_id"),
  );
});

test("every content tool rejects absent or ambiguous selectors before mapping", async (t) => {
  const w = await world(t);
  t.mock.method(w.env.PROJECTS, "getByName", () => assert.fail("must not resolve"));
  for (const operation of PROJECT_CONTENT_OPERATIONS) {
    const missing = await w.call("owner", operation, {});
    assert.equal(missing.status, 400, operation);
    assert.equal(missing.body.code, "invalid_arguments", operation);
    assert.match(missing.body.error, /Pass page_id or project_id/, operation);

    const both = await w.call("owner", operation, {
      page_id: crypto.randomUUID(),
      project_id: `prj_${crypto.randomUUID()}`,
    });
    assert.equal(both.status, 400, operation);
    assert.equal(both.body.code, "invalid_arguments", operation);
    assert.match(both.body.error, /including one inside a Project[\s\S]*never both/, operation);
  }
  assert.equal((await w.call("owner", "read_page", { project_id: null })).status, 400);
});

test("authentication and write scopes precede Project lookup", async (t) => {
  const w = await world(t);
  t.mock.method(w.env.PROJECTS, "getByName", () => assert.fail("must not resolve"));
  const args = { project_id: `prj_${crypto.randomUUID()}` };
  const anonymous = await worker.fetch(
    new Request("https://pages.invalid/api/tools", {
      method: "POST",
      body: JSON.stringify({ operation: "read_page", arguments: args }),
    }),
    w.env,
  );
  assert.equal(anonymous.status, 401);
  for (const operation of [
    "edit_page",
    "edit_page",
    "manage_page_comment",
    "report_page_progress",
    "create_page_asset_upload",
  ])
    assert.equal((await w.call("reader", operation, args)).status, 403, operation);
  const file = { download_url: "https://files.oaiusercontent.com/fixture", file_id: "fixture" };
  assert.equal(
    (await w.call("reader", "create_page_asset_upload", { ...args, file })).status,
    403,
    "a file import needs write scope too",
  );
});

test("Project content reads as the Project for a reader, by project_id or document_id", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Catalog title", "Private description");
  for (const address of [{ project_id: project.project_id }, { page_id: project.document_id }]) {
    const result = await w.call("owner", "read_page", address);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.kind, "project");
    assert.equal(result.body.page_id, project.document_id);
    assert.equal(result.body.project_id, project.project_id);
    assert.deepEqual(result.body.breadcrumbs, [
      { kind: "project", project_id: project.project_id, title: "Catalog title" },
    ]);
    for (const key of ["_owner", "home", "description", "members", "org"])
      assert.equal(Object.hasOwn(result.body, key), false, key);
  }
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).body.document_id,
    project.document_id,
  );
  const mcp = await w.mcp("owner", "read_page", { project_id: project.project_id });
  assert.equal(mcp.isError, false, JSON.stringify(mcp.body));
  assert.equal(mcp.body.url, `https://pages.invalid/project/${project.project_id}/Catalog-title`);
  assert.equal(mcp.body.project_id, project.project_id);
});

for (const direct of [false, true])
  for (const role of ["viewer", "commenter", "editor"])
    test(`${direct ? "direct" : "Project"} ${role} keeps content permissions across aliases and revocation`, async (t) => {
      const w = await world(t);
      const project = await w.createProject();
      writableContent(w, project);
      assert.equal((await grant(w, project, role, direct)).status, 200);
      // A direct grant reads by document ID only, as a plain Page; the
      // project_id selector never widens it to the Project.
      if (direct) {
        assert.equal((await readIntro(w, "member", project)).status, 404);
        const selected = await w.call("member", "read_page", { project_id: project.project_id });
        assert.equal(selected.status, 404, JSON.stringify(selected.body));
        assert.equal(selected.body.code, "project_not_found");
      }
      const address = direct
        ? { page_id: project.document_id }
        : { project_id: project.project_id };
      const read = await w.call("member", "read_page", address);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(read.body.kind, direct ? "page" : "project");
      assert.equal(read.body.project_id, direct ? undefined : project.project_id);
      const edited = await w.call("member", "edit_page", {
        ...address,
        revision: read.body.revision,
        nonce: w.key(),
        operations: [{ op: "set_title", title: "Edited" }],
      });
      assert.equal(edited.status, role === "editor" ? 200 : 403, JSON.stringify(edited.body));
      const doc = w.page(project.document_id).handle.doc();
      const comment = await w.call("member", "manage_page_comment", {
        ...address,
        action: "add",
        node_id: nodeAddresses(doc, Object.keys(doc.blocks)[0])[0],
        body: "Content comment",
        nonce: w.key(),
      });
      assert.equal(comment.status, role === "viewer" ? 403 : 200, JSON.stringify(comment.body));
      if (direct) {
        assert.equal(
          (await w.call("member", "get_project", { project_id: project.project_id })).status,
          404,
        );
        assert.equal(
          (await w.call("member", "list_pages", { project_id: project.project_id })).status,
          404,
        );
      }
      assert.equal((await grant(w, project, null, direct, 1)).status, 200);
      assert.equal(
        (await w.call("member", "read_page", { project_id: project.project_id })).status,
        404,
        "no longer a Project reader",
      );
      assert.equal(
        (await w.call("member", "read_page", { page_id: project.document_id })).status,
        403,
      );
    });

async function readIntro(w, who, project, person = true) {
  const path = `/api/projects/${project.project_id}/intro`;
  return worker.fetch(
    new Request(`https://pages.invalid${path}`, {
      headers: await w.credential(who, path, undefined, person),
    }),
    w.env,
  );
}

test("a Project intro is a private browser read of the resolved content", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  const answer = await readIntro(w, "owner", project);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("cache-control"), "no-store");
  const body = await answer.json();
  assert.deepEqual(Object.keys(body).sort(), ["identity", "preview"]);
  assert.deepEqual(body.identity, { principal: w.owner });
  assert.equal(body.preview.title, "Launch");
  assert.equal((await readIntro(w, "owner", project, false)).status, 403);
  assert.equal((await readIntro(w, "stranger", project)).status, 404);
  assert.equal((await grant(w, project, "viewer")).status, 200);
  assert.equal((await readIntro(w, "member", project)).status, 200);
  assert.equal((await grant(w, project, null, false, 1)).status, 200);
  assert.equal((await readIntro(w, "member", project)).status, 404);
});

test("Project lookup neither claims invitations nor creates discovery hints", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  assert.equal((await grant(w, project, "viewer", true)).status, 200);
  assert.equal(
    (
      await w.call("owner", "manage_project_access", {
        project_id: project.project_id,
        action: "invite",
        email: "fixture@example.invalid",
        role: "editor",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    200,
  );
  const storage = w.projects.get(project.project_id).ctx.storage;
  const before = await storage.get("space/record");
  const discovery = await w.catalogStorage(w.member).list({ prefix: "project-discovery/" });
  // A direct grant plus an unclaimed invitation is not Project read access,
  // and the selector check never claims the invitation.
  assert.equal((await readIntro(w, "member", project)).status, 404);
  const selected = await w.call("member", "read_page", { project_id: project.project_id });
  assert.equal(selected.status, 404, JSON.stringify(selected.body));
  assert.deepEqual(await storage.get("space/record"), before);
  assert.deepEqual(
    await w.catalogStorage(w.member).list({ prefix: "project-discovery/" }),
    discovery,
  );
  // An invitation alone is not a content grant.
  assert.equal((await grant(w, project, null, true, 1)).status, 200);
  assert.equal(
    (await w.call("member", "read_page", { project_id: project.project_id })).status,
    404,
  );
  assert.deepEqual(await storage.get("space/record"), before);
});

test("alias edits replay the physical journal and keep the stale-revision fence", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  writableContent(w, project);
  const read = (await w.call("owner", "read_page", { project_id: project.project_id })).body;
  const args = {
    page_id: project.document_id,
    revision: read.revision,
    nonce: crypto.randomUUID(),
    operations: [{ op: "set_title", title: "Once" }],
  };
  const first = await w.call("owner", "edit_page", alias(args, project.project_id));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await w.call("owner", "edit_page", args);
  // The Project address adds kind and project_id; the receipt is the same.
  assert.equal(first.body.kind, "project");
  const { project_id: _id, kind: _kind, ...receipt } = first.body;
  assert.deepEqual(second.body, receipt);
  assert.deepEqual(
    w.heads(project.document_id),
    await headsFor(w.page(project.document_id).ctx.storage, "page", first.body.revision),
  );
  const stale = await w.call("owner", "edit_page", {
    ...alias(args, project.project_id),
    nonce: crypto.randomUUID(),
  });
  assert.equal(stale.body.code, "stale_revision");
  // A comments revision names the other document: refused before any work.
  const wrongDocument = await w.call("owner", "edit_page", {
    ...alias(args, project.project_id),
    revision: "c1",
    nonce: crypto.randomUUID(),
  });
  assert.equal(wrongDocument.body.code, "invalid_revision", JSON.stringify(wrongDocument.body));
});

test("a set_view on Project content answers without preview; the same call on a Page carries preview", async (t) => {
  const w = await world(t);
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = "https://pages.invalid";
  w.env.PAGES_RENDER_LINKS = "true";
  const project = await w.createProject();
  const page = await w.createPage({ title: "Charted" });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const child = await w.createPage({ title: "Inside project", project_id: project.project_id });
  assert.equal(child.status, 200, JSON.stringify(child.body));
  const view = {
    op: "set_view",
    view_id: "points",
    title: "Points",
    media_type: "application/vnd.vegalite.v6+json",
    spec: { data: { values: [{ a: 1 }] }, mark: "point" },
    data: {},
    view_revision: null,
  };
  const setView = async (address) => {
    const read = await w.call("owner", "read_page", address);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    return w.call("owner", "edit_page", {
      ...address,
      revision: read.body.revision,
      nonce: crypto.randomUUID(),
      operations: [view],
    });
  };
  const content = await setView({ project_id: project.project_id });
  assert.equal(content.status, 200, JSON.stringify(content.body));
  assert.equal(content.body.kind, "project");
  assert.equal(content.body.view_revision, "1");
  assert.equal(Object.hasOwn(content.body, "preview"), false);
  assert.equal(Object.hasOwn(content.body, "hint"), false);
  for (const pageId of [page.body.page_id, child.body.page_id]) {
    const onPage = await setView({ page_id: pageId });
    assert.equal(onPage.status, 200, JSON.stringify(onPage.body));
    assert.equal(Object.hasOwn(onPage.body, "hint"), false);
    const preview = onPage.body.preview;
    assert.equal(typeof preview?.url, "string", JSON.stringify(onPage.body));
    assert.equal(typeof preview?.expires_at, "string", JSON.stringify(onPage.body));
    const url = new URL(preview.url);
    assert.equal(url.pathname, `/render/${pageId}`);
    assert.equal(url.search, "?view=points");
    assert.match(url.hash, /^#t=pr1\./);
  }
});

for (const damage of [
  "missing-project",
  "missing-catalog",
  "pending-project",
  "pending-page",
  "wrong-document",
  "wrong-owner",
])
  test(`incomplete mapping fails closed: ${damage}`, async (t) => {
    const w = await world(t);
    const project = await w.createProject();
    const space = w.projects.get(project.project_id).ctx.storage;
    const catalog = w.catalogStorage();
    if (damage === "missing-project") await space.delete("space/record");
    if (damage === "missing-catalog") await catalog.delete(`space/${project.project_id}`);
    if (damage === "pending-project") {
      const key = `space/${project.project_id}`;
      await catalog.put(key, { ...(await catalog.get(key)), pending: true });
    }
    if (damage === "pending-page") {
      const key = `page/${project.document_id}`;
      await catalog.put(key, { ...(await catalog.get(key)), pending: true });
    }
    if (damage === "wrong-document") {
      const key = `space/${project.project_id}`;
      await catalog.put(key, { ...(await catalog.get(key)), document_id: crypto.randomUUID() });
    }
    if (damage === "wrong-owner") w.page(project.document_id).metadata.owner = w.member;
    const result = await w.call("owner", "read_page", { project_id: project.project_id });
    assert.equal(result.status, 404, JSON.stringify(result.body));
    assert.equal(result.body.code, "project_not_found");
    assert.equal(result.body.page_id, undefined);
  });

test("creation and move placement keep their existing project_id meaning", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  const parent = await w.createPage({ project_id: project.project_id });
  const child = await w.createPage({
    project_id: project.project_id,
    parent_id: parent.body.page_id,
  });
  assert.equal(child.status, 200, JSON.stringify(child.body));
  const moved = await w.call("owner", "move_page", {
    page_id: child.body.page_id,
    project_id: project.project_id,
    nonce: crypto.randomUUID(),
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
});

test("patch, comment and presence tools resolve the same content and receipt scope", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  writableContent(w, project);
  const before = (await w.call("owner", "read_page", { page_id: project.document_id })).body;
  const doc = w.page(project.document_id).handle.doc();
  const block = nodeAddresses(doc, Object.keys(doc.blocks)[0])[0];
  const insert = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: before.revision,
    nonce: w.key(),
    operations: [{ op: "insert_markdown", markdown: "Original passage." }],
  });
  assert.equal(insert.status, 200, JSON.stringify(insert.body));
  const after = (await w.call("owner", "read_page", { project_id: project.project_id })).body;
  const inserted = after.outline.entries.at(-1);
  const patch = {
    page_id: project.document_id,
    revision: after.revision,
    nonce: w.key(),
    operations: [
      {
        op: "replace_match",
        node_id: inserted.node_id,
        match_text: "Original",
        replacement: "Updated",
      },
    ],
  };
  const patched = await w.call("owner", "edit_page", patch);
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  const replay = await w.call("owner", "edit_page", alias(patch, project.project_id));
  assert.deepEqual(replay.body, {
    ...patched.body,
    kind: "project",
    project_id: project.project_id,
  });
  const changes = await w.call("owner", "read_page_changes", {
    project_id: project.project_id,
    since_revision: before.revision,
  });
  assert.equal(changes.status, 200, JSON.stringify(changes.body));
  assert.equal(changes.body.project_id, project.project_id);
  const comment = {
    page_id: project.document_id,
    action: "add",
    node_id: block,
    body: "One comment",
    nonce: w.key(),
  };
  const commented = await w.call("owner", "manage_page_comment", comment);
  assert.equal(commented.status, 200, JSON.stringify(commented.body));
  assert.deepEqual(
    (await w.call("owner", "manage_page_comment", alias(comment, project.project_id))).body,
    { ...commented.body, kind: "project", project_id: project.project_id },
  );
  assert.equal(
    (await w.call("owner", "list_page_comments", { project_id: project.project_id })).status,
    200,
  );
  assert.equal(
    (await w.call("owner", "read_page_presence", { project_id: project.project_id })).status,
    200,
  );
  const progress = await w.call("owner", "report_page_progress", {
    project_id: project.project_id,
    message: "Checking content",
  });
  assert.equal(progress.status, 200, JSON.stringify(progress.body));
  assert.equal(
    (
      await w.call("owner", "report_page_progress", {
        project_id: project.project_id,
        progress_id: progress.body.progress_id,
        lease_token: progress.body.lease_token,
        clear: true,
      })
    ).status,
    200,
  );
});

test("content mapping endpoints reject caller credentials and public HTTP routes", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  const paths = [
    [
      w.projects.get(project.project_id),
      "/internal/space/content",
      { space_id: project.project_id },
    ],
    [
      w.catalog(),
      "/internal/location",
      { project_content: project.project_id, page_id: project.document_id },
    ],
    [
      w.page(project.document_id),
      "/internal/content-target",
      { page_id: project.document_id, owner: w.owner },
    ],
  ];
  for (const [host, path, body] of paths) {
    const request = new Request(`https://pages.invalid${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${w.auth.apiKey()}` },
      body: JSON.stringify(body),
    });
    assert.equal((await host.fetch(request.clone())).status, 404, path);
    assert.equal((await worker.fetch(request, w.env)).status, 404, path);
  }
});

test("revocation during alias resolution is enforced by final Page admission", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  assert.equal((await grant(w, project, "editor")).status, 200);
  const host = w.projects.get(project.project_id);
  const fetch = host.fetch.bind(host);
  t.mock.method(host, "fetch", async (request) => {
    const response = await fetch(request);
    if (new URL(request.url).pathname === "/internal/space/content") {
      assert.equal((await grant(w, project, null, false, 1)).status, 200);
    }
    return response;
  });
  const result = await w.call("member", "edit_page", {
    project_id: project.project_id,
    revision: await w.revision(project.document_id),
    nonce: w.key(),
    operations: [{ op: "set_title", title: "Denied" }],
  });
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.equal(w.page(project.document_id).handle.doc().title, "Launch");
});

test("Project file imports preserve Page asset identity and recheck edit access", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  const objects = new Map();
  w.env.PAGES_ASSETS = {
    async head(key) {
      return objects.get(key) ?? null;
    },
    async put(key, bytes, options) {
      assert.deepEqual(options.onlyIf, { etagDoesNotMatch: "*" });
      const object = { key, size: bytes.length, ...options };
      objects.set(key, object);
      return object;
    },
  };
  const png = new Uint8Array(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGP07NrPAAZMEIqBgQEAHAoBlkMvCokAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  let downloads = 0;
  let revokeOnDownload = false;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith("https://files.oaiusercontent.com/")) {
      downloads++;
      assert.equal(options.headers.authorization, undefined);
      if (revokeOnDownload) assert.equal((await grant(w, project, null, false, 2)).status, 200);
      return new Response(png, { headers: { "content-type": "image/png" } });
    }
    return w.auth.fetch(url, options);
  });
  const file = { download_url: "https://files.oaiusercontent.com/fixture", file_id: "fixture" };
  const first = await w.call("owner", "create_page_asset_upload", {
    project_id: project.project_id,
    file,
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.page_id, project.document_id);
  assert.equal(first.body.kind, "project");
  assert.equal(first.body.project_id, project.project_id);
  assert.equal(
    first.body.asset_url,
    `/api/pages/${project.document_id}/assets/${first.body.asset_id}`,
  );
  const replay = await w.call("owner", "create_page_asset_upload", {
    page_id: project.document_id,
    file,
  });
  assert.equal(replay.status, 200);
  const { kind: _kind, project_id: _project, ...asset } = first.body;
  assert.deepEqual(replay.body, asset);
  assert.equal(objects.size, 1);
  assert.equal((await grant(w, project, "commenter")).status, 200);
  assert.equal(
    (await w.call("member", "create_page_asset_upload", { project_id: project.project_id, file }))
      .status,
    403,
  );
  assert.equal(downloads, 2, "commenter cannot start a download");
  assert.equal((await grant(w, project, "editor", false, 1)).status, 200);
  revokeOnDownload = true;
  assert.equal(
    (await w.call("member", "create_page_asset_upload", { project_id: project.project_id, file }))
      .status,
    403,
  );
  assert.equal(downloads, 3);
  assert.equal(objects.size, 1);
});

test("membership removal never removes an independent direct content grant", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  writableContent(w, project);
  assert.equal((await grant(w, project, "editor")).status, 200);
  assert.equal((await grant(w, project, "viewer", true)).status, 200);
  assert.equal(
    (await w.call("member", "read_page", { project_id: project.project_id })).status,
    200,
  );
  assert.equal((await grant(w, project, null, false, 1)).status, 200);
  // No longer a Project reader: the selector is closed, the direct grant isn't.
  assert.equal(
    (await w.call("member", "read_page", { project_id: project.project_id })).status,
    404,
  );
  const result = await w.call("member", "read_page", { page_id: project.document_id });
  assert.equal(result.status, 200);
  assert.equal(result.body.kind, "page");
  assert.equal(
    (
      await w.call("member", "edit_page", {
        page_id: project.document_id,
        revision: result.body.revision,
        nonce: w.key(),
        operations: [{ op: "set_title", title: "Denied" }],
      })
    ).status,
    403,
  );
  assert.equal(w.page(project.document_id).projectAccess.revision, 2);
});

test("reply_page_comment takes the content selector too", () => {
  assert.ok(PROJECT_CONTENT_OPERATIONS.has("reply_page_comment"));
});

test("reading content by project_id never claims a member's pending invitation", async (t) => {
  const w = await world(t);
  const project = await w.createProject();
  assert.equal((await grant(w, project, "viewer")).status, 200);
  const invited = await w.call("owner", "manage_project_access", {
    project_id: project.project_id,
    action: "invite",
    email: "fixture@example.invalid",
    role: "editor",
    expected_revision: 1,
    nonce: w.key(),
  });
  assert.equal(invited.status, 200, JSON.stringify(invited.body));
  const storage = w.projects.get(project.project_id).ctx.storage;
  const before = await storage.get("space/record");
  assert.equal((await readIntro(w, "member", project)).status, 200);
  for (const address of [{ project_id: project.project_id }, { page_id: project.document_id }]) {
    const read = await w.call("member", "read_page", address);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.kind, "project");
  }
  // The explicit Project read can fill the existing viewer grant's name.
  // The pending editor invitation, role, revision and generation all survive.
  before.acl.members[w.member].displayName = "Fixture Person";
  assert.deepEqual(await storage.get("space/record"), before);
});

test("renaming Project content updates list_projects, get_project, D1 space index and breadcrumbs", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  assert.equal((await grant(w, project, "editor")).status, 200);
  // Seed the D1 space index and member listing before the rename.
  assert.equal((await w.call("owner", "list_projects")).body.projects[0].title, "Launch");
  assert.equal(
    w.db.rows("SELECT title FROM pages_catalog_spaces WHERE space_id = ?", project.project_id)[0]
      .title,
    "Launch",
  );
  const read = (await w.call("owner", "read_page", { project_id: project.project_id })).body;
  const edited = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.revision,
    nonce: w.key(),
    operations: [{ op: "set_title", title: "Launch v2" }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await w.settle();

  const listed = await w.call("owner", "list_projects");
  assert.equal(listed.status, 200);
  assert.equal(listed.body.projects[0].title, "Launch v2");
  assert.equal(
    w.db.rows("SELECT title FROM pages_catalog_spaces WHERE space_id = ?", project.project_id)[0]
      .title,
    "Launch v2",
  );
  const fetched = await w.call("owner", "get_project", { project_id: project.project_id });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.title, "Launch v2");
  // Content title projections do not consume update_project's expected_revision fence.
  assert.equal(fetched.body.revision, 0);
  const reread = await w.call("owner", "read_page", { project_id: project.project_id });
  assert.deepEqual(reread.body.breadcrumbs, [
    { kind: "project", project_id: project.project_id, title: "Launch v2" },
  ]);

  // A Project editor's rename projects through the owner's Catalog to the Project host.
  const editorEdit = await w.call("member", "edit_page", {
    project_id: project.project_id,
    revision: reread.body.revision,
    nonce: w.key(),
    operations: [{ op: "set_title", title: "Editor rename" }],
  });
  assert.equal(editorEdit.status, 200, JSON.stringify(editorEdit.body));
  await w.settle();
  assert.equal((await w.call("owner", "list_projects")).body.projects[0].title, "Editor rename");
  assert.equal((await w.call("member", "list_projects")).body.projects[0].title, "Editor rename");
});

test("update_project's title becomes the content document's title, which the header shows", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const contentTitle = async () =>
    (await w.call("owner", "read_page", { project_id: project.project_id })).body.title;
  const update = (fields, nonce = w.key()) =>
    w.call("owner", "update_project", { project_id: project.project_id, nonce, ...fields });

  const renamed = await update({ title: "Launch v2", expected_revision: 0 }, "rename-1");
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.warnings, undefined);
  assert.equal(await contentTitle(), "Launch v2");
  await w.settle();
  // The content's own projection of the same title moves nothing.
  const after = await w.call("owner", "get_project", { project_id: project.project_id });
  assert.equal(after.body.title, "Launch v2");
  assert.equal(after.body.revision, 1);
  assert.equal((await w.receipt("rename-1")).phase, "ready");
  assert.deepEqual(
    (await update({ title: "Launch v2", expected_revision: 0 }, "rename-1")).body,
    renamed.body,
  );

  // A description alone leaves a title someone gave the content since.
  const read = (await w.call("owner", "read_page", { project_id: project.project_id })).body;
  const edited = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.revision,
    nonce: w.key(),
    operations: [{ op: "set_title", title: "Typed in the header" }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await w.settle();
  const described = await update({ description: "Spring", expected_revision: 1 });
  assert.equal(described.status, 200, JSON.stringify(described.body));
  assert.equal(described.body.title, "Typed in the header");
  assert.equal(await contentTitle(), "Typed in the header");
});

test("an update_project interrupted before its content retitle resumes there on retry", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const args = {
    project_id: project.project_id,
    title: "Launch v2",
    expected_revision: 0,
    nonce: "rename-interrupted",
  };
  const contentTitle = async () =>
    (await w.call("owner", "read_page", { project_id: project.project_id })).body.title;
  // The content document fails once, after the Project took the rename.
  const pages = w.env.PAGES.getByName;
  let failures = 1;
  w.env.PAGES.getByName = (id) => {
    const stub = pages(id);
    return {
      fetch: async (request) =>
        failures-- > 0
          ? Response.json({ error: "Injected outage" }, { status: 503 })
          : stub.fetch(request),
    };
  };
  const first = await w.call("owner", "update_project", args);
  assert.equal(first.status, 503, JSON.stringify(first.body));
  const pending = await w.receipt("rename-interrupted");
  assert.equal(pending.pending, true);
  assert.equal(pending.phase, "space_updated");
  assert.equal(await contentTitle(), "Launch");

  const retry = await w.call("owner", "update_project", args);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.title, "Launch v2");
  assert.equal(retry.body.revision, 1, "the Project took the rename once");
  assert.equal(await contentTitle(), "Launch v2");
  assert.equal((await w.receipt("rename-interrupted")).phase, "ready");
  await w.settle();
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).body.title,
    "Launch v2",
  );
});

test("a resumed update_project leaves the content title to a newer rename", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const args = {
    project_id: project.project_id,
    title: "Older rename",
    expected_revision: 0,
    nonce: "rename-older",
  };
  const pages = w.env.PAGES.getByName;
  let failures = 1;
  w.env.PAGES.getByName = (id) => {
    const stub = pages(id);
    return {
      fetch: async (request) =>
        failures-- > 0
          ? Response.json({ error: "Injected outage" }, { status: 503 })
          : stub.fetch(request),
    };
  };
  assert.equal((await w.call("owner", "update_project", args)).status, 503);
  const newer = await w.call("owner", "update_project", {
    project_id: project.project_id,
    title: "Newer rename",
    expected_revision: 1,
    nonce: w.key(),
  });
  assert.equal(newer.status, 200, JSON.stringify(newer.body));
  const retry = await w.call("owner", "update_project", args);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.title, "Older rename", "the receipt is the update as it applied");
  const read = await w.call("owner", "read_page", { project_id: project.project_id });
  assert.equal(read.body.title, "Newer rename");
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).body.title,
    "Newer rename",
  );
});

test("a resumed update_project leaves a content title someone typed since", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const args = {
    project_id: project.project_id,
    title: "Agent rename",
    expected_revision: 0,
    nonce: "rename-raced",
  };
  const pages = w.env.PAGES.getByName;
  let failures = 1;
  w.env.PAGES.getByName = (id) => {
    const stub = pages(id);
    return {
      fetch: async (request) =>
        failures-- > 0
          ? Response.json({ error: "Injected outage" }, { status: 503 })
          : stub.fetch(request),
    };
  };
  assert.equal((await w.call("owner", "update_project", args)).status, 503);
  const read = (await w.call("owner", "read_page", { project_id: project.project_id })).body;
  const typed = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.revision,
    nonce: w.key(),
    operations: [{ op: "set_title", title: "Typed in the header" }],
  });
  assert.equal(typed.status, 200, JSON.stringify(typed.body));
  await w.settle();
  assert.equal((await w.call("owner", "update_project", args)).status, 200);
  await w.settle();
  const after = await w.call("owner", "read_page", { project_id: project.project_id });
  assert.equal(after.body.title, "Typed in the header");
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).body.title,
    "Typed in the header",
  );
});

test("a rename whose content refuses the edit still renames the Project and says so", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const pages = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (id) => {
    const stub = pages(id);
    return {
      fetch: async (request) => {
        const body = await request.clone().json();
        return body.operation === "edit_page"
          ? Response.json({ error: "Refused", code: "page_trashed" }, { status: 409 })
          : stub.fetch(request);
      },
    };
  };
  const renamed = await w.call("owner", "update_project", {
    project_id: project.project_id,
    title: "Launch v2",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.title, "Launch v2");
  assert.deepEqual(
    renamed.body.warnings.map(({ code, reason }) => [code, reason]),
    [["project_header_title_unchanged", "page_trashed"]],
  );
});

test("stale content title projection and ACL fan-out do not overwrite a newer update_project title", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const updated = await w.call("owner", "update_project", {
    project_id: project.project_id,
    title: "Catalog rename",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const older = new Date(Date.parse(updated.body.updated_at) - 10_000).toISOString();
  const stale = await w.env.CATALOGS.getByName(w.owner).fetch(
    new Request("https://pages.internal/internal/projection", {
      method: "POST",
      body: JSON.stringify({
        page_id: project.document_id,
        title: "Stale title",
        observed_at: older,
        keep_time: true,
        shared: false,
      }),
    }),
  );
  assert.equal(stale.status, 200);
  // Direct Space DO staleness fence rejects an older observed_at directly.
  const staleSpace = await w.env.PROJECTS.getByName(project.project_id).fetch(
    new Request("https://pages.internal/internal/space/projection", {
      method: "POST",
      body: JSON.stringify({
        space_id: project.project_id,
        document_id: project.document_id,
        title: "Stale direct",
        observed_at: older,
      }),
    }),
  );
  assert.equal(staleSpace.status, 200);
  assert.equal((await staleSpace.json()).title, "Catalog rename");
  // An ACL fan-out re-observation (newer observed_at, no keep_time) must not
  // revert the update_project title either.
  const newer = new Date(Date.parse(updated.body.updated_at) + 10_000).toISOString();
  const aclFanout = await w.env.CATALOGS.getByName(w.owner).fetch(
    new Request("https://pages.internal/internal/projection", {
      method: "POST",
      body: JSON.stringify({
        page_id: project.document_id,
        title: "Launch",
        observed_at: newer,
        shared: false,
      }),
    }),
  );
  assert.equal(aclFanout.status, 200);
  assert.equal((await w.call("owner", "list_projects")).body.projects[0].title, "Catalog rename");
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).body.title,
    "Catalog rename",
  );
});

test("a transient Project outage during title projection fails so the Page host retries", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  writableContent(w, project);
  const read = (await w.call("owner", "read_page", { project_id: project.project_id })).body;
  const realGet = w.env.PROJECTS.getByName;
  let failOnce = true;
  w.env.PROJECTS.getByName = (id) => {
    const stub = realGet(id);
    return {
      fetch(request) {
        if (failOnce && new URL(request.url).pathname === "/internal/space/projection") {
          failOnce = false;
          return Promise.resolve(new Response("unavailable", { status: 503 }));
        }
        return stub.fetch(request);
      },
    };
  };
  const edited = await w.call("owner", "edit_page", {
    project_id: project.project_id,
    revision: read.revision,
    nonce: w.key(),
    operations: [{ op: "set_title", title: "After retry" }],
  });
  assert.equal(edited.status, 200);
  await w.settle();
  const page = w.page(project.document_id);
  assert.equal(page.titleProjection.delivery.name, "needed", "marks projection for retry");
  await page.deliverTitleProjection();
  await w.settle();
  assert.equal((await w.call("owner", "list_projects")).body.projects[0].title, "After retry");
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).body.title,
    "After retry",
  );
});

test("/internal/space/projection rejects credentialed requests", async (t) => {
  const w = await world(t);
  const project = await w.createProject("Launch");
  const response = await w.env.PROJECTS.getByName(project.project_id).fetch(
    new Request("https://pages.internal/internal/space/projection", {
      method: "POST",
      headers: { authorization: "Bearer anything" },
      body: JSON.stringify({
        space_id: project.project_id,
        document_id: project.document_id,
        title: "Forged",
        observed_at: new Date().toISOString(),
      }),
    }),
  );
  assert.equal(response.status, 404);
});
