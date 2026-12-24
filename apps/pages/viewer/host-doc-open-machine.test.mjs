// The host-doc-open table over every state and event, run through the pure
// machine. Its interpreter (host-doc-replica.ts) and PageSession's use of it
// are covered in host-doc-replica.test.mjs, view-replicas.test.mjs and
// session-sources.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { runTable } from "../shared/machine-test.ts";
import { parseDocumentDescriptor } from "../model/document-types.ts";
import {
  OPEN_ATTEMPTS,
  REJECT,
  discoveryEvent,
  hostDocOpenMachine,
  retryDelay,
} from "./host-doc-open-machine.ts";

const S1 = "s1";
const S2 = "s2";
const closed = { name: "closed" };
const checked = { name: "closed", checked: true };
const absent = { name: "absent" };
const waiting = (attempt = 1) => ({ name: "absent", id: S1, attempt });
const unserved = { name: "unserved" };
const unreadable = { name: "unreadable" };
const retired = { name: "retired" };
const opening = (attempt, id = S1) => ({ name: "opening", attempt, id });
const reading = { ...opening(1), stored: true };
const retrying = (attempt) => ({ name: "retrying", attempt, id: S1 });
const failed = { name: "failed", attempt: OPEN_ATTEMPTS, id: S1 };
const ready = (id = S1) => ({ name: "ready", id });

const named = (id = S1) => ({ type: "discovered", answer: "named", id });
const answer = (kind) => ({ type: "discovered", answer: kind });
const wanted = { type: "wanted", id: S1 };
const stored = { type: "stored", id: S1 };
const settled = (type, attempt = 1) => ({ type, attempt });
const retire = { type: "retire" };
const close = { type: "close" };
const halt = { type: "halt" };

const lookup = (attempt, id = S1) => ({ type: "lookup", attempt, id });
const cancel = (attempt = 1) => ({ type: "cancel", attempt });
const schedule = (attempt) => ({ type: "schedule", attempt, delay: retryDelay(attempt) });
const install = (attempt = 1) => ({ type: "install", attempt });
const clearTimer = { type: "clearTimer" };
const uninstall = { type: "uninstall" };

const go = (state, effects = []) => ({ state, effects });
const no = (state, rejected) => ({ state, effects: [], rejected });
const row = (label, state, event, expect, kase) => ({
  label: `${state.name}: ${label}`,
  state,
  event,
  expect,
  ...(kase && { case: kase }),
});

/** `state` through a connection's discovery. Leaving it runs `stop`; it is
 * already where the quiet answer `same` leads. */
const discoveries = (state, stop = [], same) => [
  row("discovery names it", state, named(), go(opening(1), [...stop, lookup(1)]), "named"),
  ...[
    ["none", absent],
    ["unaware", unserved],
    ["unreadable", unreadable],
  ].map(([kind, next]) =>
    row(
      `discovery answers ${kind}`,
      state,
      answer(kind),
      kind === same ? no(state, REJECT.same) : go(next, stop),
      kind,
    ),
  ),
];
/** Answers no lookup of `state` made: each is a cancelled one's. */
const late = (state, types, kase) =>
  types.map((type) =>
    row(`a late ${type}`, state, settled(type, 9), no(state, REJECT.stale), kase),
  );
const ANSWERS = ["missing", "opened", "lookupFailed", "timer"];

