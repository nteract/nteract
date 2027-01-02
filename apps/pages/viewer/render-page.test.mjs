// The render page's runner: the exchange rules, the connect check, a whole
// Page drawn read-only, and the report, with the network and the reader
// replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { JSDOM } from "jsdom";
import { BehaviorSubject, NEVER, VirtualTimeScheduler, of } from "rxjs";
import { until } from "../sync/test-helpers.mjs";
import { applyPageOperation, createPageData, initializePage } from "../model/page.ts";

// Wordgard mounts real DOM: give it a jsdom window. jsdom has no layout.
const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
  url: "https://pages.example/render/11111111-1111-4111-8111-111111111111",
  pretendToBeVisual: true,
});
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Text",
  "Range",
  "Selection",
  "DocumentFragment",
  "ShadowRoot",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "customElements",
  "Event",
  "CustomEvent",
  "KeyboardEvent",
  "InputEvent",
  "FocusEvent",
  "MouseEvent",
])
  globalThis[name] ??= dom.window[name];
const empty = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
dom.window.Range.prototype.getClientRects = () => [];
dom.window.Range.prototype.getBoundingClientRect = empty;

const { PageReaderRefused } = await import("./page-reader.ts");
const { ASK_FOR_A_NEW_LINK, connectRender, renderPage, savedView } =
  await import("./render-page.ts");
const { ViewStateClient } = await import("./view-state-store.ts");
const { channelStateKey } = await import("../shared/view-state.ts");
const {
  RENDER_ENDED_SELECTOR,
  RENDER_REPORT_ID,
  RENDER_REPORT_LIMITS,
  renderReportIn,
  rootRenderState,
} = await import("../shared/render-report.ts");
const { RENDER_POLL_MS } = await import("./render-machine.ts");

const PAGE = "11111111-1111-4111-8111-111111111111";
const answer = (fields = {}) => ({
  page_id: PAGE,
  documentId: "doc",
  documents: { page: { id: "doc" } },
  recordStorage: "automerge",
  serverSenderId: "pages-host",
  canWrite: false,
  access: { canRead: true, canWrite: false, canComment: false },
  ...fields,
});
const refusal = (status, code) => Response.json({ error: `${code} message`, code }, { status });

/** Run the render page with `routes` answering by method and path. The
 * reader refuses unless a test supplies one. */
async function render({
  token = "pr1.token",
  search = "",
  routes = {},
  openReader,
  loadMs,
  hang = false,
  watch,
  scheduler,
  loadMath,
  deadlineMs = 2_000,
} = {}) {
  const document = new JSDOM('<!doctype html><body><div id="root"></div></body>', {
    pretendToBeVisual: true,
  }).window.document;
  watch?.(document);
  const requests = [];
  const signals = [];
  const opened = [];
  const fetcher = async (url, init = {}) => {
    const method = init.method ?? "GET";
    requests.push(`${method} ${url}`);
    signals.push(init.signal);
    if (hang)
      return new Promise((_, reject) =>
        init.signal.addEventListener("abort", () => reject(init.signal.reason)),
      );
    if (method === "POST") assert.deepEqual(JSON.parse(init.body), { token });
    const answer = routes[`${method} ${url}`];
    if (!answer) throw new TypeError("Failed to fetch");
    return answer();
  };
  const report = await renderPage({
    pageId: PAGE,
    token,
    document,
    mount: document.getElementById("root"),
    search,
    href: `https://pages.example/render/${PAGE}${search}`,
    fetcher,
    matchMedia: () => ({ matches: false }),
    openReader: async (options) => {
      opened.push(options);
      if (openReader) return openReader(options);
      throw new PageReaderRefused("unavailable", "The Page's sync connection didn't open");
    },
    deadlineMs,
    ...(loadMs && { loadMs }),
    ...(scheduler && { scheduler }),
    ...(loadMath && { loadMath }),
  });
  const script = document.getElementById(RENDER_REPORT_ID);
  assert.equal(script.type, "application/json");
  assert.deepEqual(JSON.parse(script.textContent), report, "the report is in the document");
  assert.deepEqual(
    renderReportIn(document.documentElement.outerHTML),
    report,
    "the worker's reader takes the report back out of the serialized document",
  );
  assert.equal(
    rootRenderState(document.documentElement.outerHTML),
    report.state,
    "the serialized root's end state is the report's",
  );
  assert.equal(
    document.querySelector(RENDER_ENDED_SELECTOR),
    document.documentElement,
    "the ended page matches the renderer's wait selector",
  );
  assert.equal(document.body.lastElementChild, script, "the report is the body's last element");
  return { report, requests, signals, opened, document, root: document.documentElement };
}

