// Cold first-open timing for a realistic Page: a few hundred paragraphs, a
// few images and a typed edit history. Records timings; gates on nothing.
//
// Run through the isolated fixture:
//   node scripts/local-sharing-e2e.mjs --cold-open
// Options (environment):
//   PAGES_COLD_RUNS        runs per scenario (default 3)
//   PAGES_COLD_PARAGRAPHS  paragraphs in the Page (default 300)
//   PAGES_COLD_IMAGES      images in the Page (default 6)
//   PAGES_COLD_THROTTLE    "fast3g" (default), "latency" (100 ms), or "none"
//   PAGES_COLD_SCENARIOS   "cold,first" (default), or "dashboard"
//   PAGES_COLD_VIEWS       1 adds two independent module views with a shared file, or plot for two Plot charts
//
// Each run opens the Page in a new browser context: an empty HTTP cache, no
// IndexedDB and no local replica, signed in by cookie only. Scenarios:
//   cold  - nothing cached: HTML, scripts, WASM and the Page all download.
//   first - the app was opened before (home page loaded and cached), but this
//           Page never was. This is "a Page I've never opened on my phone".
//   dashboard - click through from the loaded home screen, with no reload.
//               Times and bytes start at the click.
// Throttling uses the Chrome DevTools "Fast 3G" preset (562.5 ms RTT,
// 180 kB/s down, 84.4 kB/s up) and a 4x CPU slowdown, through CDP.
//
// Static assets pass through a loopback proxy that compresses like the
// Cloudflare edge (brotli for text and WASM), since celld dev serves them
// uncompressed and Fast 3G would otherwise measure bytes no user downloads.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { chromium, expect } from "@playwright/test";

const origin = process.env.PAGES_ORIGIN;
assert.equal(new URL(origin).hostname, "localhost");
const output = process.env.PAGES_SCREENSHOTS;
await mkdir(output, { recursive: true });
const RUNS = Number(process.env.PAGES_COLD_RUNS || 3);
const PARAGRAPHS = Number(process.env.PAGES_COLD_PARAGRAPHS || 300);
const IMAGES = Number(process.env.PAGES_COLD_IMAGES || 6);
const VIEW_IDS = ["one", "two"];
const PLOT = process.env.PAGES_COLD_VIEWS === "plot";
const VIEWS = PLOT || process.env.PAGES_COLD_VIEWS === "1";
const THROTTLE = process.env.PAGES_COLD_THROTTLE || "fast3g";
const SCENARIOS = (process.env.PAGES_COLD_SCENARIOS || "cold,first").split(",");
const FAST_3G = {
  offline: false,
  latency: 562.5,
  downloadThroughput: (1.6 * 1000 * 1000 * 0.9) / 8,
  uploadThroughput: (750 * 1000 * 0.9) / 8,
};
const report = { completed: [], errors: [], runs: [], cleaned: false };

// ---- Edge-like compressing proxy (edge-proxy.mjs) --------------------------
const proxyOrigin = process.env.PAGES_PROXY_ORIGIN;
assert.equal(new URL(proxyOrigin).hostname, "localhost");

// ---- Fixture Page -----------------------------------------------------------
const browser = await chromium.launch({
  headless: true,
  args: [
    "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
  ],
});
const complete = (name) => {
  report.completed.push(name);
  console.log(`[Cold open] ${name}`);
};
// Each Pages block has its own editor; the sentinel sits in the last one.
const content = (page) => page.locator("wg-content").first();
const sentinelShown = (page, timeout) =>
  expect(page.locator("wg-content", { hasText: SENTINEL })).toHaveCount(1, { timeout });
async function call(page, operation, args = {}) {
  const response = await page.request.post(origin + "/api/tools", {
    headers: { Origin: origin, "X-Pages-Driver": "Cold-open fixture" },
    data: { operation, arguments: args },
  });
  const body = await response.json();
  assert.equal(response.status(), 200, JSON.stringify(body));
  return body;
}
const retry = (_value) => ({
  nonce: crypto.randomUUID(),
});
const sentence = (i) =>
  `Paragraph ${i + 1}. Shared documents keep their history so people and agents can pick up where the last edit left off; this one adds a little more prose for the sync to carry.`;
const SENTINEL = `Final paragraph ${PARAGRAPHS} closes the fixture.`;

