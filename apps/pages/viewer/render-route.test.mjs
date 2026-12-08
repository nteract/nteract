// The render route's address, and the wait for the render page's code: every
// boot state against every event, and the load deadline on virtual time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { VirtualTimeScheduler } from "rxjs";
import {
  RENDER_ENDED_SELECTOR,
  RENDER_REPORT_ID,
  RENDER_REPORT_LIMITS,
  parseRenderReport,
  renderReportIn,
  rootRenderState,
} from "../shared/render-report.ts";
import {
  RENDER_LOAD_FAILED,
  RENDER_LOAD_MS,
  RENDER_TIMEOUT,
  bootRenderPage,
  renderBootTransition,
  renderFailed,
  takeRenderRoute,
} from "./render-route.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
function at(href) {
  const url = new URL(href, "https://pages.example");
  const replaced = [];
  const history = { state: { kept: true }, replaceState: (...args) => replaced.push(args) };
  return { location: url, history, replaced };
}

test("a render path yields its Page and token and drops the fragment, keeping path and query", () => {
  const { location, history, replaced } = at(`/render/${PAGE}?view=v1&theme=dark#t=pr1.abc`);
  assert.deepEqual(takeRenderRoute(location, history), { pageId: PAGE, token: "pr1.abc" });
  assert.deepEqual(replaced, [[{ kept: true }, "", `/render/${PAGE}?view=v1&theme=dark`]]);
  const slash = at(`/render/${PAGE}/`);
  assert.deepEqual(takeRenderRoute(slash.location, slash.history), { pageId: PAGE, token: null });
  assert.deepEqual(slash.replaced, [], "no fragment, no rewrite");
  const other = at(`/render/${PAGE}#heading`);
  assert.deepEqual(takeRenderRoute(other.location, other.history), { pageId: PAGE, token: null });
  assert.equal(other.replaced.length, 1, "any fragment leaves the address");
});

test("other paths are not render routes and keep their address", () => {
  for (const path of [
    `/p/${PAGE}#t=x`,
    `/render/${PAGE}/connect`,
    `/render/${PAGE}/assets/abc`,
    "/render/",
    "/render",
    "/",
  ]) {
    const { location, history, replaced } = at(path);
    assert.equal(takeRenderRoute(location, history), null, path);
    assert.deepEqual(replaced, [], path);
  }
});

/** End a fresh render page at `path` with renderFailed; returns its document
 * and the report it wrote. */
function failedPage(path, pageId, cause) {
  const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    url: `https://pages.example${path}`,
  });
  const { document } = dom.window;
  document.documentElement.dataset.renderState = "loading";
  assert.equal(document.querySelector(RENDER_ENDED_SELECTOR), null, "a loading page");
  renderFailed({ pageId, token: null }, dom.window, cause);
  const script = document.getElementById(RENDER_REPORT_ID);
  assert.equal(document.body.lastElementChild, script, "the report is the body's last element");
  return { document, report: JSON.parse(script.textContent) };
}

test("renderFailed ends the page failed, with a report the reader takes back", () => {
  const { document, report } = failedPage(`/render/${PAGE}?view=v1&theme=dark`, PAGE, "boom <x>");
  assert.deepEqual(report, {
    version: 1,
    state: "failed",
    page_id: PAGE,
    view_id: "v1",
    theme: "dark",
    error: { code: "render_load_failed", message: "boom <x>" },
    widgets: [],
    document: { width: 0, height: 0 },
  });
  assert.equal(document.querySelector(RENDER_ENDED_SELECTOR), document.documentElement);
  assert.deepEqual(renderReportIn(document.documentElement.outerHTML), report);
  assert.equal(rootRenderState(document.documentElement.outerHTML), "failed");
});

test("renderFailed cuts a long cause, Page id and view id to the reader's limits", () => {
  const longId = "p".repeat(400);
  const { document, report } = failedPage(
    `/render/${longId}?view=${"v".repeat(400)}`,
    longId,
    new Error("x".repeat(2500)),
  );
  assert.equal(report.page_id.length, RENDER_REPORT_LIMITS.id);
  assert.equal(report.view_id.length, RENDER_REPORT_LIMITS.id);
  assert.equal(report.error.message.length, RENDER_REPORT_LIMITS.message);
  assert.deepEqual(parseRenderReport(report), report);
  assert.deepEqual(renderReportIn(document.documentElement.outerHTML), report);
  assert.equal(rootRenderState(document.documentElement.outerHTML), "failed");
});

