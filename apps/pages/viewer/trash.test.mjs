import assert from "node:assert/strict";
import { test } from "node:test";
import "fake-indexeddb/auto";
import * as A from "@automerge/automerge";
import { MAX_PAGE_QUOTA as WORKER_MAX_PAGE_QUOTA } from "../worker/page-quota.ts";
import { createPageData, initializePage } from "../model/page.ts";
import {
  encodeSnapshot,
  listLocalRecoveries,
  readLocalPage,
  writeLocalPage,
} from "./local-pages.ts";
import { store as localCatalogStore } from "./local-catalog.ts";
import {
  MAX_PAGE_QUOTA,
  TRASH_CHECK_PAGES,
  TRASH_REQUESTS,
  checkTrashTables,
  confirmPurge,
  inTrash,
  listTrash,
  moveToTrashError,
  previewPurge,
  purgeOneTrashedPage,
  purgeSummary,
  restorePage,
  tableSummary,
  trashTables,
} from "./trash.ts";
import { TRASH_CHECK_PAGES as WORKER_TRASH_CHECK_PAGES } from "../worker/table-tools.ts";

const pageId = "33333333-3333-4333-8333-333333333333";
function recorder() {
  const calls = [];
  const tool = async (operation, args = {}) => {
    calls.push({ operation, args });
    if (operation === "list_pages") return { pages: [{ page_id: pageId, state: "trashed" }] };
    return { page_id: pageId };
  };
  return { calls, tool };
}

