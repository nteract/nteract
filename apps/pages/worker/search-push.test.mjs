import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.mjs";
import { SEARCH_BUILDER_VERSION, pageSearchSections } from "../model/search-sections.mjs";
import {
  nextPushState,
  planPush,
  pushKeys,
  pushRevisions,
  pushSnapshot,
  removedRecipients,
  rowsForMissing,
  searchRecipients,
} from "./search-push.mjs";

const pageId = "00000001-0000-4000-8000-000000000000";
const contentUpdatedAt = "2026-11-01T00:00:00.000Z";

async function inputs(t, markdown) {
  const doc = A.change(A.from(createPageData({ pageId, title: "Push" })), (draft) =>
    initializePage(draft, markdown),
  );
  t.after(() => A.free(doc));
  const { sections, truncated } = await pageSearchSections(doc);
  return {
    pageId,
    title: "Push",
    sections,
    truncated,
    contentUpdatedAt,
    aclRevision: 3,
    lifecycleRevision: 1,
    state: { revision: 4, snapshot: "s".repeat(64) },
  };
}

test("searchRecipients: the owner, then direct members with a reading role", () => {
  const metadata = {
    owner: "user:o",
    acl: {
      members: {
        "user:v": { role: "viewer", generation: 1 },
        "user:c": { role: "commenter", generation: 1 },
        "user:e": { role: "editor", generation: 1 },
        "user:x": { role: "none", generation: 1 },
        "user:o": { role: "editor", generation: 1 },
        // A row the host would not honour: no generation.
        "user:u": { role: "viewer" },
      },
    },
  };
  assert.deepEqual(searchRecipients(metadata), [
    { principal: "user:o", source: "owned" },
    { principal: "user:v", source: "shared" },
    { principal: "user:c", source: "shared" },
    { principal: "user:e", source: "shared" },
  ]);
  assert.deepEqual(searchRecipients({ owner: "user:o" }), [
    { principal: "user:o", source: "owned" },
  ]);
});

test("pushKeys makes repeated hashes unique by their repeat count", () => {
  const sections = ["a", "b", "a", "a", "b"].map((hash) => ({ hash }));
  assert.deepEqual(pushKeys(sections), ["a", "b", "a:1", "a:2", "b:1"]);
  // A repeat keeps its key when a section is added in front.
  assert.deepEqual(pushKeys([{ hash: "c" }, ...sections]).slice(1), pushKeys(sections));
});

test("planPush sends the order always and rows only outside `known`", async (t) => {
  const page = await inputs(t, "# One\n\nfirst\n\n# Two\n\nsecond");
  const full = planPush({ ...page, known: new Set() });
  assert.equal(full.page_id, pageId);
  assert.equal(full.content_updated_at, contentUpdatedAt);
  assert.equal(full.builder_version, SEARCH_BUILDER_VERSION);
  assert.equal(full.truncated, false);
  assert.equal(full.acl_revision, 3);
  assert.equal(full.lifecycle_revision, 1);
  assert.equal(full.revision, 4);
  assert.equal(full.snapshot, page.state.snapshot);
  assert.deepEqual(
    full.order,
    page.sections.map((section) => section.hash),
  );
  assert.deepEqual(full.rows[1], {
    key: page.sections[1].hash,
    anchor: "two",
    node_id: page.sections[1].node_id,
    heading: "Two",
    heading_path: [],
    text: "second",
  });
  const blind = planPush({ ...page, known: null });
  assert.deepEqual(blind.order, full.order);
  assert.deepEqual(blind.rows, []);
  const one = planPush({ ...page, known: new Set([full.order[0]]) });
  assert.deepEqual(
    one.rows.map((row) => row.key),
    [full.order[1]],
  );
  const followUp = rowsForMissing(page, [full.order[0]]);
  assert.deepEqual(followUp.order, full.order);
  assert.deepEqual(followUp.rows, [full.rows[0]]);
  assert.equal(followUp.revision, full.revision);
  assert.equal(followUp.snapshot, full.snapshot);
  assert.equal(planPush({ ...page, contentUpdatedAt: null, known: null }).content_updated_at, null);
});

