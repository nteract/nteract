import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { extractStateTargets, parseStateFlatKey, stateChangeRefusal } from "./state-shape.ts";
import { stateGenesis } from "./view-state-doc.ts";
import { stateDocUuid } from "../shared/document-ids.ts";
import { channelStateKey, viewStateKey } from "../shared/view-state.ts";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";

const hostFor = (views = {}) => ({
  viewMeta: (id) => views[id],
  channelTypeRules: (name) => {
    const rules = [];
    for (const vm of Object.values(views)) {
      for (const [key, rule] of Object.entries(vm.persistence ?? {})) {
        if (rule.scope === "channel" && rule.name === name && rule.type && rule.type !== "any") {
          rules.push({
            view_id: vm.view_id,
            key,
            type: rule.type,
            allowNull: vm.state[key] === null,
          });
        }
      }
    }
    return rules;
  },
});

const defaultViews = () => ({
  chart: {
    view_id: "chart",
    state: { threshold: 0.5, "a/b": "ok", run: null },
    persistence: {
      threshold: { scope: "shared", type: "number" },
      "a/b": { scope: "shared", type: "string" },
      run: { scope: "channel", name: "selection.run", type: "string", mode: "read-write" },
    },
    state_since: { threshold: 2, "a/b": 1 },
  },
  summary: {
    view_id: "summary",
    state: { count: 0 },
    persistence: {
      count: { scope: "channel", name: "confetti.total", type: "number", mode: "read" },
    },
    state_since: {},
  },
});

function changeBytes(live, fn) {
  const before = A.getHeads(live);
  const after = A.change(A.clone(live), fn);
  const fresh = A.getChangesSince(after, before);
  return { after, fresh };
}

test("parseStateFlatKey parses shared keys (including slash keys) and channel keys", () => {
  assert.deepEqual(parseStateFlatKey("channel/confetti.total/1"), {
    kind: "channel",
    name: "confetti.total",
  });
  assert.deepEqual(parseStateFlatKey("view/chart/root/a/b/3"), {
    kind: "view",
    viewId: "chart",
    modelId: "root",
    key: "a/b",
    gen: 3,
  });
  assert.equal(parseStateFlatKey("channel/confetti.total/2"), null);
  assert.equal(parseStateFlatKey("view/chart/root/threshold/0"), null);
  assert.equal(parseStateFlatKey("view/chart/other/threshold/1"), null);
  assert.equal(parseStateFlatKey("random"), null);
});

test("stateChangeRefusal accepts valid shared/channel sets and deletes, including slash model keys", async () => {
  const live = stateGenesis(await stateDocUuid(PAGE_ID));
  const host = hostFor(defaultViews());
  const kThresh = viewStateKey("chart", "root", "threshold", 2);
  const kSlash = viewStateKey("chart", "root", "a/b", 1);
  const kChan = channelStateKey("confetti.total", 1);

  const { after, fresh } = changeBytes(live, (d) => {
    d.values[kThresh] = new A.ImmutableString("0.75");
    d.values[kSlash] = new A.ImmutableString('"hi"');
    d.values[kChan] = new A.ImmutableString("42");
  });
  assert.equal(stateChangeRefusal(live, after, fresh, host), null);
  assert.deepEqual(extractStateTargets(fresh).sort(), ["channels", "view:chart"]);

  // Valid delete of current generation and channel key.
  const del = changeBytes(after, (d) => {
    delete d.values[kThresh];
    delete d.values[kChan];
  });
  assert.equal(stateChangeRefusal(after, del.after, del.fresh, host), null);
});

test("stateChangeRefusal refuses root ops, values map replacement, non-ImmutableString, and invalid JSON", async () => {
  const live = stateGenesis(await stateDocUuid(PAGE_ID));
  const host = hostFor(defaultViews());
  const kChan = channelStateKey("confetti.total", 1);

  // Replacing doc.values = {} emits a _root makeMap op.
  const replaceMap = changeBytes(live, (d) => {
    d.values = {};
  });
  assert.equal(
    stateChangeRefusal(live, replaceMap.after, replaceMap.fresh, host)?.code,
    "invalid_state",
  );

  // Touching doc.seq or doc.format is refused.
  const touchSeq = changeBytes(live, (d) => {
    d.seq = 99;
  });
  assert.equal(
    stateChangeRefusal(live, touchSeq.after, touchSeq.fresh, host)?.code,
    "invalid_state",
  );

  // Plain Automerge text (not ImmutableString) is refused.
  const makeText = changeBytes(live, (d) => {
    d.values[kChan] = "42";
  });
  assert.equal(
    stateChangeRefusal(live, makeText.after, makeText.fresh, host)?.code,
    "invalid_state",
  );

  // Invalid JSON and non-canonical JSON (e.g. "1.0" or padded whitespace) are refused.
  const badJson = changeBytes(live, (d) => {
    d.values[kChan] = new A.ImmutableString("{bad");
  });
  assert.equal(stateChangeRefusal(live, badJson.after, badJson.fresh, host)?.code, "invalid_state");

  const nonCanonical = changeBytes(live, (d) => {
    d.values[kChan] = new A.ImmutableString("1.0");
  });
  assert.equal(
    stateChangeRefusal(live, nonCanonical.after, nonCanonical.fresh, host)?.code,
    "invalid_state",
  );

  // Channel type rule mismatch (unmounted consumer declares number).
  const badType = changeBytes(live, (d) => {
    d.values[kChan] = new A.ImmutableString('"not-a-number"');
  });
  assert.equal(stateChangeRefusal(live, badType.after, badType.fresh, host)?.code, "invalid_state");
});

