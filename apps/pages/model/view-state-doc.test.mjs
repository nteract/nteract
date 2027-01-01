// Shared view state rules (`shared/view-state.ts`, format 1) over plain maps.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  STATE_LIMITS,
  applyStateDelta,
  channelStateKey,
  channelTypeRules,
  checkStateValue,
  computeStateSince,
  effectiveViewModelState,
  prepareStateMutation,
  readViewLiveState,
  stateSeq,
  validChannelName,
  validatePersistence,
  viewStateKey,
} from "../shared/view-state.ts";

const emptyState = () => ({ format: 1, seq: 0, values: {} });

function applyPrepared(doc, prepared) {
  if (!prepared.changed) return doc;
  return {
    format: 1,
    seq: doc.seq + 1,
    values: applyStateDelta(doc.values, prepared.sets, prepared.deletes),
  };
}

const meta = (overrides = {}) => ({
  view_id: "explorer",
  state: { threshold: 0.5, selectedRun: null, note: "hi", hoveredId: null },
  persistence: {
    threshold: { scope: "shared", type: "number" },
    selectedRun: { scope: "channel", name: "selection.run", mode: "read-write", type: "string" },
    note: { scope: "channel", name: "readonly.note", mode: "read", type: "string" },
  },
  state_since: { threshold: 1, selectedRun: 1, note: 1 },
  ...overrides,
});

test("validChannelName enforces safe ASCII names and rejects reserved or path-like keys", () => {
  for (const ok of ["filters.minScore", "selection_run", "a", "cohort-2026"])
    assert.equal(validChannelName(ok), true, ok);
  for (const bad of ["", "1abc", "a/b", "a..b", "__proto__", "constructor", "prototype", "a b"])
    assert.equal(validChannelName(bad), false, bad);
});

test("checkStateValue rejects non-finite numbers, reserved keys, deep nesting, and type mismatches", () => {
  assert.equal(checkStateValue(0.75, "x", "number"), "0.75");
  assert.equal(checkStateValue(null, "x", "string", true), "null");
  assert.throws(() => checkStateValue(null, "x", "string", false), /must be string, not null/);
  assert.throws(() => checkStateValue("hi", "x", "number"), /must be number, received string/);
  assert.throws(() => checkStateValue(Number.NaN, "x"), /finite number/);
  assert.throws(() => checkStateValue(Number.POSITIVE_INFINITY, "x"), /finite number/);
  assert.throws(() => checkStateValue(JSON.parse('{"a":{"__proto__":1}}'), "x"), /reserved key/);
  let deep = 1;
  for (let i = 0; i < STATE_LIMITS.MAX_VALUE_DEPTH + 1; i++) deep = { nested: deep };
  assert.throws(() => checkStateValue(deep, "x"), /maximum nesting depth/);
});

test("validatePersistence checks state membership, channel names, modes, and default types", () => {
  const valid = validatePersistence(
    {
      threshold: { scope: "shared", type: "number" },
      cohort: { scope: "channel", name: "filters.cohort", mode: "read" },
    },
    { threshold: 0.5, cohort: "North" },
  );
  assert.deepEqual(valid, {
    threshold: { scope: "shared", type: "number" },
    cohort: { scope: "channel", name: "filters.cohort", mode: "read" },
  });
  assert.throws(
    () => validatePersistence({ missing: { scope: "shared" } }, { threshold: 0.5 }),
    /must also be declared/,
  );
  assert.throws(
    () =>
      validatePersistence({ threshold: { scope: "shared", type: "string" } }, { threshold: 0.5 }),
    /must be string, received number/,
  );
  assert.throws(
    () =>
      validatePersistence(
        { threshold: { scope: "channel", name: "bad/name" } },
        { threshold: 0.5 },
      ),
    /valid channel name/,
  );
});

test("a view without writable persistence never suggests a read-only channel", () => {
  const doc = emptyState();
  const view = meta({ persistence: { note: meta().persistence.note } });
  assert.throws(() => prepareStateMutation(doc, { view_id: "explorer", reset: ["value"] }, view), {
    code: "invalid_state",
    message: /no writable persistence keys/,
  });
});