const ROUTE = { pageId: PAGE, token: null };
/** A render page's window, and what a boot wrote to it. */
function page() {
  const { window } = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    url: `https://pages.example/render/${PAGE}?view=v1&theme=dark`,
  });
  const reports = () =>
    [...window.document.querySelectorAll("#pages-render-report")].map((script) =>
      JSON.parse(script.textContent),
    );
  return { window, root: window.document.documentElement, reports };
}
/** A boot on virtual time whose load the test answers or refuses. */
function boot(start) {
  const scheduler = new VirtualTimeScheduler();
  const at = page();
  const starts = [];
  let answer;
  let refuse;
  const load = new Promise((resolve, reject) => {
    answer = resolve;
    refuse = reject;
  });
  bootRenderPage(
    ROUTE,
    at.window,
    () => load,
    start ?? ((code, loadMs) => starts.push({ code, loadMs })),
    { scheduler },
  );
  return { ...at, scheduler, starts, answer, refuse };
}
/** Run virtual time up to `ms`, and every timer due by then. */
function advance(scheduler, ms) {
  scheduler.schedule(() => {}, ms - scheduler.frame);
  scheduler.maxFrames = ms;
  scheduler.flush();
}
/** Let the boot's promise chain run. */
const turn = () => new Promise((resolve) => setImmediate(resolve));
const failure = (code, message) => ({
  version: 1,
  state: "failed",
  page_id: PAGE,
  view_id: "v1",
  theme: "dark",
  error: { code, message },
  widgets: [],
  document: { width: 0, height: 0 },
});

test("the boot wait: every state against every event", () => {
  const table = {
    loading: { loaded: "started", failed: "ended", timedOut: "ended" },
    started: { loaded: "started", failed: "ended", timedOut: "started" },
    ended: { loaded: "ended", failed: "ended", timedOut: "ended" },
  };
  for (const [state, row] of Object.entries(table))
    for (const [event, next] of Object.entries(row))
      assert.equal(renderBootTransition(state, event), next, `${state} on ${event}`);
});

test("code that never loads ends the page render_timeout at the load deadline", async () => {
  const { scheduler, root, reports, starts, answer } = boot();
  assert.equal(root.dataset.renderState, "loading", "loading from the first script");
  advance(scheduler, RENDER_LOAD_MS - 1);
  await turn();
  assert.equal(root.dataset.renderState, "loading");
  assert.deepEqual(reports(), []);
  advance(scheduler, RENDER_LOAD_MS);
  assert.equal(root.dataset.renderState, "failed");
  assert.deepEqual(reports(), [failure(RENDER_TIMEOUT, "The Page didn't load in time.")]);
  assert.equal(root.dataset.theme, "dark");
  assert.match(root.querySelector(".render-failure").textContent, /Ask the agent for a new link/);
  // The load's late answer starts nothing on the page that ended.
  answer("code");
  await turn();
  assert.deepEqual(starts, []);
  assert.equal(reports().length, 1);
  assert.equal(RENDER_LOAD_MS, 20_000);
});

test("code that fails to load after the deadline leaves the timeout's report", async () => {
  const { scheduler, reports, refuse } = boot();
  advance(scheduler, RENDER_LOAD_MS);
  refuse(new Error("The editor didn't load"));
  await turn();
  assert.deepEqual(reports(), [failure(RENDER_TIMEOUT, "The Page didn't load in time.")]);
});

test("loaded code starts the page with the time left, and the deadline is disarmed", async () => {
  const { scheduler, root, reports, starts, answer } = boot();
  assert.equal(scheduler.actions.length, 1, "the deadline is armed");
  advance(scheduler, 5_000);
  answer("code");
  await turn();
  assert.deepEqual(starts, [{ code: "code", loadMs: RENDER_LOAD_MS - 5_000 }]);
  assert.equal(scheduler.actions.length, 0, "no timer is left");
  advance(scheduler, RENDER_LOAD_MS * 2);
  assert.equal(root.dataset.renderState, "loading", "the page's own deadlines end it now");
  assert.deepEqual(reports(), []);
});

