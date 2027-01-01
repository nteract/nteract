import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMPTY_TRASH_CONCURRENCY,
  initialEmptyTrash,
  openingEffects,
  transition,
} from "./empty-trash-machine.ts";

const makePages = (count) =>
  Array.from({ length: count }, (_, index) => ({
    page_id: `page-${index + 1}`,
    title: `Page ${index + 1}`,
  }));

const TABLES = { summary: null, uncheckedPages: 0, allowed: new Map() };
/** The dialog once its check for live tables has answered. */
const checked = (pages) =>
  transition(initialEmptyTrash(pages), { type: "checked", tables: TABLES }).state;

test("Empty Trash asks which live tables go before it can be confirmed", () => {
  const pages = makePages(3);
  const state = initialEmptyTrash(pages);
  assert.deepEqual(state, { name: "checking", pages });
  assert.deepEqual(openingEffects(state), [
    { type: "checkTables", pageIds: ["page-1", "page-2", "page-3"] },
  ]);
  assert.deepEqual(transition(state, { type: "confirm" }), { state, effects: [] });
  assert.equal(transition(state, { type: "close" }).state.name, "dismissed");
  const next = checked(pages);
  assert.deepEqual(next, { name: "confirming", pages, tables: TABLES });
  assert.deepEqual(openingEffects(next), []);
});

test("confirming -> emptying -> completed respects concurrency cap and backfills one by one", () => {
  const pages = makePages(5);
  let { state, effects } = transition(checked(pages), { type: "confirm" }, 2);
  assert.equal(state.name, "emptying");
  assert.equal(state.inFlight.length, 2);
  assert.equal(state.pending.length, 3);
  assert.deepEqual(effects, [
    { type: "purgePage", pageId: "page-1", title: "Page 1", tables: TABLES },
    { type: "purgePage", pageId: "page-2", title: "Page 2", tables: TABLES },
  ]);

  // Unknown or already-completed pageId is ignored.
  const ignored = transition(state, { type: "pageSucceeded", pageId: "unknown" }, 2);
  assert.equal(ignored.state, state);
  assert.deepEqual(ignored.effects, []);

  // Complete page-1 -> launches page-3.
  ({ state, effects } = transition(state, { type: "pageSucceeded", pageId: "page-1" }, 2));
  assert.equal(state.name, "emptying");
  assert.deepEqual(state.deletedIds, ["page-1"]);
  assert.deepEqual(effects, [
    { type: "purgePage", pageId: "page-3", title: "Page 3", tables: TABLES },
  ]);

  // Duplicate event for page-1 is ignored.
  const dup = transition(state, { type: "pageSucceeded", pageId: "page-1" }, 2);
  assert.equal(dup.state, state);

  // Skip page-2 -> launches page-4.
  ({ state, effects } = transition(state, { type: "pageSkipped", pageId: "page-2" }, 2));
  assert.equal(state.name, "emptying");
  assert.equal(state.skippedCount, 1);
  assert.deepEqual(effects, [
    { type: "purgePage", pageId: "page-4", title: "Page 4", tables: TABLES },
  ]);

  // Complete page-3 with archive failure -> launches page-5.
  ({ state, effects } = transition(
    state,
    { type: "pageSucceeded", pageId: "page-3", archiveFailed: true },
    2,
  ));
  assert.equal(state.archiveFailures, 1);
  assert.deepEqual(effects, [
    { type: "purgePage", pageId: "page-5", title: "Page 5", tables: TABLES },
  ]);

  // Complete page-4 -> no pending left.
  ({ state, effects } = transition(state, { type: "pageSucceeded", pageId: "page-4" }, 2));
  assert.equal(state.name, "emptying");
  assert.deepEqual(effects, []);

  // Complete page-5 -> finishes.
  ({ state, effects } = transition(state, { type: "pageSucceeded", pageId: "page-5" }, 2));
  assert.deepEqual(state, {
    name: "completed",
    deletedIds: ["page-1", "page-3", "page-4", "page-5"],
    archiveFailures: 1,
    skippedCount: 1,
  });
  assert.deepEqual(effects, [
    {
      type: "finish",
      deletedIds: ["page-1", "page-3", "page-4", "page-5"],
      archiveFailures: 1,
      skippedCount: 1,
    },
  ]);

  // Terminal completed state ignores further events.
  assert.equal(transition(state, { type: "close" }).state, state);
});

test("close is blocked while emptying and allowed from confirming and partial", () => {
  const confirming = checked(makePages(2));
  const dismissedFromConfirm = transition(confirming, { type: "close" });
  assert.deepEqual(dismissedFromConfirm.state, { name: "dismissed" });
  assert.deepEqual(dismissedFromConfirm.effects, [{ type: "dismiss" }]);
  assert.equal(
    transition(dismissedFromConfirm.state, { type: "confirm" }).state,
    dismissedFromConfirm.state,
  );

  let { state } = transition(confirming, { type: "confirm" }, 2);
  const locked = transition(state, { type: "close" }, 2);
  assert.equal(locked.state, state);
  assert.deepEqual(locked.effects, []);

  ({ state } = transition(state, { type: "pageFailed", pageId: "page-1", message: "boom" }, 2));
  ({ state } = transition(state, { type: "pageFailed", pageId: "page-2", message: "boom 2" }, 2));
  assert.equal(state.name, "partial");

  const dismissedFromPartial = transition(state, { type: "close" });
  assert.deepEqual(dismissedFromPartial.state, { name: "dismissed" });
  assert.deepEqual(dismissedFromPartial.effects, [{ type: "dismiss" }]);
});

