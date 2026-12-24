import assert from "node:assert/strict";
import test from "node:test";
import { VirtualTimeScheduler } from "rxjs";
import { loadTable, runTable } from "../shared/machine-test.ts";
import { openHoldMachine } from "./open-hold-machine.ts";
import { HOLD_MS, OpenHold } from "./open-hold.ts";

const TABLE = new URL("../test/fixtures/machines/open-hold.json", import.meta.url);

test("the open-hold table runs through the pure machine", async () => {
  assert.deepEqual(await runTable(openHoldMachine, loadTable(TABLE)), {
    rows: 28,
    pairs: 22,
    unreachable: 2,
    cases: 9,
  });
});

/** A browser whose frames the test takes: `frame()` captures the old screen
 * and runs the update, as a skipped transition does by itself. */
function browser({ transitions = true, visibilityState = "visible" } = {}) {
  const log = [];
  const busy = new Set();
  const views = [];
  const document = {
    visibilityState,
    documentElement: {
      setAttribute: (name) => busy.add(name),
      removeAttribute: (name) => busy.delete(name),
    },
    ...(transitions && {
      startViewTransition(update) {
        const view = { released: false, skipped: false, done: null };
        view.frame = () => {
          view.done ??= update().then(() => {
            view.released = true;
          });
        };
        views.push(view);
        return {
          skipTransition: () => {
            view.skipped = true;
            queueMicrotask(view.frame);
          },
          ready: Promise.reject(new Error("skipped")),
          finished: Promise.resolve(),
        };
      },
    }),
  };
  let visit = 1;
  const scheduler = new VirtualTimeScheduler();
  const hold = new OpenHold({ document, visit: () => visit, scheduler });
  return {
    hold,
    views,
    log,
    busy,
    /** An open: it counts as a navigation when it starts. */
    open: (name) => () => {
      visit++;
      log.push(name);
      return name;
    },
    navigate: () => visit++,
    visit: () => visit,
    /** Run virtual time to `ms`. */
    async at(ms) {
      scheduler.schedule(() => {}, ms - scheduler.now());
      scheduler.maxFrames = ms;
      scheduler.flush();
      await settle();
    },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the move starts once the old screen is pictured, and its first draw reveals it", async () => {
  const b = browser();
  const moved = b.hold.move(b.open("page"), true);
  assert.deepEqual(b.log, [], "the old screen is untouched while it is pictured");
  b.hold.dispatch({ type: "drawn", visit: b.visit() });
  b.views[0].frame();
  assert.equal(await moved, "page");
  assert.equal(b.views[0].released, false);
  assert.ok(b.busy.has("aria-busy"));
  b.hold.dispatch({ type: "drawn", visit: b.visit() });
  await settle();
  assert.equal(b.views[0].released, true);
  assert.equal(b.views[0].skipped, false, "it fades");
  assert.equal(b.busy.size, 0);
});

test("an open past the threshold shows its wait at the threshold, not before", async () => {
  const b = browser();
  void b.hold.move(b.open("page"), true);
  b.views[0].frame();
  await b.at(HOLD_MS - 1);
  assert.equal(b.views[0].released, false);
  await b.at(HOLD_MS);
  assert.equal(b.views[0].released, true);
  assert.equal(b.hold.state.name, "idle");
});

test("a second open while held keeps the picture and the first deadline", async () => {
  const b = browser();
  void b.hold.move(b.open("one"), true);
  b.views[0].frame();
  await b.at(HOLD_MS - 100);
  const first = b.visit();
  assert.equal(await b.hold.move(b.open("two"), false), "two");
  assert.equal(b.views.length, 1);
  b.hold.dispatch({ type: "drawn", visit: first });
  assert.equal(b.hold.state.name, "holding", "a late draw of the first open reveals nothing");
  await b.at(HOLD_MS);
  assert.equal(b.views[0].released, true);
});

