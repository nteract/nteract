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
  TRASH_REQUESTS,
  confirmPurge,
  inTrash,
  listTrash,
  moveToTrashError,
  previewPurge,
  purgeSummary,
  restorePage,
} from "./trash.ts";
import { purgeOneTrashedPage } from "./empty-trash.ts";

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