test("code that loads a millisecond before the deadline starts the page with that millisecond", async () => {
  const { scheduler, starts, answer } = boot();
  advance(scheduler, RENDER_LOAD_MS - 1);
  answer("code");
  await turn();
  assert.deepEqual(starts, [{ code: "code", loadMs: 1 }]);
});

test("code that fails to load ends the page render_load_failed", async () => {
  const { scheduler, root, reports, starts, refuse } = boot();
  refuse(new Error("The editor didn't load"));
  await turn();
  assert.equal(root.dataset.renderState, "failed");
  assert.deepEqual(reports(), [failure(RENDER_LOAD_FAILED, "Error: The editor didn't load")]);
  assert.equal(scheduler.actions.length, 0, "no timer is left");
  advance(scheduler, RENDER_LOAD_MS);
  assert.equal(reports().length, 1);
  assert.deepEqual(starts, []);
});

test("a start that throws or rejects ends the page render_load_failed", async () => {
  for (const start of [
    () => {
      throw new Error("The render page failed to start");
    },
    () => Promise.reject(new Error("The render page failed to start")),
  ]) {
    const { root, reports, answer } = boot(start);
    answer("code");
    await turn();
    assert.equal(root.dataset.renderState, "failed");
    assert.deepEqual(reports(), [
      failure(RENDER_LOAD_FAILED, "Error: The render page failed to start"),
    ]);
  }
});

test("a start that rejects after the page ended leaves the page as it ended", async () => {
  const at = boot(async () => {
    at.root.dataset.renderState = "settled";
    throw new Error("late");
  });
  at.answer("code");
  await turn();
  assert.equal(at.root.dataset.renderState, "settled");
  assert.deepEqual(at.reports(), []);
});

test("renderFailed ends the page failed even when a step of it throws", () => {
  const refuses = () => {
    throw new Error("The document refuses");
  };
  // The sentence can't be drawn: the report and the state are still written.
  const noSentence = page();
  noSentence.window.document.getElementById("root").replaceChildren = refuses;
  renderFailed(ROUTE, noSentence.window, "boom");
  assert.equal(noSentence.root.dataset.renderState, "failed");
  assert.deepEqual(noSentence.reports(), [failure(RENDER_LOAD_FAILED, "boom")]);
  // Nothing can be drawn or written: the state is.
  const nothing = page();
  nothing.window.document.getElementById("root").replaceChildren = refuses;
  nothing.window.document.body.append = refuses;
  nothing.window.document.documentElement.classList.toggle = refuses;
  renderFailed(ROUTE, nothing.window, "boom", RENDER_TIMEOUT);
  assert.equal(nothing.root.dataset.renderState, "failed");
  assert.deepEqual(nothing.reports(), []);
  // The theme alone can't be applied: the sentence and the report still are.
  const noTheme = page();
  noTheme.window.document.documentElement.classList.toggle = refuses;
  renderFailed(ROUTE, noTheme.window, "boom");
  assert.equal(noTheme.root.dataset.renderState, "failed");
  assert.deepEqual(noTheme.reports(), [failure(RENDER_LOAD_FAILED, "boom")]);
  assert.ok(noTheme.root.querySelector(".render-failure"));
  // The colour preference can't be read: the page draws light and keeps its view.
  const noPreference = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    url: `https://pages.example/render/${PAGE}?view=v1`,
  }).window;
  noPreference.matchMedia = refuses;
  renderFailed(ROUTE, noPreference, "boom");
  assert.equal(noPreference.document.documentElement.dataset.renderState, "failed");
  assert.deepEqual(
    JSON.parse(noPreference.document.getElementById("pages-render-report").textContent),
    {
      ...failure(RENDER_LOAD_FAILED, "boom"),
      theme: "light",
    },
  );
});

test("renderFailed leaves a page that already ended as it ended", () => {
  for (const ended of ["settled", "failed"]) {
    const { window, root, reports } = page();
    root.dataset.renderState = ended;
    renderFailed(ROUTE, window, "late");
    assert.equal(root.dataset.renderState, ended);
    assert.deepEqual(reports(), []);
    assert.equal(root.querySelector(".render-failure"), null);
  }
});
