import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.mjs";
import { SEARCH_BUILDER_VERSION, pageSearchSections } from "../model/search-sections.mjs";
import {
  planPush,
  pushKeys,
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
  };
}

test("searchRecipients: the owner, then direct members with a reading role", () => {
  const metadata = {
    owner: "user:o",
    acl: {
      members: {
        "user:v": { role: "viewer" },
        "user:c": { role: "commenter" },
        "user:e": { role: "editor" },
        "user:x": { role: "none" },
        "user:o": { role: "editor" },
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
  const full = await planPush({ ...page, known: new Set() });
  assert.equal(full.page_id, pageId);
  assert.equal(full.content_updated_at, contentUpdatedAt);
  assert.equal(full.builder_version, SEARCH_BUILDER_VERSION);
  assert.equal(full.truncated, false);
  assert.equal(full.acl_revision, 3);
  assert.equal(full.lifecycle_revision, 1);
  assert.match(full.snapshot, /^[0-9a-f]{64}$/);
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
  const blind = await planPush({ ...page, known: null });
  assert.deepEqual(blind.order, full.order);
  assert.deepEqual(blind.rows, []);
  const one = await planPush({ ...page, known: new Set([full.order[0]]) });
  assert.deepEqual(
    one.rows.map((row) => row.key),
    [full.order[1]],
  );
  const followUp = await rowsForMissing(page, [full.order[0]]);
  assert.deepEqual(followUp.order, full.order);
  assert.deepEqual(followUp.rows, [full.rows[0]]);
  // Every push for the same title and order names the same snapshot; a new
  // title or order names another.
  assert.equal(blind.snapshot, full.snapshot);
  assert.equal(followUp.snapshot, full.snapshot);
  assert.notEqual(
    (await planPush({ ...page, title: "Other", known: null })).snapshot,
    full.snapshot,
  );
  const reordered = { ...page, sections: [...page.sections].reverse() };
  assert.notEqual((await planPush({ ...reordered, known: null })).snapshot, full.snapshot);
});

test("removedRecipients names who loses the Page when access changes", () => {
  const previous = {
    owner: "user:o",
    acl: { members: { "user:a": { role: "viewer" }, "user:b": { role: "editor" } } },
  };
  assert.deepEqual(removedRecipients(previous, previous), []);
  const next = {
    owner: "user:o",
    acl: { members: { "user:a": { role: "none" }, "user:c": { role: "viewer" } } },
  };
  assert.deepEqual(removedRecipients(previous, next), ["user:a", "user:b"]);
  assert.deepEqual(removedRecipients(next, previous), ["user:c"]);
  // An ownership change removes the old owner too.
  assert.deepEqual(removedRecipients(previous, { ...previous, owner: "user:n" }), ["user:o"]);
});