test("Trash operations send owner-guarded requests, each with a new nonce", async () => {
  const { calls, tool } = recorder();
  assert.deepEqual(await listTrash(tool), [{ page_id: pageId, state: "trashed" }]);
  await restorePage(tool, pageId, "user:owner");
  await previewPurge(tool, pageId, "user:owner");
  await confirmPurge(tool, { page_id: pageId, preview_token: "pp1.token" }, "user:owner");
  const restore = calls.find((call) => call.operation === "restore_page").args;
  assert.equal(restore.page_id, pageId);
  assert.equal(restore.expected_principal, "user:owner");
  assert.deepEqual(Object.keys(restore).sort(), ["expected_principal", "nonce", "page_id"]);
  assert.match(restore.nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const [preview, confirm] = calls.filter((call) => call.operation === "purge_page");
  assert.deepEqual(preview.args, {
    page_id: pageId,
    action: "preview",
    expected_principal: "user:owner",
  });
  assert.equal(confirm.args.action, "confirm");
  assert.equal(confirm.args.preview_token, "pp1.token");
  assert.notEqual(confirm.args.nonce, restore.nonce);
  assert.equal(
    calls.filter((call) => call.operation === "list_pages").length,
    1,
    "only the Trash listing reads the catalog",
  );
});

test("permanent deletion summary names comments, collaborators and invitations", () => {
  assert.deepEqual(
    purgeSummary({
      comment_count: 1,
      collaborators: [
        { principal: "user:a", role: "editor", display_name: "Ada" },
        { principal: "user:b", role: "viewer", email: "b@example.com" },
        { principal: "user:c", role: "viewer" },
      ],
      pending_invitations: 2,
    }),
    [
      "1 comment will be deleted.",
      "3 collaborators will lose access: Ada, b@example.com, user:c.",
      "2 pending invitations will be cancelled.",
    ],
  );
  assert.deepEqual(purgeSummary({ comment_count: 0, collaborators: [] }), [
    "0 comments will be deleted.",
    "No collaborators will lose access.",
  ]);
});

test("a superseded restore or purge is reported as not applied", async () => {
  const tool = async (operation) =>
    operation === "list_pages"
      ? { pages: [] }
      : { page_id: pageId, superseded: true, applied: false, state: "active" };
  await assert.rejects(restorePage(tool, pageId, "user:owner"), /changed/);
  await assert.rejects(
    confirmPurge(tool, { page_id: pageId, preview_token: "pp1.token" }, "user:owner"),
    /changed/,
  );
});

/** A list_pages stub over `total` trashed Pages, `perPage` at a time. */
function trashOf(total, perPage = 100) {
  const requests = [];
  const tool = async (operation, args = {}) => {
    assert.equal(operation, "list_pages");
    assert.equal(args.in_trash, true);
    requests.push(args.cursor ?? null);
    const start = args.cursor ? Number(args.cursor.slice("cursor-".length)) : 0;
    const end = Math.min(total, start + perPage);
    return {
      pages: Array.from({ length: end - start }, (_, index) => ({
        page_id: `page-${start + index}`,
        state: "trashed",
      })),
      next_cursor: end < total ? `cursor-${end}` : null,
    };
  };
  return { tool, requests };
}

test("Trash lists every Page past 10,000, following cursors to the end", async () => {
  // A paused account at the largest limit can hold twice that in Trash.
  const total = 2 * MAX_PAGE_QUOTA;
  const { tool, requests } = trashOf(total);
  const pages = await listTrash(tool);
  assert.equal(pages.length, total);
  assert.equal(new Set(pages.map((page) => page.page_id)).size, total);
  assert.equal(requests.length, total / 100);
  // Short pages, as a scan stopped by its bound returns, still reach the end.
  const short = trashOf(12_345, 37);
  assert.equal((await listTrash(short.tool)).length, 12_345);
});

test("a Trash listing that never ends throws instead of showing part of it", async () => {
  const tool = async () => ({ pages: [{ page_id: "again" }], next_cursor: "more" });
  await assert.rejects(listTrash(tool), /more Pages than this view can list/);
});

test("the viewer's largest limit matches the Worker's", () => {
  assert.equal(MAX_PAGE_QUOTA, WORKER_MAX_PAGE_QUOTA);
  assert.ok(TRASH_REQUESTS * 100 >= 4 * MAX_PAGE_QUOTA);
});

test("a peer's edit that beats Move to Trash gets a message a person can act on", () => {
  const stale = Object.assign(
    Error(
      "Page changed since this revision, so it was not moved to Trash. The refusal carries current_revision: look at the Page again before deleting it",
    ),
    {
      status: 409,
      code: "stale_revision",
    },
  );
  const mapped = moveToTrashError(stale);
  assert.equal(mapped.message, "Someone edited this Page while it was moving to Trash. Try again.");
  assert.equal(mapped.code, "stale_revision");
  assert.equal(mapped.status, 409);
  const other = Object.assign(Error("Forbidden"), { status: 403, code: "forbidden" });
  assert.equal(moveToTrashError(other), other);
});

test("only a receipt that puts the Page in Trash counts as trashed", () => {
  // The host answers a Page already in this account's Trash with the same
  // receipt as the move itself.
  const receipt = { page_id: pageId, state: "trashed", trashed: true, trashed_at: "2026-11-17" };
  assert.equal(inTrash(receipt), true);
  for (const other of [
    undefined,
    null,
    {},
    { page_id: pageId },
    { superseded: true, state: "trashed" },
    { superseded: true, state: "trashed", trashed: true },
    { state: "active" },
    { state: "trashed" },
  ])
    assert.equal(inTrash(other), false, JSON.stringify(other));
});

test("purgeOneTrashedPage deletes, retries purge_preview_invalid once, and retires the local copy", async () => {
  const identity = { principal: crypto.randomUUID() };
  const id = crypto.randomUUID();
  const doc = A.change(A.from(createPageData({ pageId: id, title: "Draft" })), (d) =>
    initializePage(d, "Kept locally"),
  );
  await writeLocalPage(identity, {
    principal: identity.principal,
    page_id: id,
    title: doc.title,
    snapshot: encodeSnapshot(A.save(doc)),
    registered: true,
    pending: false,
  });
  let previews = 0;
  const confirmTokens = [];
  const tool = async (operation, args = {}) => {
    assert.equal(operation, "purge_page");
    if (args.action === "preview") {
      previews++;
      return { page_id: id, preview_token: `tok-${previews}` };
    }
    confirmTokens.push(args.preview_token);
    if (args.preview_token === "tok-1") {
      throw Object.assign(Error("Preview expired"), { code: "purge_preview_invalid", status: 409 });
    }
    return { deleted: true, purged: true };
  };
  const outcome = await purgeOneTrashedPage(tool, identity, id, identity.principal);
  assert.deepEqual(outcome, { status: "deleted", archiveFailed: false });
  assert.deepEqual(confirmTokens, ["tok-1", "tok-2"]);
  assert.equal((await listLocalRecoveries(identity, id)).length, 1);
  assert.equal(await readLocalPage(identity, id), null);
});

test("purgeOneTrashedPage classifies 404 as deleted, page_not_in_trash as skipped, and failures by retryability", async () => {
  const identity = { principal: crypto.randomUUID() };
  const id = crypto.randomUUID();

  // Already purged elsewhere -> 404 / page_not_found counts as deleted and retires local copy.
  const notFound = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Page not found"), { code: "page_not_found", status: 404 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(notFound, { status: "deleted", archiveFailed: false });

  // Restored elsewhere -> skipped.
  const restored = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Not in Trash"), { code: "page_not_in_trash", status: 409 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(restored, { status: "skipped" });

  // 403 / project_content_protected -> non-retryable failure.
  const protectedFail = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Protected"), { code: "project_content_protected", status: 409 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(protectedFail, { status: "failed", message: "Protected", retryable: false });

  const forbiddenFail = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Forbidden"), { code: "forbidden", status: 403 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(forbiddenFail, { status: "failed", message: "Forbidden", retryable: false });

  const unauthorizedFail = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Unauthorized"), { code: "unauthorized", status: 401 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(unauthorizedFail, {
    status: "failed",
    message: "Unauthorized",
    retryable: false,
  });

  const rateLimited = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Slow down"), { status: 429 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(rateLimited, { status: "failed", message: "Slow down", retryable: true });

  // Transient error -> retryable failure.
  const transient = await purgeOneTrashedPage(
    async () => {
      throw Object.assign(Error("Host busy"), { status: 503 });
    },
    identity,
    id,
    identity.principal,
  );
  assert.deepEqual(transient, { status: "failed", message: "Host busy", retryable: true });
});

