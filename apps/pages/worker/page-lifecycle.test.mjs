import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { pageState } from "./access.ts";
import { operationKey } from "./mutations.ts";
import { runTable } from "../shared/machine-test.ts";
import { pageLifecycle, pageLifecycleSpec } from "./page-lifecycle.ts";
import { pageId } from "./trash-fixture.mjs";
import { SEARCH_PUSH_KEY } from "./search-push.ts";
import {
  boot,
  call,
  creationIntent,
  drive,
  host,
  readState,
  rowLabel,
  lostSuccess,
  reach,
  scenario,
  settle,
  suite,
  walk,
} from "./page-lifecycle-drive.mjs";

test("the page-lifecycle machine passes its table", async (t) => {
  const { table } = await suite(t);
  const summary = await runTable(pageLifecycle, table);
  assert.equal(summary.rows, table.rows.length);
});

test("the page-lifecycle table covers every pair and case and drives the Page host", async (t) => {
  const s = await suite(t);
  const summary = await runTable(pageLifecycleSpec, s.table, {
    drive: async (state, event) => (await drive(s, state, event)).result,
  });
  assert.deepEqual(summary, { rows: s.table.rows.length, pairs: 45, unreachable: 27, cases: 42 });
});

test("a request or tombstone in a pending phase settles it first, then runs as in the settled state", async (t) => {
  const s = await suite(t);
  let checked = 0;
  for (const settle of s.table.rows.filter((row) => row.event.type === "commitOk")) {
    for (const type of ["trash", "restore", "purgePreview", "purgeConfirm", "tombstone"]) {
      // A preview token for a trashed Page comes from a preview, which settles.
      if (type === "purgeConfirm" && settle.expect.state.name === "trashed") continue;
      const row = s.table.rows.find(
        (candidate) =>
          candidate.event.type === type &&
          candidate.event.key !== "recorded" &&
          !candidate.event.children &&
          isDeepStrictEqual(candidate.state, settle.expect.state),
      );
      if (!row) continue;
      const { result } = await drive(s, settle.state, row.event);
      const { rejected: _rejected, ...expect } = row.expect;
      assert.deepEqual(
        result,
        { ...expect, effects: [...settle.expect.effects, ...row.expect.effects] },
        `${rowLabel(settle)} then ${rowLabel(row)}`,
      );
      checked++;
    }
  }
  assert.equal(checked, 12);
});

test("a creation replay after Trash keeps the trashed record", async (t) => {
  const s = await suite(t);
  const h = await host(s);
  await walk(h, 1);
  // A creation whose flush failed leaves its intent beside the record.
  await h.f.storage.put("host/creation", creationIntent(h));
  const replay = await call(h, "owner", "/internal/create", {
    page_id: pageId,
    title: "Launch plan",
  });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.deepEqual(readState(h), { name: "trashed", revision: 1 });
  assert.equal(pageState(await h.f.storage.get("host/document")), "trashed");
  assert.equal(h.f.storage.values.has("host/creation"), false);
});

test("a boot logs a creation intent that disagrees with the installed record and keeps the record", async (t) => {
  const s = await suite(t);
  const h = await host(s);
  const event = {
    type: "boot",
    record: { state: "active", revision: 2 },
    creation: { state: "active", revision: 0 },
  };
  await reach(h, { name: "active", revision: 2, intent: true }, event);
  const warn = t.mock.method(console, "warn", () => {});
  await boot(h, event);
  const lines = warn.mock.calls
    .map((call) => call.arguments[0])
    .filter((line) => typeof line === "string" && line.includes("page.creation_intent_conflict"));
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), {
    service: "nteract-pages-native",
    event: "page.creation_intent_conflict",
    page_id: pageId,
    fields: ["lifecycleRevision", "acl"],
    timestamp: new Date().toISOString(),
  });
  // Field names only: no principal, role or revision value.
  assert.doesNotMatch(lines[0], /member-user|editor|"revision"/);
  assert.deepEqual(readState(h), { name: "active", revision: 2 });
});

/** Keys whose durable values differ between two snapshots. */
function differences(actual, expected) {
  const found = [];
  for (const part of ["page", "owner", "member"]) {
    const a = new Map(actual[part]);
    const b = new Map(expected[part]);
    for (const key of new Set([...a.keys(), ...b.keys()]))
      if (!isDeepStrictEqual(a.get(key), b.get(key))) found.push(`${part} ${key}`);
  }
  if (!isDeepStrictEqual(actual.documents, expected.documents)) found.push("documents");
  for (const table of ["page", "access"])
    if (!isDeepStrictEqual(actual.index[table], expected.index[table]))
      found.push(`index ${table}`);
  return found;
}

