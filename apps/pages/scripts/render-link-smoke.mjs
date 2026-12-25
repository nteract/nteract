// Render links on a real local host (worker/render-links.ts,
// docs/adr/pages-render-links.md). The owner's agent saves a view over MCP
// (`edit_page` `set_view`) and receives `preview: { url, expires_at, hint }` in the
// receipt. The same agent calls `read_page` with `render: "link"` and receives
// a whole-Page link, `/render/<page_id>` with no query. A browser session gets
// no `preview` from `set_view` and 403 `access_denied` from `read_page` with
// `render`. A browser with no cookies spends the preview from page script on a
// same-origin page that never reads the fragment, gets the scoped cookie, reads
// connect, and holds the sync socket open. The link spends once, a signed-in
// route stays shut to the render cookie, and the open socket names no peer
// profile.
//
// Then the render page itself (viewer/render-page.ts): the agent saves an
// unplaced view over MCP, opens `preview.url` directly in a clean browser and
// verifies the isolated iframe draws v1, updates the view over MCP, opens the
// new receipt's `preview.url` and verifies the changed v2 output, and records
// both receipts with tokens redacted. A browser with no cookies also opens a
// saved view's preview link and renders the full Page with text, a heading, a
// list, code, math, a Mermaid diagram, a footnote, an image, a Vega-Lite chart,
// a module view and a CSV table. It settles with every widget drawn, requests
// nothing outside its allowed set, writes no browser storage, keeps what it
// drew after its socket closes, reloads dark and as each placed view from the
// session it holds, fails `view_not_found` for an id no view has, and fails a
// spent link in a second browser. Screenshots land in the output.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import * as A from "@automerge/automerge";
import { BUILD_FORMATS } from "../model/document-types.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { hostTreeOf } from "../sync/host-handle.ts";
import { decodeFrame, encodeFrame } from "../sync/wire.ts";
import {
  createMcpClient,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

/** How long a tall screenshot waits for a frame to paint. */
const PAINT_WAIT_MS = 10_000;

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-render-link",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --render-link for fixture API keys",
});
const report = { completed: [], errors: [], receipts: {} };
const complete = createStepLogger("Render link E2E", report);
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const callMcp = createMcpClient({ origin, keys, driver: "Render link E2E agent" });
const COOKIE = "__Secure-pages_render";

