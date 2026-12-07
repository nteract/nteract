// Render links on a real local host (worker/render-links.ts,
// docs/adr/pages-render-links.md). The owner's agent mints a link over MCP.
// A browser with no cookies spends it from page script on a same-origin page
// that never reads the fragment, gets the scoped cookie, reads connect, and
// holds the sync socket open. The link spends once, a signed-in route stays
// shut to the render cookie, and the open socket names no peer profile.
//
// Then the render page itself (viewer/render-page.ts): a browser with no
// cookies opens a fresh link to a Page with text, a heading, a list, code,
// math, a Mermaid diagram, a footnote, an image, a Vega-Lite chart, a module
// view and a CSV table. It settles with every widget drawn, requests nothing
// outside its allowed set, writes no browser storage, keeps what it drew
// after its socket closes, reloads dark and as one view from the session it
// holds, and a second browser that opens the same link fails and says to ask
// for a new one. Screenshots of the three renders land in the output.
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

const { origin, output, keys } = await smokeEnv({
  defaultOutput: "/tmp/pages-render-link",
  requireKeys: true,
  keyHint: "Run through local-sharing-e2e.mjs --render-link for fixture API keys",
});
const report = { completed: [], errors: [] };
const complete = createStepLogger("Render link E2E", report);
const browser = await launchSmokeBrowser({ isolateNetwork: true });
const callMcp = createMcpClient({ origin, keys, driver: "Render link E2E agent" });
const COOKIE = "__Secure-pages_render";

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
  // A browser session can't mint; the owner's agent, with an API key, can.
  const refused = await tool(owner, "read_page", { page_id: pageId, render: "link" });
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "access_denied");
  const minted = await callMcp("owner", "read_page", { page_id: pageId, render: "link" });
  assert.equal(minted.isError, false, JSON.stringify(minted.body));
  assert.deepEqual(Object.keys(minted.body).sort(), ["expires_at", "kind", "page_id", "url"]);
  assert.equal(minted.body.kind, "render_link");
  assert.equal(minted.body.page_id, pageId);
  const url = new URL(minted.body.url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, `/render/${pageId}`);
  assert.equal(url.search, "");
  assert.match(url.hash, /^#t=pr1\.[A-Za-z0-9_.-]+$/);
  const token = url.hash.slice("#t=".length);
  assert.ok(Date.parse(minted.body.expires_at) > Date.now());
  complete("The owner's agent minted a render link; the owner's browser session could not");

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
  assert.equal(jar.length, 1, JSON.stringify(jar.map(({ value, ...rest }) => rest)));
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
 * then an image, a CSV table, a Vega-Lite chart with inline values and a
 * module view.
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
      "```mermaid\nflowchart LR\n  Agent --> Page --> Render\n```",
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
      op: "set_view",
      view_id: "chart",
      title: "Totals by region",
      media_type: "application/vnd.vegalite.v6+json",
      spec: {
        data: {
          values: [
            { region: "east", total: 3 },
            { region: "west", total: 5 },
            { region: "north", total: 2 },
          ],
        },
        mark: "bar",
        encoding: {
          x: { field: "region", type: "nominal" },
          y: { field: "total", type: "quantitative" },
        },
      },
      view_revision: null,
    },
  ]);
  await edit([
    {
      op: "set_view",
      view_id: "widget",
      title: "A module view",
      media_type: "application/vnd.nteract.module-view.v1+json",
      spec: { module: { source_id: "widget-code" } },
      view_revision: null,
    },
  ]);
  await edit([
    { op: "insert_image", asset_id: image, alt: "An uploaded image" },
    { op: "insert_node", type: "view", attrs: { view_id: "chart" } },
    { op: "insert_node", type: "view", attrs: { view_id: "widget" } },
    {
      op: "insert_node",
      type: "dataframe",
      attrs: { asset_id: csv, media_type: "text/csv", title: "Totals" },
    },
  ]);
  return { pageId, image, csv };
}