/** Where a replayed run may differ from its uncut reference, and why:
 * - prune: a receipt landed but its prune did not. The store holds one
 *   receipt over the limit until the next receipt write prunes it, and the
 *   receipt horizon the prune raises first stays where it was.
 * - revisionTable: a stale-revision refusal names the live revisions. Their
 *   heads come from an edit with its own actor in each run, and a restart
 *   can lose that edit, so the handle records differ; the lifecycle never
 *   reads them. */
function allowance(key) {
  if (key.startsWith("page host/lifecycle/seed-") || key === "page host/receipt-horizon")
    return "prune";
  if (key.startsWith("page host/revision/")) return "revisionTable";
  return undefined;
}

/** Problems with one cut run. Every run must restart, keep every success it
 * reported, never boot below the revision it started from, and keep active
 * and trashed records with their documents. A run restarted from written
 * storage must also replay to its reference exactly, apart from the
 * allowances above. */
function judge(run, reference, row, tally) {
  const problems = [];
  if (run.restart) return [`restart failed: ${run.restart}`];
  const lost = lostSuccess(run);
  if (lost) problems.push(`reported success lost: ${lost}`);
  const pending = ["trashing", "restoring", "purging"].includes(row.state.name);
  const floor = pending ? row.state.revision - 1 : (row.state.revision ?? 0);
  if ((run.booted.revision ?? 0) < floor) problems.push("the lifecycle revision fell back");
  const absent = row.event.type === "tombstone" && row.state.name === "trashed";
  if (!absent && ["active", "trashed"].includes(run.booted.name) && !run.document)
    problems.push(`a ${run.booted.name} record without its document`);
  if (run.view !== "written") return problems;
  const reasons = new Set();
  for (const key of differences(run.final, reference.final)) {
    const reason = allowance(key);
    if (reason) reasons.add(reason);
    else problems.push(`replay differs at ${key}`);
  }
  for (const reason of reasons) tally[reason] = (tally[reason] ?? 0) + 1;
  return problems;
}

/** Inconsistencies the cuts find in the current host. */
const CUT_INCONSISTENCIES = [];

/** Each of `rows`, uncut and then cut at every mutation it makes, judged
 * against its uncut reference: the problems found, the allowances taken,
 * and how many cuts and runs that was. */
async function cutEveryMutation(s, rows, { setup } = {}) {
  const found = new Set();
  const tally = {};
  let cuts = 0;
  let runs = 0;
  for (const row of rows) {
    if (row.event.type === "commitFailed") continue;
    // A tombstone means an earlier build deleted the trashed Page's document.
    const documentAbsent = row.event.type === "tombstone" && row.state.name === "trashed";
    const modes = row.event.type === "boot" ? ["crash"] : ["crash", "retry"];
    for (const view of ["written", "synced"])
      for (const mode of modes) {
        const reference = await scenario(s, row, { view, mode, documentAbsent, setup });
        for (const problem of judge(reference, reference, row, {}))
          found.add(`${rowLabel(row)} uncut: ${problem}`);
        if (view === "written" && mode === "crash") cuts += reference.mutations.length * 2;
        for (let index = 0; index < reference.mutations.length; index++)
          for (const outcome of ["before", "after"]) {
            runs++;
            const run = await scenario(s, row, {
              cut: { index, outcome },
              view,
              mode,
              documentAbsent,
              setup,
            });
            for (const problem of judge(run, reference, row, tally))
              found.add(`${rowLabel(row)}: ${problem}`);
          }
      }
  }
  return { found: [...found].sort(), tally, cuts, runs };
}

test("every mutation the lifecycle makes can reject before or after it applies, and restart then replay converges", async (t) => {
  // Without search: the cut points and allowances are the lifecycle's own.
  const s = await suite(t);
  const { found, tally, cuts, runs } = await cutEveryMutation(s, s.table.rows);
  assert.deepEqual(found, CUT_INCONSISTENCIES);
  assert.deepEqual(
    { cuts, runs, ...tally },
    {
      // A restore commits the title and its delivery mark in the record
      // and receipt write. Every cut converges on the same title and listings.
      // Trash also converges when D1 or its acknowledgment fails.
      cuts: 296,
      runs: 1128,
      prune: 66,
      revisionTable: 9,
    },
  );
});