test("purgeOneTrashedPage sets archiveFailed when IndexedDB retirement rejects", async () => {
  const identity = { principal: crypto.randomUUID() };
  const id = crypto.randomUUID();
  const originalRun = localCatalogStore.run.bind(localCatalogStore);
  localCatalogStore.run = async (mode, operation) => {
    if (mode === "readwrite") throw Error("IndexedDB write failed");
    return originalRun(mode, operation);
  };
  try {
    const outcome = await purgeOneTrashedPage(
      async (_name, args = {}) =>
        args.action === "preview"
          ? { page_id: id, preview_token: "tok-1" }
          : { deleted: true, purged: true },
      identity,
      id,
      identity.principal,
    );
    assert.deepEqual(outcome, { status: "deleted", archiveFailed: true });
  } finally {
    localCatalogStore.run = originalRun;
  }
});

const goes = (...titles) => ({
  deleted: titles.map((title) => ({ table_id: title, title })),
  deleted_total: titles.length,
  staying: [],
  staying_total: 0,
  unchecked_total: 0,
});
const stays = (title, pages) => ({
  ...goes(),
  staying: [{ table_id: title, title, pages }],
  staying_total: 1,
});

test("a deletion's summary names the live tables that go and those that stay, within bounds", () => {
  assert.deepEqual(tableSummary(undefined), []);
  assert.deepEqual(
    tableSummary({
      ...stays("Kept", 2),
      deleted_total: 1,
      deleted: goes("Runs").deleted,
      unchecked_total: 2,
    }),
    [
      "1 live table will be deleted: “Runs”.",
      "1 live table will stay on its other Pages: “Kept”.",
      "2 live tables couldn't be checked, and may be deleted too.",
    ],
  );
  const many = goes(...Array.from({ length: 50 }, (_, at) => `T${at}`));
  const [line] = tableSummary({ ...many, deleted_total: 60 });
  assert.match(line, /^60 live tables will be deleted: “T0”, .*“T7” and 52 more\.$/);
  assert.match(
    purgeSummary({ comment_count: 0, live_tables: goes("Runs") }).at(-1),
    /will be deleted: “Runs”/,
  );
});