const owner = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const ownerPage = await owner.newPage();
ownerPage.on("pageerror", (error) => report.errors.push(`owner: ${error.message}`));
{
  const begin = await owner.request.get(origin + "/api/auth/login", { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", "cold-open@example.com");
  await ownerPage.goto(authorize.href, { waitUntil: "domcontentloaded" });
  await expect(ownerPage.locator(".account-actions")).toBeVisible({
    timeout: 60000,
  });
}
const created = await call(ownerPage, "create_page", {
  title: "Cold open fixture",
  markdown: Array.from({ length: 20 }, (_, i) => sentence(i)).join("\n\n"),
  ...retry(await call(ownerPage, "list_pages")),
});
const pageId = created.page_id;
// Grow it in many small agent edits, then type in the browser, so the
// document carries a history like an edited Page instead of one import.
for (let next = 20; next < PARAGRAPHS - 1; next += 10) {
  const read = await call(ownerPage, "read_page", { page_id: pageId });
  const markdown = Array.from({ length: Math.min(10, PARAGRAPHS - 1 - next) }, (_, i) =>
    sentence(next + i),
  ).join("\n\n");
  await call(ownerPage, "edit_page", {
    page_id: pageId,
    revision: read.revision,
    ...retry(read),
    operations: [{ op: "insert_markdown", markdown }],
  });
}
{
  const read = await call(ownerPage, "read_page", { page_id: pageId });
  await call(ownerPage, "edit_page", {
    page_id: pageId,
    revision: read.revision,
    ...retry(read),
    operations: [{ op: "insert_markdown", markdown: SENTINEL }],
  });
}
const pictures = await ownerPage.evaluate(async (count) => {
  const out = [];
  for (let n = 0; n < count; n++) {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 700;
    const ctx = canvas.getContext("2d");
    const gradient = ctx.createLinearGradient(0, 0, 1200, 700);
    gradient.addColorStop(0, `hsl(${n * 50}, 70%, 60%)`);
    gradient.addColorStop(1, `hsl(${n * 50 + 120}, 70%, 40%)`);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 1200, 700);
    // Some texture so the PNG is screenshot-sized, not a few kilobytes.
    for (let i = 0; i < 600; i++) {
      ctx.fillStyle = `hsla(${(i * 37) % 360}, 60%, 50%, 0.4)`;
      ctx.fillRect((i * 97) % 1200, (i * 53) % 700, 6 + (i % 9), 6 + (i % 7));
    }
    ctx.font = "48px sans-serif";
    ctx.fillStyle = "white";
    ctx.fillText(`Figure ${n + 1}`, 60, 120);
    out.push(canvas.toDataURL("image/png").split(",")[1]);
  }
  return out;
}, IMAGES);
const imageBytes = [];
for (const [n, base64] of pictures.entries()) {
  const bytes = Buffer.from(base64, "base64");
  imageBytes.push(bytes.length);
  const uploaded = await owner.request.post(`${origin}/api/pages/${pageId}/assets`, {
    headers: { Origin: origin, "Content-Type": "image/png" },
    data: bytes,
  });
  assert.ok([200, 201].includes(uploaded.status()), await uploaded.text());
  const asset = await uploaded.json();
  const read = await call(ownerPage, "read_page", { page_id: pageId });
  const entries = read.outline.entries;
  await call(ownerPage, "edit_page", {
    page_id: pageId,
    revision: read.revision,
    ...retry(read),
    operations: [
      {
        op: "insert_image",
        asset_id: asset.asset_id,
        alt: `Figure ${n + 1}`,
        after_node_id: entries[Math.floor(((n + 1) * entries.length) / (IMAGES + 1))].node_id,
      },
    ],
  });
}
if (VIEWS) {
  // Two nearby, independent views. The shared JSON file is read inside each
  // frame so ready includes the round trip for actual data.
  const edit = async (operation) => {
    const { revision } = await call(ownerPage, "read_page", { page_id: pageId });
    await call(ownerPage, "edit_page", {
      page_id: pageId,
      revision,
      nonce: crypto.randomUUID(),
      operations: [operation],
    });
  };
  await edit({
    op: "set_source",
    source_id: "sample",
    name: "Sample",
    source_revision: null,
    media_type: "application/json",
    text: "[1, 2, 3]",
  });
  for (const id of VIEW_IDS) {
    const { outline } = await call(ownerPage, "read_page", { page_id: pageId });
    await edit({
      op: "set_source",
      source_id: id,
      name: id,
      source_revision: null,
      media_type: "text/javascript",
      text: PLOT
        ? `import * as Plot from "@observablehq/plot";
          export async function render({ model, el }) {
            const values = await model.get("sample").json();
            el.append(Plot.plot({height: 120, marks: [Plot.dot(values)]}));
          }`
        : `export async function render({ model, el }) {
        el.textContent = "${id} " + (await model.get("sample").json()).join(", ");
      }`,
    });
    await edit({
      op: "set_view",
      view_id: id,
      title: id,
      view_revision: null,
      media_type: "application/vnd.nteract.module-view.v1+json",
      spec: { module: { source_id: id }, files: { sample: { source_id: "sample" } } },
    });
    await edit({
      op: "insert_node",
      type: "view",
      attrs: { view_id: id },
      after_node_id: outline.entries[id === "one" ? 0 : 1].node_id,
    });
  }
}
await ownerPage.goto(`${origin}/p/${pageId}`);
await sentinelShown(ownerPage, 60000);
await content(ownerPage).getByText("Paragraph 3.", { exact: false }).first().click();
await ownerPage.keyboard.press("End");
await ownerPage.keyboard.type(
  " Typed by hand to give the history some keystroke-sized changes.".repeat(5),
  {
    delay: 5,
  },
);
await expect(ownerPage.getByRole("status", { name: "All changes saved", exact: true })).toBeVisible(
  {
    timeout: 60000,
  },
);
const fixture = await call(ownerPage, "read_page", { page_id: pageId });
report.fixture = {
  page_id: pageId,
  paragraphs: PARAGRAPHS,
  blocks: fixture.blocks.length,
  images: IMAGES,
  image_bytes: imageBytes,
  markdown_bytes: fixture.blocks.reduce((sum, block) => sum + block.markdown.length, 0),
};
complete(`Fixture Page ${pageId}: ${JSON.stringify(report.fixture)}`);
const cookies = (await owner.cookies()).filter((cookie) => cookie.domain === "localhost");
await ownerPage.close();

// ---- Measurement --------------------------------------------------------------
// Installed before any page script. Records the moments resource timing
// can't see: WASM compile, IndexedDB opens, the sync socket, first content.
const INSTRUMENT = `(() => {
  if (window !== window.top) return;
  const t = () => performance.now() - log.start;
  const log = (window.__cold = { start: 0, idb: [], wasm: [], sockets: [], marks: {} });
  const mark = (name) => { if (!(name in log.marks)) log.marks[name] = t(); };
  document.addEventListener("click", (event) => {
    if (!event.target.closest('a[href^="/p/${pageId}"]')) return;
    log.start = performance.now();
    log.idb = [];
    log.wasm = [];
    log.sockets = [];
    log.marks = {};
    performance.clearResourceTimings();
  }, { capture: true });
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (name, ...rest) {
    const entry = { name, start: t() };
    log.idb.push(entry);
    const request = open.call(this, name, ...rest);
    request.addEventListener("success", () => (entry.end = t()));
    return request;
  };
  for (const key of ["instantiate", "instantiateStreaming", "compile", "compileStreaming"]) {
    const original = WebAssembly[key];
    if (!original) continue;
    WebAssembly[key] = function (...args) {
      const entry = { key, start: t() };
      log.wasm.push(entry);
      return original.apply(this, args).then((value) => ((entry.end = t()), value));
    };
  }
  const Native = WebSocket;
  window.WebSocket = new Proxy(Native, {
    construct(target, args) {
      const socket = Reflect.construct(target, args);
      const entry = { url: String(args[0]).replace(/\\?.*/, ""), start: t(), frames: 0, bytes: 0 };
      log.sockets.push(entry);
      socket.addEventListener("open", () => {
        entry.open = t();
        entry.extensions = socket.extensions;
      });
      entry.timeline = [];
      const send = socket.send;
      socket.send = function (data) {
        entry.timeline.push([Math.round(t()), "out", data?.byteLength ?? data?.length ?? 0]);
        return send.call(this, data);
      };
      socket.addEventListener("message", (event) => {
        if ((event.data?.byteLength ?? 0) > 2048 || entry.timeline.length < 40)
          entry.timeline.push([Math.round(t()), "in", event.data?.byteLength ?? 0]);
        entry.frames++;
        entry.bytes += event.data?.byteLength ?? 0;
        entry.firstFrame ??= t();
        entry.lastFrame = t();
      });
      socket.addEventListener("close", () => (entry.close = t()));
      return socket;
    },
  });
  const sentinel = ${JSON.stringify(SENTINEL)};
  const observer = new MutationObserver(() => {
    if (!("previewContent" in log.marks)) {
      const preview = document.querySelector(".page-preview .preview-content");
      if (preview && preview.textContent.includes("Paragraph 1.")) mark("previewContent");
    }
    if (!("firstContent" in log.marks)) {
      const first = document.querySelector("wg-content");
      if (first && first.textContent.includes("Paragraph 1.")) mark("firstContent");
    }
    if (!("fullContent" in log.marks)) {
      const editors = document.querySelectorAll("wg-content");
      const last = editors[editors.length - 1];
      if (last && last.textContent.includes(sentinel)) mark("fullContent");
    }
    if (${VIEWS}) {
      const ready = document.querySelectorAll('wg-content [data-output-state="ready"]').length;
      if (ready) mark("firstView");
      if (ready === ${VIEW_IDS.length}) mark("bothViews");
      if (ready < ${VIEW_IDS.length}) return;
    }
    if ("fullContent" in log.marks) observer.disconnect();
  });
  observer.observe(document, { childList: true, subtree: true, characterData: true, attributeFilter: ["data-output-state"] });
})();`;

async function measure(scenario, run) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: false,
  });
  await context.addCookies(cookies.map((cookie) => ({ ...cookie, domain: "localhost" })));
  await context.addInitScript(INSTRUMENT);
  const page = await context.newPage();
  const catalog = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/catalog/") && pathname.endsWith(".js"))
      catalog.push({ file: path.basename(pathname), start: performance.now() });
  });
  const errors = [];
  const consoleLines = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const opened = Date.now();
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type()))
      consoleLines.push(
        `${Date.now() - opened} ${message.type()}: ${message.text().replace(/%c/g, "").slice(0, 300)}`,
      );
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  // Sync frames as the wire carries them, to report how much a compressed
  // socket would save. The page's own socket has no permessage-deflate.
  const frames = [];
  cdp.on("Network.webSocketFrameReceived", ({ response }) => {
    if (response.opcode === 2) frames.push(Buffer.from(response.payloadData, "base64"));
  });
  if (THROTTLE === "fast3g") {
    await cdp.send("Network.emulateNetworkConditions", FAST_3G);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  if (THROTTLE === "latency") {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 100,
      downloadThroughput: -1,
      uploadThroughput: -1,
    });
  }
  const dashboard = scenario === "dashboard";
  if (dashboard || scenario === "first") {
    // The app was used on this device before: its shell and runtimes are in
    // the HTTP cache. This Page never was opened here.
    await page.goto(proxyOrigin + "/", { waitUntil: "load", timeout: 180000 });
    await page.waitForLoadState("networkidle", { timeout: 180000 }).catch(() => {});
    await page.waitForTimeout(500);
  }
  const started = Date.now();
  if (dashboard) {
    await page.locator(`a[href^="/p/${pageId}"]`).first().click();
    assert.ok(await page.evaluate(() => window.__cold.start), "same-document dashboard click");
  } else await page.goto(`${proxyOrigin}/p/${pageId}`, { waitUntil: "commit", timeout: 180000 });
  if (run === 1 && !dashboard)
    await page
      .locator(".page-preview")
      .waitFor({ timeout: 30000 })
      .then(() => page.screenshot({ path: path.join(output, `${scenario}-preview.png`) }))
      .catch(() => {});
  await sentinelShown(page, 180000);
  if (VIEWS)
    await expect(page.locator('wg-content [data-output-state="ready"]')).toHaveCount(
      VIEW_IDS.length,
      {
        timeout: 30000,
      },
    );
  const wall = Date.now() - started;
  if (PLOT) assert.ok(catalog.some(({ file }) => file === "observablehq-plot.js"));
  else if (VIEWS) assert.deepEqual(catalog, [], "plain modules need no catalog scripts");
  if (dashboard) await expect(content(page)).toHaveJSProperty("isContentEditable", true);
  if (run === 1) await page.screenshot({ path: path.join(output, `${scenario}-editor.png`) });
  await page.waitForTimeout(250);
  const timings = await page.evaluate(() => {
    const start = window.__cold.start;
    const nav = performance.getEntriesByType("navigation").at(-1);
    const resources = performance
      .getEntriesByType("resource")
      .filter((e) => e.startTime >= start)
      .map((entry) => ({
        name: new URL(entry.name).pathname,
        start: entry.startTime - start,
        requestStart: entry.requestStart - start,
        responseStart: entry.responseStart - start,
        end: entry.responseEnd - start,
        transfer: entry.transferSize,
        encoded: entry.encodedBodySize,
      }));
    return {
      navStart: start,
      htmlEnd: nav.responseEnd,
      domContentLoaded: nav.domContentLoadedEventEnd,
      load: nav.loadEventEnd,
      resources,
      cold: window.__cold,
    };
  });
  await context.close();
  const wire = Buffer.concat(frames);
  const framing = {
    frames: frames.length,
    bytes: wire.length,
    deflated: frames.reduce((sum, frame) => sum + deflateRawSync(frame).length, 0),
    largest: frames.reduce((max, frame) => Math.max(max, frame.length), 0),
  };
  return { scenario, run, wall, catalog, errors, console: consoleLines, timings, framing };
}

