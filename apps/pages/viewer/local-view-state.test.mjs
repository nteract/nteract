import test from "node:test";
import assert from "node:assert/strict";
import { BehaviorSubject } from "rxjs";
import {
  INITIAL_LOCAL_VIEW_STATE,
  createLocalViewState,
  localViewStateTransition,
  mergeHostAndOverlay,
  reconcileRemoteHost,
} from "./local-view-state.ts";
import {
  applyLocalPatch,
  clearLocalView,
  localViewOverrideStatus,
  patchLocalView,
  resetLocalView,
} from "./local-view-state-view.ts";
import { channelStateKey, effectiveViewModelState, viewStateKey } from "../shared/view-state.ts";

const controlsMeta = {
  view_id: "controls",
  revision: "1",
  state: { region: "All", threshold: 0.5 },
  persistence: {
    region: { scope: "channel", name: "region", type: "string", mode: "read-write" },
    threshold: { scope: "shared", type: "number" },
  },
  state_since: { threshold: 1 },
};

const chartMeta = {
  view_id: "chart",
  revision: "1",
  state: { region: "All" },
  persistence: {
    region: { scope: "channel", name: "region", type: "string", mode: "read" },
  },
  state_since: {},
};

test("localViewStateTransition covers host, patch, and reset without mutating host state", () => {
  const hostDoc = {
    seq: 2,
    values: { [channelStateKey("region")]: JSON.stringify("North") },
  };
  let state = localViewStateTransition(INITIAL_LOCAL_VIEW_STATE, { kind: "host", doc: hostDoc });
  assert.equal(state.effectiveDoc, hostDoc);
  assert.deepEqual(state.overlay, {});

  state = localViewStateTransition(state, {
    kind: "update",
    updater: (overlay, doc) =>
      applyLocalPatch(overlay, doc, controlsMeta, { region: "South", threshold: 0.8 }),
  });
  assert.equal(state.overlay[channelStateKey("region")], JSON.stringify("South"));
  assert.equal(
    state.overlay[viewStateKey("controls", "root", "threshold", 1)],
    JSON.stringify(0.8),
  );
  assert.equal(
    effectiveViewModelState(state.effectiveDoc, chartMeta).values.region,
    "South",
    "read-only linked view reads the tab-local channel override",
  );
  assert.deepEqual(localViewOverrideStatus(state.overlay, controlsMeta), {
    any: true,
    writable: true,
  });
  assert.deepEqual(localViewOverrideStatus(state.overlay, chartMeta), {
    any: true,
    writable: false,
  });
  // Host doc was never mutated.
  assert.equal(hostDoc.values[channelStateKey("region")], JSON.stringify("North"));

  // Resetting a read-only view does not clear the channel it only reads.
  const afterReadOnlyReset = localViewStateTransition(state, {
    kind: "update",
    updater: (overlay) => resetLocalView(overlay, chartMeta),
  });
  assert.equal(afterReadOnlyReset, state);

  // Resetting the writer clears its shared + writable channel overrides.
  const afterReset = localViewStateTransition(state, {
    kind: "update",
    updater: (overlay) => resetLocalView(overlay, controlsMeta),
  });
  assert.deepEqual(afterReset.overlay, {});
  assert.equal(afterReset.effectiveDoc, hostDoc);
  assert.deepEqual(localViewOverrideStatus(afterReset.overlay, controlsMeta), {
    any: false,
    writable: false,
  });
  assert.deepEqual(localViewOverrideStatus(afterReset.overlay, chartMeta), {
    any: false,
    writable: false,
  });
});

