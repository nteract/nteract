// edit_page set_source with source_from (source-copies.ts) through the gateway,
// over real Catalog, Project and Page hosts (projects-fixture.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { world } from "./projects-fixture.mjs";
import { MAX_SOURCE_COPIES } from "./source-copies.ts";

const origin = "https://pages.invalid";
const absentProject = "prj_66666666-6666-4666-8666-666666666666";

const MODULE_V1 = 'export function render({ el }) { el.textContent = "pareto v1"; }\n';
const MODULE_V2 = 'export function render({ el }) { el.textContent = "pareto v2"; }\n';
const MODULE_TAILORED = 'export function render({ el }) { el.textContent = "inkling custom"; }\n';
const STYLE_V1 = ".pareto { color: inherit; }\n";

class Bucket {
  objects = new Map();
  calls = [];
  async head(key) {
    this.calls.push(["head", key]);
    return this.objects.get(key) ?? null;
  }
  async put(key, bytes, options) {
    this.calls.push(["put", key]);
    if (this.objects.has(key)) return null;
    const object = {
      key,
      bytes: bytes.slice(),
      size: bytes.length,
      httpEtag: '"etag"',
      ...options,
    };
    this.objects.set(key, object);
    return object;
  }
  async get(key, options) {
    this.calls.push(["get", key]);
    const object = this.objects.get(key);
    if (!object) return null;
    const range = options?.range;
    const slice =
      range && typeof range.offset === "number" && typeof range.length === "number"
        ? object.bytes.slice(range.offset, range.offset + range.length)
        : object.bytes;
    return {
      ...object,
      body: new Blob([slice]).stream(),
      arrayBuffer: async () => slice.slice().buffer,
    };
  }
  async delete(keys) {
    for (const key of [keys].flat()) this.objects.delete(key);
  }
}

async function setup(t) {
  const w = await world(t);
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = origin;
  const bucket = (w.env.PAGES_ASSETS = new Bucket());
  return { w, bucket };
}