/** Every request `page` makes, as URLs. */
function watchRequests(page) {
  const seen = [];
  page.on("request", (request) => seen.push(request.url()));
  return seen;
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
/** What each widget shows: the chart's frame and status, the module view's
 * frame and output state, the table's first data cell, the image's pixels. */
function shown(page) {
  return page.evaluate(() => {
    const embed = (id) => document.querySelector(`.wordgard-view-embed[data-view-id="${id}"]`);
    const chart = embed("chart")?.querySelector(".pages-chart");
    const widget = embed("widget")?.querySelector("figure.pages-anywidget-view");
    const image = document.querySelector(".pages-image img");
    return {
      chart: chart?.dataset.chartStatus ?? null,
      chartFrame: !!chart?.querySelector("iframe"),
      widget: widget?.dataset.outputState ?? null,
      widgetFrame: !!widget?.querySelector("iframe"),
      widgetMessage: widget?.querySelector(":scope > p")?.textContent ?? "",
      table:
        document.querySelector(
          ".wordgard-dataframe-table .sift-row:not(.sift-row-placeholder) .sift-cell:not(.sift-cell-skeleton)",
        )?.textContent ?? null,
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

async function renderPageSteps(owner) {
  const { pageId, image, csv } = await widgetPage(owner);
  complete(
    "The owner's agent wrote a Page with text, math, a diagram, a footnote and four widgets",
  );
  const mint = async () => {
    const minted = await callMcp("owner", "read_page", { page_id: pageId, render: "link" });
    assert.equal(minted.isError, false, JSON.stringify(minted.body));
    return minted.body.url;
  };
  const link = await mint();
  const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(`render: ${error.stack}`));
  const requests = watchRequests(page);
  const sockets = [];
  page.on("websocket", (socket) => {
    const entry = { url: socket.url(), closed: false };
    socket.on("close", () => (entry.closed = true));
    sockets.push(entry);
  });
  await page.goto(link);
  await settled(page);
  assert.equal(new URL(page.url()).hash, "", "the token left the address");
  assert.equal(page.url(), `${origin}/render/${pageId}`);
  const rendered = await readReport(page);
  assert.equal(rendered.version, 1);
  assert.equal(rendered.state, "settled", JSON.stringify(rendered));
  assert.equal(rendered.page_id, pageId);
  assert.equal(rendered.view_id, null);
  assert.equal(rendered.theme, "light");
  assert.equal(rendered.error, null);
  const widgets = rendered.widgets.map(({ kind, id, state }) => `${kind}:${id}:${state}`).sort();
  assert.deepEqual(
    widgets,
    [
      `dataframe:0:drawn`,
      `diagram:0:drawn`,
      `image:${image}:drawn`,
      "view:chart:drawn",
      "view:widget:drawn",
    ].sort(),
    JSON.stringify(rendered.widgets),
  );
  for (const widget of rendered.widgets) assert.ok(widget.height > 0, JSON.stringify(widget));
  assert.ok(csv);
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
  complete("The render link settled with every widget drawn, its title, text and footnote");

  // What the page requested: its render routes, the build's own files, the
  // library catalog and the output frame's host. Nothing else.
  const frameOrigin = new URL(
    await page.evaluate(
      () => document.querySelector('meta[name="pages-output-frame-url"]')?.content ?? "",
    ),
  ).origin;
  const BUILD_FILE =
    /^\/(chunks\/[A-Z2-7]{8}\.(js|css)|(app|theme|mermaid)-[A-Z2-7]{8}\.(js|css)|(automerge|sift|sift-csv)-[A-Z2-7]{8}\.wasm)$/;
  const allowed = (url) => {
    const target = new URL(url);
    if (target.protocol === "data:" || target.protocol === "blob:") return true;
    if (target.origin === frameOrigin && frameOrigin !== origin) return true;
    if (target.origin !== origin) return false;
    const { pathname } = target;
    return (
      pathname === `/render/${pageId}` ||
      pathname.startsWith(`/render/${pageId}/`) ||
      pathname.startsWith("/catalog/") ||
      BUILD_FILE.test(pathname)
    );
  };
  const outside = requests.filter((url) => !allowed(url));
  assert.deepEqual(outside, [], "every request is in the allowed set");
  assert.ok(
    !requests.some((url) => /^\/(api|p|mcp)(\/|$)/.test(new URL(url).pathname)),
    "nothing under /api/, /p/ or /mcp",
  );
  assert.ok(requests.some((url) => url.startsWith(`${origin}/render/${pageId}/assets/`)));
  const storage = await page.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    databases: (await indexedDB.databases()).map((database) => database.name),
  }));
  assert.deepEqual(storage, { local: 0, session: 0, databases: [] });
  report.renderRequests = [...new Set(requests.map((url) => new URL(url).pathname))].sort();
  complete(
    `The render page made ${requests.length} requests, all in the allowed set, and wrote no storage`,
  );

  // A second after settling, the socket is closed and every widget still
  // shows what it drew.
  await page.waitForTimeout(1_000);
  const socket = sockets.find((entry) => entry.url.includes(`/render/${pageId}/sync`));
  assert.ok(socket, JSON.stringify(sockets));
  assert.equal(socket.closed, true, "the reader closed its sync socket");
  assert.deepEqual(await shown(page), {
    chart: "rendered",
    chartFrame: true,
    widget: "ready",
    widgetFrame: true,
    widgetMessage: "",
    table: "east",
    image: true,
    diagram: true,
  });
  await expect(
    page
      .frameLocator('.wordgard-view-embed[data-view-id="widget"] iframe')
      .getByText("A module view drew this."),
  ).toBeVisible();
  await page.screenshot({ path: path.join(output, "render-light.png"), fullPage: true });
  complete(
    "After the socket closed, the chart, module view, table, image and diagram stayed drawn",
  );

  // A reload carries no token: the page reads with the session it holds.
  await page.goto(`${origin}/render/${pageId}?theme=dark`);
  await settled(page);
  const dark = await readReport(page);
  assert.equal(dark.state, "settled", JSON.stringify(dark));
  assert.equal(dark.theme, "dark");
  assert.ok(
    dark.widgets.every((widget) => widget.state === "drawn"),
    JSON.stringify(dark),
  );
  assert.deepEqual(
    await page.evaluate(() => ({
      dark: document.documentElement.classList.contains("dark"),
      theme: document.documentElement.dataset.theme,
      scheme: document.documentElement.style.colorScheme,
    })),
    { dark: true, theme: "dark", scheme: "dark" },
  );
  await page.screenshot({ path: path.join(output, "render-dark.png"), fullPage: true });
  await page.goto(`${origin}/render/${pageId}?view=chart`);
  await settled(page);
  const single = await readReport(page);
  assert.equal(single.view_id, "chart");
  assert.deepEqual(
    single.widgets.map(({ kind, id, state }) => `${kind}:${id}:${state}`),
    ["view:chart:drawn"],
  );
  assert.equal(await page.locator("h1.document-title").count(), 0);
  assert.equal(await page.locator("section.page-block").count(), 1);
  await page.screenshot({ path: path.join(output, "render-view.png"), fullPage: true });
  complete("Reloads from the held session drew the Page dark and the chart alone");

  // The same link, fragment and all, in a second fresh browser: spent.
  const second = await browser.newContext();
  const late = await second.newPage();
  late.on("pageerror", (error) => report.errors.push(`late render: ${error.stack}`));
  await late.goto(link);
  await settled(late, "failed");
  const refused = await readReport(late);
  assert.equal(refused.state, "failed");
  assert.equal(refused.error.code, "render_session_invalid", JSON.stringify(refused));
  await expect(late.locator(".render-failure")).toContainText("Ask the agent for a new link");
  await second.close();
  await context.close();
  complete("A second browser opening the spent link failed and said to ask for a new link");
}