const SESSION = `POST /render/${PAGE}/session`;
const CONNECT = `GET /render/${PAGE}/connect`;
const ok = (body) => () => Response.json(body);

test("a fresh link is spent, then connect and the reader follow over the render routes", async () => {
  const { report, requests, signals, opened, root } = await render({
    routes: {
      [SESSION]: ok({ page_id: PAGE, expires_at: "2026-12-06T00:10:00Z" }),
      [CONNECT]: ok(answer()),
    },
  });
  assert.deepEqual(requests, [SESSION, CONNECT]);
  assert.ok(
    signals.every((signal) => signal instanceof AbortSignal),
    "both carry the page's signal",
  );
  assert.equal(opened.length, 1);
  const [options] = opened;
  assert.equal(options.awaitSources, true, "the reader waits for the sources document's answer");
  assert.equal(options.awaitState, true, "the reader hydrates view state when advertised");
  assert.equal(options.signal, signals[0]);
  assert.deepEqual(options.answer, {
    documentId: "doc",
    serverSenderId: "pages-host",
    documents: { page: { id: "doc" } },
  });
  const address = options.address("b-peer");
  assert.equal(address.href.split("?")[0], `wss://pages.example/render/${PAGE}/sync`);
  assert.equal(address.searchParams.get("page"), null);
  assert.equal(address.searchParams.get("sender"), null);
  await assert.rejects(options.request(`/api/pages/${"2".repeat(8)}/assets/x`), TypeError);
  // The reader refused here: the page fails with the reader's reason.
  assert.equal(report.state, "failed");
  assert.equal(report.error.code, "reader_unavailable");
  assert.equal(root.dataset.renderState, "failed");
});

test("a used link goes on with the session the browser holds", async () => {
  const { requests, opened } = await render({
    routes: { [SESSION]: () => refusal(409, "render_link_used"), [CONNECT]: ok(answer()) },
  });
  assert.deepEqual(requests, [SESSION, CONNECT]);
  assert.equal(opened.length, 1);
});

test("a used link with no live session fails and says to ask for a new link", async () => {
  const { report, requests, opened, document, root } = await render({
    routes: {
      [SESSION]: () => refusal(409, "render_link_used"),
      [CONNECT]: () => refusal(401, "render_session_invalid"),
    },
  });
  assert.deepEqual(requests, [SESSION, CONNECT]);
  assert.equal(opened.length, 0);
  assert.deepEqual(report.error, {
    code: "render_session_invalid",
    message: "render_session_invalid message",
  });
  assert.equal(report.state, "failed");
  assert.deepEqual(report.widgets, []);
  assert.equal(root.dataset.renderState, "failed");
  assert.equal(document.querySelector(".render-failure").textContent, ASK_FOR_A_NEW_LINK);
  // No sign-in prompt and no link into the app.
  assert.equal(document.querySelector("a, button, form"), null);
});

test("any other refusal of the link fails with its code and reads nothing", async () => {
  for (const [status, code] of [
    [401, "render_link_invalid"],
    [429, "render_link_limit"],
    [404, "render_unavailable"],
  ]) {
    const { report, requests } = await render({
      routes: { [SESSION]: () => refusal(status, code) },
    });
    assert.deepEqual(requests, [SESSION], code);
    assert.equal(report.error.code, code);
  }
  const unreachable = await render({ routes: {} });
  assert.equal(unreachable.report.error.code, "render_network");
});