test("applyLocalPatch enforces prepareStateMutation rules and clears overrides when matching baseline", () => {
  const hostDoc = {
    seq: 1,
    values: { [channelStateKey("region")]: JSON.stringify("North") },
  };
  // Read-only channel write is rejected.
  assert.deepEqual(applyLocalPatch({}, hostDoc, chartMeta, { region: "West" }), {});
  // Wrong declared type is rejected.
  assert.deepEqual(applyLocalPatch({}, hostDoc, controlsMeta, { threshold: "high" }), {});
  // Undeclared key is rejected.
  assert.deepEqual(applyLocalPatch({}, hostDoc, controlsMeta, { bogus: 1 }), {});

  // Setting to a different value creates an override; returning to host value clears it.
  let overlay = applyLocalPatch({}, hostDoc, controlsMeta, { region: "South" });
  assert.equal(overlay[channelStateKey("region")], JSON.stringify("South"));
  overlay = applyLocalPatch(overlay, hostDoc, controlsMeta, { region: "North" });
  assert.deepEqual(overlay, {});

  // When host has no stored value, returning to view default clears the override.
  let unsetOverlay = applyLocalPatch({}, undefined, controlsMeta, { threshold: 0.9 });
  assert.equal(unsetOverlay[viewStateKey("controls", "root", "threshold", 1)], "0.9");
  unsetOverlay = applyLocalPatch(unsetOverlay, undefined, controlsMeta, { threshold: 0.5 });
  assert.deepEqual(unsetOverlay, {});
});

test("reconcileRemoteHost drops only keys whose host value changed", () => {
  const regionKey = channelStateKey("region");
  const thresholdKey = viewStateKey("controls", "root", "threshold", 1);
  const prev = { seq: 1, values: { [regionKey]: JSON.stringify("North") } };
  const next = { seq: 2, values: { [regionKey]: JSON.stringify("East") } };
  const overlay = { [regionKey]: JSON.stringify("South"), [thresholdKey]: "0.8" };

  const reconciled = reconcileRemoteHost(overlay, prev, next);
  assert.equal(Object.hasOwn(reconciled, regionKey), false, "remote change wins");
  assert.equal(reconciled[thresholdKey], "0.8", "unchanged key stays local");
  assert.equal(reconcileRemoteHost(overlay, prev, prev), overlay);
  assert.deepEqual(resetLocalView({}, controlsMeta), {});
  assert.equal(mergeHostAndOverlay(prev, {}), prev);
});

test("createLocalViewState merges live host updates atomically and preserves overlay across resubscribe", () => {
  const regionKey = channelStateKey("region");
  const hostDoc$ = new BehaviorSubject(undefined);
  const local = createLocalViewState(hostDoc$);

  const docs = [];
  let sub = local.doc$.subscribe((doc) => docs.push(doc));
  assert.deepEqual(docs, [undefined]);

  // Works even when no pages.state doc exists on the host yet.
  assert.equal(patchLocalView(local, controlsMeta, { region: "South" }), true);
  assert.equal(docs.length, 2);
  assert.equal(docs[1]?.values?.[regionKey], JSON.stringify("South"));

  // A remote editor write to `region` replaces the local override in a single emission.
  hostDoc$.next({ seq: 1, values: { [regionKey]: JSON.stringify("West") } });
  assert.equal(docs.length, 3, "no stale intermediate emission");
  assert.equal(docs[2]?.values?.[regionKey], JSON.stringify("West"));
  assert.deepEqual(local.currentOverlay(), {});

  // Override again, unsubscribe all observers, and resubscribe.
  patchLocalView(local, controlsMeta, { region: "South", threshold: 0.9 });
  sub.unsubscribe();

  // While unsubscribed, host changes `region` but not `threshold`.
  hostDoc$.next({ seq: 2, values: { [regionKey]: JSON.stringify("North") } });

  const afterResubscribe = [];
  sub = local.doc$.subscribe((doc) => afterResubscribe.push(doc));
  assert.equal(afterResubscribe.length, 1);
  assert.equal(afterResubscribe[0]?.values?.[regionKey], JSON.stringify("North"));
  assert.equal(
    afterResubscribe[0]?.values?.[viewStateKey("controls", "root", "threshold", 1)],
    "0.9",
  );
  clearLocalView(local, controlsMeta);
  assert.deepEqual(local.currentOverlay(), {});
  sub.unsubscribe();
});