test("with search on, the default, every purge mutation can reject and restart then replay converges", async (t) => {
  // Both readers' indexes may hold the Page: its search push record names
  // them, so each Catalog's removal and the record's delete are cut points
  // on the purge path.
  const s = await suite(t, { search: true });
  const setup = async (h) => {
    await h.f.storage.put(SEARCH_PUSH_KEY, {
      revision: 1,
      snapshot: "seeded",
      contentUpdatedAt: null,
      heads: null,
      held: { [h.f.owner]: 0, [h.f.member]: 0 },
    });
  };
  const purgePath = s.table.rows.filter(
    (row) => ["purging", "deleting"].includes(row.state.name) || row.event.type === "purgeConfirm",
  );
  const { found, runs } = await cutEveryMutation(s, purgePath, { setup });
  assert.deepEqual(found, CUT_INCONSISTENCIES);
  assert.ok(runs > 0);
  // A purge that finishes sends both removals and drops the record.
  const purge = purgePath.find(
    (row) => row.state.name === "trashed" && row.case === "preview-valid",
  );
  const reference = await scenario(s, purge, { setup });
  assert.ok(reference.mutations.includes("delete host/search-push"), reference.mutations.join());
  assert.equal(new Map(reference.final.page).has("host/search-push"), false);
});

test("a purge of a Page with live tables adds the alarm and one delete a table, and any cut still tells them", async (t) => {
  const s = await suite(t);
  const tables = ["a", "b"].map((digit) => `tbl_${digit.repeat(32)}`);
  let told = [];
  const setup = async (h) => {
    told = [];
    for (const id of tables) h.f.storage.values.set(`host/table/${id}`, { at: 0 });
    await h.f.storage.sync();
    h.f.storage.setAlarm = (at) =>
      h.cuts.mutate("alarm", "", async () => void h.f.storage.values.set("test/alarm", at));
    h.f.env.TABLES = {
      getByName: (id) => ({
        fetch: async (request) => {
          const { pathname } = new URL(request.url);
          const { page_id } = await request.json();
          if (pathname === "/internal/table/leaving")
            return Response.json({ on: true, goes: true, title: "T", pages: 1 });
          told.push([id, pathname, page_id]);
          return Response.json({ ok: true });
        },
      }),
    };
  };
  const purge = s.table.rows.find(
    (row) => row.state.name === "trashed" && row.case === "preview-valid",
  );
  const bare = await scenario(s, purge);
  const held = await scenario(s, purge, { setup });
  assert.deepEqual(
    told.slice(0, 2),
    tables.map((id) => [id, "/internal/table/page-gone", pageId]),
  );
  // Exactly these writes are new. The alarm comes before the deleted record, and
  // a table's key goes only after the record is stored.
  const added = ["alarm", ...tables.map((id) => `delete host/table/${id}`)];
  assert.deepEqual(
    held.mutations.filter((name) => !added.includes(name)),
    bare.mutations,
  );
  const record = held.mutations.findIndex((name) => name.includes("host/document"));
  assert.deepEqual(
    [held.mutations.indexOf(added[0]) < record, held.mutations.indexOf(added[1]) > record],
    [true, true],
  );
  const { found } = await cutEveryMutation(s, [purge], { setup });
  assert.deepEqual(found, CUT_INCONSISTENCIES);
});

test("a tombstone whose write or sync rejected repeats its barrier on retry, so a restart boots the deletion", async (t) => {
  const s = await suite(t);
  const row = s.table.rows.find((r) => r.state.name === "trashed" && r.event.type === "tombstone");
  const options = { view: "synced", mode: "retry", documentAbsent: true };
  const reference = await scenario(s, row, options);
  // Dropping the document first forgets its stored times and card hash; the
  // document is already gone, so nothing they describe can come back.
  const record = reference.mutations.indexOf("put host/document");
  assert.deepEqual(reference.mutations.slice(0, record + 2), [
    "delete host/activity-epoch",
    "delete host/content-activity",
    "delete host/title-projection",
    "delete host/title-projection/pending",
    "delete host/card",
    "delete host/card-due",
    "put host/document",
    "sync",
  ]);
  // The record write rejects before it lands; then the sync itself fails.
  for (const index of [record, record + 1]) {
    const run = await scenario(s, row, { ...options, cut: { index, outcome: "before" } });
    assert.equal(run.status, 500);
    assert.equal(run.retried, 200);
    assert.deepEqual(run.told.at(-1), { state: "deleted" });
    assert.deepEqual(run.booted, { name: "deleting", revision: 2 });
    assert.equal(run.document, false);
  }
});

