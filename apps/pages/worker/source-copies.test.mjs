// edit_page set_source with source_from (source-copies.ts) through the gateway,
// over real Catalog, Project and Page hosts (projects-fixture.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Bucket } from "./source-bucket-fixture.mjs";
import { world } from "./projects-fixture.mjs";
import { imageAssetKey, persistPageAsset } from "./image-assets.ts";
import { MAX_SOURCE_COPIES } from "./source-copies.ts";
import { DEFAULT_READ_BYTES } from "./tool-reads.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";

const origin = "https://pages.invalid";
const absentPage = "55555555-5555-4555-8555-555555555555";
const absentProject = "prj_66666666-6666-4666-8666-666666666666";
const absentAssetId = "e".repeat(64);
const parquet = new Uint8Array(
  Buffer.from(
    "UEFSMRUEFTgVOEwVBBUAEgAACgAAADIwMjYtMTEtMDEKAAAAMjAyNi0xMS0wMhUAFRIVEiwVBBUQFQYVBhw2ACgKMjAyNi0xMS0wMhgKMjAyNi0xMS0wMRERAAAAAgAAAAQBAQMCFQQVJBUkTBUEFQASAAADAAAAbWNwBwAAAGJyb3dzZXIVABUSFRIsFQQVEBUGFQYcNgAoA21jcBgHYnJvd3NlchERAAAAAgAAAAQBAQMCFQQVIBUgTBUEFQASAAAqAAAAAAAAAAcAAAAAAAAAFQAVEhUSLBUEFRAVBhUGHBgIKgAAAAAAAAAYCAcAAAAAAAAAFgAoCCoAAAAAAAAAGAgHAAAAAAAAABERAAAAAgAAAAQBAQMCFQQZTDUAGAZzY2hlbWEVBgAVDCUCGANkYXklAEwcAAAAFQwlAhgHc3VyZmFjZSUATBwAAAAVBCUCGAZldmVudHMAFgQZHBk8JgAcFQwZNQAGEBkYA2RheRUAFgQWxAEWxAEmXCYIHDYAKAoyMDI2LTExLTAyGAoyMDI2LTExLTAxEREAGSwVBBUAFQIAFQAVEBUCADwWKBkGGSYABAAAACYAHBUMGTUABhAZGAdzdXJmYWNlFQAWBBacARacASaMAibMARw2ACgDbWNwGAdicm93c2VyEREAGSwVBBUAFQIAFQAVEBUCADwWFBkGGSYABAAAACYAHBUEGTUABhAZGAZldmVudHMVABYEFswBFswBJqQDJugCHBgIKgAAAAAAAAAYCAcAAAAAAAAAFgAoCCoAAAAAAAAAGAgHAAAAAAAAABERABksFQQVABUCABUAFRAVAgA8KQYZJgAEAAAAFqwEFgQmCBasBAAZHBgMQVJST1c6c2NoZW1hGKwCLy8vLy85Z0FBQUFRQUFBQUFBQUtBQXdBQmdBRkFBZ0FDZ0FBQUFBQkJBQU1BQUFBQ0FBSUFBQUFCQUFJQUFBQUJBQUFBQU1BQUFCOEFBQUFRQUFBQUFRQUFBQ2cvLy8vQUFBQkFoQUFBQUFnQUFBQUJBQUFBQUFBQUFBR0FBQUFaWFpsYm5SekFBQUlBQXdBQ0FBSEFBZ0FBQUFBQUFBQlFBQUFBTmovLy84QUFBRUZFQUFBQUJnQUFBQUVBQUFBQUFBQUFBY0FBQUJ6ZFhKbVlXTmxBTXovLy84UUFCUUFDQUFHQUFjQURBQUFBQkFBRUFBQUFBQUFBUVVRQUFBQUdBQUFBQVFBQUFBQUFBQUFBd0FBQUdSaGVRQUVBQVFBQkFBQUFBQUFBQUE9ABggcGFycXVldC1jcHAtYXJyb3cgdmVyc2lvbiAyNi4wLjAZPBwAABwAABwAAADYAgAAUEFSMQ==",
    "base64",
  ),
);
const png = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGP07NrPAAZMEIqBgQEAHAoBlkMvCokAAAAASUVORK5CYII=",
    "base64",
  ),
);

