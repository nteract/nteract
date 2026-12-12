// Headless browser smoke for Vega-Lite charts inside @nteract/output-frame:
// verifies cross-origin sandboxed iframe rendering, interactive Vega-Lite
// controls (bound slider + hover tooltip + point selection), live light/dark
// theme switching, bounded PNG snapshots, card-mode rasterization, and zero
// off-origin requests from a hostile declarative spec.
import { launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect } from "@playwright/test";
import { viewerCsp } from "../shared/viewer-csp.ts";
import { writeFrameHtml } from "./build-output.mjs";
import { buildLibraryCatalog, writeLibraryCatalog } from "./library-catalog.mjs";
import { startLocalOutputFrame } from "./local-output-frame.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.resolve(
  process.env.PAGES_SCREENSHOTS || path.join(app, "test-results", `chart-smoke-${Date.now()}`),
);
await mkdir(outDir, { recursive: true });
const site = await mkdtemp(path.join(tmpdir(), "pages-chart-smoke-"));

let siteServer;
let attackerServer;
let outputFrame;
let browser;

try {
  await writeFrameHtml(app);
  const catalog = await buildLibraryCatalog(app);
  await writeLibraryCatalog(path.join(site, "catalog"), catalog);

  const attackerHits = [];
  attackerServer = createServer((req, res) => {
    attackerHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("blocked");
  });
  await new Promise((resolve) => attackerServer.listen(0, "127.0.0.1", resolve));
  const attackerOrigin = `http://127.0.0.1:${attackerServer.address().port}`;

  await build({
    entryPoints: [path.join(app, "scripts/fixtures/chart-fixture.mjs")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    tsconfig: path.join(app, "tsconfig.runtime.json"),
    outfile: path.join(site, "fixture.js"),
    define: {
      __PAGES_LIBRARY_CATALOG__: JSON.stringify(catalog.revision),
    },
  });

  for (const name of ["wordgard.css", "wordgard-prose.css", "code-highlight.css"])
    await writeFile(path.join(site, name), await readFile(path.join(app, "viewer", name)));

  let frameUrl = "";
  const MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
  };
  siteServer = createServer(async (req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    if (pathname === "/") {
      const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="pages-output-frame-url" content="${frameUrl}" />
    <meta name="pages-chart-smoke-attacker" content="${attackerOrigin}" />
    <link rel="stylesheet" href="/wordgard.css" />
    <link rel="stylesheet" href="/wordgard-prose.css" />
    <style>
      :root { --background: #fff; --foreground: #111827; --muted-foreground: #6b7280; --border: #e5e7eb; --card: #fff; --card-foreground: #111827; }
      :root.dark { --background: #111318; --foreground: #eaecef; --muted-foreground: #9ca3af; --border: #2c3440; --card: #181c24; --card-foreground: #eaecef; }
      body { margin: 24px auto; max-width: 720px; background: var(--background); color: var(--foreground); font-family: system-ui, sans-serif; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/fixture.js"></script>
  </body>
</html>`;
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": viewerCsp(outputFrame.url),
      });
      res.end(html);
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    const rel = pathname.replace(/^\/+/, "");
    const target = path.resolve(site, rel);
    if (!target.startsWith(site + path.sep)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const data = await readFile(target);
      const ext = path.extname(target);
      const headers = {
        "Content-Type": MIME[ext] || "application/octet-stream",
      };
      if (pathname.startsWith("/catalog/")) {
        headers["Access-Control-Allow-Origin"] = "*";
        headers["Cross-Origin-Resource-Policy"] = "cross-origin";
      }
      res.writeHead(200, headers);
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => siteServer.listen(0, "127.0.0.1", resolve));
  const sitePort = siteServer.address().port;
  const pageOrigin = `http://localhost:${sitePort}`;
  outputFrame = await startLocalOutputFrame(pageOrigin);
  frameUrl = outputFrame.url;

  browser = await launchSmokeBrowser({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"],
  });
  const context = await browser.newContext({ viewport: { width: 960, height: 1200 } });
  const page = await context.newPage();
  const errors = [];
  const offOriginRequests = [];
  const allowedOrigins = new Set([new URL(pageOrigin).origin, outputFrame.origin]);
  page.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith("http://") && !url.startsWith("https://")) return;
    const origin = new URL(url).origin;
    if (!allowedOrigins.has(origin)) offOriginRequests.push(`${req.resourceType()} ${url}`);
  });
  page.on("pageerror", (error) => errors.push(error.stack || String(error)));
  page.on("response", (res) => {
    if (res.status() >= 400) errors.push(`HTTP ${res.status()} ${res.url()}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });

  await page.goto(pageOrigin);
  const figures = page.locator("figure.pages-chart");
  await expect(figures).toHaveCount(4);
  for (let i = 0; i < 4; i++) {
    await expect
      .poll(async () => await figures.nth(i).getAttribute("data-chart-status"), { timeout: 15000 })
      .not.toBe("drawing");
    const status = await figures.nth(i).getAttribute("data-chart-status");
    if (status !== "rendered") {
      const msg = await figures.nth(i).locator(".pages-chart-message").textContent();
      throw Error(`Chart ${i} status=${status}: ${msg}\nconsole:\n${errors.join("\n")}`);
    }
  }

  // 1. Standard bar chart runs in a cross-origin sandboxed iframe (no same-origin Worker).
  const firstFrameEl = figures.nth(0).locator(".pages-chart-canvas iframe");
  const frameInfo = await firstFrameEl.evaluate((el) => ({
    src: el.src,
    sandbox: el.getAttribute("sandbox"),
  }));
  assert.equal(frameInfo.sandbox, "allow-scripts");
  assert.equal(new URL(frameInfo.src).origin, outputFrame.origin);
  assert.notEqual(new URL(frameInfo.src).origin, new URL(pageOrigin).origin);
  assert.equal(page.workers().length, 0, "no same-origin chart Worker runs");

  const firstFrame = figures.nth(0).frameLocator(".pages-chart-canvas iframe");
  await expect(firstFrame.locator("path[role='graphics-symbol']")).toHaveCount(4);

  // 2. Interactive Vega-Lite slider filters bars live inside the isolated iframe!
  const interactiveFrame = figures.nth(1).frameLocator(".pages-chart-canvas iframe");
  await expect(interactiveFrame.locator("path[role='graphics-symbol']")).toHaveCount(4);
  const slider = interactiveFrame.locator('.vega-bindings input[type="range"]');
  await expect(slider).toBeVisible();
  await slider.fill("15");
  await slider.dispatchEvent("input");
  // Only west (28) and south (19) have total >= 15.
  await expect(interactiveFrame.locator("path[role='graphics-symbol']")).toHaveCount(2);

  // 3. Hovering a bar shows a host-rendered Vega tooltip in the parent document
  // so short iframes never clip it.
  await interactiveFrame.locator("path[role='graphics-symbol']").first().hover();
  const hostTooltip = page.locator("[data-output-tooltip]:not([hidden])");
  await expect(hostTooltip).toBeVisible();

  // 4. PNG snapshot works across the MessagePort and returns valid PNG bytes.
  const snap = await page.evaluate(async () => {
    const canvas = document.querySelectorAll(".pages-chart-canvas")[0];
    const result = await window.__chartSmoke.chartSnapshot(canvas, { scale: 2 });
    return result
      ? {
          width: result.width,
          height: result.height,
          magic: Array.from(result.bytes.slice(0, 4)),
          byteLength: result.bytes.byteLength,
        }
      : null;
  });
  assert.ok(snap && snap.width > 100 && snap.height > 100, JSON.stringify(snap));
  assert.deepEqual(snap.magic, [0x89, 0x50, 0x4e, 0x47]);

  // 5. Card mode captured a PNG snapshot img and destroyed its iframe.
  await expect(figures.nth(2).locator(".pages-chart-canvas iframe")).toHaveCount(0);
  const cardImg = figures.nth(2).locator(".pages-chart-canvas img.pages-chart-snapshot");
  await expect(cardImg).toBeVisible();
  assert.ok(await cardImg.evaluate((img) => img.naturalWidth > 0 && img.naturalHeight > 0));

  // 6. Dark mode switches cleanly across all live iframes and preserves interactive signal state.
  const hostileFrame = figures.nth(3).frameLocator(".pages-chart-canvas iframe");
  const hostileBars = hostileFrame.locator('path[aria-roledescription="bar"]');
  await page.evaluate(() => window.__chartSmoke.setTheme(true));
  // Wait for the dark palette (#3987e5) to draw in every live iframe so a
  // slow dark-mode redraw cannot race with step 7's hover or screenshot.
  await expect(firstFrame.locator("path[role='graphics-symbol']").first()).toHaveAttribute(
    "fill",
    "#3987e5",
    { timeout: 10000 },
  );
  await expect(firstFrame.locator("path[role='graphics-symbol']")).toHaveCount(4);
  await expect(interactiveFrame.locator("path[role='graphics-symbol']").first()).toHaveAttribute(
    "fill",
    "#3987e5",
    { timeout: 10000 },
  );
  await expect(interactiveFrame.locator("path[role='graphics-symbol']")).toHaveCount(2);
  await expect(hostileBars.first()).toHaveAttribute("fill", "#3987e5", { timeout: 10000 });
  await expect(hostileBars).toHaveCount(4);

  // 7. Hostile spec renders cleanly, preserves frame <head>, emits text-only
  // tooltips (no <img>), strips unsafe cursor/paint/font/binding attributes,
  // blocks image marks via deniedLoader, and issues zero off-origin requests.
  await expect(hostileFrame.locator('path[aria-roledescription="point"]')).toHaveCount(4);
  await expect(hostileFrame.locator('.vega-bindings input[type="range"]')).toHaveCount(1);
  await expect(hostileFrame.locator('.vega-bindings input[type="text"]')).toHaveCount(1);
  await expect(hostileFrame.locator('input[type="image"]')).toHaveCount(0);
  await expect(hostileFrame.locator("head style[data-pages-vega]")).toHaveCount(1);
  await hostileBars.first().hover();
  const hostileTooltip = page.locator("[data-output-tooltip]:not([hidden])");
  await expect(hostileTooltip).toBeVisible();
  await expect(hostileTooltip).toContainText("tooltip.png");
  await expect(hostileTooltip.locator("img")).toHaveCount(0);
  const hostileDom = await hostileFrame.locator("body").evaluate((body, origin) => {
    const leaked = [];
    for (const node of body.ownerDocument.documentElement.querySelectorAll("*")) {
      for (const attr of node.attributes) {
        // Vega's accessibility description echoes raw datum text in aria-label
        // (inert text, never a URL or CSS sink).
        if (attr.name === "aria-label") continue;
        if (attr.value.includes(origin)) leaked.push(`${node.tagName}@${attr.name}=${attr.value}`);
      }
    }
    const titleEl = body.querySelector(".role-title-text text");
    return {
      bodyCursor: body.style.cursor,
      rootCursor: body.querySelector(".pages-vega-root")?.style.cursor ?? "",
      pointFill: body.querySelector('path[aria-roledescription="point"]')?.getAttribute("fill"),
      pointStroke: body.querySelector('path[aria-roledescription="point"]')?.getAttribute("stroke"),
      titleExists: Boolean(titleEl),
      titleFont: titleEl?.getAttribute("font-family") ?? null,
      leaked,
    };
  }, attackerOrigin);
  assert.equal(hostileDom.bodyCursor, "", "body cursor stays untouched");
  assert.equal(/url\(/i.test(hostileDom.rootCursor), false, "root cursor has no url()");
  assert.equal(hostileDom.pointFill, null, "unsafe fill url() stripped");
  assert.equal(hostileDom.pointStroke, null, "unsafe stroke url() stripped");
  assert.equal(hostileDom.titleExists, true, "chart title rendered");
  assert.equal(
    Boolean(hostileDom.titleFont && /url\(/i.test(hostileDom.titleFont)),
    false,
    "unsafe title font url() stripped",
  );
  assert.deepEqual(
    hostileDom.leaked,
    [],
    `hostile origin leaked into rendered DOM attributes: ${hostileDom.leaked.join(", ")}`,
  );

  // 8. Maximize -> Escape light dismiss keeps the chart visible inline (no stale
  // popover attribute) and allows reopening and closing via the close button.
  const firstFigure = figures.nth(0);
  const inlineBox = await firstFigure.boundingBox();
  assert.ok(inlineBox && inlineBox.width > 100 && inlineBox.height > 100, "inline chart has size");
  const maxBtn = firstFigure.getByRole("button", { name: "Maximize chart" });
  await maxBtn.click();
  await expect(firstFigure).toHaveAttribute("popover", "auto");
  await expect(firstFigure).toHaveAttribute("role", "dialog");
  await expect.poll(() => firstFigure.evaluate((el) => el.matches(":popover-open"))).toBe(true);
  await page.keyboard.press("Escape");
  await expect(firstFigure).not.toHaveAttribute("popover");
  await expect(firstFigure).toBeVisible();
  await expect(firstFrameEl).toBeVisible();
  await expect(maxBtn).toBeFocused();
  const afterEscapeBox = await firstFigure.boundingBox();
  assert.ok(
    afterEscapeBox && afterEscapeBox.width > 100 && afterEscapeBox.height > 100,
    `chart stayed visible inline after Escape: ${JSON.stringify(afterEscapeBox)}`,
  );
  await maxBtn.click();
  await expect.poll(() => firstFigure.evaluate((el) => el.matches(":popover-open"))).toBe(true);
  await firstFigure.getByRole("button", { name: "Close expanded view" }).click();
  await expect(firstFigure).not.toHaveAttribute("popover");
  await expect(firstFigure).toBeVisible();

  await page.screenshot({ path: path.join(outDir, "chart-smoke-dark.png"), fullPage: true });

  // Assert zero off-origin requests last (after hover and screenshot) so any
  // asynchronous fetch triggered by hover has time to land before checking.
  assert.deepEqual(
    attackerHits,
    [],
    `hostile chart reached off-origin server: ${attackerHits.join(", ")}`,
  );
  assert.deepEqual(
    offOriginRequests,
    [],
    `hostile chart made off-origin requests: ${offOriginRequests.join(", ")}`,
  );
  assert.deepEqual(errors, [], `unexpected browser errors: ${errors.join("\n")}`);
  console.log(
    `chart-smoke passed (interactive Vega-Lite in @nteract/output-frame). Artifacts: ${outDir}`,
  );
} finally {
  const closeServer = (server) =>
    server
      ? new Promise((resolve) => {
          server.closeAllConnections?.();
          server.close(resolve);
        })
      : Promise.resolve();
  await Promise.allSettled([
    browser?.close(),
    outputFrame?.close(),
    closeServer(siteServer),
    closeServer(attackerServer),
  ]);
  await rm(site, { recursive: true, force: true });
}
