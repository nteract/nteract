// Unit tests for the browser plain view-state state machine and RxJS store
// (`viewer/view-state-store.ts`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import {
  ViewStateClient,
  confirmedViewStateDoc,
  effectiveViewStateDoc,
  initialViewStateClientState,
  parseViewStateSnapshot,
  viewStateClientStep,
} from "./view-state-store.ts";

const DOC = "aa".repeat(16);
const K_A = "view/a/root/count/1";
const K_B = "view/b/root/count/1";

test("viewStateClientStep gates sends on host join snapshot and replays queued writes on reconnect", () => {
  let state = initialViewStateClientState({ writeAuthority: true });
  assert.equal(confirmedViewStateDoc(state), undefined);
  assert.equal(effectiveViewStateDoc(state), undefined);

  // Seed marks ready without regressing newer seq.
  let step = viewStateClientStep(state, { type: "seed", seq: 2, values: { [K_A]: "1" } });
  state = step.state;
  assert.deepEqual(step.effects, [{ type: "notify_ready" }]);
  assert.equal(confirmedViewStateDoc(state)?.seq, 2);

  // Offline commit updates optimistic doc immediately and buffers until connected + host snapshot.
  step = viewStateClientStep(state, {
    type: "commit",
    op: { view_id: "a", patch: { count: 2 } },
    sets: { [K_A]: "2" },
    deletes: [],
  });
  state = step.state;
  assert.deepEqual(step.effects, []);
  assert.equal(effectiveViewStateDoc(state)?.values?.[K_A], "2");
  assert.equal(confirmedViewStateDoc(state)?.values?.[K_A], "1");

  // Connecting to an older host (no `t: "state"` join snapshot yet) MUST NOT send `t: "state"`.
  step = viewStateClientStep(state, { type: "connected", writeAuthority: true });
  state = step.state;
  assert.deepEqual(step.effects, []);
  assert.equal(state.pending[0].status, "queued");

  // Host's join snapshot proves `t: "state"` support on this socket and flushes head write.
  step = viewStateClientStep(state, {
    type: "frame",
    frame: { t: "state", doc: DOC, seq: 2, values: { [K_A]: "1" } },
  });
  state = step.state;
  assert.deepEqual(step.effects, [
    { type: "send", r: 1, op: { view_id: "a", patch: { count: 2 } } },
  ]);
  assert.equal(state.pending[0].status, "inflight");

  // Disconnecting resets inflight back to queued and clears hostSupportsState for next socket.
  step = viewStateClientStep(state, { type: "disconnected" });
  state = step.state;
  assert.equal(state.pending[0].status, "queued");
  assert.equal(state.hostSupportsState, false);

  step = viewStateClientStep(state, { type: "connected", writeAuthority: true });
  state = step.state;
  assert.deepEqual(step.effects, []);
  step = viewStateClientStep(state, {
    type: "frame",
    frame: { t: "state", doc: DOC, seq: 2, values: { [K_A]: "1" } },
  });
  state = step.state;
  assert.equal(step.effects.length, 1);
  assert.equal(step.effects[0].type, "send");

  // Peer delta for K_B updates confirmed without clobbering inflight K_A.
  step = viewStateClientStep(state, {
    type: "frame",
    frame: { t: "state", doc: DOC, seq: 3, sets: { [K_B]: "9" } },
  });
  state = step.state;
  assert.equal(confirmedViewStateDoc(state)?.values?.[K_B], "9");
  assert.equal(effectiveViewStateDoc(state)?.values?.[K_A], "2");
  assert.equal(effectiveViewStateDoc(state)?.values?.[K_B], "9");

  // Host ack clears pending entry and advances confirmed state.
  step = viewStateClientStep(state, {
    type: "frame",
    frame: { t: "state", doc: DOC, r: 1, seq: 4, sets: { [K_A]: "2" } },
  });
  state = step.state;
  assert.equal(state.pending.length, 0);
  assert.equal(confirmedViewStateDoc(state)?.values?.[K_A], "2");
  assert.equal(confirmedViewStateDoc(state)?.seq, 4);
});