test("prepareStateMutation enforces persistence, expected fence, view_revision, reset, and generations", () => {
  let doc = emptyState();
  const vm = meta({ view_revision: "v2" });

  // Undeclared key refused; read-only channel refused; stale view_revision refused.
  assert.throws(
    () => prepareStateMutation(doc, { view_id: "explorer", patch: { hoveredId: "r1" } }, vm),
    /not declared in persistence/,
  );
  assert.throws(
    () => prepareStateMutation(doc, { view_id: "explorer", patch: { note: "x" } }, vm),
    /read-only channel link/,
  );
  assert.throws(
    () =>
      prepareStateMutation(
        doc,
        { view_id: "explorer", view_revision: "v1", patch: { threshold: 0.8 } },
        vm,
      ),
    (err) => err.code === "state_stale_view" && err.status === 409,
  );

  // Valid write stores canonical JSON values at flat keys.
  const first = prepareStateMutation(
    doc,
    {
      view_id: "explorer",
      view_revision: "v2",
      patch: { threshold: 0.8, selectedRun: "run-14" },
      expected: { threshold: 0.5 },
    },
    vm,
  );
  assert.equal(first.changed, true);
  doc = applyPrepared(doc, first);
  assert.equal(doc.values[viewStateKey("explorer", "root", "threshold", 1)], "0.8");
  assert.equal(doc.values[channelStateKey("selection.run", 1)], '"run-14"');
  assert.deepEqual(readViewLiveState(doc, vm), {
    shared: { threshold: 0.8 },
    channels: { "selection.run": "run-14" },
  });
  assert.deepEqual(effectiveViewModelState(doc, vm), {
    values: { threshold: 0.8, selectedRun: "run-14", note: "hi", hoveredId: null },
    persisted: { threshold: 0.8, selectedRun: "run-14", note: "hi" },
    dirtyKeys: ["threshold", "selectedRun"],
  });

  // Inherited Object.prototype names like toString are refused as undeclared.
  assert.throws(
    () => prepareStateMutation(doc, { view_id: "explorer", patch: { toString: "x" } }, vm),
    /not declared in persistence/,
  );

  // Direct channel writes work via MCP-compatible patch: { value } and reset: ["value"].
  const chWrite = prepareStateMutation(doc, {
    channel: "selection.run",
    patch: { value: "run-22" },
    expected: { value: "run-14" },
  });
  doc = applyPrepared(doc, chWrite);
  assert.equal(readViewLiveState(doc, vm).channels["selection.run"], "run-22");
  const chReset = prepareStateMutation(doc, { channel: "selection.run", reset: ["value"] });
  doc = applyPrepared(doc, chReset);
  assert.equal(readViewLiveState(doc, vm).channels["selection.run"], undefined);
  // Restore selection.run for the remaining assertions.
  const chRestore = prepareStateMutation(doc, {
    channel: "selection.run",
    patch: { value: "run-14" },
  });
  doc = applyPrepared(doc, chRestore);

  // Stale expected fence conflicts with 409.
  assert.throws(
    () =>
      prepareStateMutation(
        doc,
        { view_id: "explorer", patch: { threshold: 0.9 }, expected: { threshold: 0.5 } },
        vm,
      ),
    (err) => err.code === "state_conflict" && err.status === 409 && err.current === 0.8,
  );

  // Reset deletes the live override so default returns.
  const reset = prepareStateMutation(doc, { view_id: "explorer", reset: ["threshold"] }, vm);
  doc = applyPrepared(doc, reset);
  assert.deepEqual(readViewLiveState(doc, vm), {
    shared: {},
    channels: { "selection.run": "run-14" },
  });

  // Advancing generation in `state_since` isolates stale live keys and prunes
  // them on the next write so old generations never consume quota permanently.
  const v2 = meta({ state_since: { threshold: 2, selectedRun: 1, note: 1 } });
  const writeV1 = prepareStateMutation(doc, { view_id: "explorer", patch: { threshold: 0.7 } }, vm);
  doc = applyPrepared(doc, writeV1);
  assert.deepEqual(readViewLiveState(doc, v2).shared, {});
  const writeV2 = prepareStateMutation(
    doc,
    { view_id: "explorer", patch: { threshold: 0.85 } },
    v2,
  );
  assert.ok(writeV2.deletes.includes(viewStateKey("explorer", "root", "threshold", 1)));
  doc = applyPrepared(doc, writeV2);
  assert.equal(doc.values[viewStateKey("explorer", "root", "threshold", 1)], undefined);
  assert.equal(readViewLiveState(doc, v2).shared.threshold, 0.85);
});

test("computeStateSince preserves generation on style edits and advances on type change or reset", () => {
  const prevSpec = {
    state: { threshold: 0.5, oldKey: 1 },
    persistence: {
      threshold: { scope: "shared", type: "number" },
      oldKey: { scope: "shared" },
    },
  };
  const kept = computeStateSince(
    prevSpec,
    { state: { threshold: 0.6 }, persistence: { threshold: { scope: "shared", type: "number" } } },
    2,
    { threshold: 1, oldKey: 1 },
  );
  assert.deepEqual(kept, { state_since: { threshold: 1 }, removedKeys: ["oldKey"] });

  const typeChanged = computeStateSince(
    prevSpec,
    {
      state: { threshold: "high" },
      persistence: { threshold: { scope: "shared", type: "string" } },
    },
    3,
    { threshold: 1 },
  );
  assert.deepEqual(typeChanged.state_since, { threshold: 3 });

  const reset = computeStateSince(prevSpec, prevSpec, 4, { threshold: 1, oldKey: 1 }, true);
  assert.deepEqual(reset.state_since, { threshold: 4, oldKey: 4 });
});