test("a table on several trashed Pages goes when all of its Pages do", async () => {
  const { summary, uncheckedPages } = trashTables([
    { page_id: "a", live_tables: stays("Both", 2) },
    { page_id: "b", live_tables: stays("Both", 2) },
    { page_id: "c", live_tables: stays("Elsewhere", 2) },
    { page_id: "d" },
    { page_id: "e", unavailable: true },
  ]);
  assert.deepEqual(
    [summary.deleted, summary.staying, uncheckedPages],
    [
      [{ table_id: "Both", title: "Both" }],
      [{ table_id: "Elsewhere", title: "Elsewhere", pages: 2 }],
      1,
    ],
  );
  assert.equal(trashTables([{ page_id: "d" }]).summary, null);
  // Every Page is asked about, in batches the Worker takes, and one that fails is counted.
  assert.equal(TRASH_CHECK_PAGES, WORKER_TRASH_CHECK_PAGES);
  const asked = [];
  const checked = await checkTrashTables(
    Array.from({ length: 60 }, (_, at) => `p${at}`),
    async (ids) => {
      asked.push(ids.length);
      if (asked.length === 2) throw Error("offline");
      return ids.map((page_id) => ({ page_id }));
    },
  );
  assert.deepEqual([asked, checked.uncheckedPages], [[25, 25, 10], 25]);
});

test("emptying Trash leaves a Page that would take a table it didn't name", async () => {
  const identity = { principal: crypto.randomUUID() };
  const run = async (live_tables, answers) => {
    const confirmed = [];
    const tool = async (_operation, args) => {
      if (args.action === "preview")
        return { page_id: pageId, preview_token: "t", ...(live_tables && { live_tables }) };
      confirmed.push(args.preview_token);
      return { deleted: true, purged: true };
    };
    const outcome = await purgeOneTrashedPage(
      tool,
      identity,
      pageId,
      identity.principal,
      trashTables(answers),
    );
    return [outcome.status, outcome.retryable, confirmed.length];
  };
  const DELETED = ["deleted", undefined, 1];
  const LEFT = ["failed", false, 0];
  const told = (live_tables) => [{ page_id: pageId, live_tables }];
  assert.deepEqual(await run(undefined, told()), DELETED);
  assert.deepEqual(await run(goes("Runs"), told(goes("Runs"))), DELETED);
  assert.deepEqual(await run(goes("Runs"), told(stays("Runs", 2))), LEFT);
  assert.deepEqual(
    await run(goes("Runs"), [
      ...told(stays("Runs", 2)),
      { page_id: "b", live_tables: stays("Runs", 2) },
    ]),
    DELETED,
  );
  assert.deepEqual(await run(goes("Runs"), [{ page_id: pageId, unavailable: true }]), LEFT);
  const blind = { ...goes(), unchecked_total: 1 };
  assert.deepEqual(await run(blind, told(blind)), DELETED);
  assert.deepEqual(await run(blind, told(goes())), LEFT);
  // The dialog said one couldn't be checked, and here it is.
  assert.deepEqual(await run(goes("Runs"), told(blind)), DELETED);
  // A preview names fewer than the check did.
  const many = goes(...Array.from({ length: 60 }, (_, at) => `T${at}`));
  const short = { ...many, deleted: many.deleted.slice(0, 50) };
  assert.deepEqual(await run(short, told(many)), DELETED);
  assert.deepEqual(await run({ ...short, deleted_total: 61 }, told(many)), LEFT);
});