test("ViewStateClient enforces strict FIFO ordering so a transient retry never overtakes a newer write", () => {
  const scheduler = new VirtualTimeScheduler();
  const sent = [];
  const client = new ViewStateClient({
    send: (r, op) => {
      sent.push({ r, op });
      return true;
    },
    writeAuthority: true,
    scheduler,
  });
  client.seed({ seq: 0, values: {} });
  client.onConnected(true);
  client.onFrame({ t: "state", doc: DOC, seq: 0, values: {} });

  // Commit r=1 (count: 5), then immediately commit r=2 (count: 6).
  client.commit({ view_id: "a", patch: { count: 5 } }, { sets: { [K_A]: "5" }, deletes: [] });
  client.commit({ view_id: "a", patch: { count: 6 } }, { sets: { [K_A]: "6" }, deletes: [] });
  assert.equal(client.doc?.values?.[K_A], "6", "optimistic doc shows latest value at 0ms");
  assert.equal(sent.length, 1, "only head r=1 is inflight; r=2 waits in FIFO order");
  assert.equal(sent[0].r, 1);

  // r=1 hits rate limit: r=2 MUST stay queued behind r=1 so r=1 retry cannot overwrite r=2.
  client.onFrame({
    t: "state",
    doc: DOC,
    r: 1,
    error: { code: "state_rate_limited", message: "slow down" },
  });
  assert.equal(sent.length, 1);
  scheduler.flush();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].r, 1, "r=1 retries first");

  // Once r=1 acks, r=2 immediately dispatches and settles as the final durable value (6).
  client.onFrame({ t: "state", doc: DOC, r: 1, seq: 1, sets: { [K_A]: "5" } });
  assert.equal(sent.length, 3);
  assert.equal(sent[2].r, 2);
  assert.equal(client.doc?.values?.[K_A], "6");
  client.onFrame({ t: "state", doc: DOC, r: 2, seq: 2, sets: { [K_A]: "6" } });
  assert.equal(client.hasPending(), false);
  assert.equal(client.ackedDoc?.values?.[K_A], "6");
  client.close();
});

test("ViewStateClient drops only the refused entry on terminal error and dispatches the next queued write", () => {
  const scheduler = new VirtualTimeScheduler();
  const sent = [];
  const client = new ViewStateClient({
    send: (r, op) => {
      sent.push({ r, op });
      return true;
    },
    writeAuthority: true,
    scheduler,
  });
  client.seed({ seq: 0, values: {} });
  client.onConnected(true);
  client.onFrame({ t: "state", doc: DOC, seq: 0, values: {} });

  client.commit({ view_id: "a", patch: { count: 1 } }, { sets: { [K_A]: "1" }, deletes: [] });
  client.commit({ view_id: "b", patch: { count: 5 } }, { sets: { [K_B]: "5" }, deletes: [] });
  assert.equal(sent.length, 1);

  // Terminal refusal on view A drops ONLY view A and dispatches view B immediately.
  client.onFrame({
    t: "state",
    doc: DOC,
    r: sent[0].r,
    error: { code: "state_stale_view", message: "stale" },
  });
  assert.equal(client.doc?.values?.[K_A], undefined);
  assert.equal(client.doc?.values?.[K_B], "5");
  assert.equal(sent.length, 2);
  assert.equal(sent[1].op.view_id, "b");

  // Transient rate-limit error on view B retries 3 times then drops on 4th failure.
  for (let i = 0; i < 3; i++) {
    client.onFrame({
      t: "state",
      doc: DOC,
      r: sent[1].r,
      error: { code: "state_rate_limited", message: "slow down" },
    });
    assert.equal(client.hasPending(), true);
    scheduler.flush();
  }
  assert.equal(sent.length, 5);
  client.onFrame({
    t: "state",
    doc: DOC,
    r: sent[1].r,
    error: { code: "state_rate_limited", message: "still limited" },
  });
  assert.equal(client.hasPending(), false);
  assert.equal(client.doc?.values?.[K_B], undefined);

  client.close();
});

test("ViewStateClient full host snapshot overwrites confirmed state and clears deleted keys on reconnect", async () => {
  const client = new ViewStateClient({ send: () => true, writeAuthority: false });
  const readyPromise = client.whenReady();
  client.onFrame({
    t: "state",
    doc: DOC,
    seq: 3,
    values: { [K_A]: "7" },
  });
  assert.equal(await readyPromise, true);
  assert.equal(client.ackedDoc?.values?.[K_A], "7");

  // After reconnect, host sends empty snapshot (keys were reset while offline).
  client.onFrame({ t: "state", doc: DOC, seq: 4, values: {} });
  assert.deepEqual(client.ackedDoc?.values, {});
  assert.deepEqual(client.doc?.values, {});

  // A late older snapshot from a retired socket MUST NOT regress confirmedSeq or values.
  client.onFrame({ t: "state", doc: DOC, seq: 2, values: { [K_A]: "999" } });
  assert.equal(client.ackedDoc?.seq, 4);
  assert.deepEqual(client.ackedDoc?.values, {});
  client.close();
});

