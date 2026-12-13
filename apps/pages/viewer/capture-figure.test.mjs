import assert from "node:assert/strict";
import test from "node:test";
import { Subject, VirtualTimeScheduler, switchMap } from "rxjs";
import { JSDOM } from "jsdom";
import { capturePlan, captureResult, settledFigure } from "./capture-figure.ts";
import { viewFingerprint } from "../shared/view-snapshot.ts";
import { MODULE_MEDIA_TYPE } from "../shared/anywidget-view.ts";

test("only an editor missing this theme and version needs a fresh render", () => {
  const inputs = { projection: { view: { view_id: "chart" } }, fingerprint: "current" };
  const editor = {
    identity: { principal: "author" },
    canWrite: true,
    connection: { view_snapshots: { chart: { light: { fingerprint: "current" } } } },
  };
  assert.equal(capturePlan(null, editor, "light"), "waiting");
  assert.equal(capturePlan(inputs, editor, "light"), "reuse");
  assert.equal(capturePlan(inputs, editor, "dark"), "capture");
  assert.equal(capturePlan({ ...inputs, fingerprint: "changed" }, editor, "light"), "capture");
  for (const change of [{ canWrite: false }, { connection: {} }, { identity: null }]) {
    assert.equal(capturePlan(inputs, { ...editor, ...change }, "dark"), "skip");
  }
});

test("a replaced or unmounted figure cancels its settling window", () => {
  const scheduler = new VirtualTimeScheduler();
  const versions = new Subject();
  const ready = new Subject();
  const captures = [];
  const subscription = versions
    .pipe(switchMap(() => settledFigure(ready, scheduler)))
    .subscribe(() => captures.push(scheduler.now()));
  versions.next();
  ready.next();
  scheduler.schedule(() => versions.next(), 500);
  scheduler.schedule(() => ready.next(), 550);
  scheduler.schedule(() => ready.next(), 600);
  scheduler.schedule(() => {
    versions.next();
    ready.next();
  }, 1400);
  scheduler.schedule(() => subscription.unsubscribe(), 1500);
  scheduler.flush();
  assert.deepEqual(captures, [1300]);
});

test("the module, imported renderer, files and catalog pin all affect the saved picture", async () => {
  const view = {
    view_id: "plot",
    media_type: MODULE_MEDIA_TYPE,
    revision: "1",
    catalog_revision: "a".repeat(64),
    spec: {
      module: { source_id: "entry" },
      imports: { plot: { source_id: "shared" } },
      files: { visits: { source_id: "counts" } },
    },
  };
  const fingerprint = (changed, overrides) =>
    viewFingerprint({ ...view, ...overrides }, ({ source_id }) => ({
      revision: source_id === changed ? "2" : "1",
      media_type: "text/javascript",
      asset_id: "d".repeat(64),
    }));
  const first = await fingerprint();
  for (const id of ["entry", "shared", "counts"]) assert.notEqual(await fingerprint(id), first);
  assert.equal(await fingerprint("other"), first);
  assert.notEqual(await fingerprint(null, { catalog_revision: "b".repeat(64) }), first);
});

test("a declined or failed snapshot finishes promptly without blocking the next render", async (t) => {
  const { window } = new JSDOM();
  t.after(() => window.close());
  const host = window.document.body;
  const controller = new AbortController();
  for (const state of [
    'data-view-renderer="caption"',
    'data-chart-status="error"',
    'data-view-load="failed"',
    'data-view-state="blocked"',
    'data-view-state="failed"',
    'data-view-state="unreachable"',
    "data-widget-caption",
  ]) {
    host.innerHTML = '<div data-view-state="waiting"></div>';
    const result = captureResult(host, controller.signal);
    if (state === 'data-view-load="failed"') host.dataset.viewLoad = "failed";
    else host.innerHTML = `<div ${state}></div>`;
    // A MutationObserver settles before the next event-loop turn.
    assert.equal(
      await Promise.race([
        result,
        new Promise((resolve) => setImmediate(() => resolve("waiting"))),
      ]),
      null,
      state,
    );
    delete host.dataset.viewLoad;
  }
  for (const html of [
    '<div data-view-renderer="snapshot"><img></div>',
    '<img class="pages-chart-snapshot">',
  ]) {
    host.innerHTML = html;
    assert.equal(await captureResult(host, controller.signal), host.querySelector("img"));
  }
  host.replaceChildren();
  const waiting = captureResult(host, controller.signal);
  controller.abort();
  assert.equal(await waiting, null);
});