const MODULE_V1 = 'export function render({ el }) { el.textContent = "pareto v1"; }\n';
const MODULE_V2 = 'export function render({ el }) { el.textContent = "pareto v2"; }\n';
const MODULE_TAILORED = 'export function render({ el }) { el.textContent = "inkling custom"; }\n';
const STYLE_V1 = ".pareto { color: inherit; }\n";

async function setup(t, options) {
  const w = await world(t, options);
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

test("Project module hints are bounded, optional, and separate from the Page's own sources", async (t) => {
  const { w } = await setup(t, { kilo: {} });
  const { project_id, document_id } = await w.createProject();
  const { page_id } = (await w.createPage({ project_id })).body;
  const read = (args = {}) => w.call("owner", "read_page", { page_id, ...args });
  assert.equal((await read()).body.project_sources, undefined);
  const seeded = await w.call("owner", "edit_page", {
    project_id,
    revision: await readRev(w, "owner", { project_id }),
    nonce: w.key(),
    operations: Array.from({ length: 7 }, (_, i) => ({
      op: "set_source",
      source_id: "chart-" + (7 - i),
      name: "Chart " + (7 - i),
      media_type: "text/javascript",
      text: MODULE_V1,
    })),
  });
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
  const first = await w.mcp("owner", "read_page", { page_id });
  assert.equal(first.isError, false, JSON.stringify(first.body));
  assert.equal(first.body.project_sources?.length, 6);
  assert.equal(first.body.project_sources_more, true);
  const outline = await read({ include_content: false, comments: "none", sources: true });
  assert.deepEqual(outline.body.sources, []);
  assert.deepEqual(
    outline.body.project_sources.map((s) => s.source_id),
    ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5", "chart-6"],
  );
  assert.equal(outline.body.project_sources_more, true);
  const full = await w.call("owner", "read_page", { project_id, sources: true });
  assert.equal(full.body.sources.length, 7);
  assert.equal(full.body.project_sources, undefined);

  // A budgeted read doesn't hit the Project host. Losing the next optional
  // lookup still returns the Page and its location, then the next read recovers.
  w.faults.set(document_id, "before");
  for (const args of [
    { include_images: true },
    { outline_offset: 1, revision: first.body.revision },
  ]) {
    const focused = await read(args);
    assert.equal(focused.status, 200, JSON.stringify(focused.body));
    assert.equal(focused.body.project_sources, undefined);
    assert.equal(w.faults.has(document_id), true);
  }
  const budgeted = await read({ max_bytes: 8192 });
  assert.equal(budgeted.status, 200);
  assert.equal(budgeted.body.project_sources, undefined);
  assert.equal(w.faults.has(document_id), true);
  const unavailable = await read();
  assert.equal(w.faults.has(document_id), false);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.project_id, project_id);
  assert.equal(unavailable.body.project_sources, undefined);
  assert.equal((await read()).body.project_sources.length, 6);
});

test("optional hints yield to Page content near the default byte budget", async (t) => {
  const { w } = await setup(t);
  const { project_id } = await w.createProject();
  const seeded = await w.call("owner", "edit_page", {
    project_id,
    revision: await readRev(w, "owner", { project_id }),
    nonce: w.key(),
    operations: Array.from({ length: 7 }, (_, i) => ({
      op: "set_source",
      source_id: "chart-" + i,
      name: "図".repeat(195) + i,
      media_type: "text/javascript",
      text: MODULE_V1,
    })),
  });
  assert.equal(seeded.status, 200);
  const markdown = "表".repeat(42_500);
  const { page_id } = (await w.createPage({ project_id, markdown })).body;
  const read = (args) => w.call("owner", "read_page", { page_id, ...args });
  const roomy = await read({ max_bytes: DEFAULT_READ_BYTES * 2 });
  assert.equal(roomy.status, 200);
  assert.equal(roomy.body.project_sources_more, true);
  assert.ok(Buffer.byteLength(JSON.stringify(roomy.body)) > DEFAULT_READ_BYTES);
  for (const args of [{}, { max_bytes: DEFAULT_READ_BYTES }]) {
    const { status, body } = await read(args);
    assert.equal(status, 200);
    assert.equal(body.blocks[0].markdown, markdown);
    assert.equal(body.project_sources, undefined);
    assert.equal(body.project_sources_more, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= DEFAULT_READ_BYTES);
  }
});