/** Collapse one run's records into the phases the report tabulates. */
function phases({ timings, catalog }) {
  const { resources, cold } = timings;
  const find = (pattern) => resources.filter((entry) => pattern.test(entry.name));
  const span = (entries) =>
    entries.length
      ? {
          start: Math.min(...entries.map((e) => e.start)),
          end: Math.max(...entries.map((e) => e.end)),
        }
      : null;
  const scripts = span(find(/^\/(app-[A-Z2-7]{8}\.js|chunks\/)/));
  const wasmDownload = span(find(/\.wasm$/));
  const wasmCompile = cold.wasm.length
    ? {
        start: Math.min(...cold.wasm.map((e) => e.start)),
        end: Math.max(...cold.wasm.map((e) => e.end ?? 0)),
      }
    : null;
  const session = span(find(/^\/api\/auth\/session$/));
  const connect = span(find(/^\/api\/connect$/));
  const images = span(find(/\/assets\/[0-9a-f]{64}$/));
  const socket = cold.sockets.find((entry) => entry.url.endsWith("/api/sync"));
  const idb = cold.idb.filter((entry) => entry.end);
  return {
    html: timings.navStart ? undefined : timings.htmlEnd,
    scripts: scripts && scripts.end,
    scriptsStart: scripts && scripts.start,
    wasmDownloaded: wasmDownload && wasmDownload.end,
    wasmReady: wasmCompile && wasmCompile.end,
    sessionStart: session && session.start,
    sessionEnd: session && session.end,
    connectRequests: find(/^\/api\/connect$/).length,
    connectStart: connect && connect.start,
    connectEnd: connect && connect.end,
    socketStart: socket?.start,
    socketOpen: socket?.open,
    firstFrame: socket?.firstFrame,
    lastFrameBeforeRender:
      socket && cold.marks.fullContent
        ? Math.min(socket.lastFrame, cold.marks.fullContent)
        : undefined,
    syncBytes: socket?.bytes,
    syncFrames: socket?.frames,
    syncExtensions: socket?.extensions,
    idbOpens: idb.length,
    idbFirstStart: idb.length ? Math.min(...idb.map((e) => e.start)) : undefined,
    idbTotalMs: idb.reduce((sum, e) => sum + (e.end - e.start), 0),
    // The read-only preview (viewer/PagePreview.tsx), when this build has one.
    previewContent: cold.marks.previewContent,
    readable: cold.marks.previewContent ?? cold.marks.firstContent,
    ...(VIEWS && {
      ...(PLOT && {
        catalogRequestSpread: catalog.at(-1).start - catalog[0].start,
        catalogRequests: catalog.length,
      }),
      firstView: cold.marks.firstView,
      bothViews: cold.marks.bothViews,
      manifests: find(/manifest\.json$/).length,
    }),
    firstContent: cold.marks.firstContent,
    fullContent: cold.marks.fullContent,
    imagesEnd: images && images.end,
    bytes: resources.reduce((sum, e) => sum + (e.transfer || 0), 0),
  };
}