test("a trashed Page retries D1 retirement on boot and remembers the acknowledged index epoch", async (t) => {
  const s = await suite(t);
  const h = await host(s);
  await walk(h, 0);
  // Leave the host with an old build's durable Trash record and no D1
  // acknowledgment. A lifecycle cut after the combined put has exactly this shape.
  const ackKey = "host/index/trashed-revision";
  h.trace.start({ crash: (effect) => effect.type === "refreshAccess" });
  const moved = await h.f.catalogCall("owner", "delete_page", {
    page_id: pageId,
    nonce: "trash-index",
  });
  h.trace.stop();
  assert.ok(moved.status >= 500);
  const row = () =>
    h.db.rows(
      "SELECT state, lifecycle_revision FROM pages_catalog_pages WHERE page_id = ?",
      pageId,
    )[0];
  assert.deepEqual(row(), { state: "active", lifecycle_revision: 0 });

  // A failed projection leaves the Page bootable and the retry still owed.
  const batch = t.mock.method(h.db, "batch", () =>
    Promise.reject(Error("D1 unavailable during retirement")),
  );
  await boot(h, { type: "boot" }, { check: false });
  assert.equal(await h.f.storage.get(ackKey), undefined);
  batch.mock.restore();
  // The D1 projection can recover even if the document repository cannot.
  const restarting = h.f.build(await h.f.storage.get("host/document"));
  restarting.initializeRepo = async () => {
    throw Error("repository unavailable");
  };
  await assert.rejects(restarting.bootHost(), /repository unavailable/);
  assert.deepEqual(row(), { state: "trashed", lifecycle_revision: 1 });
  assert.deepEqual(await h.f.storage.get(ackKey), { epoch: "lifecycle-drive", revision: 1 });
  const writes = t.mock.method(h.db, "batch");
  await boot(h, { type: "boot" }, { check: false });
  assert.equal(writes.mock.callCount(), 0, "the acknowledged revision needs no D1 rewrite");
  h.f.env.PAGES_CATALOG_INDEX = "rebuilt";
  await boot(h, { type: "boot" }, { check: false });
  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual(await h.f.storage.get(ackKey), { epoch: "rebuilt", revision: 1 });
});

/** Owner Trash, a member listing while it is trashed, then a restore through
 * the owner's Catalog. `interrupt` makes the restore's process die after its
 * record and receipt are durable and before it projects its title; the Page
 * then restarts and the client repeats the restore exactly. */