test("stateChangeRefusal refuses stale generation on both set and delete, and invalid intermediate changes", async () => {
  const live = stateGenesis(await stateDocUuid(PAGE_ID));
  const host = hostFor(defaultViews());
  const staleKey = viewStateKey("chart", "root", "threshold", 1);
  const currentKey = viewStateKey("chart", "root", "threshold", 2);
  const kChan = channelStateKey("confetti.total", 1);

  // Stale generation set -> state_stale_view.
  const staleSet = changeBytes(live, (d) => {
    d.values[staleKey] = new A.ImmutableString("0.9");
  });
  assert.equal(
    stateChangeRefusal(live, staleSet.after, staleSet.fresh, host)?.code,
    "state_stale_view",
  );

  // Stale generation delete -> state_stale_view (stale tab cannot prune/delete other gens).
  const seeded = A.change(A.clone(live), (d) => {
    d.values[staleKey] = new A.ImmutableString("0.9");
    d.values[currentKey] = new A.ImmutableString("0.8");
  });
  const staleDel = changeBytes(seeded, (d) => {
    delete d.values[staleKey];
  });
  assert.equal(
    stateChangeRefusal(seeded, staleDel.after, staleDel.fresh, host)?.code,
    "state_stale_view",
  );

  // Invalid intermediate change in a multi-change fresh batch is still refused even if overwritten.
  const before = A.getHeads(live);
  let multi = A.change(A.clone(live), (d) => {
    d.values[kChan] = new A.ImmutableString('"wrong-type"');
  });
  multi = A.change(multi, (d) => {
    d.values[kChan] = new A.ImmutableString("5");
  });
  const multiFresh = A.getChangesSince(multi, before);
  assert.equal(stateChangeRefusal(live, multi, multiFresh, host)?.code, "invalid_state");
});

test("stateChangeRefusal enforces quotas and allows Reset to reduce an over-quota doc and delete up to 32 keys", async () => {
  const persistence = {};
  const state = {};
  const state_since = {};
  for (let i = 0; i < 32; i++) {
    persistence[`k${i}`] = { scope: "shared", type: "string" };
    state[`k${i}`] = "";
    state_since[`k${i}`] = 1;
  }
  const host = hostFor({ big: { view_id: "big", state, persistence, state_since } });
  let doc = stateGenesis(await stateDocUuid(PAGE_ID));

  // Populate 32 keys (each 100 bytes), then verify a 32-key Reset delete succeeds in one change.
  const k = (i) => viewStateKey("big", "root", `k${i}`, 1);
  doc = A.change(doc, (d) => {
    for (let i = 0; i < 32; i++)
      d.values[k(i)] = new A.ImmutableString(JSON.stringify("x".repeat(50)));
  });
  const reset32 = changeBytes(doc, (d) => {
    for (let i = 0; i < 32; i++) delete d.values[k(i)];
  });
  assert.equal(stateChangeRefusal(doc, reset32.after, reset32.fresh, host), null);

  // Over-quota document (> MAX_VIEW_BYTES = 32 KiB): growing further is refused with state_too_large,
  // while deleting keys to strictly reduce bytes is allowed!
  let over = stateGenesis(await stateDocUuid(PAGE_ID));
  const chunk = JSON.stringify("a".repeat(3500));
  over = A.change(over, (d) => {
    for (let i = 0; i < 10; i++) d.values[k(i)] = new A.ImmutableString(chunk);
  });
  const grow = changeBytes(over, (d) => {
    d.values[k(10)] = new A.ImmutableString(chunk);
  });
  assert.equal(stateChangeRefusal(over, grow.after, grow.fresh, host)?.code, "state_too_large");

  const shrink = changeBytes(over, (d) => {
    delete d.values[k(0)];
  });
  assert.equal(stateChangeRefusal(over, shrink.after, shrink.fresh, host), null);
});