test("with no token the page skips the exchange and reads with the session it holds", async () => {
  const { requests, opened } = await render({ token: null, routes: { [CONNECT]: ok(answer()) } });
  assert.deepEqual(requests, [CONNECT]);
  assert.equal(opened.length, 1);
});

test("a connect answer for another Page, or one that grants a write, is refused", async () => {
  for (const fields of [
    { page_id: "22222222-2222-4222-8222-222222222222" },
    { canWrite: true },
    { documentId: undefined },
    { serverSenderId: 7 },
  ]) {
    const { report, opened } = await render({
      token: null,
      routes: { [CONNECT]: ok(answer(fields)) },
    });
    assert.equal(report.error.code, "render_connect_invalid", JSON.stringify(fields));
    assert.equal(opened.length, 0);
  }
});

function pageDoc(markdown) {
  let doc = A.from(createPageData({ pageId: PAGE, title: "Rendered Page" }));
  doc = A.change(doc, (d) => initializePage(d, markdown));
  return doc;
}
/** A reader over `doc`. Its views never answer; `held` records the id of
 * each view a widget holds. */
const reader = (doc, { sources = null, stateDoc$ = of(undefined) } = {}) => {
  let closed = 0;
  let disconnected = 0;
  const held = [];
  return {
    get closed() {
      return closed;
    },
    get disconnected() {
      return disconnected;
    },
    held,
    disconnect: () => disconnected++,
    doc,
    views: {
      hold: (viewId) => {
        held.push(viewId);
        return { view$: NEVER, release() {} };
      },
    },
    sources,
    stateDoc$,
    close: () => closed++,
  };
};

test("a read-only Page hydrates a channel Stat without a source or embedded view", async () => {
  const opened = reader(pageDoc('Launches: <Stat channel="demo.count" />'), {
    stateDoc$: of({ values: { "channel/demo.count/1": "42" } }),
  });
  const { report, document } = await render({
    token: null,
    routes: { [CONNECT]: ok(answer()) },
    openReader: () => opened,
  });
  assert.equal(report.state, "settled");
  assert.equal(document.querySelector(".pages-component-figure")?.textContent, "42");
});

test("the whole Page draws read-only with its title, settles and closes its socket", async () => {
  const opened = reader(pageDoc("## A heading\n\nSome text with a [link](https://example.com)."));
  const { report, document, root } = await render({
    token: null,
    search: "?theme=dark",
    routes: { [CONNECT]: ok(answer()) },
    openReader: () => opened,
  });
  assert.equal(report.state, "settled");
  assert.deepEqual(report, {
    version: 1,
    state: "settled",
    page_id: PAGE,
    view_id: null,
    theme: "dark",
    error: null,
    widgets: [],
    document: { width: 0, height: 0 },
  });
  assert.equal(root.dataset.renderState, "settled");
  assert.ok(root.classList.contains("dark"));
  assert.equal(root.dataset.theme, "dark");
  assert.equal(document.title, "Rendered Page");
  const main = document.querySelector("#root > main.workspace.document");
  assert.ok(main);
  assert.equal(main.querySelector("article > h1.document-title").textContent, "Rendered Page");
  assert.match(main.querySelector("article > section.page-block h2").textContent, /A heading/);
  assert.equal(main.querySelector("a[href]"), null, "links draw as text");
  assert.equal(main.querySelector("[contenteditable=true]"), null);
  assert.equal(opened.disconnected, 1, "the socket closes once the page has settled");
  assert.equal(opened.closed, 0, "the replicas stay for the widgets that drew from them");
});

/** A connect answer that lists the saved views `ids`, as the host lists
 * every saved view whose document it serves, placed or not: the same set a
 * link can be issued for. */
const withViews = (...ids) =>
  answer({
    documents: {
      page: { id: "doc" },
      views: Object.fromEntries(ids.map((id) => [id, `view-doc-${id}`])),
    },
  });