test("partial state emits syncPartial only when deletions landed and retries preserve cumulative totals", () => {
  const pages = makePages(4);
  let { state, effects } = transition(checked(pages), { type: "confirm" }, 4);
  assert.equal(EMPTY_TRASH_CONCURRENCY, 4);
  assert.equal(effects.length, 4);

  ({ state } = transition(state, { type: "pageSucceeded", pageId: "page-1" }));
  ({ state } = transition(state, { type: "pageSkipped", pageId: "page-2" }));
  ({ state } = transition(state, {
    type: "pageFailed",
    pageId: "page-3",
    message: "Temporary outage",
    retryable: true,
  }));
  ({ state, effects } = transition(state, {
    type: "pageFailed",
    pageId: "page-4",
    message: "Project content protected",
    retryable: false,
  }));

  assert.equal(state.name, "partial");
  assert.equal(state.total, 4);
  assert.equal(state.skippedCount, 1);
  assert.deepEqual(state.deletedIds, ["page-1"]);
  assert.deepEqual(state.failed, [
    { page_id: "page-3", title: "Page 3", message: "Temporary outage", retryable: true },
    { page_id: "page-4", title: "Page 4", message: "Project content protected", retryable: false },
  ]);
  assert.deepEqual(effects, [{ type: "syncPartial", deletedIds: ["page-1"] }]);

  // Retry failed launches only page-3 while keeping total, prior deletedIds, skippedCount, and non-retryable page-4.
  ({ state, effects } = transition(state, { type: "retryFailed" }));
  assert.equal(state.name, "emptying");
  assert.equal(state.total, 4);
  assert.equal(state.skippedCount, 1);
  assert.deepEqual(state.deletedIds, ["page-1"]);
  assert.deepEqual(effects, [
    { type: "purgePage", pageId: "page-3", title: "Page 3", tables: TABLES },
  ]);

  ({ state, effects } = transition(state, { type: "pageSucceeded", pageId: "page-3" }));
  assert.equal(state.name, "partial");
  assert.equal(state.total, 4);
  assert.equal(state.skippedCount, 1);
  assert.deepEqual(state.deletedIds, ["page-1", "page-3"]);
  assert.deepEqual(state.failed, [
    { page_id: "page-4", title: "Page 4", message: "Project content protected", retryable: false },
  ]);
  assert.deepEqual(effects, [{ type: "syncPartial", deletedIds: ["page-1", "page-3"] }]);

  // When only non-retryable failures remain, retryFailed is a no-op.
  const noRetry = transition(state, { type: "retryFailed" });
  assert.equal(noRetry.state, state);
  assert.deepEqual(noRetry.effects, []);
});

test("retryFailed after partial failure finishes with cumulative deletedIds", () => {
  let { state } = transition(checked(makePages(2)), { type: "confirm" });
  ({ state } = transition(state, { type: "pageSucceeded", pageId: "page-1" }));
  ({ state } = transition(state, {
    type: "pageFailed",
    pageId: "page-2",
    message: "Server error",
    retryable: true,
  }));
  assert.equal(state.name, "partial");

  ({ state } = transition(state, { type: "retryFailed" }));
  let effects;
  ({ state, effects } = transition(state, { type: "pageSucceeded", pageId: "page-2" }));
  assert.deepEqual(state, {
    name: "completed",
    deletedIds: ["page-1", "page-2"],
    archiveFailures: 0,
    skippedCount: 0,
  });
  assert.deepEqual(effects, [
    { type: "finish", deletedIds: ["page-1", "page-2"], archiveFailures: 0, skippedCount: 0 },
  ]);
});

test("partial state with zero deletions emits no syncPartial effect and retryFailed can finish cleanly", () => {
  let { state, effects } = transition(checked(makePages(1)), { type: "confirm" });
  ({ state, effects } = transition(state, {
    type: "pageFailed",
    pageId: "page-1",
    message: "Server error",
    retryable: true,
  }));
  assert.equal(state.name, "partial");
  assert.deepEqual(effects, []);

  ({ state, effects } = transition(state, { type: "retryFailed" }));
  assert.equal(state.name, "emptying");
  ({ state, effects } = transition(state, { type: "pageSucceeded", pageId: "page-1" }));
  assert.deepEqual(state, {
    name: "completed",
    deletedIds: ["page-1"],
    archiveFailures: 0,
    skippedCount: 0,
  });
  assert.deepEqual(effects, [
    { type: "finish", deletedIds: ["page-1"], archiveFailures: 0, skippedCount: 0 },
  ]);
});

test("confirming an empty list completes immediately", () => {
  const { state, effects } = transition(checked([]), { type: "confirm" });
  assert.deepEqual(state, {
    name: "completed",
    deletedIds: [],
    archiveFailures: 0,
    skippedCount: 0,
  });
  assert.deepEqual(effects, [
    { type: "finish", deletedIds: [], archiveFailures: 0, skippedCount: 0 },
  ]);
});
