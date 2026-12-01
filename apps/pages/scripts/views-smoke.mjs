// Local-only OIDC + real celld qualification for view embeds: an agent
// writes a source, a view and a view node through the real host, and the
// browser draws the chart from the source's Parquet data. Also measures the
// time from opening a Page to its first drawn chart, and the documents the
// Page's socket syncs, for one view and for ten.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { decodeFrame } from "../sync/wire.mjs";
import { purgeTrashedFixture } from "./purge-fixture.mjs";

const origin = process.env.PAGES_ORIGIN;
assert.equal(new URL(origin).origin, origin);
assert.equal(new URL(origin).hostname, "localhost");
const output = process.env.PAGES_SCREENSHOTS;
const keys = JSON.parse(await readFile(process.env.PAGES_E2E_KEY_FILE, "utf8"));
await mkdir(output, { recursive: true });

const PARQUET = "application/vnd.apache.parquet";
const VEGA_LITE = "application/vnd.vegalite.v6+json";

/** Parquet files written by DuckDB, by name. */
async function writeParquet() {
  const require = createRequire(import.meta.url);
  const duck = require("@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs");
  const dist = path.dirname(require.resolve("@duckdb/duckdb-wasm/dist/duckdb-eh.wasm"));
  const db = await duck.createDuckDB(
    {
      mvp: { mainModule: `${dist}/duckdb-mvp.wasm`, mainWorker: "" },
      eh: { mainModule: `${dist}/duckdb-eh.wasm`, mainWorker: "" },
    },
    new duck.VoidLogger(),
    duck.NODE_RUNTIME,
  );
  await db.instantiate();
  const connection = db.connect();
  const dir = await mkdtemp(path.join(tmpdir(), "pages-views-"));
  const files = {};
  const write = async (name, sql) => {
    const file = path.join(dir, `${name}.parquet`);
    connection.query(`COPY (${sql}) TO '${file}' (FORMAT PARQUET)`);
    files[name] = await readFile(file);
  };
  await write(
    "first",
    "SELECT * FROM (VALUES ('east', 3), ('west', 5), ('north', 2)) t(region, total)",
  );
  await write(
    "second",
    "SELECT * FROM (VALUES ('east', 9), ('west', 1), ('south', 4)) t(region, total)",
  );
  // One row past what a chart reads (vega-chart.mjs CHART_MAX_ROWS).
  await write("huge", "SELECT 'r' || (i % 7) AS region, i AS total FROM range(100001) t(i)");
  // Five-minute bins across about two days, as UTC ISO strings.
  await write(
    "disconnects",
    "SELECT strftime(TIMESTAMP '2026-11-29 09:00:00' + to_minutes(i * 5), '%Y-%m-%dT%H:%M:%SZ') AS at, (i * 7) % 13 AS n FROM range(600) t(i)",
  );
  connection.close();
  await rm(dir, { recursive: true, force: true });
  return files;
}
const parquet = await writeParquet();

const browser = await chromium.launch({
  headless: true,
  args: [
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ],
});
const report = { completed: [], errors: [], csp: [], measurements: {} };
const people = new Map();
const created = [];
let owner;
const complete = (name) => {
  report.completed.push(name);
  console.log(`[Views E2E] ${name}`);
};
const retry = () => ({ nonce: crypto.randomUUID() });
async function api(page, url, body) {
  return page.evaluate(
    async ({ url, body }) => {
      const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    },
    { url, body },
  );
}
const tool = (page, operation, args = {}) =>
  api(page, "/api/tools", { operation, arguments: args });

/** Every sync frame the page's sockets carry, with its document. */
function watchFrames(page) {
  const frames = [];
  page.on("websocket", (ws) => {
    for (const event of ["framesent", "framereceived"])
      ws.on(event, ({ payload }) => {
        if (typeof payload === "string") return;
        const frame = decodeFrame(Buffer.from(payload));
        if (frame?.t === "sync") frames.push({ event, doc: frame.doc, at: Date.now() });
      });
  });
  return frames;
}

async function signIn(email) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  people.set(`${email}-${people.size}`, page);
  page.on("pageerror", (error) => {
    report.errors.push(`${report.completed.length}: ${error.message}`);
    if (report.errors.length <= 3) (report.stacks ??= []).push(`${email}: ${error.stack}`);
  });
  page.on("console", (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) report.csp.push(message.text());
    else if (message.type() === "error" && !message.text().startsWith("Failed to load resource"))
      report.errors.push(`${report.completed.length}: console: ${message.text().slice(0, 500)}`);
  });
  const begin = await context.request.get(origin + "/api/auth/login", { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", email);
  await page.goto(authorize.href, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /, switch page$/ })).toBeVisible({
    timeout: 30000,
  });
  return page;
}

