import test from "node:test";
import assert from "node:assert/strict";
import { BehaviorSubject } from "rxjs";
import { createLocalViewState, mergeHostAndOverlay } from "./local-view-state.ts";
import {
  applyLocalPatch,
  clearLocalView,
  localViewOverrideStatus,
  patchLocalView,
  resetLocalView,
  trackLocalView,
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

test("a local selection links views and only its writer can reset it", () => {
  const region = channelStateKey("region");
  const host = { seq: 2, values: { [region]: '"North"' } };
  const overlay = applyLocalPatch({}, host, controlsMeta, { region: "South", threshold: 0.8 });
  assert.equal(overlay[region], '"South"');
  assert.equal(overlay[viewStateKey("controls", "root", "threshold", 1)], "0.8");
  assert.equal(
    effectiveViewModelState(mergeHostAndOverlay(host, overlay), chartMeta).values.region,
    "South",
  );
  assert.deepEqual(localViewOverrideStatus(overlay, controlsMeta), { any: true, writable: true });
  assert.deepEqual(localViewOverrideStatus(overlay, chartMeta), { any: true, writable: false });
  assert.equal(resetLocalView(overlay, chartMeta), overlay);
  assert.deepEqual(resetLocalView(overlay, controlsMeta), {});
  assert.equal(host.values[region], '"North"');
});

test("a writer's default is an explicit selection on an unset channel", () => {
  const reader = { ...chartMeta, state: { region: "West" } };
  const start = applyLocalPatch({}, undefined, controlsMeta, { region: "South" });
  const back = applyLocalPatch(start, undefined, controlsMeta, { region: "All" });
  assert.equal(back[channelStateKey("region")], '"All"');
  assert.equal(
    effectiveViewModelState(mergeHostAndOverlay(undefined, back), reader).values.region,
    "All",
  );
  const reset = resetLocalView(back, controlsMeta);
  assert.equal(mergeHostAndOverlay(undefined, reset), undefined);
  assert.equal(effectiveViewModelState(undefined, reader).values.region, "West");
});

test("invalid and read-only patches leave the local selections alone", () => {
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
});

test("a late typed consumer rejects only incompatible local values while mounted", () => {
  const local = createLocalViewState(new BehaviorSubject(undefined));
  const untyped = {
    ...controlsMeta,
    persistence: {
      ...controlsMeta.persistence,
      region: { scope: "channel", name: "region", mode: "read-write" },
    },
  };
  const controller = new AbortController();
  const region = channelStateKey("region");
  patchLocalView(local, untyped, { region: 3, threshold: 0.9 });
  trackLocalView(local, chartMeta, controller.signal);
  assert.deepEqual(local.currentOverlay(), {
    [viewStateKey("controls", "root", "threshold", 1)]: "0.9",
  });
  assert.equal(patchLocalView(local, untyped, { region: "South" }), true);
  for (const value of [null, 4])
    assert.equal(patchLocalView(local, untyped, { region: value }), false);
  assert.equal(local.currentOverlay()[region], '"South"');
  controller.abort();
  assert.equal(patchLocalView(local, untyped, { region: 4 }), true);
});

test("reader selections survive host edits, deletes and resubscription until Reset", () => {
  const region = channelStateKey("region");
  const other = channelStateKey("city");
  const host = new BehaviorSubject(undefined);
  const local = createLocalViewState(host);
  const docs = [];
  const sub = local.doc$.subscribe((doc) => docs.push(doc));
  assert.deepEqual(docs, [undefined]);
  patchLocalView(local, controlsMeta, { region: "South", threshold: 0.9 });
  for (const [seq, values] of [
    { [region]: '"West"' },
    { [region]: '"South"' },
    {},
    { [region]: '"East"', [other]: '"Berkeley"' },
  ].entries()) {
    host.next({ seq, values });
    assert.equal(docs.length, seq + 3);
    assert.equal(docs.at(-1).values[region], '"South"');
    assert.equal(docs.at(-1).values[other], values[other]);
  }
  sub.unsubscribe();
  host.next({ seq: 4, values: { [region]: '"North"' } });
  const again = local.doc$.subscribe((doc) => docs.push(doc));
  assert.equal(docs.at(-1).values[region], '"South"');
  assert.equal(docs.at(-1).values[viewStateKey("controls", "root", "threshold", 1)], "0.9");
  clearLocalView(local, controlsMeta);
  assert.equal(docs.at(-1), host.value);
  host.next({ seq: 5, values: {} });
  assert.equal(docs.at(-1), host.value);
  again.unsubscribe();
});

test("writing a new generation drops the previous local value for that view", () => {
  const before = applyLocalPatch({}, undefined, controlsMeta, { threshold: 0.7, region: "West" });
  const revised = { ...controlsMeta, state_since: { threshold: 2 } };
  assert.deepEqual(applyLocalPatch(before, undefined, revised, { threshold: 0.9 }), {
    [viewStateKey("controls", "root", "threshold", 2)]: "0.9",
    [channelStateKey("region")]: '"West"',
  });
});