test("ViewStateClient.reset clears replica state without completing observables or breaking post-rekey writes", async () => {
  const scheduler = new VirtualTimeScheduler();
  const sent = [];
  let ackedNotifications = 0;
  const client = new ViewStateClient({
    send: (r, op) => {
      sent.push({ r, op });
      return true;
    },
    scheduler,
    writeAuthority: true,
    onAckedChange: () => {
      ackedNotifications++;
    },
  });

  const seen = [];
  let completed = false;
  const sub = client.doc$.subscribe({
    next: (doc) => seen.push(doc),
    complete: () => {
      completed = true;
    },
  });

  // A waiter registered before reset stays pending and resolves true after post-reset seed.
  const initialSeen = seen.length;
  const preResetWaiter = client.whenReady();
  client.reset();
  assert.equal(seen.length, initialSeen);
  assert.equal(ackedNotifications, 0);

  // Seed, connect, commit a write that enters retry_waiting, then reset (simulating #rekey).
  client.seed({ seq: 2, values: { [K_A]: "1" } });
  assert.equal(await preResetWaiter, true);
  client.onConnected(true);
  client.onFrame({ t: "state", doc: DOC, seq: 2, values: { [K_A]: "1" } });
  assert.equal(
    client.commit({ view_id: "v", patch: { a: 2 } }, { sets: { [K_A]: "2" }, deletes: [] }),
    true,
  );
  const firstR = sent[0].r;
  client.onFrame({
    t: "state",
    doc: DOC,
    r: firstR,
    error: { code: "state_rate_limited", message: "slow down" },
  });
  assert.equal(client.hasPending(), true);
  const settledPromise = client.whenSettled();

  client.reset();
  await settledPromise;
  assert.equal(completed, false, "reset must not complete doc$");
  assert.equal(client.isReady(), false);
  assert.equal(client.hasPending(), false);
  assert.equal(client.doc, undefined);
  assert.equal(client.ackedDoc, undefined);

  // A waiter registered before a second reset stays alive and resolves true once seeded.
  const readyAcrossReset = client.whenReady();
  const afterFirstResetSeen = seen.length;
  const afterFirstResetAcked = ackedNotifications;
  client.reset();
  assert.equal(seen.length, afterFirstResetSeen);
  assert.equal(ackedNotifications, afterFirstResetAcked);

  // Flushing virtual timers must not resend the cancelled pre-reset retry.
  scheduler.flush();
  assert.equal(sent.length, 1);

  client.seed({ seq: 1, values: { [K_A]: "10" } });
  assert.equal(await readyAcrossReset, true);
  assert.equal(client.isReady(), true);
  assert.equal(client.doc?.values?.[K_A], "10");

  // Reconnect + join snapshot + commit uses a strictly monotonic request id `r`.
  client.onConnected(true);
  client.onFrame({ t: "state", doc: DOC, seq: 1, values: { [K_A]: "10" } });
  assert.equal(
    client.commit({ view_id: "v", patch: { b: 5 } }, { sets: { [K_B]: "5" }, deletes: [] }),
    true,
  );
  assert.equal(sent.length, 2);
  assert.ok(sent[1].r > firstR, "nextR stays monotonic across reset");
  assert.equal(client.doc?.values?.[K_B], "5");

  // Terminal close resolves pending waiters false, completes doc$, and rejects reset/seed.
  client.reset();
  const waiterClosedByClose = client.whenReady();
  client.close();
  assert.equal(await waiterClosedByClose, false);
  assert.equal(completed, true);
  assert.equal(client.isReady(), false);
  assert.equal(await client.whenReady(), false);
  client.reset();
  client.seed({ seq: 99, values: { [K_A]: "99" } });
  assert.equal(client.isReady(), false);
  sub.unsubscribe();
});

test("parseViewStateSnapshot validates seq and keeps only string values", () => {
  assert.deepEqual(parseViewStateSnapshot({ seq: 0, values: { [K_A]: "1", nonString: 2 } }), {
    seq: 0,
    values: { [K_A]: "1" },
  });
  for (const bad of [
    undefined,
    null,
    [],
    { seq: -1, values: {} },
    { seq: 1.5, values: {} },
    { seq: Number.NaN, values: {} },
    { seq: Number.POSITIVE_INFINITY, values: {} },
    { seq: "1", values: {} },
    { seq: 1, values: null },
    { seq: 1, values: [] },
  ]) {
    assert.equal(parseViewStateSnapshot(bad), undefined);
  }
});
