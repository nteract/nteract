import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.mjs";
import { SEARCH_BUILDER_VERSION, pageSearchSections } from "../model/search-sections.mjs";
import {
  SEARCH_PUSH_KEY,
  aheadRecord,
  nextPushState,
  planPush,
  planSync,
  pushKeys,
  pushRevisions,
  pushSnapshot,
  removedRecipients,
  rowsForMissing,
  searchPushRecord,
  searchRecipients,
  settledRecord,
  syncPending,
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

const owner = { principal: "user:o", source: "owned" };
const viewer = { principal: "user:v", source: "shared" };
const record = (held, revision = 2) => ({ revision, snapshot: "s2", heads: ["h2"], held });

test("SEARCH_PUSH_KEY names the host record", () => {
  assert.equal(SEARCH_PUSH_KEY, "host/search-push");
});

test("planSync pushes to recipients not at the revision and removes the rest of held", () => {
  assert.deepEqual(planSync(null, { recipients: [owner, viewer], revision: 1, built: true }), {
    pushes: [owner, viewer],
    removals: [],
  });
  const held = record({ "user:o": 2, "user:v": 1, "user:x": 2, "user:y": 0 });
  assert.deepEqual(planSync(held, { recipients: [owner, viewer], revision: 2, built: true }), {
    pushes: [viewer],
    removals: ["user:x", "user:y"],
  });
  // A changed content's revision pushes to everyone.
  assert.deepEqual(
    planSync(held, { recipients: [owner, viewer], revision: 3, built: true }).pushes,
    [owner, viewer],
  );
  // Nothing built (no document, or a Page that is not active): removals only.
  assert.deepEqual(planSync(held, { recipients: [], revision: null, built: false }), {
    pushes: [],
    removals: ["user:o", "user:v", "user:x", "user:y"],
  });
  assert.deepEqual(planSync(null, { recipients: [owner], revision: null, built: false }), {
    pushes: [],
    removals: [],
  });
});

test("syncPending: no record, moved heads, a recipient behind, or a principal to remove", () => {
  const settled = record({ "user:o": 2, "user:v": 2 });
  const recipients = [owner, viewer];
  assert.equal(syncPending(null, { heads: null, recipients }), true);
  assert.equal(syncPending(settled, { heads: ["h2"], recipients }), false);
  assert.equal(syncPending(settled, { heads: null, recipients }), false, "no document");
  assert.equal(syncPending(settled, { heads: ["h3"], recipients }), true);
  assert.equal(syncPending(settled, { heads: ["h2"], recipients: [owner] }), true);
  assert.equal(
    syncPending(record({ "user:o": 2, "user:v": 0 }), { heads: ["h2"], recipients }),
    true,
  );
  assert.equal(
    syncPending(record({ "user:o": 2 }), { heads: ["h2"], recipients }),
    true,
    "a new recipient",
  );
  assert.equal(
    syncPending({ ...settled, heads: ["b", "a"] }, { heads: ["a", "b"], recipients }),
    false,
    "heads compare in any order",
  );
});

test("aheadRecord takes the built state and holds 0 for new push targets", () => {
  const state = { revision: 3, snapshot: "s3" };
  const before = record({ "user:o": 2, "user:x": 2 });
  assert.deepEqual(aheadRecord(before, { state, heads: ["h3"], pushes: [owner, viewer] }), {
    revision: 3,
    snapshot: "s3",
    heads: ["h3"],
    held: { "user:o": 2, "user:x": 2, "user:v": 0 },
  });
  assert.deepEqual(aheadRecord(null, { state, heads: ["h3"], pushes: [owner] }), {
    revision: 3,
    snapshot: "s3",
    heads: ["h3"],
    held: { "user:o": 0 },
  });
  // Nothing built, or nothing new: the same record, nothing to store.
  assert.equal(aheadRecord(before, { state: null, heads: undefined, pushes: [] }), before);
  assert.equal(
    aheadRecord(before, { state: { revision: 2, snapshot: "s2" }, heads: ["h2"], pushes: [owner] }),
    before,
  );
  // Heads move on an edit that leaves the snapshot alone.
  assert.deepEqual(
    aheadRecord(before, { state: { revision: 2, snapshot: "s2" }, heads: ["h4"], pushes: [] })
      .heads,
    ["h4"],
  );
});

test("settledRecord holds acknowledged pushes at the revision and drops acknowledged removals", () => {
  const ahead = record({ "user:o": 1, "user:v": 0, "user:x": 2 });
  assert.deepEqual(settledRecord(ahead, { pushed: ["user:o", "user:v"], removed: ["user:x"] }), {
    ...ahead,
    held: { "user:o": 2, "user:v": 2 },
  });
  assert.equal(settledRecord(ahead, { pushed: [], removed: [] }), ahead);
  assert.deepEqual(ahead.held, { "user:o": 1, "user:v": 0, "user:x": 2 }, "not mutated");
});

test("searchPushRecord reads absence as null and refuses a malformed record", () => {
  assert.equal(searchPushRecord(undefined), null);
  const valid = record({ "user:o": 0 });
  assert.equal(searchPushRecord(valid), valid);
  assert.equal(searchPushRecord({ ...valid, heads: null }).heads, null);
  for (const bad of [
    { ...valid, revision: 0 },
    { ...valid, snapshot: null },
    { ...valid, held: { "user:o": -1 } },
    { ...valid, held: null },
    "record",
  ])
    assert.throws(() => searchPushRecord(bad), /malformed/);
});