test("prepareStateMutation enforces patch byte cap (4 KiB) and per-view byte cap (32 KiB)", () => {
  let doc = emptyState();
  const big = "x".repeat(STATE_LIMITS.MAX_PATCH_BYTES + 10);
  const vm = meta({
    state: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, ""])),
    persistence: Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`k${i}`, { scope: "shared", type: "string" }]),
    ),
    state_since: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`k${i}`, 1])),
  });
  assert.throws(
    () => prepareStateMutation(doc, { view_id: "explorer", patch: { k0: big } }, vm),
    (err) => err.code === "state_too_large" && err.status === 413,
  );
  const chunk = "a".repeat(3500);
  for (let i = 0; i < 9; i++) {
    const p = prepareStateMutation(doc, { view_id: "explorer", patch: { [`k${i}`]: chunk } }, vm);
    doc = applyPrepared(doc, p);
  }
  assert.throws(
    () => prepareStateMutation(doc, { view_id: "explorer", patch: { k9: chunk } }, vm),
    (err) => err.code === "state_too_large" && err.status === 413,
  );
});

test("stateSeq reads monotonic host seq and defaults safely to 0", () => {
  assert.equal(stateSeq(undefined), 0);
  assert.equal(stateSeq({ values: {} }), 0);
  assert.equal(stateSeq({ seq: -1, values: {} }), 0);
  assert.equal(stateSeq({ seq: 7, values: {} }), 7);
});

test("a key in both patch and reset is refused", () => {
  const doc = emptyState();
  const refused = (key) => (error) =>
    error.code === "invalid_state" &&
    error.status === 400 &&
    error.message === `Key "${key}" cannot appear in both patch and reset.`;
  assert.throws(
    () =>
      prepareStateMutation(
        doc,
        { view_id: "explorer", patch: { threshold: 0.9 }, reset: ["selectedRun", "threshold"] },
        meta(),
      ),
    refused("threshold"),
  );
  for (const request of [
    { patch: { value: "r1" }, reset: ["value"] },
    { patch: { value: "r1" }, reset: true },
    { value: "r1", reset: ["value"] },
  ])
    assert.throws(
      () => prepareStateMutation(doc, { channel: "selection.run", ...request }),
      refused("value"),
    );
  const mixed = prepareStateMutation(
    doc,
    { view_id: "explorer", patch: { threshold: 0.9 }, reset: ["selectedRun"] },
    meta(),
  );
  assert.equal(mixed.changed, true);
});

test("expected fences a view-scoped reset against the live value, or the default without one", () => {
  const vm = meta();
  let doc = emptyState();
  const prepare = (request) => prepareStateMutation(doc, { view_id: "explorer", ...request }, vm);
  const conflict = (key, current) => (error) =>
    error.code === "state_conflict" &&
    error.status === 409 &&
    error.key === key &&
    error.current === current;

  assert.throws(
    () => prepare({ reset: ["threshold"], expected: { threshold: 0.8 } }),
    conflict("threshold", 0.5),
  );
  const write = prepare({ patch: { threshold: 0.9, selectedRun: "r2" } });
  doc = applyPrepared(doc, write);
  assert.throws(
    () => prepare({ reset: ["threshold"], expected: { threshold: 0.8 } }),
    conflict("threshold", 0.9),
  );
  assert.throws(
    () => prepare({ reset: ["selectedRun"], expected: { selectedRun: null } }),
    conflict("selectedRun", "r2"),
  );
  assert.deepEqual(prepare({ reset: ["threshold"], expected: { threshold: 0.9 } }).deletes, [
    viewStateKey("explorer", "root", "threshold", 1),
  ]);
});

test("a direct channel write must satisfy every type the Page's views declare for it", () => {
  const doc = emptyState();
  const link = (view_id, value, rule) => ({
    view_id,
    state: { run: value },
    persistence: { run: { scope: "channel", name: "selection.run", ...rule } },
    state_since: { run: 1 },
  });
  const write = (views, value) =>
    prepareStateMutation(
      doc,
      { channel: "selection.run", patch: { value } },
      undefined,
      channelTypeRules(views, "selection.run"),
    );
  const refused = (error) => error.code === "invalid_state" && error.status === 400;

  const nullable = link("scatter", null, { type: "string" });
  assert.equal(write([nullable], "r1").changed, true);
  assert.equal(write([nullable], null).changed, true);
  assert.throws(() => write([nullable], 7), /view "scatter" key "run"\) must be string/);

  const required = link("summary", "r0", { type: "string", mode: "read" });
  assert.throws(() => write([nullable, required], null), refused);

  const untyped = link("notes", "", {});
  const other = link("other", 0, { type: "number", name: "selection.other" });
  assert.deepEqual(channelTypeRules([untyped, other, meta()], "selection.run"), [
    { view_id: "explorer", key: "selectedRun", type: "string", allowNull: true },
  ]);
  assert.equal(write([untyped, other], 7).changed, true);
});