test("leaving while held shows the new screen at once", async () => {
  const b = browser();
  void b.hold.move(b.open("page"), true);
  b.views[0].frame();
  b.navigate();
  b.hold.dispatch({ type: "left" });
  await settle();
  assert.deepEqual(
    [b.views[0].released, b.views[0].skipped, b.hold.state.name],
    [true, true, "idle"],
  );
});

test("a navigation before the picture drops the move", async () => {
  const b = browser();
  const moved = b.hold.move(b.open("page"), true);
  b.navigate();
  b.hold.dispatch({ type: "left" });
  assert.equal(await moved, undefined);
  await settle();
  assert.deepEqual(b.log, []);
  assert.equal(b.hold.state.name, "idle");
});

test("of two moves before the picture, the last one opens", async () => {
  const b = browser();
  const first = b.hold.move(b.open("one"), true);
  const second = b.hold.move(b.open("two"), true);
  b.views[0].frame();
  assert.deepEqual([await first, await second], [undefined, "two"]);
  assert.deepEqual(b.log, ["two"]);
});

test("a browser that draws no frame still opens at the threshold", async () => {
  const b = browser();
  const moved = b.hold.move(b.open("page"), true);
  await b.at(HOLD_MS);
  assert.equal(await moved, "page");
  assert.equal(b.views[0].released, true);
});

test("no picture without view transitions, in a hidden tab, or of a screen not worth holding", async () => {
  for (const [options, holdable] of [
    [{ transitions: false }, true],
    [{ visibilityState: "hidden" }, true],
    [{}, false],
  ]) {
    const b = browser(options);
    void b.hold.move(b.open("page"), holdable);
    assert.deepEqual(b.log, ["page"], "the open starts in the same task");
    assert.equal(b.views.length, 0);
  }
});

test("a move inside a move joins it", async () => {
  const b = browser();
  void b.hold.move(() => b.hold.move(b.open("page"), true), true);
  b.views[0].frame();
  assert.deepEqual(b.log, ["page"]);
  assert.equal(b.views.length, 1);
});

test("a move that throws rejects and leaves the hold to its deadline", async () => {
  const b = browser();
  const moved = b.hold.move(() => {
    throw new Error("broken");
  }, true);
  b.views[0].frame();
  await assert.rejects(moved, /broken/);
  assert.equal(b.hold.state.name, "holding");
  await b.at(HOLD_MS);
  assert.equal(b.views[0].released, true);
  // Without a hold it rejects the same way, and the next move still runs.
  await assert.rejects(
    b.hold.move(() => {
      throw new Error("broken again");
    }, false),
    /broken again/,
  );
  assert.equal(await b.hold.move(b.open("page"), false), "page");
});

test("a given-up picture never runs the next hold's move", async () => {
  const b = browser();
  const first = b.hold.move(b.open("one"), true);
  b.navigate();
  b.hold.dispatch({ type: "left" });
  const second = b.hold.move(b.open("two"), true);
  // The skipped transition calls back once the second is already capturing.
  await settle();
  assert.equal(await first, undefined);
  assert.deepEqual(b.log, [], "the second screen isn't pictured yet");
  assert.equal(b.hold.state.name, "capturing");
  b.views[1].frame();
  assert.equal(await second, "two");
  assert.equal(b.hold.state.name, "holding");
});

test("a move past an untaken picture joins the moves it makes", async () => {
  const b = browser();
  void b.hold.move(() => b.hold.move(b.open("page"), true), true);
  await b.at(HOLD_MS);
  assert.deepEqual(b.log, ["page"]);
  assert.equal(b.views.length, 1, "no second picture");
  assert.equal(b.hold.state.name, "idle");
});

test("a move that leaves and asks again hands over to the new move", async () => {
  const b = browser();
  let second;
  void b.hold.move(() => {
    b.navigate();
    b.hold.dispatch({ type: "left" });
    second = b.hold.move(b.open("two"), true);
  }, true);
  b.views[0].frame();
  assert.equal(b.hold.state.name, "capturing");
  b.views[1].frame();
  assert.equal(await second, "two");
});