async function restoreDiscovery(t, { interrupt }) {
  const s = await suite(t);
  const h = await host(s);
  await walk(h, 0);
  const { f } = h;
  const listed = async () => {
    const response = await f.catalogCall("member", "list_pages");
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.pages.some((page) => page.page_id === pageId);
  };
  assert.equal(await listed(), true, "the member lists the active Page");
  const trashed = await f.catalogCall("owner", "delete_page", {
    page_id: pageId,
    revision: await f.revision(),
    nonce: "discovery-trash",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await settle(h);
  assert.equal(await listed(), false, "the member's listing drops the trashed Page");
  const restore = { page_id: pageId, nonce: "discovery-restore" };
  if (interrupt) {
    h.trace.start({ crash: (effect) => effect.type === "refreshAccess" });
    const failed = await f.catalogCall("owner", "restore_page", restore);
    h.trace.stop();
    assert.ok(failed.status >= 500, JSON.stringify(failed.body));
    const record = await f.storage.get("host/document");
    assert.equal(pageState(record), "active", "the restored record is durable");
    const receipt = await operationKey(restore, { principal: f.owner }, "lifecycle");
    assert.ok(
      f.storage.values.has(`host/lifecycle/${receipt.slice("host/operation/".length)}`),
      "its receipt is durable",
    );
    assert.equal(await f.storage.get("host/title-projection/pending"), true);
    const contentTime = new Date(Date.now() - 60_000).toISOString();
    await f.storage.put("host/content-activity", { content_updated_at: contentTime });
    await boot(h, { type: "boot" }, { check: false });
    await settle(h);
    const listing = await f.catalogOf(f.member).storage.get(`shared/${pageId}`);
    assert.equal(
      listing.content_updated_at,
      contentTime,
      "recovery carries the Page's last content edit",
    );
    assert.equal(await listed(), true, "boot delivers the title before the owner retries");
    assert.equal(await f.storage.get("host/title-projection/pending"), undefined);
  }
  const restored = await f.catalogCall("owner", "restore_page", restore);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  await settle(h);
  return listed();
}

test("a member finds a restored Page", async (t) => {
  assert.equal(await restoreDiscovery(t, { interrupt: false }), true);
});

test("a member finds a restored Page after a restart interrupted its title projection", async (t) => {
  assert.equal(await restoreDiscovery(t, { interrupt: true }), true);
});

for (const recovery of [
  "exact retry",
  "fresh nonce",
  "Catalog reconciliation",
  "member Catalog check",
]) {
  test(`a failed member title delivery resumes on ${recovery}`, async (t) => {
    const h = await host(await suite(t));
    await walk(h, 0);
    const { f } = h;
    const trash = await f.catalogCall("owner", "delete_page", {
      page_id: pageId,
      nonce: "retry-delivery-trash",
    });
    assert.equal(trash.status, 200);
    await settle(h);
    const listed = await f.catalogCall("member", "list_pages");
    assert.equal(
      listed.body.pages.some((row) => row.page_id === pageId),
      false,
    );
    const contentTime = new Date(Date.now() - 60_000).toISOString();
    await f.storage.put("host/content-activity", { content_updated_at: contentTime });
    const member = f.catalogOf(f.member).catalog;
    const send = member.fetch.bind(member);
    const refused = t.mock.method(member, "fetch", (request) =>
      new URL(request.url).pathname === "/internal/projection"
        ? Promise.resolve(new Response(null, { status: 503 }))
        : send(request),
    );
    const restore = { page_id: pageId, nonce: "retry-delivery-restore" };
    f.network.lost = 1;
    const lost = await f.catalogCall("owner", "restore_page", restore);
    assert.equal(lost.status, 500);
    await settle(h);
    assert.equal(pageState(f.page.metadata), "active");
    assert.equal(await f.storage.get("host/title-projection/pending"), true);
    const original = await f.storage.get("host/title-projection");
    refused.mock.restore();
    let retry;
    if (recovery === "Catalog reconciliation")
      retry = await f.page.fetch(new Request("https://pages.internal/internal/lifecycle-state"));
    else if (recovery === "member Catalog check")
      retry = await f.pageCall("member", "/internal/catalog");
    else
      retry = await f.catalogCall(
        "owner",
        "restore_page",
        recovery === "fresh nonce" ? { ...restore, nonce: "retry-delivery-fresh" } : restore,
      );
    assert.equal(retry.status, 200);
    if (recovery === "member Catalog check")
      assert.equal(
        retry.body.content_updated_at,
        contentTime,
        "the check agrees with the relisted row",
      );
    await settle(h);
    assert.deepEqual(await f.storage.get("host/title-projection"), original);
    assert.equal(await f.storage.get("host/title-projection/pending"), undefined);
    const listing = await f.catalogOf(f.member).storage.get(`shared/${pageId}`);
    assert.equal(listing.content_updated_at, contentTime);
    const healed = await f.catalogCall("member", "list_pages");
    assert.equal(
      healed.body.pages.some((row) => row.page_id === pageId),
      true,
    );
  });
}

// The browser counts this answer as the Page being in Trash
// (viewer/trash.ts inTrash), so a second Move to Trash clears its copy.
test("the owner moving a Page already in Trash gets the receipt the first move did", async (t) => {
  const s = await suite(t);
  const h = await host(s);
  await walk(h, 0);
  const { f } = h;
  const trash = (nonce) =>
    f.catalogCall("owner", "delete_page", { page_id: pageId, expected_principal: f.owner, nonce });
  const first = await trash("first-trash");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.state, "trashed");
  assert.equal(first.body.trashed, true);
  await settle(h);
  const again = await trash("second-trash");
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(again.body, first.body);
  assert.deepEqual(readState(h), { name: "trashed", revision: 1 });
});