test("Project component installs onto a Page, tracks local tailoring, and upgrades cleanly", async (t) => {
  const { w, bucket } = await setup(t);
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

  // The member's first read exposes a reusable module, without the CSS,
  // source text or asset IDs. The hint is enough to install the observed version.
  const discovered = await w.mcp("member", "read_page", { page_id: pageId });
  assert.equal(discovered.isError, false);
  assert.deepEqual(discovered.body.project_sources, [
    { source_id: "pareto-quadrant", name: "Pareto Quadrant", source_revision: "1" },
  ]);
  assert.equal(discovered.body.project_sources_more, undefined);
  const [module] = discovered.body.project_sources;
  const pageRev = discovered.body.revision;
  // The Project changes between discovery and copy. The hint must still
  // install the revision the member inspected, not the new latest version.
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
  const installed = await w.call("member", "edit_page", {
    page_id: pageId,
    revision: pageRev,
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "pareto-quadrant",
        source_from: {
          project_id: discovered.body.project_id,
          source_id: module.source_id,
          revision: module.source_revision,
        },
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
  assert.equal(readMod.body.project_sources, undefined);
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
  const pageOnly = await w.mcp("stranger", "read_page", { page_id: pageId });
  assert.equal(pageOnly.isError, false);
  assert.equal(pageOnly.body.project_id, undefined);
  assert.equal(pageOnly.body.project_sources, undefined);
  assert.equal(pageOnly.body.project_sources_more, undefined);
  const externalRead = await w.call("stranger", "read_page", {
    page_id: pageId,
    source_id: "pareto-quadrant",
    include_content: false,
    comments: "none",
  });
  assert.equal(externalRead.status, 200, JSON.stringify(externalRead.body));
  assert.equal(externalRead.body.source.text, MODULE_V1);
  // Provenance IDs travel in the synced sources document, while the upstream
  // Project itself stays inaccessible to direct-grant readers.
  assert.equal(externalRead.body.source.upstream.from, projectId);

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

  // The Page still tracks its original upstream after local tailoring.
  const refreshed = await w.call("member", "read_page", { page_id: pageId, sources: true });
  assert.equal(refreshed.body.project_sources[0].source_revision, "2");
  assert.equal(refreshed.body.sources[0].upstream.revision, "1");

  // Upgrading a tailored source without replace_modified: true is refused with 409 modified_source
  // on Pass 1, before any R2 write.
  const putsBeforeGuard = bucket.calls.filter(([op]) => op === "put").length;
  const guarded = await w.call("member", "edit_page", {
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
  assert.equal(guarded.status, 409, JSON.stringify(guarded.body));
  assert.equal(guarded.body.code, "modified_source");
  assert.equal(guarded.body.source_id, "pareto-quadrant");
  assert.equal(guarded.body.source_revision, "2");
  assert.equal(typeof guarded.body.current_asset_id, "string");
  assert.equal(guarded.body.upstream.modified, true);
  assert.equal(
    bucket.calls.filter(([op]) => op === "put").length,
    putsBeforeGuard,
    "no R2 writes when modified_source refuses",
  );

  // Explicit upgrade with replace_modified: true pulls v2, keeps local name ("Inkling Pareto"), and resets modified: false.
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
        replace_modified: true,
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

test("mixed batch combines source_from, asset_from, and inline text; invalid ordinary asset fails before copying", async (t) => {
  const { w, bucket } = await setup(t);
  const libPage = (await w.call("owner", "create_page", { title: "Lib", nonce: w.key() })).body
    .page_id;
  const dstPage = (await w.call("owner", "create_page", { title: "Dst", nonce: w.key() })).body
    .page_id;
  const libRev = await readRev(w, "owner", { page_id: libPage });
  const dstRev = await readRev(w, "owner", { page_id: dstPage });

  // Store a Parquet dataset and a JS source on libPage.
  const storedParquet = await persistPageAsset(bucket, {
    pageId: libPage,
    bytes: parquet,
    contentTypes: [PARQUET_MEDIA_TYPE],
    expect: { content_type: PARQUET_MEDIA_TYPE },
  });
  assert.equal(
    (
      await w.call("owner", "edit_page", {
        page_id: libPage,
        revision: libRev,
        nonce: w.key(),
        operations: [
          {
            op: "set_source",
            source_id: "mod",
            name: "Mod",
            text: MODULE_V1,
            media_type: "text/javascript",
          },
          {
            op: "set_source",
            source_id: "data",
            name: "Data",
            asset_id: storedParquet.asset.asset_id,
          },
        ],
      })
    ).status,
    200,
  );

  // Predictably invalid mixed batch (missing ordinary asset_id + valid source_from)
  // fails before any bytes are copied to dstPage.
  const dstPutsBefore = bucket.calls.filter(
    ([op, key]) => op === "put" && key.includes(dstPage),
  ).length;
  const badMixed = await w.call("owner", "edit_page", {
    page_id: dstPage,
    revision: dstRev,
    nonce: w.key(),
    operations: [
      { op: "set_source", source_id: "mod", source_from: { page_id: libPage, source_id: "mod" } },
      { op: "set_source", source_id: "missing", asset_id: absentAssetId },
    ],
  });
  assert.equal(badMixed.status, 404, JSON.stringify(badMixed.body));
  assert.equal(badMixed.body.code, "dataset_not_found");
  assert.equal(
    bucket.calls.filter(([op, key]) => op === "put" && key.includes(dstPage)).length,
    dstPutsBefore,
    "no R2 writes to dstPage when an ordinary asset in the batch is missing",
  );

  // Valid 3-pass mixed batch: source_from + asset_from (Parquet) + inline text.
  const mixed = await w.call("owner", "edit_page", {
    page_id: dstPage,
    revision: dstRev,
    nonce: w.key(),
    operations: [
      { op: "set_source", source_id: "mod", source_from: { page_id: libPage, source_id: "mod" } },
      {
        op: "set_source",
        source_id: "data",
        name: "Daily",
        asset_id: storedParquet.asset.asset_id,
        asset_from: libPage,
      },
      {
        op: "set_source",
        source_id: "local-css",
        name: "Local CSS",
        text: STYLE_V1,
        media_type: "text/css",
      },
    ],
  });
  assert.equal(mixed.status, 200, JSON.stringify(mixed.body));
  assert.equal(mixed.body.result.edits.length, 3);
  assert.equal(mixed.body.result.edits[0].upstream.from, libPage);
  assert.equal(mixed.body.result.edits[1].upstream, undefined);
  assert.equal(mixed.body.result.edits[2].upstream, undefined);
});

test("page_id source_from hides unreadable vs absent Pages and refuses image byte collisions with 400", async (t) => {
  const { w, bucket } = await setup(t);
  const ownerPage = (await w.call("owner", "create_page", { title: "Private", nonce: w.key() }))
    .body.page_id;
  const strangerPage = (await w.call("stranger", "create_page", { title: "S", nonce: w.key() }))
    .body.page_id;
  const ownerRev = await readRev(w, "owner", { page_id: ownerPage });
  const strangerRev = await readRev(w, "stranger", { page_id: strangerPage });

  // Store PNG bytes as an application/octet-stream source on ownerPage.
  const storedBin = await persistPageAsset(bucket, {
    pageId: ownerPage,
    bytes: png,
    contentTypes: ["application/octet-stream"],
    expect: { content_type: "application/octet-stream" },
  });
  assert.equal(
    (
      await w.call("owner", "edit_page", {
        page_id: ownerPage,
        revision: ownerRev,
        nonce: w.key(),
        operations: [
          { op: "set_source", source_id: "bin", name: "Bin", asset_id: storedBin.asset.asset_id },
        ],
      })
    ).status,
    200,
  );

  // Unreadable Page vs. absent Page return identical 403 source_not_readable,
  // even when naming a nonexistent source_id on the unreadable Page.
  const unreadable = await w.call("stranger", "edit_page", {
    page_id: strangerPage,
    revision: strangerRev,
    nonce: w.key(),
    operations: [
      { op: "set_source", source_id: "x", source_from: { page_id: ownerPage, source_id: "nope" } },
    ],
  });
  const absent = await w.call("stranger", "edit_page", {
    page_id: strangerPage,
    revision: strangerRev,
    nonce: w.key(),
    operations: [
      { op: "set_source", source_id: "x", source_from: { page_id: absentPage, source_id: "nope" } },
    ],
  });
  assert.equal(unreadable.status, 403);
  assert.equal(absent.status, 403);
  assert.deepEqual(unreadable.body, absent.body);
  assert.equal(unreadable.body.code, "source_not_readable");

  // Destination Page already stores the exact same PNG bytes as image/png -> 400 invalid_source (not 500).
  const dstPage = (await w.call("owner", "create_page", { title: "Dst", nonce: w.key() })).body
    .page_id;
  const dstRev = await readRev(w, "owner", { page_id: dstPage });
  await bucket.put(imageAssetKey(dstPage, storedBin.asset.asset_id), png, {
    httpMetadata: { contentType: "image/png" },
    customMetadata: { width: "3", height: "2" },
  });
  const collision = await w.call("owner", "edit_page", {
    page_id: dstPage,
    revision: dstRev,
    nonce: w.key(),
    operations: [
      { op: "set_source", source_id: "bin", source_from: { page_id: ownerPage, source_id: "bin" } },
    ],
  });
  assert.equal(collision.status, 400, JSON.stringify(collision.body));
  assert.equal(collision.body.code, "invalid_source");
});

test("a copied derived source brings its rows alone: not its input, not its definition", async (t) => {
  const { w, bucket } = await setup(t);
  const [from, to] = [(await w.createPage()).body.page_id, (await w.createPage()).body.page_id];
  const { asset } = await persistPageAsset(bucket, { pageId: from, bytes: parquet });
  const edit = async (page_id, operations) =>
    w.call("owner", "edit_page", {
      page_id,
      revision: await readRev(w, "owner", { page_id }),
      nonce: w.key(),
      operations: operations.map((operation) => ({ op: "set_source", ...operation })),
    });
  const source = async (page_id, source_id) =>
    (await w.call("owner", "read_page", { page_id, source_id })).body.source;
  const made = await edit(from, [
    { source_id: "events", asset_id: asset.asset_id },
    { source_id: "days", derive: { from: "events", select: ["day"] } },
  ]);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const days = await source(from, "days");

  const copy = { source_id: "days", source_from: { page_id: from, source_id: "days" } };
  const copied = await edit(to, [copy]);
  assert.equal(copied.status, 200, JSON.stringify(copied.body));
  const landed = await source(to, "days");
  assert.equal(landed.asset_id, days.asset_id);
  assert.equal(landed.derive, undefined);
  assert.equal(landed.upstream.source_id, "days");
  assert.equal(bucket.objects.has(imageAssetKey(to, asset.asset_id)), false);

  // A definition reads its own Page only: it can't name another Page's input.
  const reach = await edit(to, [{ source_id: "all", derive: { from: "events", first: 1 } }]);
  assert.equal(reach.status, 400);
  assert.match(reach.body.error, /isn't a source on this Page/);

  // With no current result there is nothing to copy, except a pinned one.
  await edit(from, [{ op: "delete_source", source_id: "events", source_revision: "1" }]);
  const next = { ...copy, source_revision: "1" };
  const refused = await edit(to, [next]);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "source_unavailable");
  const pinned = { ...next, source_from: { ...copy.source_from, revision: "1" } };
  assert.equal((await edit(to, [pinned])).status, 200);
});