const ROWS = [
  // closed
  ...discoveries(closed),
  row("an ask waits for a connection", closed, wanted, no(closed, REJECT.closed)),
  row("an ask reads this tab's copy", closed, stored, go(reading, [lookup(1)]), "look"),
  row("that copy is read once", checked, stored, no(checked, REJECT.checked), "checked"),
  row(
    "a connection looks after a stored miss",
    checked,
    named(),
    go(opening(1), [lookup(1)]),
    "named",
  ),
  ...late(closed, ANSWERS),
  row("retire", closed, retire, go(retired)),
  row("close", closed, close, no(closed, REJECT.closed), "closed"),
  row("a replaced backend's copy is unread", checked, close, go(closed), "checked"),
  row("halt", closed, halt, no(closed, REJECT.idle)),

  // absent, with nothing asking and with a lookup waiting on the host
  ...discoveries(absent, [], "none"),
  row(
    "a new connection asks again",
    waiting(3),
    named(),
    go(opening(1), [cancel(3), lookup(1)]),
    "named",
  ),
  row(
    "a new connection ends the wait",
    waiting(),
    answer("none"),
    go(absent, [cancel()]),
    "waiting",
  ),
  row("an ask looks it up", absent, wanted, go(opening(1), [lookup(1)]), "look"),
  row("one lookup is enough", waiting(), wanted, no(waiting(), REJECT.waiting), "waiting"),
  row("the host answered", absent, stored, no(absent, REJECT.answered)),
  row(
    "the host creates it",
    waiting(2),
    settled("opened", 2),
    go(ready(), [install(2)]),
    "current",
  ),
  row("the wait ends", waiting(), settled("lookupFailed"), go(absent), "current"),
  ...late(waiting(), ["opened", "lookupFailed"], "stale"),
  ...late(absent, ["missing", "timer"]),
  row("retire", absent, retire, go(retired), "resting"),
  row("retire stops the wait", waiting(), retire, go(retired, [cancel()]), "waiting"),
  row("close", absent, close, go(closed), "resting"),
  row("close stops the wait", waiting(), close, go(closed, [cancel()]), "waiting"),
  row("halt", absent, halt, no(absent, REJECT.idle), "resting"),
  row("halt stops the wait", waiting(), halt, go(absent, [cancel()]), "waiting"),

  // unserved, unreadable, failed: the answer stands until a connection
  ...[
    [unserved, "unaware"],
    [unreadable, "unreadable"],
    [failed, undefined],
  ].flatMap(([state, same]) => [
    ...discoveries(state, [], same),
    row("an ask waits for the next connection", state, wanted, no(state, REJECT.answered)),
    row("the host answered", state, stored, no(state, REJECT.answered)),
    ...late(state, ANSWERS),
    row("retire", state, retire, go(retired)),
    row("close", state, close, go(closed)),
    row("halt", state, halt, no(state, REJECT.idle)),
  ]),

  // opening
  ...discoveries(opening(2), [cancel(2)]),
  row(
    "a connection replaces a stored read",
    reading,
    named(),
    go(opening(1), [cancel(), lookup(1)]),
    "stored",
  ),
  row("already looking", opening(1), wanted, no(opening(1), REJECT.looking)),
  row("already looking", opening(1), stored, no(opening(1), REJECT.looking)),
  row(
    "the host has none, and it waits",
    opening(2),
    settled("missing", 2),
    go(waiting(2)),
    "current",
  ),
  row(
    "a stored read waits for nobody",
    reading,
    settled("missing"),
    go(checked, [cancel()]),
    "stored",
  ),
  row("found", opening(2), settled("opened", 2), go(ready(), [install(2)]), "current"),
  row("found in this tab's copy", reading, settled("opened"), go(ready(), [install()]), "current"),
  row("failed once", opening(1), settled("lookupFailed"), go(retrying(1), [schedule(1)]), "retry"),
  row(
    "failed for the last time",
    opening(OPEN_ATTEMPTS),
    settled("lookupFailed", OPEN_ATTEMPTS),
    go(failed),
    "exhausted",
  ),
  row("this tab has no copy", reading, settled("lookupFailed"), go(checked), "stored"),
  ...late(opening(1), ["missing", "opened", "lookupFailed"], "stale"),
  ...late(opening(1), ["timer"]),
  row("retire", opening(1), retire, go(retired, [cancel()])),
  row("close", opening(1), close, go(closed, [cancel()])),
  row("halt", opening(1), halt, go(closed, [cancel()])),

  // retrying
  ...discoveries(retrying(2), [clearTimer]),
  row("already looking", retrying(1), wanted, no(retrying(1), REJECT.looking)),
  row("already looking", retrying(1), stored, no(retrying(1), REJECT.looking)),
  row("the retry runs", retrying(2), settled("timer", 2), go(opening(3), [lookup(3)]), "current"),
  ...late(retrying(1), ["timer"], "stale"),
  ...late(retrying(1), ["missing", "opened", "lookupFailed"]),
  row("retire", retrying(1), retire, go(retired, [clearTimer])),
  row("close", retrying(1), close, go(closed, [clearTimer])),
  row("halt", retrying(1), halt, go(closed, [clearTimer])),

  // ready
  row("it stays open on a new connection", ready(), named(), no(ready(), REJECT.ready), "same"),
  row(
    "discovery names another document",
    ready(),
    named(S2),
    go(opening(1, S2), [uninstall, lookup(1, S2)]),
    "other",
  ),
  ...discoveries(ready(), [uninstall]).slice(1),
  row("already open", ready(), wanted, no(ready(), REJECT.ready)),
  row("already open", ready(), stored, no(ready(), REJECT.ready)),
  ...late(ready(), ANSWERS),
  row("retire", ready(), retire, go(retired, [uninstall])),
  row("close", ready(), close, go(closed, [uninstall])),
  row("halt", ready(), halt, no(ready(), REJECT.idle)),

  // retired
  ...[named(), wanted, stored, retire, close].map((event) =>
    row(`${event.type} opens nothing`, retired, event, no(retired, REJECT.retired)),
  ),
  ...late(retired, ANSWERS),
  row("halt", retired, halt, no(retired, REJECT.idle)),
];

