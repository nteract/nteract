// When the library and a Page load the editor, on a real local host
// (viewer/wasm-preload.ts editorStart). Home (/) starts the editor once the
// session names an account, preloading Automerge's WASM at
// fetchpriority="low"; signed out, it loads neither. A list at / (Your Pages,
// /?show=owned) and /inbox do the same, and so does /pages, where a signed-out
// visitor lands. /trash loads neither until a Page opens. A direct Page load
// preloads the WASM from the inline bootstrap at the default priority. Each WASM downloads
// once. Each load is a fresh browser context, so nothing comes from
// the HTTP cache. Records request start times in report.json.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect } from "@playwright/test";
import {
  createStepLogger,
  keepListView,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
} from "./smoke-harness.ts";

const { origin, output } = await smokeEnv({ defaultOutput: "/tmp/pages-home-boot" });
const report = { completed: [], errors: [], timings: {} };
const complete = createStepLogger("Home boot E2E", report);
const browser = await launchSmokeBrowser();
const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 390, height: 844 };
// A Page link on Home (/): a loose Page's row or card.
const ROWS = '.home a[href^="/p/"]';

const signIn = (email) =>
  signInLocal(browser, origin, email, { viewport: WIDE, initScripts: [keepListView] });

/** A signed-in tab with an empty HTTP cache. */
async function fresh(storageState, viewport, options = {}) {
  const context = await browser.newContext({ storageState, viewport, ...options });
  await context.addInitScript(keepListView);
  const page = await context.newPage();
  page.on("pageerror", (error) => report.errors.push(error.message));
  return page;
}

/** Resource entries whose URL path is `pathname`. */
const entries = (page, pathname) =>
  page.evaluate(
    (pathname) =>
      performance
        .getEntriesByType("resource")
        .filter((entry) => new URL(entry.name).pathname === pathname)
        .map(({ startTime, responseEnd, initiatorType }) => ({
          startTime,
          responseEnd,
          initiatorType,
        })),
    pathname,
  );
const firstStart = async (page, pathname, timeout = 10_000) => {
  let found = [];
  await expect
    .poll(async () => (found = await entries(page, pathname)).length, { timeout })
    .toBeGreaterThan(0);
  return Math.min(...found.map((entry) => entry.startTime));
};
/** app.js's resource entry. */
const appEntry = (page) =>
  page.evaluate(
    () =>
      performance
        .getEntriesByType("resource")
        .find((entry) => /\/app-[A-Z2-7]{8}\.js$/.test(entry.name))
        ?.toJSON() ?? null,
  );
/** Where the waiting screen draws its brand, mark and words. */
const waitingAt = (page) =>
  page.evaluate(() =>
    ["header .brand", ".session-gate-emblem", ".session-gate-status", ".session-gate-fallback"].map(
      (selector) => {
        const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
        // Text widths vary by a fraction of a pixel with how the text is split.
        return [selector, ...[x, y, width, height].map(Math.round)].join(" ");
      },
    ),
  );
const round = (value) => Math.round(value * 10) / 10;
const preloadPriority = (page) =>
  page.evaluate(
    () =>
      document.head
        .querySelector('link[rel="preload"][as="fetch"]')
        ?.getAttribute("fetchpriority") ?? null,
  );