const placed = (markdown, viewId) =>
  A.change(pageDoc(markdown), (draft) =>
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [
          {
            op: "insert_node",
            type: "view",
            attrs: { view_id: viewId },
          },
        ],
      },
    }),
  );

/** The one widget a `?view=` render reports when the fixture's view never
 * answers: the view, still waiting at the deadline. */
const waitingView = (report, viewId) => {
  assert.deepEqual(
    report.widgets.map(({ kind, id, state, message }) => [kind, id, state, message]),
    [["view", viewId, "waiting", ""]],
    `the fixture's view never answers, so it is still waiting at the deadline: ${JSON.stringify(report.widgets)}`,
  );
};

test("?view= mounts a placed view alone from its block, with no title", async () => {
  const opened = reader(placed("Text before the chart.", "chart"), { sources: {} });
  const { report, document } = await render({
    token: null,
    search: "?view=chart",
    routes: { [CONNECT]: ok(withViews("chart", "other")) },
    openReader: () => opened,
    deadlineMs: 50,
  });
  assert.equal(report.state, "settled", JSON.stringify(report));
  assert.equal(report.view_id, "chart");
  assert.deepEqual(opened.held, ["chart"], "the widget holds the view");
  waitingView(report, "chart");
  const main = document.querySelector("main.workspace.document.render-view");
  assert.equal(main.querySelector("h1"), null, "a single view draws no title");
  assert.equal(main.querySelectorAll("section.page-block").length, 1);
  assert.doesNotMatch(main.textContent, /Text before the chart/);
  assert.ok(main.querySelector('[data-view-id="chart"]'), "the view's block is drawn");
});

test("?view= mounts a saved view that no block on the Page names", async () => {
  const opened = reader(placed("Text before the chart.", "placed"), { sources: {} });
  const { report, document, root } = await render({
    token: null,
    search: "?view=draft",
    routes: { [CONNECT]: ok(withViews("draft", "placed")) },
    openReader: () => opened,
    deadlineMs: 50,
  });
  assert.equal(report.state, "settled", JSON.stringify(report));
  assert.equal(report.error, null);
  assert.equal(report.view_id, "draft");
  assert.deepEqual(opened.held, ["draft"], "the widget holds the saved view, and no other");
  waitingView(report, "draft");
  assert.equal(root.dataset.renderState, "settled");
  const main = document.querySelector("main.workspace.document.render-view");
  assert.equal(main.querySelector("h1"), null);
  assert.equal(main.querySelectorAll("section.page-block").length, 1);
  assert.doesNotMatch(main.textContent, /Text before the chart/);
  assert.ok(main.querySelector('[data-view-id="draft"]'), "the saved view is drawn");
  assert.equal(main.querySelector('[data-view-id="placed"]'), null, "the placed view isn't");
});

test("?view= names an id no saved view has: view_not_found, before the reader opens", async () => {
  // A block that names the id doesn't make it a saved view.
  for (const doc of [pageDoc("Text only."), placed("Text only.", "v-missing")]) {
    const { report, opened, document } = await render({
      token: null,
      search: "?view=v-missing",
      routes: { [CONNECT]: ok(withViews("chart")) },
      openReader: () => reader(doc),
    });
    assert.equal(report.state, "failed");
    assert.equal(report.error.code, "view_not_found");
    assert.equal(report.view_id, "v-missing");
    assert.equal(opened.length, 0, "the reader never opens");
    assert.equal(
      document.querySelector(".render-failure").textContent,
      "No view with this id is saved on this Page.",
    );
  }
  const none = await render({
    token: null,
    search: "?view=chart",
    routes: { [CONNECT]: ok(answer()) },
  });
  assert.equal(none.report.error.code, "view_not_found", "a Page with no views");
});

