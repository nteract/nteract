import assert from "node:assert/strict";
import test from "node:test";
import { ProjectCovers, answeredCover, projectCoverTransition } from "./project-covers.ts";

const rows = [{ id: "a", activityAt: "2026-03-01T00:00:00Z" }];
const STATES = [
  { name: "idle" },
  { name: "requested" },
  { name: "shown", rows, more: false },
  { name: "failed" },
];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a cover's transitions over every state and event", () => {
  const next = (event) => STATES.map((state) => projectCoverTransition(state, event));
  assert.deepEqual(
    next({ type: "visible" }).map(({ state, fetch }) => [state.name, fetch]),
    [
      ["requested", true],
      ["requested", false],
      ["shown", false],
      ["requested", true],
    ],
  );
  assert.deepEqual(
    next({ type: "answered", rows, more: true }).map(({ state }) => state.name),
    ["idle", "shown", "shown", "failed"],
  );
  assert.deepEqual(
    next({ type: "failed" }).map(({ state }) => state.name),
    ["idle", "failed", "shown", "failed"],
  );
  // An event that changes nothing returns the same state and starts nothing.
  for (const state of STATES)
    for (const event of [
      { type: "visible" },
      { type: "answered", rows, more: false },
      { type: "failed" },
    ]) {
      const after = projectCoverTransition(state, event);
      if (after.state.name === state.name && state.name !== "shown")
        assert.equal(after.state, state);
      if (after.state === state) assert.equal(after.fetch, false);
    }
  assert.deepEqual(
    projectCoverTransition(STATES[1], { type: "answered", rows, more: true }).state,
    {
      name: "shown",
      rows,
      more: true,
    },
  );
});

/** An observer the test drives: `show(element)` reports it in view. */
function fakeObserver() {
  const watched = new Set();
  let report = () => {};
  return {
    watched,
    factory: (callback) => {
      report = callback;
      return {
        observe: (target) => watched.add(target),
        unobserve: (target) => watched.delete(target),
        disconnect: () => watched.clear(),
      };
    },
    show: (target) => report([{ target, isIntersecting: true }]),
  };
}

test("a cover asks once it comes into view, at most `concurrency` at a time", async () => {
  const observer = fakeObserver();
  const pending = new Map();
  const asked = [];
  const covers = new ProjectCovers({
    observer: observer.factory,
    concurrency: 2,
    fetch: (id) => {
      asked.push(id);
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
  });
  const elements = ["p1", "p2", "p3"].map((id) => ({ id }));
  // A cover may register before the loader connects: its effect runs first.
  const stops = elements.map((element) => covers.observe(element, element.id));
  const stop = covers.connect();
  assert.equal(observer.watched.size, 3);
  assert.deepEqual(asked, [], "nothing asks before it is in view");
  for (const element of elements) observer.show(element);
  observer.show(elements[0]);
  assert.deepEqual(asked, ["p1", "p2"], "the third waits for a free slot");
  pending.get("p1").resolve({ rows, more: false });
  await tick();
  assert.deepEqual(asked, ["p1", "p2", "p3"]);
  pending.get("p2").reject(new Error("offline"));
  await tick();
  const state = (id) => covers.store.snapshot().get(id)?.name;
  assert.deepEqual(["p1", "p2", "p3"].map(state), ["shown", "failed", "requested"]);
  // A failed cover asks again when it comes back into view, not before.
  observer.show(elements[1]);
  assert.equal(asked.filter((id) => id === "p2").length, 2);
  stops[0]();
  assert.equal(observer.watched.has(elements[0]), false);
  stop();
});

test("stopping drops answers in flight; the next connection asks again", async () => {
  const observer = fakeObserver();
  const pending = [];
  const covers = new ProjectCovers({
    observer: observer.factory,
    fetch: (id, signal) => new Promise((resolve) => pending.push({ id, signal, resolve })),
  });
  const element = {};
  covers.observe(element, "p1");
  const stop = covers.connect();
  observer.show(element);
  stop();
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve({ rows, more: false });
  await tick();
  assert.equal(covers.store.snapshot().get("p1").name, "requested");
  const again = covers.connect();
  assert.equal(pending.length, 2, "the requested cover goes out under the new connection");
  assert.equal(observer.watched.has(element), true);
  pending[1].resolve({ rows, more: true });
  await tick();
  assert.deepEqual(covers.store.snapshot().get("p1"), { name: "shown", rows, more: true });
  again();
});

test("without an observer every cover asks at once", async () => {
  const asked = [];
  const covers = new ProjectCovers({
    observer: null,
    fetch: async (id) => (asked.push(id), { rows: [], more: false }),
  });
  covers.observe({}, "p1");
  const stop = covers.connect();
  covers.observe({}, "p2");
  await tick();
  assert.deepEqual(asked, ["p1", "p2"]);
  stop();
});

test("an answer fills a cover's previews, count and age", () => {
  const cover = {
    id: "p1",
    count: 1,
    exact: false,
    activityAt: "2026-02-01T00:00:00Z",
    previews: [],
  };
  assert.equal(answeredCover(cover, undefined), cover);
  assert.equal(answeredCover(cover, { name: "requested" }), cover);
  const pages = [
    { id: "a", activityAt: "2026-03-01T00:00:00Z" },
    { id: "b", activityAt: "2026-01-01T00:00:00Z" },
    { id: "c", activityAt: null },
  ];
  assert.deepEqual(answeredCover(cover, { name: "shown", rows: pages, more: false }), {
    id: "p1",
    count: 3,
    exact: true,
    activityAt: "2026-03-01T00:00:00Z",
    previews: pages.slice(0, 2),
  });
  // A count the record gave stands where one request can't reach the end.
  const counted = { ...cover, count: 120, exact: true };
  const partial = answeredCover(counted, { name: "shown", rows: pages, more: true });
  assert.deepEqual([partial.count, partial.exact], [120, true]);
  // One below the rows that loaded is out of date: they are a floor.
  const stale = answeredCover({ ...counted, count: 2 }, { name: "shown", rows: pages, more: true });
  assert.deepEqual([stale.count, stale.exact], [3, false]);
  const whole = answeredCover(counted, { name: "shown", rows: pages, more: false });
  assert.deepEqual([whole.count, whole.exact], [3, true]);
  // The Project record's own time stands when it is the later one.
  const empty = answeredCover(cover, { name: "shown", rows: [], more: true });
  assert.deepEqual([empty.count, empty.exact, empty.activityAt], [0, false, cover.activityAt]);
});