let owner;
const pages = [];
try {
  owner = await signIn("dev@localhost");
  for (const title of ["Roadmap", "Launch notes", "Weekly review"]) {
    const created = await owner.evaluate(async (title) => {
      const response = await fetch("/api/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "create_page",
          arguments: { title, markdown: `Notes for ${title}.`, nonce: crypto.randomUUID() },
        }),
      });
      return { status: response.status, body: await response.json() };
    }, title);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    pages.push(created.body.page_id);
  }
  const storageState = await owner.context().storageState();
  // The editor chunk is the largest of app.js's dynamic imports (the other is
  // the card image shrink pass); the WASM is the hashed URL app.js names.
  const { editorChunk, editorStyles, wasm } = await owner.evaluate(async () => {
    const html = await (await fetch("/")).text();
    const app = html.match(/src="(\/app-[A-Z2-7]{8}\.js)"/)[1];
    const source = await (await fetch(app)).text();
    const imports = [...source.matchAll(/import\("\.\/(chunks\/[A-Z2-7]{8}\.js)"\)/g)].map(
      (match) => `/${match[1]}`,
    );
    const modules = await Promise.all(imports.map(async (url) => (await fetch(url)).text()));
    const sizes = modules.map((source) => source.length);
    return {
      editorChunk: imports.length ? imports[sizes.indexOf(Math.max(...sizes))] : null,
      editorStyles:
        imports[
          modules.findIndex((source) => source.includes('style[data-pages-style="wordgard.css"]'))
        ],
      wasm: source.match(/\/automerge-[A-Z2-7]{8}\.wasm/)?.[0] ?? null,
    };
  });
  assert.ok(editorChunk, "app.js imports the editor dynamically");
  assert.ok(editorStyles, "the live editor styles load independently");
  assert.ok(wasm, "app.js names the hashed WASM");

  for (const [name, viewport] of [
    ["wide", WIDE],
    ["narrow", NARROW],
  ]) {
    const theme = name === "wide" ? "dark" : "light";
    const page = await fresh(storageState, viewport, {
      colorScheme: theme === "dark" ? "light" : "dark",
    });
    await page.addInitScript((saved) => {
      localStorage.setItem("nteract.pages.theme", saved);
      new MutationObserver((_, observer) => {
        if (!document.body) return;
        window.themeBeforePaint = document.documentElement.dataset.theme;
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    }, theme);
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    assert.equal(
      await page.evaluate(() => window.themeBeforePaint),
      theme,
      "saved theme before body paint",
    );
    await expect(page.locator(ROWS).first()).toBeVisible({ timeout: 30000 });
    const editorStart = await firstStart(page, editorChunk);
    await firstStart(page, wasm);
    const found = await entries(page, wasm);
    assert.equal(found.length, 1, "the WASM downloads once: the editor reuses the preload");
    assert.equal(found[0].initiatorType, "link", "app.js preloaded it");
    assert.equal(await preloadPriority(page), "low", "Home asks for the WASM at low priority");
    const app = await appEntry(page);
    const sessions = await entries(page, "/api/auth/session");
    assert.equal(sessions.length, 1, "the app reuses the bootstrap request");
    const [session] = sessions;
    const htmlEnd = await page.evaluate(
      () => performance.getEntriesByType("navigation")[0].responseEnd,
    );
    assert.ok(found[0].startTime >= session.responseEnd, "the WASM waits for the session");
    assert.ok(editorStart >= session.responseEnd, "and so does the editor");
    report.timings[`home_${name}`] = {
      session_after_html: round(session.startTime - htmlEnd),
      app_response_end: round(app.responseEnd),
      editor_chunk_start: round(editorStart),
      wasm_start: round(found[0].startTime),
    };
    // Wait for the warmed editor module to evaluate its toolbar stylesheet.
    await expect(page.locator('style[data-pages-style="formatting-toolbar.css"]')).toHaveCount(1);
    await expect(page.locator('style[data-pages-style="wordgard.css"]')).toHaveCount(0);
    await page.screenshot({ path: path.join(output, `home-${name}.png`) });
    await page.context().close();
  }
  complete("/ starts the editor for an account, with the WASM preloaded at low priority");

  {
    const page = await fresh(undefined, WIDE);
    await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible({
      timeout: 30000,
    });
    await page.waitForTimeout(1000);
    assert.deepEqual(await entries(page, editorChunk), [], "no editor for a signed-out visitor");
    assert.deepEqual(await entries(page, wasm), [], "no WASM for a signed-out visitor");
    await page.context().close();
  }
  complete("/ loads neither the editor nor the WASM for a signed-out visitor");

  for (const list of ["/?show=owned", "/inbox"]) {
    const page = await fresh(storageState, NARROW);
    await page.goto(`${origin}${list}`, { waitUntil: "domcontentloaded" });
    const editorStart = await firstStart(page, editorChunk);
    const wasmStart = await firstStart(page, wasm);
    const [session] = await entries(page, "/api/auth/session");
    assert.ok(editorStart >= session.responseEnd, `${list}: the editor waits for the session`);
    assert.ok(wasmStart >= session.responseEnd, `${list}: and so does the WASM`);
    assert.equal(await preloadPriority(page), "low", `${list} asks for the WASM at low priority`);
    if (list === "/?show=owned") {
      const row = page.locator(".index-row-link, .index-card-link").first();
      await row.click();
      await expect(page).toHaveURL(/\/p\//, { timeout: 30000 });
      await expect(page.locator("wg-content").first()).toBeVisible({ timeout: 30000 });
      await expect(page.locator('style[data-pages-style="wordgard.css"]')).toHaveCount(1);
    }
    assert.equal((await entries(page, wasm)).length, 1, `${list} downloads the WASM once`);
    await page.context().close();
  }
  complete("/?show=owned and /inbox start the editor for an account, and a row opens a Page");

  for (const [address, state] of [
    ["/pages", undefined],
    ["/inbox", undefined],
    ["/trash", storageState],
  ]) {
    const page = await fresh(state, NARROW);
    const session = page.waitForResponse((response) =>
      response.url().endsWith("/api/auth/session"),
    );
    await page.goto(`${origin}${address}`, { waitUntil: "domcontentloaded" });
    await session;
    await page.waitForTimeout(1000);
    assert.deepEqual(await entries(page, editorChunk), [], `${address}: no editor`);
    assert.deepEqual(await entries(page, wasm), [], `${address}: no WASM`);
    await page.context().close();
  }
  complete("The lists signed out, and /trash signed in, load neither the editor nor the WASM");

  {
    const page = await fresh(storageState, WIDE);
    await page.route(origin + editorStyles, (route) => route.fulfill({ status: 404 }));
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await expect(page.locator('style[data-pages-style="formatting-toolbar.css"]')).toHaveCount(1);
    await page.locator(ROWS).first().click();
    await expect(page).toHaveURL(/\/p\//);
    await expect(
      page.locator(".build-update[role=alert]").getByRole("button", { name: "Reload" }),
    ).toBeVisible();
    await expect(page.locator("wg-content")).toHaveCount(0);
    await page.context().close();
  }
  complete(
    "a missing editor stylesheet offers Reload at the Page address after Home warmed the editor",
  );

  for (const [name, viewport] of [
    ["wide", WIDE],
    ["narrow", NARROW],
  ]) {
    const page = await fresh(storageState, viewport);
    await page.goto(`${origin}/p/${pages[0]}`, { waitUntil: "domcontentloaded" });
    await expect(page.locator("wg-content").first()).toContainText("Notes for Roadmap", {
      timeout: 30000,
    });
    const found = await entries(page, wasm);
    assert.equal(found.length, 1, "the WASM downloads once: the editor reuses the preload");
    assert.equal(found[0].initiatorType, "link", "the bootstrap preloaded it");
    assert.equal(await preloadPriority(page), null, "a Page keeps the default priority");
    const app = await appEntry(page);
    const theme = await page.evaluate(
      () =>
        performance
          .getEntriesByType("resource")
          .find((entry) => /\/theme-[A-Z2-7]{8}\.js$/.test(entry.name))
          ?.toJSON() ?? null,
    );
    assert.ok(app);
    assert.equal(theme, null, "the bootstrap must not need an external script");
    // The WASM starts beside app.js, not after it.
    assert.ok(found[0].startTime <= app.responseEnd, "the WASM starts before app.js finishes");
    report.timings[`page_${name}`] = {
      app_start: round(app.startTime),
      app_response_end: round(app.responseEnd),
      wasm_start: round(found[0].startTime),
      wasm_response_end: round(found[0].responseEnd),
    };
    await page.context().close();
  }
  complete("A direct Page load preloads the WASM from <head>, downloaded once");

  for (const [name, viewport] of [
    ["wide", WIDE],
    ["narrow", NARROW],
  ]) {
    const page = await fresh(undefined, viewport);
    const address = `${origin}/p/${pages[0]}/shared?from=link#comment-1`;
    // Even a failed app bundle leaves a native link that can reload the
    // requested Page. No account or editor is needed for this recovery.
    await page.route(/\/app-[A-Z2-7]{8}\.js$/, (route) => route.abort());
    await page.goto(address, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("status")).toHaveText("Opening…");
    await expect(page.getByRole("link", { name: "Reload this page" })).toHaveCount(0);
    const before = await waitingAt(page);
    // The way out shows once the wait is a long one, and moves nothing.
    await expect(page.getByRole("link", { name: "Reload this page" })).toBeVisible({
      timeout: 10_000,
    });
    assert.deepEqual(await waitingAt(page), before);
    await page.screenshot({ path: path.join(output, `startup-bundle-failed-${name}.png`) });
    await page.unroute(/\/app-[A-Z2-7]{8}\.js$/);

    let release;
    let failSession = true;
    const sessionGate = new Promise((resolve) => {
      release = resolve;
    });
    await page.route("**/api/auth/session", async (route) => {
      if (failSession) {
        await sessionGate;
        await route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } });
      } else {
        await route.fulfill({ json: { identity: null, canWrite: false } });
      }
    });
    // The app arrives once the HTML's own screen is moving.
    await page.route(/\/app-[A-Z2-7]{8}\.js$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.continue();
    });
    // When the HTML's own screen began to move, before the app replaces it.
    await page.addInitScript(() => {
      const look = () => {
        const html = document.querySelector("[data-startup-reload]")?.closest("main");
        const began = html?.getAnimations({ subtree: true })[0]?.startTime;
        if (typeof began === "number") window.__waitBegan = began;
        else requestAnimationFrame(look);
      };
      look();
    });
    await page.getByRole("link", { name: "Reload this page" }).click();
    await expect(page.locator(".session-gate-fallback a:not([data-startup-reload])")).toHaveCount(
      1,
    );
    await expect(page.getByRole("status")).toHaveText("Opening…");
    assert.deepEqual(await waitingAt(page), before, "the app draws the wait in the same place");
    const moving = await page.evaluate(() => [
      window.__waitBegan,
      ...document
        .querySelector("main.session-gate")
        .getAnimations({ subtree: true })
        .map((animation) => animation.startTime),
    ]);
    assert.equal(typeof moving[0], "number", "the HTML's screen moved before the app started");
    assert.deepEqual(moving, Array(5).fill(moving[0]), "and its motion carries on");
    await expect(page).toHaveURL(address);
    await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
    const emblem = page.locator(".session-gate-emblem");
    const movingCursors = () =>
      emblem.evaluate((node) =>
        node.getAnimations({ subtree: true }).map((animation) => animation.effect.target.localName),
      );
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await expect.poll(movingCursors).toEqual(["path", "path", "path"]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(movingCursors).toEqual([]);
    await page.screenshot({ path: path.join(output, `startup-session-pending-${name}.png`) });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    release();
    await expect(page.getByRole("heading", { name: "Couldn't check your session" })).toBeVisible();
    await expect.poll(movingCursors).toEqual([]);
    await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveCount(0);
    await expect(page.locator(".app-error")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reload this page" })).toBeVisible();
    await page.screenshot({ path: path.join(output, `startup-session-failed-${name}.png`) });
    await page.locator(".session-gate-details summary").click();
    await expect(page.locator(".session-gate-details p")).toHaveText(
      "Pages can't reach the server. Try again in a moment.",
    );

    failSession = false;
    // A fragment must not turn Reload into an in-document anchor jump.
    await page.getByRole("button", { name: "Reload this page" }).click();
    await expect(page.getByRole("heading", { name: "Sign in to open this Page." })).toBeVisible();
    await expect(page).toHaveURL(address);
    // "No content" leaves the browser on this page, as it is until sign-in answers.
    await page.route("**/api/auth/login*", (route) => route.fulfill({ status: 204 }));
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("status")).toHaveText("Opening…");
    assert.deepEqual(await waitingAt(page), before, "and so does a click on Sign in");
    await page.screenshot({ path: path.join(output, `signing-in-${name}.png`) });
    await page.context().close();
  }
  for (const [name, viewport] of [
    ["wide", WIDE],
    ["narrow", NARROW],
  ]) {
    const page = await fresh(undefined, viewport, { colorScheme: "dark" });
    const address = `${origin}/p/${pages[0]}/shared?from=link`;
    await page.route("**/api/auth/session", (route) =>
      route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }),
    );
    await page.goto(address, { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveClass(/dark/);
    await expect(page.getByRole("heading", { name: "Couldn't check your session" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Reload this page" })).toBeVisible();
    await page.screenshot({ path: path.join(output, `startup-session-failed-${name}-dark.png`) });
    await page.context().close();
  }
  complete(
    "A shared-link visitor can reload a failed bundle or session check without losing the Page",
  );
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.errors.push(error.message);
  if (owner) await owner.screenshot({ path: path.join(output, "failure.png") }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  report.cleaned = true;
  await writeFile(path.join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report.timings, null, 2));
}