test("savedView takes only a well-formed view id listed with a document id", () => {
  const listed = (views) => ({ page: { id: "doc" }, views });
  for (const [documents, viewId, expected, label] of [
    [listed({ chart: "doc1" }), "chart", true, "a listed id"],
    [listed({ chart: "doc1" }), "other", false, "an id not listed"],
    [listed({ chart: "doc1" }), "Chart", false, "a case mismatch"],
    [listed({ NotValid: "doc1" }), "NotValid", false, "a malformed id the answer lists"],
    [listed({ constructor: "doc1" }), "constructor", false, "constructor"],
    [listed({ toString: "doc1" }), "toString", false, "toString"],
    [listed(JSON.parse('{"__proto__": "doc1"}')), "__proto__", false, "an own __proto__ key"],
    [listed({}), "constructor", false, "an inherited constructor"],
    [listed({ chart: 7 }), "chart", false, "a non-string value"],
    [listed({ chart: "" }), "chart", false, "an empty value"],
    [listed({ chart: null }), "chart", false, "a null value"],
    [undefined, "chart", false, "documents missing"],
    [null, "chart", false, "documents null"],
    [[{ views: { chart: "doc1" } }], "chart", false, "documents an array"],
    [{ page: { id: "doc" } }, "chart", false, "views missing"],
    [listed(null), "chart", false, "views null"],
    [listed([["chart", "doc1"]]), "chart", false, "views an array"],
    [listed("chart"), "chart", false, "views a string"],
  ])
    assert.equal(savedView(documents, viewId), expected, label);
});

test("a load that outlasts its deadline fails with render_timeout and aborts its request", async () => {
  const { report, signals, root, document } = await render({ hang: true, loadMs: 50 });
  assert.equal(report.state, "failed");
  assert.equal(report.error.code, "render_timeout");
  assert.equal(root.dataset.renderState, "failed");
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, true, "the exchange was aborted");
  assert.ok(document.querySelector(".render-failure"));
});

/** Every value the root's `data-render-state` takes, in order. */
function renderStates() {
  const states = [];
  let observer;
  return {
    states,
    watch(document) {
      observer = new document.defaultView.MutationObserver((records) => {
        for (const record of records) states.push(record.target.getAttribute("data-render-state"));
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-render-state"],
      });
    },
    stop() {
      for (const record of observer.takeRecords())
        states.push(record.target.getAttribute("data-render-state"));
      observer.disconnect();
    },
  };
}

test("a throw while finishing still ends failed, with a report and a sentence", async () => {
  const opened = reader(pageDoc("Text."));
  opened.disconnect = () => {
    throw new Error("socket stuck");
  };
  const seen = renderStates();
  const { report, root, document } = await render({
    token: null,
    routes: { [CONNECT]: ok(answer()) },
    openReader: () => opened,
    watch: seen.watch,
  });
  seen.stop();
  assert.equal(report.state, "failed");
  assert.deepEqual(report.error, { code: "render_failed", message: "socket stuck" });
  assert.equal(root.dataset.renderState, "failed");
  assert.ok(!seen.states.includes("settled"), `the page never read settled: ${seen.states}`);
  assert.equal(opened.closed, 1, "the reader closes after the socket threw");
  assert.ok(document.querySelector(".render-failure"));
});

test("a reader whose close throws as well still resolves failed, with a report", async () => {
  const opened = reader(pageDoc("Text."));
  opened.disconnect = () => {
    throw new Error("socket stuck");
  };
  opened.close = () => {
    throw new Error("replicas stuck");
  };
  const seen = renderStates();
  const { report, root, document } = await render({
    token: null,
    routes: { [CONNECT]: ok(answer()) },
    openReader: () => opened,
    watch: seen.watch,
  });
  seen.stop();
  assert.equal(report.state, "failed");
  assert.equal(report.error.code, "render_failed");
  assert.equal(root.dataset.renderState, "failed");
  assert.ok(!seen.states.includes("settled"));
  assert.ok(document.querySelector(".render-failure"), "the sentence draws after close threw");
});