async function createPage(title, markdown) {
  const catalog = (await tool(owner, "list_pages")).body;
  const made = await tool(owner, "create_page", { title, markdown, ...retry(catalog) });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  created.push(made.body.page_id);
  return made.body.page_id;
}
async function edit(pageId, operations) {
  const read = (await tool(owner, "read_page", { page_id: pageId })).body;
  return tool(owner, "edit_page", {
    page_id: pageId,
    revision: read.revision,
    ...retry(),
    operations,
  });
}
async function editOk(pageId, operations) {
  const result = await edit(pageId, operations);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
async function upload(pageId, bytes) {
  const uploaded = await fetch(`${origin}/api/pages/${pageId}/assets`, {
    method: "POST",
    headers: { Authorization: `Bearer ${keys.owner}`, "Content-Type": PARQUET },
    body: bytes,
  });
  assert.ok([200, 201].includes(uploaded.status), await uploaded.clone().text());
  return (await uploaded.json()).asset_id;
}
const setSource = (pageId, source_id, asset_id, source_revision = null) =>
  editOk(pageId, [{ op: "set_source", source_id, name: source_id, asset_id, source_revision }]);
const spec = (name = "sales") => ({
  data: { name },
  mark: "bar",
  encoding: {
    x: { field: "region", type: "nominal" },
    y: { field: "total", type: "quantitative" },
  },
});
const setView = (pageId, view_id, data, fields = {}) =>
  edit(pageId, [
    {
      op: "set_view",
      view_id,
      title: `Chart ${view_id}`,
      media_type: VEGA_LITE,
      spec: spec(),
      data: { sales: data },
      view_revision: null,
      ...fields,
    },
  ]);
async function setViewOk(...args) {
  const result = await setView(...args);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result.body;
}
const placeView = (pageId, view_id) =>
  editOk(pageId, [{ op: "insert_node", node: { type: "view", attrs: { view_id } } }]);

const embeds = (page) => page.locator("wg-content section.wordgard-view-embed");
const embed = (page, viewId) =>
  page.locator(`section.wordgard-view-embed[data-view-id="${viewId}"]`);
const chartOf = (locator) => locator.locator("figure.pages-chart:not(.pages-view-placeholder)");
const chartFrame = (locator) => chartOf(locator).frameLocator(".pages-chart-canvas iframe");
const marks = (locator) => chartFrame(locator).locator("path[role='graphics-symbol']");
async function expectDrawn(locator, labels) {
  await locator.scrollIntoViewIfNeeded();
  await expect(chartOf(locator)).toHaveAttribute("data-chart-status", "rendered", {
    timeout: 30000,
  });
  await expect(marks(locator)).toHaveCount(labels.length, { timeout: 30000 });
  const axis = chartFrame(locator).locator("svg");
  for (const label of labels) await expect(axis).toContainText(label, { timeout: 30000 });
}
const sentence = (locator) => locator.locator(".pages-view-placeholder .pages-chart-message");

/** Open `pageId` in a fresh tab and measure the time to its first drawn chart
 * and the documents its socket syncs. */
async function measureOpen(pageId, label, count) {
  const tab = await signIn("dev@localhost");
  const frames = watchFrames(tab);
  const started = Date.now();
  await tab.goto(`${origin}/p/${pageId}`);
  await expect(tab.locator("figure.pages-chart[data-chart-status=rendered]").first()).toBeVisible({
    timeout: 30000,
  });
  const firstChart = Date.now() - started;
  for (let i = 0; i < count; i++) await expectDrawn(embeds(tab).nth(i), ["east", "west", "north"]);
  const allCharts = Date.now() - started;
  // Let the sockets settle so the count holds every document the Page syncs.
  await tab.waitForTimeout(1500);
  const documents = new Set(frames.map((frame) => frame.doc));
  report.measurements[label] = {
    firstChartMs: firstChart,
    allChartsMs: allCharts,
    syncDocuments: documents.size,
    syncFrames: frames.length,
  };
  await tab.context().close();
  return report.measurements[label];
}

/** A layered temporal chart's sizing variants: no width, `width: "container"`,
 * and `width: "container"` with a height. */
const disconnectsSpec = (size = {}) => ({
  data: { name: "disconnects" },
  ...size,
  layer: [
    {
      mark: "bar",
      encoding: {
        x: {
          field: "at",
          type: "temporal",
          timeUnit: "utcyearmonthdatehoursminutes",
          axis: { format: "%b %d %H:%M", title: null },
        },
        y: { field: "n", type: "quantitative", title: "Disconnects" },
      },
    },
    {
      mark: { type: "rule", color: "#e34948" },
      transform: [{ filter: "datum.n >= 12" }],
      encoding: { x: { field: "at", type: "temporal" } },
    },
  ],
});
const SIZE_VARIANTS = {
  natural: {},
  container: { width: "container" },
  "container-height": { width: "container", height: 180 },
};

/** How a drawn chart sits in its frame and in the Page's text column. */
async function chartLayout(locator) {
  const iframe = chartOf(locator).locator(".pages-chart-canvas iframe");
  const outer = await iframe.evaluate((el) => {
    const frame = el.getBoundingClientRect();
    const figure = el.closest("figure.pages-chart");
    const title = figure.querySelector(".pages-chart-title")?.getBoundingClientRect();
    const box = getComputedStyle(figure.querySelector(".pages-chart-frame"));
    const text = el.closest("wg-content")?.querySelector("p")?.getBoundingClientRect();
    return {
      frameLeft: frame.left,
      frameWidth: frame.width,
      frameHeight: frame.height,
      titleLeft: title?.left ?? null,
      textLeft: text?.left ?? null,
      textWidth: text?.width ?? null,
      border: box.borderTopWidth,
      padding: box.paddingLeft,
    };
  });
  const inner = await chartFrame(locator)
    .locator(".pages-vega-root")
    .evaluate((root) => {
      const doc = root.ownerDocument;
      const view = doc.documentElement.clientWidth;
      const svg = root.querySelector("svg").getBoundingClientRect();
      let left = Infinity;
      let right = -Infinity;
      // An axis hides overlapping labels at opacity 0, outside its bounds.
      for (const text of root.querySelectorAll("svg text")) {
        const box = text.getBoundingClientRect();
        if (!box.width || Number(getComputedStyle(text).opacity) === 0) continue;
        left = Math.min(left, box.left);
        right = Math.max(right, box.right);
      }
      return {
        rootScroll: root.scrollWidth - root.clientWidth,
        docScroll: doc.documentElement.scrollWidth - view,
        viewWidth: view,
        svgWidth: svg.width,
        svgBottom: svg.bottom,
        labelLeft: left,
        labelRight: right,
        background: getComputedStyle(doc.documentElement).backgroundColor,
        bodyBackground: getComputedStyle(doc.body).backgroundColor,
      };
    });
  return { ...outer, ...inner };
}
/** Problems with `layout`, empty when the chart fits its column inline. */
function layoutProblems(layout) {
  const problems = [];
  if (layout.rootScroll > 0) problems.push(`chart root scrolls by ${layout.rootScroll}px`);
  if (layout.docScroll > 0) problems.push(`frame document scrolls by ${layout.docScroll}px`);
  // A single or layered chart fills the frame: the frame's own viewport
  // rounds a fractional column width to a pixel, and the chart draws at the
  // width rounded down. A chart still at an earlier width is too narrow.
  if (layout.svgWidth > layout.viewWidth)
    problems.push(`svg ${layout.svgWidth}px is wider than the frame ${layout.viewWidth}px`);
  if (layout.svgWidth < layout.viewWidth - 1)
    problems.push(`svg ${layout.svgWidth}px is narrower than the frame ${layout.viewWidth}px`);
  // A view between redraws has an svg and no labels yet: not a drawing to judge.
  if (!Number.isFinite(layout.labelLeft) || !Number.isFinite(layout.labelRight))
    problems.push("the chart has no axis labels yet");
  // A text box is up to a pixel wider than the glyphs Vega measures.
  if (layout.labelRight > layout.viewWidth + 1)
    problems.push(`a label ends at ${layout.labelRight}px, past the frame's ${layout.viewWidth}px`);
  if (layout.labelLeft < -1) problems.push(`a label starts at ${layout.labelLeft}px`);
  if (Math.abs(layout.svgBottom - layout.frameHeight) > 0.5)
    problems.push(`svg ends at ${layout.svgBottom}px in a ${layout.frameHeight}px frame`);
  if (layout.border !== "0px") problems.push(`chart frame border ${layout.border}`);
  if (layout.padding !== "0px") problems.push(`chart frame padding ${layout.padding}`);
  if (layout.textLeft !== null && Math.abs(layout.frameLeft - layout.textLeft) > 0.5)
    problems.push(`frame starts at ${layout.frameLeft}px, body text at ${layout.textLeft}px`);
  if (layout.titleLeft !== null && Math.abs(layout.titleLeft - layout.textLeft) > 0.5)
    problems.push(`title starts at ${layout.titleLeft}px, body text at ${layout.textLeft}px`);
  if (layout.textWidth !== null && Math.abs(layout.frameWidth - layout.textWidth) > 0.5)
    problems.push(`frame is ${layout.frameWidth}px wide, the text column ${layout.textWidth}px`);
  for (const color of [layout.background, layout.bodyBackground])
    if (color !== "rgba(0, 0, 0, 0)") problems.push(`frame background ${color}`);
  return problems;
}

try {
  owner = await signIn("dev@localhost");

  // A layered temporal chart fits its column inline: no scrollbar, no clipped
  // label, no card, at two column widths, after a resize, at phone width and
  // in dark mode, whether its spec has no width or `width: "container"`.
  {
    const id = await createPage(
      "Chart layout",
      "Disconnects per five minutes, drawn from a source, sit in the text column like a figure.",
    );
    await setSource(id, "disconnects", await upload(id, parquet.disconnects));
    for (const [variant, size] of Object.entries(SIZE_VARIANTS)) {
      await setViewOk(
        id,
        variant,
        { source_id: "disconnects" },
        {
          title: "Page disconnects per five minutes",
          spec: disconnectsSpec(size),
          data: { disconnects: { source_id: "disconnects" } },
        },
      );
      await placeView(id, variant);
    }
    const tab = await signIn("dev@localhost");
    const found = [];
    const check = async (label) => {
      for (const variant of Object.keys(SIZE_VARIANTS)) {
        const locator = embed(tab, variant);
        await locator.scrollIntoViewIfNeeded();
        await expect(chartOf(locator)).toHaveAttribute("data-chart-status", "rendered", {
          timeout: 30000,
        });
        await expect(chartFrame(locator).locator("svg text").first()).toBeAttached({
          timeout: 30000,
        });
        // A resize redraws after the frame's debounce; poll until it settles.
        let layout;
        await expect
          .poll(async () => layoutProblems((layout = await chartLayout(locator))).length, {
            timeout: 5000,
          })
          .toBe(0)
          .catch(() => {});
        await locator.screenshot({ path: `${output}/chart-layout-${label}-${variant}.png` });
        for (const problem of layoutProblems(layout)) found.push(`${label} ${variant}: ${problem}`);
        report.measurements[`chart-layout-${label}-${variant}`] = layout;
      }
    };
    await tab.emulateMedia({ colorScheme: "light" });
    await tab.goto(`${origin}/p/${id}`);
    await expect(embeds(tab)).toHaveCount(3, { timeout: 20000 });
    await check("wide");
    await tab.setViewportSize({ width: 760, height: 900 });
    await check("resized");
    await tab.reload();
    await check("narrow");
    await tab.setViewportSize({ width: 390, height: 844 });
    await check("phone");
    await tab.setViewportSize({ width: 1280, height: 900 });
    await tab.emulateMedia({ colorScheme: "dark" });
    await check("dark");
    await tab.context().close();
    assert.deepEqual(found, []);
    complete("a layered temporal chart fits its column inline at every width and theme");
  }

  // Metadata follows even unused sources, without entering the content tree.
  {
    const id = await createPage("Usage report", "Usage across the team.");
    const asset = await upload(id, parquet.first);
    const before = (await tool(owner, "read_page", { page_id: id })).body;
    const tab = await signIn("dev@localhost");
    await tab.goto(`${origin}/p/${id}`);
    await expect
      .poll(() => tab.locator(".document-title").evaluate((el) => el.value ?? el.textContent))
      .toBe("Usage report");
    const line = tab.getByRole("group", { name: "Sources", exact: true });
    await expect(line).toHaveCount(0);
    const margin = await tab
      .locator(".document-title")
      .evaluate((el) => getComputedStyle(el).marginBottom);
    await tab.screenshot({ path: `${output}/sources-zero.png` });
    await editOk(id, [
      {
        op: "set_source",
        source_id: "usage",
        name: "Usage",
        asset_id: asset,
        source_revision: null,
      },
    ]);
    // Existing discovery retries an absent sources document while the title
    // subscribes; no table/chart is needed to trigger the lookup.
    await expect(line).toContainText("Usage", { timeout: 75000 });
    await expect(line).toContainText("added just now");
    await expect(line.locator("svg")).toHaveCount(1);
    const firstTime = await line.locator("time").getAttribute("datetime");
    await editOk(id, [
      {
        op: "set_source",
        source_id: "usage",
        name: "Usage",
        asset_id: asset,
        source_revision: "1",
      },
    ]);
    await expect(line).toContainText("refreshed just now");
    await expect(line.locator("time")).not.toHaveAttribute("datetime", firstTime);
    await expect(line.locator("time")).toHaveAttribute("title", /^Refreshed /);
    await tab.screenshot({ path: `${output}/sources-one.png` });
    await editOk(id, [
      {
        op: "set_source",
        source_id: "sales",
        name: "Sales",
        asset_id: asset,
        source_revision: null,
      },
    ]);
    await expect(line.locator("li")).toHaveCount(2);
    await tab.setViewportSize({ width: 390, height: 844 });
    await tab.screenshot({ path: `${output}/sources-two-phone.png` });
    await editOk(id, [
      {
        op: "set_source",
        source_id: "usage",
        name: "Usage across all production organizations and regions",
        asset_id: asset,
        source_revision: "2",
      },
      {
        op: "set_source",
        source_id: "sales",
        name: "Sales across all production organizations and regions",
        asset_id: asset,
        source_revision: "1",
      },
    ]);
    await expect(line).toContainText("Usage across all");
    assert.ok(await line.evaluate((el) => el.scrollWidth <= el.clientWidth));
    assert.ok((await line.boundingBox()).height <= 44);
    await tab.screenshot({ path: `${output}/sources-long-phone.png` });
    await editOk(id, [
      {
        op: "set_source",
        source_id: "usage",
        name: "Usage",
        asset_id: asset,
        source_revision: "3",
      },
      {
        op: "set_source",
        source_id: "sales",
        name: "Sales",
        asset_id: asset,
        source_revision: "2",
      },
    ]);
    await editOk(id, [
      {
        op: "set_source",
        source_id: "targets",
        name: "Targets",
        asset_id: asset,
        source_revision: null,
      },
    ]);
    await expect(line).toHaveAttribute("data-source-count", "3");
    await expect(line.locator(".sources-line-summary")).toBeVisible();
    await expect(line.locator("ul")).toBeHidden();
    await tab.screenshot({ path: `${output}/sources-three-phone.png` });
    await tab.setViewportSize({ width: 1280, height: 900 });
    await expect(line.locator("ul")).toBeVisible();
    assert.deepEqual(await line.locator("li .sources-line-name").allTextContents(), [
      "Sales",
      "Targets",
      "Usage",
    ]);
    await tab.screenshot({ path: `${output}/sources-three-desktop.png` });
    const more = Array.from({ length: 61 }, (_, i) => ({
      op: "set_source",
      source_id: `extra-${i}`,
      name: `An unusually long source name ${i}`,
      asset_id: asset,
      source_revision: null,
    }));
    await editOk(id, more.slice(0, 5));
    await expect(line).toContainText("8 sources");
    await tab.screenshot({ path: `${output}/sources-eight-desktop.png` });
    await editOk(id, more.slice(5));
    await expect(line).toContainText("64 sources");
    await expect(line.locator("li")).toHaveCount(0);
    for (const width of [1280, 390]) {
      await tab.setViewportSize({ width, height: 900 });
      assert.ok(await line.evaluate((el) => el.scrollWidth <= el.clientWidth));
      assert.ok((await line.boundingBox()).height <= 44);
    }
    await tab.screenshot({ path: `${output}/sources-many-phone.png` });
    const after = (await tool(owner, "read_page", { page_id: id })).body;
    assert.equal(after.revision, before.revision);
    assert.equal(after.markdown, before.markdown);
    await tab.context().setOffline(true);
    await expect(line).toContainText("64 sources");
    await tab.context().setOffline(false);
    const empty = await createPage("No sources", "A plain document.");
    await tab.goto(`${origin}/p/${empty}`);
    await expect
      .poll(() => tab.locator(".document-title").evaluate((el) => el.value ?? el.textContent))
      .toBe("No sources");
    await expect(line).toHaveCount(0);
    assert.equal(
      await tab.locator(".document-title").evaluate((el) => getComputedStyle(el).marginBottom),
      margin,
    );
    await tab.context().close();
    complete(
      "sources line: zero/first/refresh/three/many, narrow layout, offline retention, unchanged content and Page navigation",
    );
  }

  // (a) An agent writes a source, a view and its node; the Page draws it.
  const pageA = await createPage("Views qualification", "Sales by region, drawn from a source.");
  const first = await upload(pageA, parquet.first);
  const second = await upload(pageA, parquet.second);
  await setSource(pageA, "sales", first);
  await setViewOk(pageA, "follows", { source_id: "sales" });
  await setViewOk(pageA, "pinned", { source_id: "sales", revision: "1" }, { title: "Pinned" });
  await placeView(pageA, "follows");
  await placeView(pageA, "pinned");
  const reader = await signIn("dev@localhost");
  await reader.goto(`${origin}/p/${pageA}`);
  await expect(embeds(reader)).toHaveCount(2, { timeout: 20000 });
  await expectDrawn(embed(reader, "follows"), ["east", "west", "north"]);
  await expect(chartOf(embed(reader, "follows")).locator(".pages-chart-title")).toHaveText(
    "Chart follows",
  );
  await expectDrawn(embed(reader, "pinned"), ["east", "west", "north"]);
  await reader.screenshot({ path: `${output}/views-drawn.png`, fullPage: true });
  complete("set_source, set_view and insert_node draw the chart from the source's rows");

  // Chart selection uses Pages' existing cursor comments; Vega's event
  // streams stay disabled. Two charts ensure the comment names one marker.
  {
    await chartOf(embed(reader, "follows")).locator(".pages-chart-title").click();
    await expect(reader.getByRole("toolbar", { name: "Chart actions" })).toBeHidden();
    await embed(reader, "follows")
      .getByRole("button", { name: "Comment on chart", exact: true })
      .click();
    const composer = reader.locator("#comment-popover");
    await expect(composer).toBeVisible();
    await expect(composer).toHaveAttribute("data-placement", "below");
    await expect
      .poll(async () => {
        const button = await embed(reader, "follows").locator("[data-chart-comment]").boundingBox();
        const box = await composer.boundingBox();
        return (
          Math.abs(box.y - (button.y + button.height + 8)) < 2 &&
          Math.abs(box.x + box.width - button.x - button.width) < 2
        );
      })
      .toBe(true);
    await expect(reader.locator("[data-comment-draft] .wordgard-view-embed")).toHaveAttribute(
      "data-view-id",
      "follows",
    );
    await composer
      .getByRole("textbox", { name: "Comment on selection", exact: true })
      .fill("Could we emphasize the measured points?");
    await reader.screenshot({ path: `${output}/chart-comment-desktop.png` });
    await composer.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(composer).toHaveCount(0);
    const countedComment = () =>
      embed(reader, "follows").getByRole("button", {
        name: "Show 1 open comment thread on chart",
        exact: true,
      });
    await expect(countedComment()).toHaveText("1");
    await embed(reader, "follows").locator("[data-chart-comment]").hover();
    assert.equal(
      await embed(reader, "follows")
        .locator("[data-chart-comment]")
        .evaluate(
          (button) =>
            getComputedStyle(button).backgroundColor !==
            getComputedStyle(button.parentElement).backgroundColor,
        ),
      true,
      "the hovered segment is distinct from the shared pill",
    );
    await reader.screenshot({ path: `${output}/chart-pill-add-hover.png` });
    await countedComment().hover();
    await reader.screenshot({ path: `${output}/chart-pill-count-hover.png` });
    await expect(embed(reader, "pinned").locator("[data-chart-comment]")).toHaveText("");
    await expect(embed(reader, "follows")).toHaveCSS("outline-style", "none");
    await expect(embed(reader, "follows").locator("..")).toHaveCSS(
      "background-color",
      "rgba(0, 0, 0, 0)",
    );
    await expect
      .poll(async () => {
        const read = (await tool(owner, "read_page", { page_id: pageA, comments: "all" })).body;
        return read.comments?.filter((thread) => thread.selectionContext?.text === "Chart").length;
      })
      .toBe(1);
    await reader.reload();
    await expectDrawn(embed(reader, "follows"), ["east", "west", "north"]);
    await expect(reader.locator("[data-comment-thread] .wordgard-view-embed")).toHaveAttribute(
      "data-view-id",
      "follows",
    );
    await expect(countedComment()).toHaveText("1");
    await countedComment().click();
    await expect(reader.locator(".comments[open]")).toContainText(
      "Could we emphasize the measured points?",
    );
    await expect(composer).toHaveCount(0);
    await reader.screenshot({ path: `${output}/chart-comment-counter-desktop.png` });
    await reader.setViewportSize({ width: 390, height: 844 });
    await reader.getByRole("button", { name: "Close comments", exact: true }).click();
    await embed(reader, "pinned")
      .getByRole("button", { name: "Comment on chart", exact: true })
      .click();
    await expect(composer).toBeVisible();
    await expect(composer).toHaveAttribute("data-placement", "sheet");
    await reader.screenshot({ path: `${output}/chart-comment-phone.png` });
    await composer.getByRole("button", { name: "Cancel", exact: true }).click();
    await reader.setViewportSize({ width: 1280, height: 900 });
    complete(
      "chart comments: exact chart anchor, normal composer, persistence after reload, and phone sheet",
    );
    for (const [email, role] of [
      ["alice@localhost", "commenter"],
      ["bob@localhost", "viewer"],
    ]) {
      const access = await api(owner, `/api/access?page=${pageA}`);
      const invited = await api(owner, `/api/access?page=${pageA}`, {
        action: "invite",
        email,
        role,
        expected_revision: access.body.access.revision,
        nonce: crypto.randomUUID(),
      });
      assert.equal(invited.status, 200, JSON.stringify(invited.body));
      const guest = await signIn(email);
      await guest.goto(`${origin}/p/${pageA}`);
      await expectDrawn(embed(guest, "follows"), ["east", "west", "north"]);
      const button = embed(guest, "follows").getByRole("button", {
        name: "Show 1 open comment thread on chart",
        exact: true,
      });
      if (role === "viewer") await expect(button).toBeHidden();
      else {
        await button.click();
        await expect(guest.locator(".comments[open]")).toContainText(
          "Could we emphasize the measured points?",
        );
      }
      await guest.context().close();
    }
    complete("chart comment button is available to commenters and hidden from viewers");
    // The add action must remain available after a chart already has a thread.
    await embed(reader, "follows")
      .getByRole("button", { name: "Comment on chart", exact: true })
      .click();
    await expect(composer).toBeVisible();
    await expect(composer).toHaveAttribute("data-placement", "below");
    await composer
      .getByRole("textbox", { name: "Comment on selection", exact: true })
      .fill("Separate question: should this use a weekly total?");
    await reader.screenshot({ path: `${output}/chart-second-comment-desktop.png` });
    await composer.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(embed(reader, "follows").locator("[data-chart-threads]")).toHaveText("2");
    await reader.reload();
    await expectDrawn(embed(reader, "follows"), ["east", "west", "north"]);
    await expect(embed(reader, "follows").locator("[data-chart-threads]")).toHaveText("2");
    const read = (await tool(owner, "read_page", { page_id: pageA, comments: "all" })).body;
    assert.equal(
      read.comments.filter((thread) => thread.selectionContext?.text === "Chart").length,
      2,
    );
    complete(
      "a chart can start a second independent thread; the composer opens below its add button",
    );
  }

  // Charts render inside a cross-origin sandboxed @nteract/output-frame
  // iframe rather than a same-origin chart Worker or main-DOM SVG.
  {
    const frame = chartOf(embed(reader, "follows")).locator(".pages-chart-canvas iframe");
    const attrs = await frame.evaluate((el) => ({
      src: el.src,
      sandbox: el.getAttribute("sandbox"),
    }));
    assert.equal(attrs.sandbox, "allow-scripts");
    assert.notEqual(new URL(attrs.src).origin, new URL(origin).origin);
    assert.equal(
      reader.workers().filter((w) => new URL(w.url()).pathname.startsWith("/chunks/")).length,
      0,
      "no same-origin chart Worker runs",
    );
  }
  complete(
    "the Page's charts run inside a cross-origin sandboxed @nteract/output-frame iframe with no same-origin chart Worker",
  );

  // The Page's grid card draws each view as the node's figure and loads no
  // chart code. The chart chunk is the only bundle holding Vega-Lite.
  {
    const deadline = Date.now() + 30_000;
    while (!(await tool(owner, "page_cards", { page_ids: [pageA] })).body.cards?.[pageA]) {
      assert.ok(Date.now() < deadline, "page_cards never answered the Page's card");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const grid = await signIn("dev@localhost");
    const chunks = [];
    grid.on("response", (response) => {
      if (new URL(response.url()).pathname.startsWith("/chunks/"))
        chunks.push(response.text().catch(() => ""));
    });
    await grid.goto(`${origin}/?grid=1`);
    const card = grid
      .locator(".index-card-link")
      .filter({ has: grid.locator(`.index-card-title[title="Views qualification"]`) });
    const figures = card.locator(".page-card-preview [data-card-placeholder=view]");
    await expect(figures.first()).toContainText(/follows|pinned/, { timeout: 30000 });
    await expect(card.locator(".pages-chart, .wordgard-view-embed")).toHaveCount(0);
    const bodies = await Promise.all(chunks);
    assert.ok(bodies.length > 0, "the grid loads its chunks");
    assert.ok(!bodies.some((body) => body.includes("vega-lite")), "a card loads no chart code");
    await grid.context().close();
  }
  complete("a grid card shows each view as its figure and loads no chart code");

  // (c) A second source revision redraws the following view and leaves the
  // pinned one.
  await setSource(pageA, "sales", second, "1");
  await expectDrawn(embed(reader, "follows"), ["east", "west", "south"]);
  await expectDrawn(embed(reader, "pinned"), ["east", "west", "north"]);
  complete("a new source revision redraws a following view; a pinned one stays");

  // (g) Maximize opens the chart snapshot in the expanded image viewer, and Escape closes it.
  await embed(reader, "follows").hover();
  await chartOf(embed(reader, "follows")).locator(".wordgard-diagram-maximize").click();
  const dialog = reader.locator("dialog.diagram-viewer");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("img")).toBeVisible();
  assert.ok(
    await dialog.locator("img").evaluate((img) => img.naturalWidth > 0 && img.naturalHeight > 0),
    "Maximize renders a non-empty raster snapshot",
  );
  await reader.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  complete("Maximize opens and closes");

  // (e) A pinned revision the source's history no longer holds draws its
  // data empty, with a sentence naming the source.
  const pageE = await createPage("Views with a lost pin", "A pin past the history.");
  const assets = [await upload(pageE, parquet.first), await upload(pageE, parquet.second)];
  await setSource(pageE, "sales", assets[0]);
  await setViewOk(pageE, "lost", { source_id: "sales", revision: "1" });
  await placeView(pageE, "lost");
  for (let revision = 1; revision <= 50; revision++)
    await setSource(pageE, "sales", assets[revision % 2], String(revision));
  await reader.goto(`${origin}/p/${pageE}`);
  const lost = embed(reader, "lost");
  await lost.scrollIntoViewIfNeeded();
  await expect(lost.locator(".pages-view-note")).toContainText("sales", { timeout: 30000 });
  await expect(lost.locator(".pages-view-note")).toBeVisible();
  complete("a pin the source's history no longer holds shows a sentence naming the source");

  // (b) The same three calls while the tab is open, on a Page that had no
  // sources document, draw with no reload.
  const pageB = await createPage("Views while open", "The chart arrives while this tab is open.");
  await reader.goto(`${origin}/p/${pageB}`);
  await expect(reader.locator("wg-content").first()).toContainText("The chart arrives");
  const live = await upload(pageB, parquet.first);
  await setSource(pageB, "sales", live);
  await setViewOk(pageB, "live", { source_id: "sales" });
  await placeView(pageB, "live");
  await expectDrawn(embed(reader, "live"), ["east", "west", "north"]);
  complete("a view written while the tab is open draws with no reload");

  // (d) A view node whose view isn't on this Page: a paste from another Page.
  await reader.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await reader.evaluate(async () => {
    const html =
      '<figure class="wordgard-view" data-pages-view="" data-view-id="ghost" aria-label="View ghost">ghost</figure>';
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([html], { type: "text/html" }),
        "text/plain": new Blob(["ghost"], { type: "text/plain" }),
      }),
    ]);
  });
  await reader.locator("wg-content p").first().click();
  await reader.keyboard.press("ControlOrMeta+End");
  await reader.keyboard.press("ControlOrMeta+v");
  const ghost = embed(reader, "ghost");
  await expect(ghost).toHaveCount(1, { timeout: 10000 });
  await ghost.scrollIntoViewIfNeeded();
  await expect(sentence(ghost)).toHaveText("This chart isn't on this Page.", { timeout: 30000 });
  complete("a pasted view this Page doesn't hold says it isn't on this Page");

  // (f) A source the renderer refuses at draw shows its error state, and the
  // Page stays usable.
  const huge = await upload(pageB, parquet.huge);
  await setSource(pageB, "huge", huge);
  await setViewOk(pageB, "huge", { source_id: "huge" });
  await placeView(pageB, "huge");
  const refused = embed(reader, "huge");
  await refused.scrollIntoViewIfNeeded();
  await expect(chartOf(refused)).toHaveAttribute("data-chart-status", "error", { timeout: 30000 });
  await expect(chartOf(refused).locator(".pages-chart-message")).toContainText("100,000");
  const first0 = reader.locator("wg-content").first();
  await first0.locator("p").first().click();
  await reader.keyboard.press("End");
  await reader.keyboard.type(" Still editing.");
  await expect(first0).toContainText("Still editing.");
  await expect(reader.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible({
    timeout: 30000,
  });
  complete("a chart the renderer refuses shows its error, and the Page stays editable");

  // (h) Ten views draw; an eleventh is refused by the host.
  const pageH = await createPage("Ten views", "Ten charts from one source.");
  const shared = await upload(pageH, parquet.first);
  await setSource(pageH, "sales", shared);
  const ten = Array.from({ length: 10 }, (_, i) => `chart-${i}`);
  for (const id of ten) {
    await setViewOk(pageH, id, { source_id: "sales" });
    await placeView(pageH, id);
  }
  const eleventh = await setView(pageH, "chart-10", { source_id: "sales" });
  assert.equal(eleventh.status, 400, JSON.stringify(eleventh.body));
  assert.equal(eleventh.body.error?.code ?? eleventh.body.code, "view_limit");
  complete("an eleventh view is refused by the host");

  // Measurements: one view, then ten.
  const pageOne = await createPage("One view", "One chart.");
  await setSource(pageOne, "sales", await upload(pageOne, parquet.first));
  await setViewOk(pageOne, "only", { source_id: "sales" });
  await placeView(pageOne, "only");
  const one = await measureOpen(pageOne, "oneView", 1);
  const tenOpen = await measureOpen(pageH, "tenViews", 10);
  assert.ok(tenOpen.syncDocuments - one.syncDocuments === 9, JSON.stringify(report.measurements));
  complete("ten embeds draw; open-to-first-chart and synced documents measured");

  assert.deepEqual(report.csp, []);
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack ?? String(error);
  for (const [name, page] of people) {
    await page
      .screenshot({
        path: `${output}/failure-${name.replaceAll(/[^a-z0-9]/g, "-")}.png`,
        fullPage: true,
      })
      .catch(() => {});
  }
  throw error;
} finally {
  report.cleaned = true;
  for (const id of created.reverse()) {
    try {
      const read = (await tool(owner, "read_page", { page_id: id })).body;
      const catalog = (await tool(owner, "list_pages")).body;
      const deleted = await tool(owner, "delete_page", {
        page_id: id,
        revision: read.revision,
        ...retry(catalog),
      });
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
      const invoke = async (operation, args) => {
        const result = await tool(owner, operation, args);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body;
      };
      await purgeTrashedFixture(invoke, id, async () => retry(await invoke("list_pages")));
    } catch (error) {
      report.cleaned = false;
      report.cleanupError = error.message;
    }
  }
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