async function readRev(w, actor, selector) {
  const res = await w.call(actor, "read_page", {
    ...selector,
    include_content: false,
    comments: "none",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.revision;
}

test("Project component installs onto a Page, tracks local tailoring, and upgrades cleanly", async (t) => {
  const { w } = await setup(t);
  const project = await w.call("owner", "create_project", { title: "Components", nonce: w.key() });
  assert.equal(project.status, 200, JSON.stringify(project.body));
  const projectId = project.body.project_id;

  // Author JS + CSS component sources on the Project.
  const projRev = await readRev(w, "owner", { project_id: projectId });
  const seeded = await w.call("owner", "edit_page", {
    project_id: projectId,
    revision: projRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "pareto-quadrant",
        name: "Pareto Quadrant",
        text: MODULE_V1,
        media_type: "text/javascript",
      },
      {
        op: "set_source",
        source_id: "pareto-style",
        name: "Pareto Style",
        text: STYLE_V1,
        media_type: "text/css",
      },
    ],
  });
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body));

  // Add member as editor on the Project and create a report Page inside it.
  const granted = await w.call("owner", "manage_project_access", {
    project_id: projectId,
    action: "set_role",
    principal: w.member,
    role: "editor",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.body));

  const page = await w.call("member", "create_page", {
    title: "Inkling Report",
    project_id: projectId,
    nonce: w.key(),
  });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const pageId = page.body.page_id;

  // Member installs both sources from the Project in one atomic batch.
  const pageRev = await readRev(w, "member", { page_id: pageId });
  const installed = await w.call("member", "edit_page", {
    page_id: pageId,
    revision: pageRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "pareto-quadrant",
        source_from: { project_id: projectId, source_id: "pareto-quadrant" },
      },
      {
        op: "set_source",
        source_id: "pareto-style",
        source_from: { project_id: projectId, source_id: "pareto-style" },
      },
    ],
  });
  assert.equal(installed.status, 200, JSON.stringify(installed.body));
  const [modEdit, cssEdit] = installed.body.result.edits;
  assert.equal(modEdit.source_revision, "1");
  assert.equal(modEdit.upstream.from, projectId);
  assert.equal(modEdit.upstream.source_id, "pareto-quadrant");
  assert.equal(modEdit.upstream.revision, "1");
  assert.equal(cssEdit.upstream.from, projectId);
  assert.equal(cssEdit.upstream.source_id, "pareto-style");

  // Read back: name defaulted to upstream's name, inline text is readable, modified: false.
  const readMod = await w.call("member", "read_page", {
    page_id: pageId,
    source_id: "pareto-quadrant",
    sources: true,
    include_content: false,
    comments: "none",
  });
  assert.equal(readMod.status, 200, JSON.stringify(readMod.body));
  assert.equal(readMod.body.source.name, "Pareto Quadrant");
  assert.equal(readMod.body.source.text, MODULE_V1);
  assert.equal(readMod.body.source.upstream.modified, false);
  assert.equal(readMod.body.sources.length, 2);

  // Bind the copied JS module into a module view on the Page.
  const viewRes = await w.call("member", "edit_page", {
    page_id: pageId,
    revision: pageRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_view",
        view_id: "quadrant",
        title: "Model Pareto",
        view_type: "module",
        module: { source_id: "pareto-quadrant" },
      },
    ],
  });
  assert.equal(viewRes.status, 200, JSON.stringify(viewRes.body));

  // Direct Page share: an external viewer without Project access can still read the copied source.
  const shared = await w.call("owner", "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal: "user:anaconda-fixture:stranger-user",
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const externalRead = await w.call("stranger", "read_page", {
    page_id: pageId,
    source_id: "pareto-quadrant",
    include_content: false,
    comments: "none",
  });
  assert.equal(externalRead.status, 200, JSON.stringify(externalRead.body));
  assert.equal(externalRead.body.source.text, MODULE_V1);

  // Local tailoring ("eject"): update the Page's copy with custom code.
  const tailored = await w.call("member", "edit_page", {
    page_id: pageId,
    revision: pageRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "pareto-quadrant",
        name: "Inkling Pareto",
        text: MODULE_TAILORED,
        media_type: "text/javascript",
        source_revision: "1",
      },
    ],
  });
  assert.equal(tailored.status, 200, JSON.stringify(tailored.body));
  const afterTailor = await w.call("member", "read_page", {
    page_id: pageId,
    source_id: "pareto-quadrant",
    include_content: false,
    comments: "none",
  });
  assert.equal(afterTailor.body.source.text, MODULE_TAILORED);
  assert.equal(afterTailor.body.source.upstream.revision, "1");
  assert.equal(afterTailor.body.source.upstream.modified, true);

  // Upstream publishes v2 on the Project; the Page's tailored copy is untouched.
  const updatedUpstream = await w.call("owner", "edit_page", {
    project_id: projectId,
    revision: projRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "pareto-quadrant",
        text: MODULE_V2,
        media_type: "text/javascript",
        source_revision: "1",
      },
    ],
  });
  assert.equal(updatedUpstream.status, 200, JSON.stringify(updatedUpstream.body));

  // Explicit upgrade pulls v2, keeps local name ("Inkling Pareto"), and resets modified: false.
  const upgraded = await w.call("member", "edit_page", {
    page_id: pageId,
    revision: pageRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "pareto-quadrant",
        source_revision: "2",
        source_from: { project_id: projectId, source_id: "pareto-quadrant" },
      },
    ],
  });
  assert.equal(upgraded.status, 200, JSON.stringify(upgraded.body));
  const afterUpgrade = await w.call("member", "read_page", {
    page_id: pageId,
    source_id: "pareto-quadrant",
    include_content: false,
    comments: "none",
  });
  assert.equal(afterUpgrade.body.source.name, "Inkling Pareto");
  assert.equal(afterUpgrade.body.source.text, MODULE_V2);
  assert.equal(afterUpgrade.body.source.upstream.revision, "2");
  assert.equal(afterUpgrade.body.source.upstream.modified, false);
});