test("a Page with math settles once KaTeX has drawn it", async () => {
  const opened = reader(pageDoc("Inline $x^2 + y^2$ math."));
  const { report, document } = await render({
    token: null,
    routes: { [CONNECT]: ok(answer()) },
    openReader: () => opened,
  });
  assert.equal(report.state, "settled");
  const math = document.querySelector(".pages-equation-rendered");
  assert.ok(math);
  assert.ok(math.querySelector(".katex"), "the math is drawn, not left as TeX");
});

for (const ending of ["loads", "fails to load"])
  test(`a Page with math stays loading while KaTeX loads, and settles once it ${ending}`, async () => {
    const scheduler = new VirtualTimeScheduler();
    const step = async (ms) => {
      const target = scheduler.frame + ms;
      scheduler.maxFrames = target;
      scheduler.flush();
      scheduler.frame = target;
      scheduler.maxFrames = Infinity;
      await new Promise((resolve) => setImmediate(resolve));
    };
    let math;
    let root;
    const rendering = render({
      token: null,
      routes: { [CONNECT]: ok(answer()) },
      openReader: () => reader(pageDoc("Inline $x^2 + y^2$ math.")),
      scheduler,
      loadMath: () => new Promise((resolve, reject) => (math = { resolve, reject })),
      watch: (document) => (root = document.documentElement),
    });
    await until(() => math, { label: "the draw asks for KaTeX" });
    for (let poll = 0; poll < 6; poll++) await step(RENDER_POLL_MS);
    // A page that settles unsubscribes its settle watch at once, before it
    // waits a frame to write its state: a watch still armed is still waiting.
    assert.ok(
      scheduler.actions.some((action) => !action.closed),
      "after six polls the settle watch still waits for KaTeX",
    );
    assert.equal(root.dataset.renderState, "loading");
    assert.equal(
      root.ownerDocument.querySelector(RENDER_ENDED_SELECTOR),
      null,
      "a loading page doesn't match the renderer's wait selector",
    );
    if (ending === "loads") math.resolve();
    else math.reject(new Error("offline"));
    await new Promise((resolve) => setImmediate(resolve));
    await step(RENDER_POLL_MS);
    const { report } = await rendering;
    assert.equal(report.state, "settled");
    assert.equal(root.dataset.renderState, "settled");
  });

test("a reader refusal with a 2,500-character message is written cut to the reader's limit", async () => {
  const long = "x<".repeat(1250);
  const { report } = await render({
    routes: { [SESSION]: ok({ page_id: PAGE }), [CONNECT]: ok(answer()) },
    openReader: () => {
      throw new PageReaderRefused("unavailable", long);
    },
  });
  assert.equal(report.state, "failed");
  assert.equal(report.error.message, long.slice(0, RENDER_REPORT_LIMITS.message));
});

