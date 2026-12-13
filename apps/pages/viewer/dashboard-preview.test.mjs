import assert from "node:assert/strict";
import test from "node:test";
import { Observable, Subject, VirtualTimeScheduler } from "rxjs";
import { preparedPreviews } from "./dashboard-preview.ts";
import { BootPreview, visiblePreview } from "./boot-preview.ts";

test("leaving before dwell, changing targets, expiry and cancellation bound passive reads", () => {
  const clock = new VirtualTimeScheduler();
  const targets = new Subject();
  const trace = [];
  const read = (id) =>
    new Observable(() => {
      trace.push([clock.frame, "read", id]);
      return () => trace.push([clock.frame, "drop", id]);
    });
  let active;
  const watch = preparedPreviews(targets, read, clock).subscribe((value) => {
    active = value;
  });
  const point = (time, id, delay = 80) =>
    clock.schedule(() => targets.next(id ? { id, delay } : null), time);
  point(0, "skipped");
  point(40, "first");
  point(100, "first");
  point(140, "second", 0);
  point(151, null);
  point(200, "third", 0);
  clock.flush();
  assert.equal(active, null);
  assert.deepEqual(trace, [
    [120, "read", "first"],
    [140, "drop", "first"],
    [140, "read", "second"],
    [151, "drop", "second"],
    [200, "read", "third"],
    [2200, "drop", "third"],
  ]);
  watch.unsubscribe();
});

for (const when of ["before", "after"]) {
  test(`a passive reply ${when} click can paint but cannot satisfy the editor's freshness gate`, async () => {
    const targets = new Subject();
    const replies = new Subject();
    const route = { pageId: "p", principal: "owner" };
    let candidate;
    const watch = preparedPreviews(targets, () => replies).subscribe((value) => {
      candidate = value;
    });
    targets.next({ id: "p", delay: 0 });
    const old = { title: "At hover", blocks: [] };
    const fresh = { title: "At open", blocks: [] };
    if (when === "before") replies.next(old);
    const boot = new BootPreview();
    const answer = Promise.withResolvers();
    boot.start("p", { answer: answer.promise, onInvalidate: () => () => {} }, candidate.preview);
    watch.unsubscribe();
    boot.dispatch({ type: "session", principal: "owner" });
    if (when === "after") replies.next(old);
    const shown = (to) => visiblePreview(boot.store.snapshot(), to, boot.prepared.snapshot());
    assert.equal(shown(route), old);
    assert.equal(shown({ ...route, pageId: "other" }), null);
    assert.equal(shown({ ...route, principal: "other" }), null);
    assert.equal(boot.visible("p", "owner"), null);
    answer.resolve({ ok: true, principal: "owner", preview: fresh });
    await answer.promise;
    assert.equal(replies.observed, false);
    assert.equal(shown(route), fresh);
    assert.equal(boot.prepared.snapshot(), undefined);
    assert.equal(boot.visible("p", "owner"), fresh);
  });
}

test("a click just before expiry keeps the painted preview until fresh discovery", () => {
  const clock = new VirtualTimeScheduler();
  const targets = new Subject();
  const replies = new Subject();
  const boot = new BootPreview();
  const route = { pageId: "p", principal: "owner" };
  const old = { title: "Warmed", blocks: [] },
    fresh = { title: "Fresh", blocks: [] };
  const shown = () => visiblePreview(boot.store.snapshot(), route, boot.prepared.snapshot());
  let candidate;
  const watch = preparedPreviews(targets, () => replies, clock).subscribe((value) => {
    candidate = value;
  });
  targets.next({ id: "p", delay: 80 });
  clock.schedule(() => replies.next(old), 220);
  clock.schedule(() => {
    boot.start(
      "p",
      { answer: new Promise(() => {}), onInvalidate: () => () => {} },
      candidate.preview,
    );
    boot.dispatch({ type: "session", principal: "owner" });
    watch.unsubscribe();
    assert.equal(shown(), old);
  }, 2030);
  clock.schedule(() => assert.equal(shown(), old), 2081);
  clock.schedule(() => {
    boot.dispatch({ type: "resolved", ...route, preview: fresh });
    assert.equal(shown(), fresh);
    assert.equal(replies.observed, false);
  }, 2170);
  clock.flush();
});

test("stalled discovery cannot hold a passive reply indefinitely", () => {
  const clock = new VirtualTimeScheduler();
  const targets = new Subject();
  const replies = new Subject();
  const boot = new BootPreview();
  let candidate;
  const watch = preparedPreviews(targets, () => replies, clock).subscribe((value) => {
    candidate = value;
  });
  targets.next({ id: "p", delay: 0 });
  replies.next({ title: "Warmed", blocks: [] });
  clock.schedule(() => {
    boot.start(
      "p",
      { answer: new Promise(() => {}), onInvalidate: () => () => {} },
      candidate.preview,
    );
    watch.unsubscribe();
    assert.ok(boot.prepared.snapshot());
  }, 1000);
  clock.flush();
  assert.equal(clock.frame, 3000);
  assert.equal(replies.observed, false);
  assert.equal(boot.prepared.snapshot(), undefined);
});