try {
  for (const scenario of SCENARIOS) {
    for (let run = 1; run <= RUNS; run++) {
      const result = await measure(scenario, run);
      result.phases = phases(result);
      report.runs.push(result);
      complete(
        `${scenario} #${run}: full content at ${Math.round(result.phases.fullContent)} ms (wall ${result.wall} ms) ${JSON.stringify(
          Object.fromEntries(
            Object.entries(result.phases).map(([key, value]) => [
              key,
              typeof value === "number" ? Math.round(value) : value,
            ]),
          ),
        )}`,
      );
      console.log("  wire:", JSON.stringify(result.framing));
      if (result.console.length) console.log("  console:", result.console.join(" | "));
    }
  }
  const median = (values) => {
    const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
    return sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]) : null;
  };
  report.medians = {};
  for (const scenario of SCENARIOS) {
    const runs = report.runs.filter((run) => run.scenario === scenario).map((run) => run.phases);
    report.medians[scenario] = Object.fromEntries(
      Object.keys(runs[0]).map((key) => [key, median(runs.map((run) => run[key]))]),
    );
  }
  console.log("[Cold open] medians", JSON.stringify(report.medians, null, 2));
  report.cleaned = true;
} catch (error) {
  report.failure = String(error?.stack ?? error);
  throw error;
} finally {
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
  await browser.close();
}