test("source_from supports pinned revisions and refuses unknown revisions", async (t) => {
  const { w } = await setup(t);
  const srcPage = (await w.call("owner", "create_page", { title: "Library", nonce: w.key() })).body
    .page_id;
  const dstPage = (await w.call("owner", "create_page", { title: "Report", nonce: w.key() })).body
    .page_id;
  const srcRev = await readRev(w, "owner", { page_id: srcPage });
  const dstRev = await readRev(w, "owner", { page_id: dstPage });

  assert.equal(
    (
      await w.call("owner", "edit_page", {
        page_id: srcPage,
        revision: srcRev,
        nonce: w.key(),
        operations: [
          {
            op: "set_source",
            source_id: "chart",
            name: "Chart v1",
            text: MODULE_V1,
            media_type: "text/javascript",
          },
        ],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await w.call("owner", "edit_page", {
        page_id: srcPage,
        revision: srcRev,
        nonce: w.key(),
        operations: [
          {
            op: "set_source",
            source_id: "chart",
            name: "Chart v2",
            text: MODULE_V2,
            media_type: "text/javascript",
            source_revision: "1",
          },
        ],
      })
    ).status,
    200,
  );

  // Pin revision "1" even though upstream is at "2".
  const pinned = await w.call("owner", "edit_page", {
    page_id: dstPage,
    revision: dstRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "chart",
        source_from: { page_id: srcPage, source_id: "chart", revision: "1" },
      },
    ],
  });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  const read = await w.call("owner", "read_page", {
    page_id: dstPage,
    source_id: "chart",
    include_content: false,
    comments: "none",
  });
  assert.equal(read.body.source.name, "Chart v1");
  assert.equal(read.body.source.text, MODULE_V1);
  assert.equal(read.body.source.upstream.revision, "1");
  assert.equal(read.body.source.upstream.modified, false);

  // Unknown revision is refused cleanly.
  const badRev = await w.call("owner", "edit_page", {
    page_id: dstPage,
    revision: dstRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "chart-bad",
        source_from: { page_id: srcPage, source_id: "chart", revision: "99" },
      },
    ],
  });
  assert.equal(badRev.status, 400, JSON.stringify(badRev.body));
  assert.equal(badRev.body.code, "unknown_source_revision");
});