/** Copy a set_view receipt with any `#t=pr1...` preview token redacted. */
const redactReceipt = (receipt) => ({
  ...receipt,
  ...(receipt?.preview && {
    preview: {
      ...receipt.preview,
      url: receipt.preview.url.replace(/#t=pr1\.[^#]+$/, "#t=pr1.<redacted>"),
    },
  }),
});

let owner, reader;
try {
  owner = await signInLocal(browser, origin, "dev@localhost", {
    onError: (error) => report.errors.push(`owner: ${error.stack}`),
  });
  const created = await tool(owner, "create_page", {
    title: "Rendered by link",
    markdown: "Text a render link reads.",
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pageId = created.body.page_id;
  const initialRead = await tool(owner, "read_page", { page_id: pageId, include_content: false });
  assert.equal(initialRead.status, 200, JSON.stringify(initialRead.body));
  const baseRevision = initialRead.body.revision;
  const inlineView = (view_id) => ({
    op: "set_view",
    view_id,
    title: `View ${view_id}`,
    media_type: "application/vnd.vegalite.v6+json",
    spec: { data: { values: [{ a: 1 }] }, mark: "bar" },
    data: {},
    view_revision: null,
  });
  // A browser session saves the view with no preview, and read_page refuses
  // it a render link. The owner's agent receives preview: { url, expires_at,
  // hint } from set_view, and a whole-Page link from read_page with render.
  const browserSaved = await tool(owner, "edit_page", {
    page_id: pageId,
    revision: baseRevision,
    nonce: crypto.randomUUID(),
    operations: [inlineView("browser-view")],
  });
  assert.equal(browserSaved.status, 200, JSON.stringify(browserSaved.body));
  assert.equal(Object.hasOwn(browserSaved.body, "preview"), false);
  const browserRender = await tool(owner, "read_page", { page_id: pageId, render: "link" });
  assert.equal(browserRender.status, 403, JSON.stringify(browserRender.body));
  assert.equal(browserRender.body.code, "access_denied");
  const pageLink = await callMcp("owner", "read_page", { page_id: pageId, render: "link" });
  assert.equal(pageLink.isError, false, JSON.stringify(pageLink.body));
  assert.equal(pageLink.body.kind, "render_link");
  assert.equal(new URL(pageLink.body.url).pathname, `/render/${pageId}`);
  assert.equal(new URL(pageLink.body.url).search, "");
  const saved = await callMcp("owner", "edit_page", {
    page_id: pageId,
    revision: baseRevision,
    nonce: crypto.randomUUID(),
    operations: [inlineView("agent-view")],
  });
  assert.equal(saved.isError, false, JSON.stringify(saved.body));
  assert.equal(saved.body.page_id, pageId);
  assert.equal(saved.body.url, `${origin}/p/${pageId}`);
  assert.equal(Object.hasOwn(saved.body, "hint"), false);
  assert.deepEqual(Object.keys(saved.body.preview).sort(), ["expires_at", "hint", "url"]);
  const url = new URL(saved.body.preview.url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, `/render/${pageId}`);
  assert.equal(url.search, "?view=agent-view");
  assert.match(url.hash, /^#t=pr1\.[A-Za-z0-9_.-]+$/);
  const token = url.hash.slice("#t=".length);
  assert.ok(Date.parse(saved.body.preview.expires_at) > Date.now());
  complete(
    "The owner's agent got preview from set_view and a whole-Page link from read_page; the browser session got neither",
  );

  // A browser with no cookies, on a same-origin page that never reads the
  // fragment. The link's own URL is never opened.
  const context = await browser.newContext();
  reader = await context.newPage();
  reader.on("pageerror", (error) => report.errors.push(`reader: ${error.stack}`));
  await reader.goto(`${origin}/llms.txt`);
  assert.deepEqual(await context.cookies(), []);
  const exchanged = await reader.evaluate(
    async ({ pageId, token, cookie }) => {
      const response = await fetch(`/render/${pageId}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      return {
        status: response.status,
        body: await response.json(),
        visible: document.cookie.includes(cookie),
      };
    },
    { pageId, token, cookie: COOKIE },
  );
  assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
  assert.equal(exchanged.body.page_id, pageId);
  assert.equal(exchanged.visible, false, "page script can't read the render cookie");
  const jar = await context.cookies();
  assert.equal(jar.length, 1, JSON.stringify(jar.map(({ value: _value, ...rest }) => rest)));
  const [cookie] = jar;
  assert.equal(cookie.name, COOKIE);
  assert.equal(cookie.path, `/render/${pageId}/`);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.sameSite, "Strict");
  assert.match(cookie.value, /^prs1\./);
  complete("The exchange set one HttpOnly, Secure, Strict cookie scoped to the Page's render path");

  const connected = await reader.evaluate(async (pageId) => {
    const response = await fetch(`/render/${pageId}/connect`);
    return { status: response.status, body: await response.json() };
  }, pageId);
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const documentId = connected.body.documentId;
  assert.equal(typeof documentId, "string");
  // The Page document under `documents.page`, and no comments document under
  // either name a member's /api/connect uses for it.
  assert.equal(connected.body.documents?.page?.id, documentId, JSON.stringify(connected.body));
  assert.equal(connected.body.documents.comments, undefined);
  assert.equal(connected.body.commentsDocumentId, undefined);
  assert.equal(connected.body.identity, undefined);
  assert.equal(connected.body.canWrite, false);
  complete("Connect named the Page document, no comments document and no identity");

  // The sync socket opens on the cookie alone and answers a sync round trip.
  const query = new URLSearchParams({
    sync: "automerge",
    formats: BUILD_FORMATS,
    schema_features: BUILD_FEATURES.join(","),
  }).toString();
  const opened = await reader.evaluate(
    async ({ pageId, query }) => {
      const socket = new WebSocket(
        `${location.origin.replace(/^http/, "ws")}/render/${pageId}/sync?${query}`,
      );
      socket.binaryType = "arraybuffer";
      globalThis.renderFrames = [];
      socket.addEventListener("message", (event) =>
        globalThis.renderFrames.push([...new Uint8Array(event.data)]),
      );
      const state = await new Promise((resolve) => {
        socket.addEventListener("open", () => resolve("open"), { once: true });
        socket.addEventListener(
          "close",
          (event) => resolve(`closed ${event.code} ${event.reason}`),
          {
            once: true,
          },
        );
      });
      if (state === "open") globalThis.renderSocket = socket;
      return state;
    },
    { pageId, query },
  );
  assert.equal(opened, "open");
  // One sync frame for the Page document, from an empty replica, encoded
  // with the repository's own wire codec.
  const tree = hostTreeOf(documentId);
  const [, message] = A.generateSyncMessage(A.init(), A.initSyncState());
  const request = encodeFrame({ t: "sync", doc: tree, m: message, r: 1 });
  await reader.evaluate(
    (bytes) => globalThis.renderSocket.send(new Uint8Array(bytes)),
    [...request],
  );
  const SYNC_REPLY_MS = 10_000;
  const deadline = Date.now() + SYNC_REPLY_MS;
  let reply = null;
  for (let seen = 0; !reply; ) {
    assert.ok(
      Date.now() < deadline,
      `No sync answer for the Page document within ${SYNC_REPLY_MS} ms`,
    );
    const frames = await reader.evaluate(() => globalThis.renderFrames);
    for (const bytes of frames.slice(seen)) {
      const frame = decodeFrame(new Uint8Array(bytes));
      if (frame?.t === "sync" && frame.doc === tree && frame.has === true) reply = frame;
    }
    seen = frames.length;
    if (!reply) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(reply.doc, tree);
  assert.ok(Array.isArray(reply.heads) && reply.heads.length > 0, JSON.stringify(reply.heads));
  assert.equal(
    await reader.evaluate(() => globalThis.renderSocket.readyState === WebSocket.OPEN),
    true,
  );
  complete("The render sync socket opened on the cookie and answered a sync frame with heads");

  // The render cookie opens no signed-in route.
  const api = await reader.evaluate(async (pageId) => {
    const response = await fetch(`/api/connect?page=${pageId}`);
    return response.status;
  }, pageId);
  assert.ok([401, 403, 404].includes(api), `signed-in connect refused: ${api}`);
  const again = await reader.evaluate(
    async ({ pageId, token }) => {
      const response = await fetch(`/render/${pageId}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      return { status: response.status, body: await response.json() };
    },
    { pageId, token },
  );
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.equal(again.body.code, "render_link_used");
  complete(`The render cookie opened no /api/connect (${api}); the link spent once`);

  // While the render socket is open, the owner's discovery lists no peer
  // profile for it. The owner has no socket of their own on the Page.
  const discovered = await owner.evaluate(async (pageId) => {
    const response = await fetch(`/api/connect?page=${pageId}`);
    return { status: response.status, body: await response.json() };
  }, pageId);
  assert.equal(discovered.status, 200, JSON.stringify(discovered.body));
  // Only the host's own profile: no reader socket, the render one included.
  const profiles = discovered.body.peerProfiles;
  assert.ok(profiles && typeof profiles === "object", JSON.stringify(discovered.body));
  const peers = Object.values(profiles);
  assert.ok(
    peers.some((profile) => profile.principal === "service:pages"),
    `the host's own profile: ${JSON.stringify(profiles)}`,
  );
  assert.deepEqual(
    peers.filter((profile) => profile.principal !== "service:pages"),
    [],
    JSON.stringify(discovered.body.peerProfiles),
  );
  assert.equal(
    await reader.evaluate(() => globalThis.renderSocket.readyState === WebSocket.OPEN),
    true,
  );
  complete("The owner's connect listed no peer profile for the open render socket");

  await renderPageSteps(owner);
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  for (const [name, page] of [
    ["owner", owner],
    ["reader", reader],
  ])
    if (page)
      await page.screenshot({ path: path.join(output, `failure-${name}.png`) }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
}

/**
 * A Page with every kind of widget, made by the owner's agent: text, a
 * heading, a list, code, math, a Mermaid diagram and a footnote in Markdown,
 * then an image, a pinned CSV table, a Vega-Lite chart with inline values,
 * a module view, a chart and a table that read the CSV source `sales`, and a
 * live table `papers`.
 * A second module view, `draft`, is saved and never placed on the Page.
 */
async function widgetPage(owner) {
  const created = await tool(owner, "create_page", {
    title: "A rendered Page",
    markdown: [
      "Some **text** a render link draws, with a note.[^n]",
      "## A heading",
      "- first item\n- second item",
      "```js\nconst answer = 42;\n```",
      "Inline math $x^2 + y^2$, and display math:",
      "$$\nE = mc^2\n$$",
      // Wider than the text column, so the diagram is shrunk to fit.
      `\`\`\`mermaid\nflowchart LR\n  Agent --> Page --> ${Array.from({ length: 14 }, (_, i) => `Step${i}`).join(" --> ")} --> Render\n\`\`\``,
      "[^n]: The footnote a render lists below the Page.",
    ].join("\n\n"),
    nonce: crypto.randomUUID(),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const pageId = created.body.page_id;
  const png = Buffer.from(
    await owner.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = 480;
      canvas.height = 200;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#1e9bea";
      ctx.fillRect(0, 0, 480, 200);
      ctx.fillStyle = "#ffffff";
      ctx.font = "32px sans-serif";
      ctx.fillText("An uploaded image", 90, 112);
      return canvas.toDataURL("image/png").split(",")[1];
    }),
    "base64",
  );
  const upload = async (bytes, type) => {
    const response = await fetch(`${origin}/api/pages/${pageId}/assets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${keys.owner}`, "Content-Type": type },
      body: bytes,
    });
    assert.ok([200, 201].includes(response.status), await response.clone().text());
    return (await response.json()).asset_id;
  };
  const image = await upload(png, "image/png");
  const csv = await upload(Buffer.from("region,total\neast,3\nwest,5\nnorth,2\n"), "text/csv");
  const sales = await upload(Buffer.from("region,total\neast,4\nwest,1\nnorth,6\n"), "text/csv");
  const edit = async (operations) => {
    const read = await tool(owner, "read_page", { page_id: pageId, comments: "none" });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    const edited = await tool(owner, "edit_page", {
      page_id: pageId,
      revision: read.body.revision,
      nonce: crypto.randomUUID(),
      operations,
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    return edited.body;
  };
  const mcpEdit = async (operations) => {
    const read = await callMcp("owner", "read_page", { page_id: pageId, include_content: false });
    assert.equal(read.isError, false, JSON.stringify(read.body));
    const edited = await callMcp("owner", "edit_page", {
      page_id: pageId,
      revision: read.body.revision,
      nonce: crypto.randomUUID(),
      operations,
    });
    assert.equal(edited.isError, false, JSON.stringify(edited.body));
    return edited.body;
  };
  await edit([
    {
      op: "set_source",
      source_id: "widget-code",
      name: "Widget code",
      media_type: "text/javascript",
      text: 'export default { render({ el }) { el.innerHTML = "<p style=\\"font: 20px sans-serif; padding: 24px\\">A module view drew this.</p>"; } };',
      source_revision: null,
    },
  ]);
  await edit([
    {
      op: "set_source",
      source_id: "draft-code-v1",
      name: "Draft code v1",
      media_type: "text/javascript",
      text: 'export default { render({ el }) { el.innerHTML = "<div style=\\"font: 22px sans-serif; padding: 24px; background: #e0f2fe; color: #0c4a6e\\">Unplaced draft render v1 — alpha.</div>"; } };',
      source_revision: null,
    },
  ]);
  await edit([
    {
      op: "set_source",
      source_id: "draft-code-v2",
      name: "Draft code v2",
      media_type: "text/javascript",
      text: 'export default { render({ el }) { el.innerHTML = "<div style=\\"font: 22px sans-serif; padding: 24px; background: #fef3c7; color: #78350f\\">Unplaced draft render v2 — beta.</div>"; } };',
      source_revision: null,
    },
  ]);
  await edit([
    { op: "set_source", source_id: "sales", name: "Sales", asset_id: sales, source_revision: null },
  ]);
  const bars = (data) => ({
    data,
    mark: "bar",
    encoding: {
      x: { field: "region", type: "nominal" },
      y: { field: "total", type: "quantitative" },
    },
  });
  let chartPreviewUrl = null;
  for (const [view_id, title, spec, data] of [
    [
      "chart",
      "Totals by region",
      bars({
        values: [
          { region: "east", total: 3 },
          { region: "west", total: 5 },
          { region: "north", total: 2 },
        ],
      }),
    ],
    ["sales-chart", "Sales by region", bars({ name: "sales" }), { sales: { source_id: "sales" } }],
  ]) {
    const receipt = await mcpEdit([
      {
        op: "set_view",
        view_id,
        title,
        media_type: "application/vnd.vegalite.v6+json",
        spec,
        ...(data && { data }),
        view_revision: null,
      },
    ]);
    assert.match(new URL(receipt.preview.url).hash, /^#t=pr1\./);
    if (view_id === "chart") chartPreviewUrl = receipt.preview.url;
  }
  await mcpEdit([
    {
      op: "set_view",
      view_id: "widget",
      title: "A module view",
      media_type: "application/vnd.nteract.module-view.v1+json",
      spec: { module: { source_id: "widget-code" } },
      view_revision: null,
    },
  ]);
  const draftCreateReceipt = await mcpEdit([
    {
      op: "set_view",
      view_id: "draft",
      title: "A saved view no block names",
      media_type: "application/vnd.nteract.module-view.v1+json",
      spec: { module: { source_id: "draft-code-v1" } },
      view_revision: null,
    },
  ]);
  const table = await tool(owner, "write_table", {
    page_id: pageId,
    table_id: "papers",
    nonce: crypto.randomUUID(),
    title: "Papers",
    columns: [
      { id: "title", name: "Title" },
      { id: "score", name: "Score", type: "number" },
    ],
    rows: [
      { id: "p1", title: "Sparse attention", score: 3 },
      { id: "p2", title: "Long contexts", score: 5 },
    ],
  });
  assert.equal(table.status, 200, JSON.stringify(table.body));
  await edit([
    { op: "insert_image", asset_id: image, alt: "An uploaded image" },
    { op: "insert_node", type: "view", attrs: { view_id: "chart" } },
    { op: "insert_node", type: "view", attrs: { view_id: "widget" } },
    {
      op: "insert_node",
      type: "dataframe",
      attrs: { asset_id: csv, media_type: "text/csv", title: "Totals" },
    },
    { op: "insert_node", type: "view", attrs: { view_id: "sales-chart" } },
    {
      op: "insert_node",
      type: "dataframe",
      attrs: { binding: { source_id: "sales" }, title: "Sales" },
    },
    { op: "insert_node", type: "live-table", attrs: { table_id: "papers" } },
  ]);
  return { pageId, image, csv, sales, chartPreviewUrl, draftCreateReceipt, mcpEdit };
}

/** Every request and WebSocket in `context`, as URLs, from now on. */
function watchContext(context) {
  const requests = [];
  const sockets = [];
  context.on("request", (request) => requests.push(request.url()));
  context.on("page", (page) =>
    page.on("websocket", (socket) => {
      const entry = { url: socket.url(), closed: false };
      socket.on("close", () => (entry.closed = true));
      sockets.push(entry);
    }),
  );
  return { requests, sockets };
}
/** Wait for a final state, then check it is `state`, with the report as the
 * message when it isn't. */
async function settled(page, state = "settled") {
  await page.waitForSelector(
    'html[data-render-state="settled"], html[data-render-state="failed"]',
    { state: "attached", timeout: 60_000 },
  );
  const reached = await page.evaluate(() => ({
    state: document.documentElement.dataset.renderState,
    report: document.getElementById("pages-render-report")?.textContent ?? null,
  }));
  assert.equal(reached.state, state, reached.report ?? "no report");
}
function readReport(page) {
  return page.evaluate(() =>
    JSON.parse(document.getElementById("pages-render-report").textContent),
  );
}
function widgetKeys(report) {
  return report.widgets.map(({ kind, id, state }) => `${kind}:${id}:${state}`).sort();
}
/** What each widget shows: each chart's frame and status, the module view's
 * frame and output state, each table's first data cell, the image's pixels. */
function shown(page) {
  return page.evaluate(() => {
    const embed = (id) => document.querySelector(`.wordgard-view-embed[data-view-id="${id}"]`);
    const chart = (id) => embed(id)?.querySelector(".pages-chart");
    const widget = embed("widget")?.querySelector("figure.pages-anywidget-view");
    const image = document.querySelector(".pages-image img");
    const cell = (table) =>
      table?.querySelector(
        ".sift-row:not(.sift-row-placeholder) .sift-cell:not(.sift-cell-skeleton)",
      )?.textContent ?? null;
    const tables = [...document.querySelectorAll(".wordgard-dataframe-table")];
    return {
      chart: chart("chart")?.dataset.chartStatus ?? null,
      chartFrame: !!chart("chart")?.querySelector("iframe"),
      salesChart: chart("sales-chart")?.dataset.chartStatus ?? null,
      widget: widget?.dataset.outputState ?? null,
      widgetFrame: !!widget?.querySelector("iframe"),
      widgetMessage: widget?.querySelector(":scope > p")?.textContent ?? "",
      tables: tables.map(cell),
      image: !!image?.complete && image.naturalWidth > 0,
      diagram: !!document.querySelector(".wordgard-diagram-canvas > svg"),
    };
  });
}
/** Editor and app chrome a render page never draws. */
function chrome() {
  return [
    ".app-header",
    ".header-actions",
    "input.document-title",
    ".comments-panel",
    ".margin-threads",
    ".sources-line",
    ".save-status",
    ".writing-continuation",
    '[contenteditable="true"]',
  ].join(", ");
}
/**
 * Screenshot `page` with the viewport at the report's document height, so
 * every frame on the page paints, and save it as `name`. Returns the PNG.
 * With `paints`, a frame measured after the resize (`paints.box(page)`)
 * must show more than one colour: an out-of-process frame paints on its own
 * schedule, so the screenshot is taken again until it does, for at most
 * PAINT_WAIT_MS. Returns `{ png, box, colours, shots }` then.
 */
async function tallShot(page, name, paints) {
  const { document: size } = await readReport(page);
  await page.setViewportSize({ width: 1200, height: Math.max(size.height, 200) });
  try {
    if (!paints) return await page.screenshot({ path: path.join(output, name) });
    const box = await paints.box(page);
    const started = Date.now();
    for (let shots = 1; ; shots++) {
      const png = await page.screenshot({ path: path.join(output, name) });
      const seen = await colours(paints.decoder, png, box);
      if (seen > 1 || Date.now() - started > PAINT_WAIT_MS)
        return { png, box, colours: seen, shots };
      await page.waitForTimeout(250);
    }
  } finally {
    await page.setViewportSize({ width: 1200, height: 900 });
  }
}
/** How many distinct colours `png` holds inside `box` (CSS pixels at scale
 * 1), decoded in a page of its own so the render page requests nothing. */
async function colours(decoder, png, box) {
  return decoder.evaluate(
    async ({ base64, box }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      const { data } = ctx.getImageData(
        Math.round(box.x),
        Math.round(box.y),
        Math.max(1, Math.round(box.width)),
        Math.max(1, Math.round(box.height)),
      );
      const seen = new Set();
      for (let i = 0; i < data.length; i += 4)
        seen.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
      return seen.size;
    },
    { base64: png.toString("base64"), box },
  );
}
/** The module view's frame, in document coordinates. */
function widgetBox(page) {
  return page.evaluate(() => {
    const frame = document.querySelector(
      '.wordgard-view-embed[data-view-id="widget"] figure.pages-anywidget-view iframe',
    );
    const rect = frame.getBoundingClientRect();
    return { x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height };
  });
}

async function renderPageSteps(owner) {
  const { pageId, image, csv, sales, chartPreviewUrl, draftCreateReceipt, mcpEdit } =
    await widgetPage(owner);
  complete(
    "The owner's agent wrote a Page with text, math, a diagram, a footnote and eight widgets, two of them reading a CSV source",
  );
  const link = chartPreviewUrl;
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const watched = watchContext(context);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`render: ${error.stack}`));
  const decoder = await browser.newPage();

  // What the page may request: its render routes, the build's own files,
  // the library catalog on its origin, and the output frame's host.
  const BUILD_FILE =
    /^\/(chunks\/[A-Z2-7]{8}\.(js|css)|(app|theme|mermaid)-[A-Z2-7]{8}\.(js|css)|(automerge|sift|sift-csv)-[A-Z2-7]{8}\.wasm)$/;
  let frameOrigin = null;
  let libraryOrigin = origin;
  const allowed = (url) => {
    const target = new URL(url);
    if (target.protocol === "data:" || target.protocol === "blob:") return true;
    if (frameOrigin && target.origin === frameOrigin) return true;
    const { pathname } = target;
    if (target.origin === libraryOrigin && pathname.startsWith("/catalog/")) return true;
    if (target.origin !== origin) return false;
    return (
      pathname === `/render/${pageId}` ||
      pathname.startsWith(`/render/${pageId}/`) ||
      BUILD_FILE.test(pathname)
    );
  };
  const checkRequests = ({ requests, sockets }, label) => {
    assert.deepEqual(
      requests.filter((url) => !allowed(url)),
      [],
      `${label}: outside the set`,
    );
    assert.ok(
      !requests.some((url) => /^\/(api|p|mcp|health)(\/|$)/.test(new URL(url).pathname)),
      `${label}: nothing under /api/, /p/, /mcp or /health`,
    );
    for (const { url } of sockets)
      assert.equal(new URL(url).pathname, `/render/${pageId}/sync`, `${label}: socket ${url}`);
  };
  const noStorage = async (target) =>
    assert.deepEqual(
      await target.evaluate(async () => ({
        local: localStorage.length,
        session: sessionStorage.length,
        databases: (await indexedDB.databases()).map((database) => database.name),
      })),
      { local: 0, session: 0, databases: [] },
    );

  // Open the set_view preview link for `chart` first: this exchanges the
  // one-time fragment token for the Page-scoped render session cookie and
  // renders `chart` alone, then reload `/render/<pageId>` on that session to
  // check the full Page.
  await page.goto(link);
  await settled(page);
  ({ frameOrigin, libraryOrigin } = await page.evaluate(() => {
    const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content ?? null;
    return {
      frameOrigin: new URL(meta("pages-output-frame-url"), location.href).origin,
      libraryOrigin: meta("pages-library-origin") ?? location.origin,
    };
  }));
  assert.equal(page.url(), `${origin}/render/${pageId}?view=chart`, "the token left the address");
  const firstChart = await readReport(page);
  assert.equal(firstChart.state, "settled", JSON.stringify(firstChart));
  assert.equal(firstChart.view_id, "chart");
  assert.deepEqual(widgetKeys(firstChart), ["view:chart:drawn"], JSON.stringify(firstChart));
  await page.goto(`${origin}/render/${pageId}`);
  await settled(page);
  assert.equal(page.url(), `${origin}/render/${pageId}`);
  const rendered = await readReport(page);
  assert.equal(rendered.version, 1);
  assert.equal(rendered.state, "settled", JSON.stringify(rendered));
  assert.equal(rendered.page_id, pageId);
  assert.equal(rendered.view_id, null);
  assert.equal(rendered.theme, "light");
  assert.equal(rendered.error, null);
  const everyWidgetDrawn = [
    `dataframe:${csv}:drawn`,
    "dataframe:papers:drawn",
    "dataframe:sales:drawn",
    "diagram:0:drawn",
    `image:${image}:drawn`,
    "view:chart:drawn",
    "view:sales-chart:drawn",
    "view:widget:drawn",
  ].sort();
  assert.deepEqual(widgetKeys(rendered), everyWidgetDrawn, JSON.stringify(rendered.widgets));
  for (const widget of rendered.widgets) assert.ok(widget.height > 0, JSON.stringify(widget));
  assert.ok(
    rendered.document.width > 1000 && rendered.document.width <= 1200,
    JSON.stringify(rendered.document),
  );
  assert.ok(rendered.document.height > 900, JSON.stringify(rendered.document));
  await expect(page.locator("h1.document-title")).toHaveText("A rendered Page");
  assert.equal(await page.title(), "A rendered Page");
  await expect(page.getByText("a render link draws, with a note.")).toBeVisible();
  await expect(page.locator("h2", { hasText: "A heading" })).toBeVisible();
  await expect(page.locator(".render-footnotes li")).toHaveText(
    "The footnote a render lists below the Page.",
  );
  await expect(page.locator(".katex").first()).toBeVisible();
  assert.equal(await page.locator(chrome()).count(), 0, "no editor or app chrome");
  assert.equal(await page.locator("a[href]").count(), 0, "links draw as text");
  await expect(page.locator('.live-table tr[data-row="p2"] td[data-column="title"]')).toHaveText(
    "Long contexts",
  );
  assert.equal(
    await page.locator(".live-table :is(tbody, .live-table-foot) button:visible").count(),
    0,
    "a live table draws no row controls",
  );
  const actions = page.locator(".wordgard-diagram-actions button:visible");
  const labels = () =>
    actions.evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label")));
  assert.deepEqual(
    await labels(),
    ["Zoom out", "Zoom in"],
    "a shrunk diagram's zoom buttons are the only widget actions",
  );
  // Repeated clicks at one spot keep zooming in: Reset must not take its place.
  const zoomIn = page.getByRole("button", { name: "Zoom in", exact: true });
  await zoomIn.scrollIntoViewIfNeeded();
  const spot = await zoomIn.boundingBox();
  const frameWidth = () =>
    page
      .locator(".wordgard-diagram-canvas > svg")
      .evaluate((svg) => Number(svg.getAttribute("viewBox").split(" ")[2]));
  const fitted = await frameWidth();
  await zoomIn.click();
  assert.deepEqual(await labels(), ["Reset zoom", "Zoom out", "Zoom in"]);
  const once = await frameWidth();
  assert.ok(once < fitted, `${once} < ${fitted}`);
  assert.deepEqual(await zoomIn.boundingBox(), spot, "Zoom in stays under the pointer");
  await page.mouse.click(spot.x + spot.width / 2, spot.y + spot.height / 2);
  const twice = await frameWidth();
  assert.ok(twice < once, `${twice} < ${once}`);
  await page.getByRole("button", { name: "Reset zoom", exact: true }).click();
  assert.equal(await frameWidth(), fitted);
  complete("The render link settled with every widget drawn, its title, text and footnote");

  checkRequests(watched, "first open");
  for (const asset of [image, csv, sales])
    assert.ok(
      watched.requests.some((url) => url === `${origin}/render/${pageId}/assets/${asset}`),
      `${asset} came from the render route`,
    );
  await noStorage(page);
  report.renderRequests = [
    ...new Set(watched.requests.map((url) => `${new URL(url).origin}${new URL(url).pathname}`)),
  ].sort();
  complete(
    `The render page made ${watched.requests.length} requests, all in the allowed set, the sources' bytes through its asset route, and wrote no storage`,
  );

  // A second after settling, both sockets (initial preview open and full-Page
  // load) are closed and every widget still shows what it drew.
  await page.waitForTimeout(1_000);
  assert.equal(watched.sockets.length, 2, JSON.stringify(watched.sockets));
  assert.ok(
    watched.sockets.every((socket) => socket.closed),
    "the reader closed its sync sockets",
  );
  assert.deepEqual(await shown(page), {
    chart: "rendered",
    chartFrame: true,
    salesChart: "rendered",
    widget: "ready",
    widgetFrame: true,
    widgetMessage: "",
    tables: ["east", "east"],
    image: true,
    diagram: true,
  });
  await expect(
    page
      .frameLocator('.wordgard-view-embed[data-view-id="widget"] iframe')
      .getByText("A module view drew this."),
  ).toBeVisible();
  complete("After the socket closed, every chart, view, table, image and diagram stayed drawn");

  // A frame below the viewport may not paint: a full-page capture against a
  // viewport-high window, then one with the viewport at the document's
  // height.
  const box = await widgetBox(page);
  const fullPage = await page.screenshot({ fullPage: true });
  const tall = await tallShot(page, "render-light.png", { box: widgetBox, decoder });
  report.moduleViewColours = {
    box,
    fullPage: await colours(decoder, fullPage, box),
    tallBox: tall.box,
    tallViewport: tall.colours,
    tallShots: tall.shots,
  };
  assert.ok(
    report.moduleViewColours.tallViewport > 1,
    `the module view painted in the tall screenshot: ${JSON.stringify(report.moduleViewColours)}`,
  );
  complete(
    `The module view painted at the report's document height (${report.moduleViewColours.tallViewport} colours after ${report.moduleViewColours.tallShots} screenshot(s); a full-page capture had ${report.moduleViewColours.fullPage})`,
  );

  // The same Page open in the owner's app, at the same width: the text
  // column and each block that isn't a widget.
  await owner.setViewportSize({ width: 1200, height: 900 });
  await owner.goto(`${origin}/p/${pageId}`);
  await owner.waitForSelector("section.page-block .katex", { timeout: 60_000 });
  const measure = (target) =>
    target.evaluate(() => {
      const WIDGET =
        ".wordgard-view-embed, .wordgard-dataframe-table, .wordgard-live-table, .pages-image, .wordgard-diagram";
      const contents = [
        ...document.querySelectorAll(
          "main.workspace.document > article section.page-block wg-content",
        ),
      ];
      return {
        column: Math.round(contents[0]?.getBoundingClientRect().width ?? 0),
        blocks: contents
          .flatMap((content) => [...content.children])
          .filter((child) => !child.matches(".wg-blockBuffer") && !child.querySelector(WIDGET))
          .filter((child) => !child.matches(WIDGET))
          .map((child) => [
            `${child.tagName.toLowerCase()}${child.className ? `.${String(child.className).split(" ")[0]}` : ""}`,
            Math.round(child.getBoundingClientRect().height),
          ]),
      };
    });
  report.layout = { render: await measure(page), open: await measure(owner) };
  assert.deepEqual(report.layout.render, report.layout.open, JSON.stringify(report.layout));
  complete(
    `The text column (${report.layout.render.column}px) and each block that isn't a widget match the open Page`,
  );

  // A reload carries no token: the page reads with the session it holds.
  await page.goto(`${origin}/render/${pageId}?theme=dark`);
  await settled(page);
  const dark = await readReport(page);
  assert.equal(dark.theme, "dark");
  assert.deepEqual(widgetKeys(dark), everyWidgetDrawn, JSON.stringify(dark.widgets));
  assert.deepEqual(
    await page.evaluate(() => ({
      dark: document.documentElement.classList.contains("dark"),
      theme: document.documentElement.dataset.theme,
      scheme: document.documentElement.style.colorScheme,
    })),
    { dark: true, theme: "dark", scheme: "dark" },
  );
  await tallShot(page, "render-dark.png");
  checkRequests(watched, "dark reload");
  await noStorage(page);
  for (const viewId of ["chart", "widget", "sales-chart"]) {
    await page.goto(`${origin}/render/${pageId}?view=${viewId}`);
    await settled(page);
    const single = await readReport(page);
    assert.equal(single.view_id, viewId);
    assert.deepEqual(widgetKeys(single), [`view:${viewId}:drawn`], JSON.stringify(single));
    assert.equal(await page.locator("h1.document-title").count(), 0);
    assert.equal(await page.locator("section.page-block").count(), 1);
    if (viewId === "chart") await tallShot(page, "render-view.png");
    checkRequests(watched, `?view=${viewId}`);
  }
  await page.goto(`${origin}/render/${pageId}?view=no-such-view`);
  await settled(page, "failed");
  const unknown = await readReport(page);
  assert.equal(unknown.error?.code, "view_not_found", JSON.stringify(unknown));
  await expect(page.locator(".render-failure")).toHaveText(
    "No view with this id is saved on this Page.",
  );
  await noStorage(page);
  complete(
    "Reloads from the held session drew the Page dark, and the chart, the module view and the source-backed chart each alone; an id no view has failed view_not_found",
  );

  // Ordinary Page links, including `/p/<page_id>?view=<view_id>`, keep working.
  await owner.goto(`${origin}/p/${pageId}?view=chart`);
  await expect(owner.locator('.wordgard-view-embed[data-view-id="chart"]')).toBeVisible({
    timeout: 15_000,
  });
  complete("Ordinary Page link /p/<page_id>?view=chart still works");

  // Save an unplaced view over MCP, open `preview.url` directly in a fresh
  // browser and verify v1 draws inside the isolated frame; then update the
  // view over MCP, open the new receipt's `preview.url` in a fresh browser and
  // verify v2 replaces v1 (catching stale content).
  const openUnplacedPreview = async (receipt, expectedText, absentText, screenshot) => {
    const previewUrl = new URL(receipt.preview.url);
    assert.equal(previewUrl.pathname, `/render/${pageId}`);
    assert.equal(previewUrl.searchParams.get("view"), "draft");
    assert.match(previewUrl.hash, /^#t=pr1\./);
    const draftContext = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    const draftWatch = watchContext(draftContext);
    const draftPage = await draftContext.newPage();
    draftPage.on("pageerror", (error) => report.errors.push(`draft render: ${error.stack}`));
    await draftPage.goto(previewUrl.href);
    await settled(draftPage);
    assert.equal(draftPage.url(), `${origin}/render/${pageId}?view=draft`);
    const draft = await readReport(draftPage);
    assert.equal(draft.state, "settled", JSON.stringify(draft));
    assert.equal(draft.view_id, "draft");
    assert.equal(draft.error, null);
    assert.deepEqual(widgetKeys(draft), ["view:draft:drawn"], JSON.stringify(draft));
    assert.equal(await draftPage.locator("h1.document-title").count(), 0);
    assert.equal(await draftPage.locator("section.page-block").count(), 1);
    const frame = draftPage.frameLocator('.wordgard-view-embed[data-view-id="draft"] iframe');
    await expect(frame.getByText(expectedText)).toBeVisible();
    assert.equal(await frame.getByText(absentText).count(), 0);
    await tallShot(draftPage, screenshot);
    checkRequests(draftWatch, `${screenshot} preview`);
    await noStorage(draftPage);
    await draftContext.close();
  };

  report.receipts.create = redactReceipt(draftCreateReceipt);
  await openUnplacedPreview(
    draftCreateReceipt,
    "Unplaced draft render v1 — alpha.",
    "beta",
    "render-unplaced-v1.png",
  );
  complete("Saved unplaced view over MCP and opened its preview.url directly: v1 drew in frame");

  const draftUpdateReceipt = await mcpEdit([
    {
      op: "set_view",
      view_id: "draft",
      title: "A saved view no block names (v2)",
      media_type: "application/vnd.nteract.module-view.v1+json",
      spec: { module: { source_id: "draft-code-v2" } },
      view_revision: draftCreateReceipt.view_revision,
    },
  ]);
  assert.equal(draftUpdateReceipt.view_revision, "2");
  assert.notEqual(draftUpdateReceipt.preview.url, draftCreateReceipt.preview.url);
  report.receipts.update = redactReceipt(draftUpdateReceipt);
  await openUnplacedPreview(
    draftUpdateReceipt,
    "Unplaced draft render v2 — beta.",
    "alpha",
    "render-unplaced-v2.png",
  );
  complete("Updated unplaced view over MCP and opened the new preview.url: v2 replaced v1");

  // Save a view with persisted channel state, update the channel over MCP
  // `set_view_state`, and verify its one-time `/render/` link hydrates the
  // live channel value instead of the stale default state.
  await mcpEdit([
    {
      op: "set_source",
      source_id: "state-view-code",
      name: "state-view.js",
      media_type: "text/javascript",
      text: [
        "export default {",
        "  render({ model, el }) {",
        "    const draw = () => {",
        '      el.textContent = `Region: ${model.get("region")}`;',
        "    };",
        "    draw();",
        '    model.on("change:region", draw);',
        "  },",
        "};",
      ].join("\n"),
      source_revision: null,
    },
  ]);
  await mcpEdit([
    {
      op: "set_view",
      view_id: "channel-view",
      title: "Persisted channel view",
      module: { source_id: "state-view-code" },
      state: { region: "All" },
      persistence: {
        region: { scope: "channel", name: "region", mode: "read-write" },
      },
      view_revision: null,
    },
  ]);
  await mcpEdit([{ op: "set_view_state", channel: "region", patch: { value: "North" } }]);
  const stateLink = await callMcp("owner", "read_page", {
    page_id: pageId,
    view_id: "channel-view",
    render: "link",
  });
  assert.equal(stateLink.isError, false, JSON.stringify(stateLink.body));
  const stateContext = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const stateWatch = watchContext(stateContext);
  const statePage = await stateContext.newPage();
  statePage.on("pageerror", (error) => report.errors.push(`state render: ${error.stack}`));
  await statePage.goto(stateLink.body.url);
  await settled(statePage);
  const stateReport = await readReport(statePage);
  assert.equal(stateReport.state, "settled", JSON.stringify(stateReport));
  assert.equal(stateReport.view_id, "channel-view");
  assert.deepEqual(
    widgetKeys(stateReport),
    ["view:channel-view:drawn"],
    JSON.stringify(stateReport),
  );
  const stateFrame = statePage.frameLocator(
    '.wordgard-view-embed[data-view-id="channel-view"] iframe',
  );
  await expect(stateFrame.getByText("Region: North")).toBeVisible();
  assert.equal(await stateFrame.getByText("Region: All").count(), 0);
  checkRequests(stateWatch, "persisted state preview");
  await noStorage(statePage);
  await stateContext.close();
  complete(
    "One-time /render/ link hydrated live pages.state channel value (North) instead of default (All)",
  );

  // The same link, fragment and all, in a second fresh browser: spent.
  const second = await browser.newContext();
  const lateWatch = watchContext(second);
  const late = await second.newPage();
  late.on("pageerror", (error) => report.errors.push(`late render: ${error.stack}`));
  await late.goto(link);
  await settled(late, "failed");
  const refused = await readReport(late);
  assert.equal(refused.state, "failed");
  assert.equal(refused.error.code, "render_session_invalid", JSON.stringify(refused));
  await expect(late.locator(".render-failure")).toContainText("Ask the agent for a new link");
  checkRequests(lateWatch, "spent link");
  await noStorage(late);
  await second.close();
  await decoder.close();
  await context.close();
  complete("A second browser opening the spent link failed and said to ask for a new link");
}