test("?view= passes the reader's stateDoc$ into a persisted module view on render", async () => {
  const { setSources, sourcesGenesis } = await import("../model/sources-doc.ts");
  const { readView, setView, viewGenesis } = await import("../model/view-doc.ts");
  const { channelStateKey } = await import("../shared/view-state.ts");
  const { PageSourceStore } = await import("./page-source-store.ts");

  const entryBytes = new TextEncoder().encode("export default { render() {} };");
  const entryId = [...new Uint8Array(await crypto.subtle.digest("SHA-256", entryBytes))]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
  const sourcesDoc = A.change(sourcesGenesis(PAGE), (draft) =>
    setSources(
      draft,
      [
        {
          op: "set_source",
          source_id: "mod",
          name: "mod.js",
          source_revision: null,
          asset_id: entryId,
        },
      ],
      {
        by: { principal: "account:test", displayName: "Test", driver: "Agent" },
        mediaTypes: new Map([[entryId, "text/javascript"]]),
      },
    ),
  );
  const viewDoc = A.change(viewGenesis(PAGE), (draft) =>
    setView(
      draft,
      {
        op: "set_view",
        view_id: "v1",
        title: "Channel View",
        view_type: "module",
        module: { source_id: "mod" },
        state: { region: "All" },
        persistence: {
          region: { scope: "channel", name: "region", mode: "read-write" },
        },
        view_revision: null,
      },
      {
        by: { principal: "account:test", displayName: "Test", driver: "Agent" },
        sourcesDoc,
      },
    ),
  );
  const store = new PageSourceStore({
    pageId: PAGE,
    doc$: of(sourcesDoc),
    request: async () =>
      new Response(entryBytes, { headers: { "content-type": "text/javascript" } }),
  });
  const liveState$ = new BehaviorSubject({
    seq: 1,
    values: { [channelStateKey("region")]: JSON.stringify("North") },
  });
  let stateReads = 0;
  const trackedState$ = liveState$.pipe();
  const originalSubscribe = trackedState$.subscribe.bind(trackedState$);
  trackedState$.subscribe = (...args) => {
    stateReads++;
    return originalSubscribe(...args);
  };
  const opened = reader(placed("Channel test.", "v1"), {
    sources: store,
    stateDoc$: trackedState$,
  });
  opened.views = {
    hold: (viewId) => {
      opened.held.push(viewId);
      return { view$: of({ status: "ready", view: readView(viewDoc, "v1") }), release() {} };
    },
  };
  try {
    await render({
      token: null,
      search: "?view=v1",
      routes: { [CONNECT]: ok(withViews("v1")) },
      openReader: () => opened,
      deadlineMs: 250,
    });
    assert.ok(stateReads > 0, "the rendered module view subscribed to reader.stateDoc$");
  } finally {
    store.destroy();
  }
});

test("connectRender forwards valid view_state and drops malformed snapshots", async () => {
  const countKey = channelStateKey("demo.count");
  const valid = await connectRender(
    async () =>
      Response.json(
        answer({
          view_state: { seq: 3, values: { [countKey]: "42", bad: 99, alsoBad: null } },
        }),
      ),
    PAGE,
  );
  assert.ok("answer" in valid);
  assert.deepEqual(valid.answer.view_state, { seq: 3, values: { [countKey]: "42" } });

  for (const bad of [
    null,
    "nope",
    [],
    { seq: -1, values: {} },
    { seq: 1.5, values: {} },
    { seq: "1", values: {} },
    { seq: 1, values: null },
    { seq: 1, values: [] },
  ]) {
    const out = await connectRender(async () => Response.json(answer({ view_state: bad })), PAGE);
    assert.ok("answer" in out);
    assert.equal(
      out.answer.view_state,
      undefined,
      `malformed view_state dropped: ${JSON.stringify(bad)}`,
    );
  }
});

test("inline-only Stat and Text render seeded /connect view_state with no embedded view", async () => {
  const countKey = channelStateKey("demo.count");
  const statusKey = channelStateKey("demo.status");
  const doc = pageDoc('Count <Stat channel="demo.count" /> (<Text channel="demo.status" />)');
  let seededClient;
  try {
    const { report, document } = await render({
      token: null,
      routes: {
        [CONNECT]: ok(
          answer({
            view_state: {
              seq: 2,
              values: {
                [countKey]: "42",
                [statusKey]: JSON.stringify("Healthy"),
              },
            },
          }),
        ),
      },
      openReader: (options) => {
        assert.deepEqual(options.answer.view_state, {
          seq: 2,
          values: {
            [countKey]: "42",
            [statusKey]: JSON.stringify("Healthy"),
          },
        });
        seededClient = new ViewStateClient({ send: () => false, writeAuthority: false });
        seededClient.seed(options.answer.view_state);
        return reader(doc, { stateDoc$: seededClient.doc$ });
      },
    });
    assert.equal(report.state, "settled");
    const rendered = [...document.querySelectorAll(".pages-component-figure")].map((el) => ({
      component: el.dataset.component,
      state: el.dataset.state,
      text: el.textContent,
    }));
    assert.deepEqual(rendered, [
      { component: "Stat", state: "drawn", text: "42" },
      { component: "Text", state: "drawn", text: "Healthy" },
    ]);
  } finally {
    seededClient?.close();
  }
});