test("retrying an unpinned source_from nonce replays its original receipt even after upstream changes or access is revoked", async (t) => {
  const { w } = await setup(t);
  const projectId = (await w.call("owner", "create_project", { title: "Lib", nonce: w.key() })).body
    .project_id;
  const projRev = await readRev(w, "owner", { project_id: projectId });
  assert.equal(
    (
      await w.call("owner", "edit_page", {
        project_id: projectId,
        revision: projRev,
        nonce: w.key(),
        operations: [
          { op: "set_source", source_id: "widget", text: MODULE_V1, media_type: "text/javascript" },
        ],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await w.call("owner", "manage_project_access", {
        project_id: projectId,
        action: "set_role",
        principal: w.member,
        role: "viewer",
        expected_revision: 0,
        nonce: w.key(),
      })
    ).status,
    200,
  );

  const memberPage = (await w.call("member", "create_page", { title: "Mine", nonce: w.key() })).body
    .page_id;
  const memberRev = await readRev(w, "member", { page_id: memberPage });
  const nonce = w.key();
  const payload = {
    page_id: memberPage,
    revision: memberRev,
    nonce,
    operations: [
      {
        op: "set_source",
        source_id: "widget",
        source_from: { project_id: projectId, source_id: "widget" },
      },
    ],
  };
  const first = await w.call("member", "edit_page", payload);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.result.edits[0].upstream.revision, "1");

  // Update upstream to v2 AND revoke member's access to the Project.
  assert.equal(
    (
      await w.call("owner", "edit_page", {
        project_id: projectId,
        revision: projRev,
        nonce: w.key(),
        operations: [
          {
            op: "set_source",
            source_id: "widget",
            text: MODULE_V2,
            media_type: "text/javascript",
            source_revision: "1",
          },
        ],
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await w.call("owner", "manage_project_access", {
        project_id: projectId,
        action: "set_role",
        principal: w.member,
        role: "none",
        expected_revision: 1,
        nonce: w.key(),
      })
    ).status,
    200,
  );

  // Exact retry replays the rev-1 receipt without consulting the revoked Project.
  const retry = await w.call("member", "edit_page", payload);
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.deepEqual(retry.body.result, first.body.result);

  // A new nonce is refused with 403 source_not_readable.
  const denied = await w.call("member", "edit_page", {
    ...payload,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "widget-2",
        source_from: { project_id: projectId, source_id: "widget" },
      },
    ],
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.code, "source_not_readable");
});

test("source_from refuses unreadable/absent Projects identically, catches stale_source before copying, and enforces batch cap", async (t) => {
  const { w, bucket } = await setup(t);
  const projectId = (await w.call("owner", "create_project", { title: "Private", nonce: w.key() }))
    .body.project_id;
  const projRev = await readRev(w, "owner", { project_id: projectId });
  assert.equal(
    (
      await w.call("owner", "edit_page", {
        project_id: projectId,
        revision: projRev,
        nonce: w.key(),
        operations: [
          { op: "set_source", source_id: "secret", text: MODULE_V1, media_type: "text/javascript" },
        ],
      })
    ).status,
    200,
  );

  const strangerPage = (await w.call("stranger", "create_page", { title: "S", nonce: w.key() }))
    .body.page_id;
  const strangerRev = await readRev(w, "stranger", { page_id: strangerPage });

  // Unreadable existing Project vs. absent Project give the exact same 403 refusal.
  const privateRes = await w.call("stranger", "edit_page", {
    page_id: strangerPage,
    revision: strangerRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "x",
        source_from: { project_id: projectId, source_id: "secret" },
      },
    ],
  });
  const absentRes = await w.call("stranger", "edit_page", {
    page_id: strangerPage,
    revision: strangerRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "x",
        source_from: { project_id: absentProject, source_id: "secret" },
      },
    ],
  });
  assert.equal(privateRes.status, 403);
  assert.equal(absentRes.status, 403);
  assert.deepEqual(privateRes.body, absentRes.body);
  assert.equal(privateRes.body.code, "source_not_readable");

  // Missing source_id on a readable Project returns 404 source_not_found.
  const ownerPage = (await w.call("owner", "create_page", { title: "O", nonce: w.key() })).body
    .page_id;
  const ownerRev = await readRev(w, "owner", { page_id: ownerPage });
  const missingSource = await w.call("owner", "edit_page", {
    page_id: ownerPage,
    revision: ownerRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "x",
        source_from: { project_id: projectId, source_id: "nope" },
      },
    ],
  });
  assert.equal(missingSource.status, 404, JSON.stringify(missingSource.body));
  assert.equal(missingSource.body.code, "source_not_found");

  // Stale local source_revision is caught on Pass 1 before any R2 copy.
  const callsBefore = bucket.calls.length;
  const stale = await w.call("owner", "edit_page", {
    page_id: ownerPage,
    revision: ownerRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "x",
        source_revision: "1",
        source_from: { project_id: projectId, source_id: "secret" },
      },
    ],
  });
  assert.equal(stale.status, 404, JSON.stringify(stale.body));
  assert.equal(stale.body.code, "source_not_found");
  assert.equal(bucket.calls.length, callsBefore, "no R2 calls on local precondition refusal");

  // Self-copy is refused.
  const selfCopy = await w.call("owner", "edit_page", {
    project_id: projectId,
    revision: projRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "dup",
        source_from: { project_id: projectId, source_id: "secret" },
      },
    ],
  });
  assert.equal(selfCopy.status, 400, JSON.stringify(selfCopy.body));
  assert.equal(selfCopy.body.code, "invalid_source");

  // Batch cap is enforced before any copy.
  const tooMany = await w.call("owner", "edit_page", {
    page_id: ownerPage,
    revision: ownerRev,
    nonce: w.key(),
    operations: Array.from({ length: MAX_SOURCE_COPIES + 1 }, (_, i) => ({
      op: "set_source",
      source_id: `s${i}`,
      source_from: { project_id: projectId, source_id: "secret" },
    })),
  });
  assert.equal(tooMany.status, 400, JSON.stringify(tooMany.body));
  assert.equal(tooMany.body.code, "too_many_copies");
});