test("pushSnapshot names the builder version, title and order", async (t) => {
  const page = await inputs(t, "# One\n\nfirst\n\n# Two\n\nsecond");
  const snapshot = await pushSnapshot(page);
  assert.match(snapshot, /^[0-9a-f]{64}$/);
  assert.equal(await pushSnapshot({ ...page, builderVersion: SEARCH_BUILDER_VERSION }), snapshot);
  for (const changed of [
    { ...page, title: "Other" },
    { ...page, sections: [...page.sections].reverse() },
    { ...page, builderVersion: SEARCH_BUILDER_VERSION + 1 },
    { ...page, truncated: true },
  ])
    assert.notEqual(await pushSnapshot(changed), snapshot);
});

test("nextPushState: first, same snapshot, changed snapshot", () => {
  const first = nextPushState(null, "a");
  assert.deepEqual(first, { revision: 1, snapshot: "a" });
  assert.equal(nextPushState(first, "a"), first);
  assert.deepEqual(nextPushState(first, "b"), { revision: 2, snapshot: "b" });
  // A change back to an earlier snapshot still moves forward.
  assert.deepEqual(nextPushState({ revision: 2, snapshot: "b" }, "a"), {
    revision: 3,
    snapshot: "a",
  });
});

test("removedRecipients names who loses the Page when access changes", () => {
  const previous = {
    owner: "user:o",
    acl: {
      members: {
        "user:a": { role: "viewer", generation: 1 },
        "user:b": { role: "editor", generation: 1 },
      },
    },
  };
  assert.deepEqual(removedRecipients(previous, previous), []);
  const next = {
    owner: "user:o",
    acl: {
      members: {
        "user:a": { role: "none", generation: 1 },
        "user:c": { role: "viewer", generation: 1 },
      },
    },
  };
  assert.deepEqual(removedRecipients(previous, next), ["user:a", "user:b"]);
  assert.deepEqual(removedRecipients(next, previous), ["user:c"]);
  // An ownership change removes the old owner too.
  assert.deepEqual(removedRecipients(previous, { ...previous, owner: "user:n" }), ["user:o"]);
});

test("a revoked direct share stops being a recipient while Project access remains", () => {
  // The Project still gives user:v a viewer role on this Page.
  const projectAccess = {
    id: "project:p",
    valid_until: Date.now() + 60_000,
    relations: { viewer: [{ id: "user:v" }] },
  };
  const shared = {
    owner: "user:o",
    acl: { members: { "user:v": { role: "editor", generation: 1 } } },
    projectAccess,
  };
  const revoked = { ...shared, acl: { members: { "user:v": { role: "none", generation: 1 } } } };
  assert.deepEqual(removedRecipients(shared, revoked), ["user:v"]);
  assert.deepEqual(searchRecipients(revoked), [{ principal: "user:o", source: "owned" }]);
  // Project access alone never makes a recipient.
  assert.deepEqual(searchRecipients({ owner: "user:o", projectAccess }), [
    { principal: "user:o", source: "owned" },
  ]);
});

test("trash removes the Page from every recipient and a restore brings them back", () => {
  const active = {
    owner: "user:o",
    acl: { members: { "user:a": { role: "viewer", generation: 1 } } },
  };
  const trashed = { ...active, deleted: true, trash: true };
  const purged = { ...trashed, purged: true };
  assert.deepEqual(searchRecipients(trashed), []);
  assert.deepEqual(searchRecipients(purged), []);
  assert.deepEqual(removedRecipients(active, trashed), ["user:o", "user:a"]);
  assert.deepEqual(removedRecipients(trashed, active), []);
  assert.deepEqual(
    searchRecipients(active).map((recipient) => recipient.principal),
    ["user:o", "user:a"],
  );
});

test("pushRevisions reads absent host revisions as zero", () => {
  assert.deepEqual(pushRevisions({ owner: "user:o" }), { aclRevision: 0, lifecycleRevision: 0 });
  assert.deepEqual(pushRevisions(undefined), { aclRevision: 0, lifecycleRevision: 0 });
  assert.deepEqual(pushRevisions({ acl: { revision: 4 }, lifecycleRevision: 2 }), {
    aclRevision: 4,
    lifecycleRevision: 2,
  });
});