test("the host-doc-open table covers every state and event", async () => {
  const result = await runTable(hostDocOpenMachine, ROWS);
  assert.equal(result.pairs, 90);
  assert.equal(result.unreachable, 0);
});

test("the table's effects only find, wait, adopt and drop: none writes the document", () => {
  const effects = ROWS.flatMap((r) => r.expect.effects);
  assert.deepEqual([...new Set(effects.map((effect) => effect.type))].sort(), [
    "cancel",
    "clearTimer",
    "install",
    "lookup",
    "schedule",
    "uninstall",
  ]);
});

test("a stored lookup never retries or gives up, and an absent replica waits with both fields or neither", () => {
  for (const state of [
    { ...retrying(1), stored: true },
    { ...failed, stored: true },
    { name: "closed", checked: false },
    { name: "absent", id: S1 },
    { name: "absent", attempt: 1 },
  ])
    assert.throws(() => hostDocOpenMachine.assertState(state), JSON.stringify(state));
});

test("a stored read happens once per backend: a miss, then a close, reads again", () => {
  let { state } = hostDocOpenMachine.step(hostDocOpenMachine.initial, stored);
  ({ state } = hostDocOpenMachine.step(state, settled("lookupFailed")));
  assert.deepEqual(state, checked);
  assert.equal(hostDocOpenMachine.step(state, stored).rejected, REJECT.checked);
  ({ state } = hostDocOpenMachine.step(state, close));
  assert.deepEqual(hostDocOpenMachine.step(state, stored).state, reading);
});

test("retries back off as the comments document's do, then stop at the attempt limit", () => {
  let { state } = hostDocOpenMachine.step(hostDocOpenMachine.initial, named());
  for (let attempt = 1; attempt < OPEN_ATTEMPTS; attempt++) {
    const failedOnce = hostDocOpenMachine.step(state, settled("lookupFailed", attempt));
    assert.deepEqual(failedOnce.effects, [schedule(attempt)]);
    ({ state } = hostDocOpenMachine.step(failedOnce.state, settled("timer", attempt)));
  }
  ({ state } = hostDocOpenMachine.step(state, settled("lookupFailed", OPEN_ATTEMPTS)));
  assert.deepEqual(state, failed);
});

test("a discovery answer becomes one event", () => {
  const descriptor = (format = 1, type = "pages.sources") => ({ id: "abc", type, format });
  const event = (connection) => discoveryEvent(connection, parseDocumentDescriptor);
  const page = { id: "p", type: "pages.page", format: 3 };
  assert.deepEqual(event({ documents: { page, sources: descriptor() } }), named("abc"));
  assert.deepEqual(event({ documents: { page } }), answer("none"));
  // An older host's discovery carries no document map.
  assert.deepEqual(event({ documentId: "p" }), answer("unaware"));
  assert.deepEqual(event({ documents: [] }), answer("unaware"));
  assert.deepEqual(event({ documents: { page, sources: descriptor(2) } }), answer("unreadable"));
  assert.deepEqual(
    event({ documents: { page, sources: descriptor(3, "pages.page") } }),
    answer("unreadable"),
  );
  assert.deepEqual(event({ documents: { page, sources: null } }), answer("unreadable"));
});

test("after a halt nothing is in flight or armed, and a late timer or lookup answer is rejected", () => {
  for (const start of [closed, absent, waiting(), opening(1), retrying(2), failed, ready()]) {
    const halted = hostDocOpenMachine.step(start, halt);
    const state = halted.rejected ? start : halted.state;
    assert.ok(!["opening", "retrying"].includes(state.name), JSON.stringify(state));
    assert.ok(state.name !== "absent" || state.attempt === undefined, JSON.stringify(state));
    assert.ok(!halted.effects.some(({ type }) => type === "lookup" || type === "schedule"));
    // A late timer or lookup answer after the halt starts nothing.
    for (const type of ANSWERS)
      for (const attempt of [1, 2])
        assert.ok(
          hostDocOpenMachine.step(state, settled(type, attempt)).rejected,
          `${state.name} took a late ${type}`,
        );
  }
});
